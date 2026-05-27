"""Lichess single-user games importer.

Pulls a user's games via the public NDJSON streaming endpoint
(/api/games/user/{username}), parses each PGN, persists Game/Position/
Evaluation rows (using inline `[%eval ...]` comments when present), then
derives move_features. No Stockfish call needed for PGNs that already
carry eval annotations — request them via `evals=true`.

OAuth is NOT required for reading public games. A personal API token
(api.lichess.org → token settings) is still useful to bypass the 20 req/s
shared rate limit and to include private games in the future. Pass it
via `token=...` or accept the unauthenticated default.

Pattern mirrors `ingest.chesscom` (same IngestProgress shape, dedup via
`extra.lichess_id`, same persist→features→commit loop) so the api layer
and UI can stay symmetric across the two providers. The PGN persist
loop is duplicated rather than extracted because the source-meta
divergence (chess.com per-month archives vs lichess NDJSON stream)
isn't large enough to justify a shared helper yet.
"""

from __future__ import annotations

import io
import json
import logging
import re
import uuid
from datetime import datetime, timezone
from typing import Iterator

import chess
import chess.pgn
import httpx
from sqlalchemy.orm import Session as DbSession

from mrblunder.analysis import compute_move_features
from mrblunder.db import SessionLocal
from mrblunder.db.models import Evaluation, Game, Position
from mrblunder.ingest.chesscom import IngestProgress
from mrblunder.profile import refresh_profile_views

logger = logging.getLogger(__name__)

LICHESS_API = "https://lichess.org/api"
USER_AGENT = "mrblunder/0.1 (chess coach; +local)"

EVAL_PATTERN = re.compile(r"\[%eval\s+([^\]]+)\]")


def _parse_eval_token(tok: str) -> tuple[int | None, int | None]:
    """Parse '0.42', '-1.23', '#3', '#-2' to (cp, mate). White POV."""
    tok = tok.strip()
    if tok.startswith("#"):
        try:
            return None, int(tok[1:].strip())
        except ValueError:
            return None, None
    try:
        return int(round(float(tok) * 100)), None
    except ValueError:
        return None, None


def _is_bot(game_dict: dict) -> bool:
    """Bot detection: title BOT on either side."""
    for side in ("white", "black"):
        player = (game_dict.get("players") or {}).get(side) or {}
        user = player.get("user") or {}
        if (user.get("title") or "").upper() == "BOT":
            return True
    return False


def _result_from_game(game_dict: dict) -> str | None:
    """Lichess JSON → mrblunder result code."""
    winner = game_dict.get("winner")
    if winner == "white":
        return "1-0"
    if winner == "black":
        return "0-1"
    # winner absent → draw or aborted. Status disambiguates.
    status = game_dict.get("status")
    if status in ("draw", "stalemate"):
        return "1/2"
    return None


def _user_color(game_dict: dict, username: str) -> str | None:
    """Return 'w' / 'b' / None depending on which side the user played."""
    players = game_dict.get("players") or {}
    uname_lc = username.lower()
    for color, code in (("white", "w"), ("black", "b")):
        user = ((players.get(color) or {}).get("user") or {})
        if (user.get("name") or "").lower() == uname_lc:
            return code
    return None


def _opp_rating(game_dict: dict, user_color: str) -> int | None:
    other = "black" if user_color == "w" else "white"
    return ((game_dict.get("players") or {}).get(other) or {}).get("rating")


def _stream_user_games(
    client: httpx.Client,
    username: str,
    *,
    max_games: int | None,
    since_ms: int | None,
    until_ms: int | None,
    perf_types: list[str] | None,
) -> Iterator[dict]:
    """Yield one parsed JSON game per NDJSON line from the user's stream.

    pgnInJson + evals + opening keep us self-contained (no second roundtrip
    per game). The endpoint streams in reverse chronological order;
    callers can stop early once max_games is hit.
    """
    params: dict[str, str] = {
        "evals": "true",
        "opening": "true",
        "pgnInJson": "true",
        "tags": "true",
        "clocks": "false",
        "literate": "false",
    }
    if max_games is not None:
        params["max"] = str(max_games)
    if since_ms is not None:
        params["since"] = str(since_ms)
    if until_ms is not None:
        params["until"] = str(until_ms)
    if perf_types:
        params["perfType"] = ",".join(perf_types)

    headers = {"Accept": "application/x-ndjson"}
    url = f"{LICHESS_API}/games/user/{username}"
    with client.stream("GET", url, params=params, headers=headers) as resp:
        resp.raise_for_status()
        for line in resp.iter_lines():
            if not line:
                continue
            try:
                yield json.loads(line)
            except json.JSONDecodeError as exc:
                logger.warning("malformed NDJSON line from lichess: %s", exc)
                continue


def _is_duplicate(db: DbSession, lichess_id: str | None) -> bool:
    if not lichess_id:
        return False
    return (
        db.query(Game.id)
        .filter(Game.extra["lichess_id"].as_string() == lichess_id)
        .first()
        is not None
    )


def _persist_game(
    db: DbSession,
    game_dict: dict,
    pgn_game: chess.pgn.Game,
    pgn_str: str,
    user_color: str,
) -> uuid.UUID | None:
    """Build Game + Position + Evaluation rows from a parsed Lichess PGN."""
    result = _result_from_game(game_dict)

    # Prefer the typed opening/ECO from Lichess JSON; fall back to PGN tags.
    opening_info = game_dict.get("opening") or {}
    eco = opening_info.get("eco") or pgn_game.headers.get("ECO") or None
    opening_name = (
        opening_info.get("name") or pgn_game.headers.get("Opening") or None
    )

    time_control = pgn_game.headers.get("TimeControl") or None

    last_at_ms = game_dict.get("lastMoveAt") or game_dict.get("createdAt")
    played_at = (
        datetime.fromtimestamp(last_at_ms / 1000, tz=timezone.utc)
        if isinstance(last_at_ms, (int, float))
        else datetime.now(timezone.utc)
    )

    termination = (pgn_game.headers.get("Termination") or "").lower() or None

    game = Game(
        played_at=played_at,
        user_color=user_color,
        opponent_type="lichess-human",
        opponent_strength=_opp_rating(game_dict, user_color),
        time_control=time_control,
        eco_code=eco,
        opening_name=opening_name,
        result=result,
        termination=termination,
        pgn=pgn_str,
        source="lichess-import",
        extra={
            "lichess_id": game_dict.get("id"),
            "lichess_url": f"https://lichess.org/{game_dict['id']}"
            if game_dict.get("id")
            else None,
            "perf": game_dict.get("perf"),
            "speed": game_dict.get("speed"),
            "rated": game_dict.get("rated"),
            "variant": game_dict.get("variant"),
        },
    )
    db.add(game)
    db.flush()

    board = pgn_game.board()
    db.add(
        Position(
            game_id=game.id,
            move_number=board.fullmove_number,
            side_to_move="w" if board.turn == chess.WHITE else "b",
            fen=board.fen(),
            position_key=board.epd(),
            move_san=None,
            move_uci=None,
        )
    )
    db.flush()

    node: chess.pgn.GameNode = pgn_game
    while node.variations:
        next_node = node.variation(0)
        move = next_node.move
        san = board.san(move)

        eval_match = EVAL_PATTERN.search(next_node.comment or "")
        eval_cp_white = eval_mate_white = None
        if eval_match:
            eval_cp_white, eval_mate_white = _parse_eval_token(eval_match.group(1))

        board.push(move)
        side_to_move = "w" if board.turn == chess.WHITE else "b"

        # Lichess PGN evals are white-POV → store as side-to-move POV
        eval_cp = eval_cp_white
        eval_mate = eval_mate_white
        if side_to_move == "b":
            if eval_cp_white is not None:
                eval_cp = -eval_cp_white
            if eval_mate_white is not None:
                eval_mate = -eval_mate_white

        pos = Position(
            game_id=game.id,
            move_number=board.fullmove_number,
            side_to_move=side_to_move,
            fen=board.fen(),
            position_key=board.epd(),
            move_san=san,
            move_uci=move.uci(),
        )
        db.add(pos)
        db.flush()

        if eval_cp is not None or eval_mate is not None:
            db.add(
                Evaluation(
                    position_id=pos.id,
                    depth=0,
                    eval_cp=eval_cp,
                    eval_mate=eval_mate,
                    best_move_uci="",
                    multipv=None,
                    engine="lichess",
                )
            )

        node = next_node

    return game.id


def ingest_lichess_user(
    username: str,
    progress: IngestProgress | None = None,
    *,
    max_games: int | None = None,
    since_ms: int | None = None,
    until_ms: int | None = None,
    perf_types: list[str] | None = None,
    token: str | None = None,
    skip_bots: bool = True,
) -> IngestProgress:
    """Fetch + persist a user's Lichess games.

    `token` is the user's Lichess API token (optional). Used purely for
    bypassing rate limits; we never write to Lichess.
    """
    if progress is None:
        progress = IngestProgress(username=username)
    progress.started_at = datetime.now(timezone.utc)

    headers = {"User-Agent": USER_AGENT}
    if token:
        headers["Authorization"] = f"Bearer {token}"

    db: DbSession = SessionLocal()
    try:
        with httpx.Client(timeout=120.0, headers=headers) as client:
            try:
                games_iter = _stream_user_games(
                    client,
                    username,
                    max_games=max_games,
                    since_ms=since_ms,
                    until_ms=until_ms,
                    perf_types=perf_types,
                )
            except httpx.HTTPError as exc:
                raise RuntimeError(
                    f"failed to open lichess stream for {username}: {exc}"
                ) from exc

            for game_dict in games_iter:
                progress.games_seen += 1
                pgn_str = game_dict.get("pgn") or ""
                if not pgn_str:
                    progress.games_skipped_other += 1
                    continue

                pgn_game = chess.pgn.read_game(io.StringIO(pgn_str))
                if pgn_game is None:
                    progress.games_skipped_other += 1
                    continue

                if skip_bots and _is_bot(game_dict):
                    progress.games_skipped_bot += 1
                    continue

                if _is_duplicate(db, game_dict.get("id")):
                    progress.games_skipped_dup += 1
                    continue

                user_color = _user_color(game_dict, username)
                if user_color is None:
                    progress.games_skipped_other += 1
                    progress.warnings.append(
                        f"username mismatch in {game_dict.get('id')}: "
                        f"players={(game_dict.get('players') or {})}"
                    )
                    continue

                try:
                    game_id = _persist_game(
                        db, game_dict, pgn_game, pgn_str, user_color
                    )
                    if game_id is None:
                        progress.games_skipped_other += 1
                        db.rollback()
                        continue
                    db.flush()
                    compute_move_features(game_id, db, commit=False)
                    db.commit()
                    progress.games_imported += 1
                except Exception as exc:
                    db.rollback()
                    progress.warnings.append(
                        f"failed to persist {game_dict.get('id')}: {exc}"
                    )
                    progress.games_skipped_other += 1
                    logger.exception(
                        "failed to import lichess game %s", game_dict.get("id")
                    )

        try:
            refresh_profile_views()
        except Exception as exc:
            progress.warnings.append(f"profile MV refresh failed: {exc}")

        progress.completed_at = datetime.now(timezone.utc)
        return progress
    except Exception as exc:
        progress.error = str(exc)
        logger.exception("lichess ingest failed for %s", username)
        return progress
    finally:
        db.close()
