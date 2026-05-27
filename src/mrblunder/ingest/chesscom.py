"""chess.com archive importer.

Pulls a user's monthly archives via the public /pub API, parses each PGN,
persists Game/Position/Evaluation rows (using inline `[%eval ...]` comments
when present), then derives move_features. No Stockfish call needed for
already-evaluated PGNs — chess.com auto-analyzes most games.

Notes:
- chess.com does not return computer-opponent games via this archive endpoint,
  so the bot filter here is a safety net for the rare case a BOT title slips
  through.
- Eval token convention in chess.com PGN: white POV. We negate when
  side-to-move is black to keep our DB convention (side-to-move POV).
"""

from __future__ import annotations

import io
import logging
import re
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone

import chess
import chess.pgn
import httpx
from sqlalchemy.orm import Session as DbSession

from mrblunder.analysis import compute_move_features
from mrblunder.db import SessionLocal
from mrblunder.db.models import Evaluation, Game, Position
from mrblunder.profile import refresh_profile_views

logger = logging.getLogger(__name__)

CHESSCOM_API = "https://api.chess.com/pub"
USER_AGENT = "mrblunder/0.1 (chess coach; +local)"

EVAL_PATTERN = re.compile(r"\[%eval\s+([^\]]+)\]")


@dataclass
class IngestProgress:
    username: str
    total_archives: int = 0
    processed_archives: int = 0
    games_seen: int = 0
    games_imported: int = 0
    games_skipped_bot: int = 0
    games_skipped_dup: int = 0
    games_skipped_other: int = 0
    started_at: datetime | None = None
    completed_at: datetime | None = None
    error: str | None = None
    warnings: list[str] = field(default_factory=list)

    @property
    def status(self) -> str:
        if self.error:
            return "failed"
        if self.completed_at:
            return "completed"
        if self.started_at:
            return "running"
        return "pending"


def _parse_eval_token(tok: str) -> tuple[int | None, int | None]:
    """Parse '0.42', '-1.23', '#3', '#-2' to (cp, mate). White POV."""
    tok = tok.strip()
    if tok.startswith("#"):
        rest = tok[1:].strip()
        try:
            return None, int(rest)
        except ValueError:
            return None, None
    try:
        return int(round(float(tok) * 100)), None
    except ValueError:
        return None, None


def _is_bot(game_dict: dict, pgn_game: chess.pgn.Game) -> bool:
    """Check both PGN headers (BOT title) and chess.com payload flags."""
    for header in ("WhiteTitle", "BlackTitle"):
        if pgn_game.headers.get(header, "").upper() == "BOT":
            return True
    for side in ("white", "black"):
        opp = game_dict.get(side) or {}
        if not isinstance(opp, dict):
            continue
        if opp.get("title") == "BOT":
            return True
        if opp.get("is_bot") is True:
            return True
    return False


def _fetch_archives(client: httpx.Client, username: str) -> list[str]:
    resp = client.get(f"{CHESSCOM_API}/player/{username}/games/archives")
    resp.raise_for_status()
    return resp.json().get("archives", [])


def _fetch_month(client: httpx.Client, archive_url: str) -> list[dict]:
    resp = client.get(archive_url)
    resp.raise_for_status()
    return resp.json().get("games", [])


def _normalize_result(result: str) -> str | None:
    if result in ("1-0", "0-1"):
        return result
    if result == "1/2-1/2":
        return "1/2"
    return None


def _persist_game(
    db: DbSession,
    game_dict: dict,
    pgn_game: chess.pgn.Game,
    pgn_str: str,
    user_color: str,
) -> uuid.UUID | None:
    """Build Game row + Positions + Evaluations from a parsed PGN."""
    result = _normalize_result(pgn_game.headers.get("Result", "*"))
    eco = pgn_game.headers.get("ECO") or None
    opening_name = (
        pgn_game.headers.get("Opening")
        or pgn_game.headers.get("ECOUrl", "").rsplit("/", 1)[-1].replace("-", " ")
        or None
    )
    time_control = pgn_game.headers.get("TimeControl") or game_dict.get("time_control")

    end_time = game_dict.get("end_time")
    played_at = (
        datetime.fromtimestamp(end_time, tz=timezone.utc)
        if isinstance(end_time, (int, float))
        else datetime.now(timezone.utc)
    )

    if user_color == "w":
        opp_rating = (game_dict.get("black") or {}).get("rating")
    else:
        opp_rating = (game_dict.get("white") or {}).get("rating")

    termination = pgn_game.headers.get("Termination", "").lower() or None

    game = Game(
        played_at=played_at,
        user_color=user_color,
        opponent_type="chesscom-human",
        opponent_strength=opp_rating,
        time_control=time_control,
        eco_code=eco,
        opening_name=opening_name,
        result=result,
        termination=termination,
        pgn=pgn_str,
        source="chesscom-import",
        extra={
            "chesscom_url": game_dict.get("url"),
            "time_class": game_dict.get("time_class"),
            "rated": game_dict.get("rated"),
            "uuid": game_dict.get("uuid"),
        },
    )
    db.add(game)
    db.flush()

    board = pgn_game.board()
    initial_pos = Position(
        game_id=game.id,
        move_number=board.fullmove_number,
        side_to_move="w" if board.turn == chess.WHITE else "b",
        fen=board.fen(),
        position_key=board.epd(),
        move_san=None,
        move_uci=None,
    )
    db.add(initial_pos)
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

        # white-POV → side-to-move POV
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
                    depth=0,  # chess.com PGN doesn't expose depth
                    eval_cp=eval_cp,
                    eval_mate=eval_mate,
                    best_move_uci="",  # nor best move
                    multipv=None,
                    engine="chess.com",
                )
            )

        node = next_node

    return game.id


def _process_game_record(
    db: DbSession,
    game_dict: dict,
    progress: "IngestProgress",
    *,
    username: str,
    skip_bots: bool,
) -> None:
    """Apply skip/dup checks and persist a single game. Mutates progress."""
    progress.games_seen += 1
    pgn_str = game_dict.get("pgn") or ""
    if not pgn_str:
        progress.games_skipped_other += 1
        return

    pgn_game = chess.pgn.read_game(io.StringIO(pgn_str))
    if pgn_game is None:
        progress.games_skipped_other += 1
        return

    if skip_bots and _is_bot(game_dict, pgn_game):
        progress.games_skipped_bot += 1
        return

    if _is_duplicate(db, game_dict.get("url")):
        progress.games_skipped_dup += 1
        return

    white_user = (game_dict.get("white") or {}).get("username", "")
    black_user = (game_dict.get("black") or {}).get("username", "")
    if white_user.lower() == username.lower():
        user_color = "w"
    elif black_user.lower() == username.lower():
        user_color = "b"
    else:
        progress.games_skipped_other += 1
        progress.warnings.append(
            f"username mismatch in {game_dict.get('url')}: "
            f"white={white_user} black={black_user}"
        )
        return

    try:
        game_id = _persist_game(db, game_dict, pgn_game, pgn_str, user_color)
        if game_id is None:
            progress.games_skipped_other += 1
            db.rollback()
            return
        db.flush()
        compute_move_features(game_id, db, commit=False)
        db.commit()
        progress.games_imported += 1
    except Exception as exc:
        db.rollback()
        progress.warnings.append(
            f"failed to persist {game_dict.get('url')}: {exc}"
        )
        progress.games_skipped_other += 1
        logger.exception(
            "failed to import chess.com game %s", game_dict.get("url")
        )


def _is_duplicate(db: DbSession, chesscom_url: str | None) -> bool:
    if not chesscom_url:
        return False
    return (
        db.query(Game.id)
        .filter(Game.extra["chesscom_url"].as_string() == chesscom_url)
        .first()
        is not None
    )


def ingest_chesscom_user(
    username: str,
    progress: IngestProgress | None = None,
    *,
    skip_bots: bool = True,
) -> IngestProgress:
    if progress is None:
        progress = IngestProgress(username=username)
    progress.started_at = datetime.now(timezone.utc)

    headers = {"User-Agent": USER_AGENT}
    db: DbSession = SessionLocal()
    try:
        with httpx.Client(timeout=60.0, headers=headers) as client:
            try:
                archives = _fetch_archives(client, username)
            except httpx.HTTPError as exc:
                raise RuntimeError(
                    f"failed to list archives for {username}: {exc}"
                ) from exc
            progress.total_archives = len(archives)

            for archive_url in archives:
                try:
                    games_in_month = _fetch_month(client, archive_url)
                except httpx.HTTPError as exc:
                    progress.warnings.append(
                        f"failed to fetch {archive_url}: {exc}"
                    )
                    progress.processed_archives += 1
                    continue

                for game_dict in games_in_month:
                    _process_game_record(
                        db, game_dict, progress,
                        username=username, skip_bots=skip_bots,
                    )

                progress.processed_archives += 1

        # one MV refresh at the end keeps things consistent
        try:
            refresh_profile_views()
        except Exception as exc:
            progress.warnings.append(f"profile MV refresh failed: {exc}")

        progress.completed_at = datetime.now(timezone.utc)
        return progress
    except Exception as exc:
        progress.error = str(exc)
        logger.exception("chess.com ingest failed for %s", username)
        return progress
    finally:
        db.close()


def _summarize_game(game_dict: dict, username: str) -> dict | None:
    """Build a lightweight metadata row for the preview UI. None if the
    game can't be attributed to `username` (defensive — chess.com archives
    sometimes mix in third-party games)."""
    white = game_dict.get("white") or {}
    black = game_dict.get("black") or {}
    white_user = white.get("username", "")
    black_user = black.get("username", "")
    if white_user.lower() == username.lower():
        user_color = "w"
        opp_name = black_user
        opp_rating = black.get("rating")
    elif black_user.lower() == username.lower():
        user_color = "b"
        opp_name = white_user
        opp_rating = white.get("rating")
    else:
        return None

    # Result from white's POV; rewrite to user's POV.
    user_pov = (white if user_color == "w" else black).get("result")
    return {
        "url": game_dict.get("url"),
        "end_time": game_dict.get("end_time"),
        "time_control": game_dict.get("time_control"),
        "time_class": game_dict.get("time_class"),
        "rated": game_dict.get("rated"),
        "user_color": user_color,
        "opponent": opp_name,
        "opponent_rating": opp_rating,
        "result": user_pov,
        "eco": game_dict.get("eco"),
    }


def list_chesscom_month(
    username: str, year: int, month: int, *, skip_bots: bool = True
) -> list[dict]:
    """Fetch one month of chess.com archives and return metadata only.
    Read-only — no DB writes. Used by the preview/select-and-import UI."""
    url = f"{CHESSCOM_API}/player/{username}/games/{year}/{month:02d}"
    headers = {"User-Agent": USER_AGENT}
    with httpx.Client(timeout=60.0, headers=headers) as client:
        resp = client.get(url)
        if resp.status_code == 404:
            return []
        resp.raise_for_status()
        games_in_month = resp.json().get("games", [])

    out: list[dict] = []
    for game_dict in games_in_month:
        if skip_bots:
            pgn_str = game_dict.get("pgn") or ""
            pgn_game = (
                chess.pgn.read_game(io.StringIO(pgn_str)) if pgn_str else None
            )
            if pgn_game is not None and _is_bot(game_dict, pgn_game):
                continue
        summary = _summarize_game(game_dict, username)
        if summary is not None:
            out.append(summary)
    # Newest first — chess.com returns games chronologically, latest at end.
    out.sort(key=lambda g: g.get("end_time") or 0, reverse=True)
    return out


def list_chesscom_archive_months(username: str) -> list[tuple[int, int]]:
    """Return (year, month) tuples for every monthly archive chess.com has
    for this user. Sorted newest-first so the preview UI can default to the
    most recent month."""
    headers = {"User-Agent": USER_AGENT}
    with httpx.Client(timeout=60.0, headers=headers) as client:
        archives = _fetch_archives(client, username)
    months: list[tuple[int, int]] = []
    for url in archives:
        # url shape: https://api.chess.com/pub/player/<u>/games/YYYY/MM
        parts = url.rstrip("/").split("/")
        try:
            year = int(parts[-2])
            month = int(parts[-1])
            months.append((year, month))
        except (ValueError, IndexError):
            continue
    months.sort(reverse=True)
    return months


def ingest_chesscom_selected(
    username: str,
    year: int,
    month: int,
    urls: list[str],
    progress: IngestProgress | None = None,
    *,
    skip_bots: bool = True,
) -> IngestProgress:
    """Import only the games whose URLs are in `urls`, re-fetching the
    given month's archive once."""
    if progress is None:
        progress = IngestProgress(username=username)
    progress.started_at = datetime.now(timezone.utc)
    progress.total_archives = 1

    if not urls:
        progress.completed_at = datetime.now(timezone.utc)
        return progress

    wanted = set(urls)
    archive_url = f"{CHESSCOM_API}/player/{username}/games/{year}/{month:02d}"
    headers = {"User-Agent": USER_AGENT}
    db: DbSession = SessionLocal()
    try:
        with httpx.Client(timeout=60.0, headers=headers) as client:
            try:
                games_in_month = _fetch_month(client, archive_url)
            except httpx.HTTPError as exc:
                raise RuntimeError(
                    f"failed to fetch {archive_url}: {exc}"
                ) from exc

        for game_dict in games_in_month:
            if game_dict.get("url") not in wanted:
                continue
            _process_game_record(
                db, game_dict, progress,
                username=username, skip_bots=skip_bots,
            )
        progress.processed_archives = 1

        try:
            refresh_profile_views()
        except Exception as exc:
            progress.warnings.append(f"profile MV refresh failed: {exc}")

        progress.completed_at = datetime.now(timezone.utc)
        return progress
    except Exception as exc:
        progress.error = str(exc)
        logger.exception(
            "chess.com selected ingest failed for %s %s/%s",
            username, year, month,
        )
        return progress
    finally:
        db.close()
