"""Generic PGN import — single file, zip of files, or PGN with multiple
games concatenated. The Sunday-afternoon path for getting games into
Mr Blunder without going through the chess.com API (e.g. lichess study
export, ChessBase save-as PGN, coach handing over a `.mrblunder-pack.zip`).

Persists Game + Position rows. Skips inline `[%eval ...]` annotations
for V1 — analysis is rerunnable via the Stockfish batch on demand.
"""
from __future__ import annotations

import io
import logging
import uuid
import zipfile
from datetime import datetime, timezone

import chess
import chess.pgn
from sqlalchemy.orm import Session as DbSession

from mrblunder.db.models import Game, Position

logger = logging.getLogger(__name__)

PGN_IMPORT_SOURCE = "pgn-import"
MAX_GAMES_PER_REQUEST = 500  # safety net against huge dumps


class PgnImportError(Exception):
    pass


def _parse_pgn_date(headers: dict) -> datetime:
    """PGN `Date` is YYYY.MM.DD, often with `??` for unknown parts.
    Falls back to now() so the game still sorts somewhere sensible."""
    raw = headers.get("Date") or headers.get("UTCDate") or ""
    raw = raw.replace("?", "0")
    for fmt in ("%Y.%m.%d", "%Y-%m-%d"):
        try:
            dt = datetime.strptime(raw, fmt)
            return dt.replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    return datetime.now(timezone.utc)


def _normalize_result(result: str | None) -> str | None:
    if result == "1-0":
        return "1-0"
    if result == "0-1":
        return "0-1"
    if result in ("1/2-1/2", "1/2"):
        return "1/2"
    return None


def _detect_user_color(pgn_game: chess.pgn.Game, username: str | None) -> str:
    """Match the supplied username against White/Black PGN headers
    (case-insensitive). Returns 'w' or 'b'. Falls back to 'w' so we
    don't drop the game entirely."""
    if not username:
        return "w"
    white = (pgn_game.headers.get("White") or "").strip().lower()
    black = (pgn_game.headers.get("Black") or "").strip().lower()
    needle = username.strip().lower()
    if needle and needle == white:
        return "w"
    if needle and needle == black:
        return "b"
    # Loose match (handles "Daniele M." vs "Daniele Mancini"-style names)
    if needle and needle in white:
        return "w"
    if needle and needle in black:
        return "b"
    return "w"


def _opponent_strength(pgn_game: chess.pgn.Game, user_color: str) -> int | None:
    key = "BlackElo" if user_color == "w" else "WhiteElo"
    raw = (pgn_game.headers.get(key) or "").strip()
    if not raw or raw == "?":
        return None
    try:
        return int(raw)
    except ValueError:
        return None


def _persist_pgn_game(
    db: DbSession,
    pgn_game: chess.pgn.Game,
    pgn_str: str,
    *,
    username: str | None,
    source: str,
    kind: str = "played",
) -> uuid.UUID:
    """Persist a single parsed PGN into Game + Positions. No engine
    evaluations are stored — those are computed lazily by Analyze game.

    `kind` is 'played' by default; pass 'study' when importing material
    that belongs to someone else (coach pack, master games for analysis)
    so it doesn't tilt the user's Elo / accuracy aggregates.
    """
    headers = pgn_game.headers
    user_color = _detect_user_color(pgn_game, username)
    opponent_label = (
        headers.get("Black") if user_color == "w" else headers.get("White")
    ) or "imported"

    game = Game(
        played_at=_parse_pgn_date(headers),
        user_color=user_color,
        opponent_type=f"pgn:{opponent_label[:40]}",
        opponent_strength=_opponent_strength(pgn_game, user_color),
        time_control=headers.get("TimeControl") or None,
        eco_code=headers.get("ECO") or None,
        opening_name=headers.get("Opening") or None,
        result=_normalize_result(headers.get("Result")),
        termination=(headers.get("Termination") or "").lower() or None,
        pgn=pgn_str,
        source=source,
        kind=kind,
        extra={
            "white": headers.get("White"),
            "black": headers.get("Black"),
            "event": headers.get("Event"),
            "site": headers.get("Site"),
            "round": headers.get("Round"),
            "white_elo": headers.get("WhiteElo"),
            "black_elo": headers.get("BlackElo"),
        },
    )
    db.add(game)
    db.flush()

    board = pgn_game.board()
    db.add(Position(
        game_id=game.id,
        move_number=board.fullmove_number,
        side_to_move="w" if board.turn == chess.WHITE else "b",
        fen=board.fen(),
        position_key=board.epd(),
        move_san=None,
        move_uci=None,
    ))

    node: chess.pgn.GameNode = pgn_game
    while node.variations:
        next_node = node.variation(0)
        move = next_node.move
        san = board.san(move)
        board.push(move)
        db.add(Position(
            game_id=game.id,
            move_number=board.fullmove_number,
            side_to_move="w" if board.turn == chess.WHITE else "b",
            fen=board.fen(),
            position_key=board.epd(),
            move_san=san,
            move_uci=move.uci(),
        ))
        node = next_node

    return game.id


def _iter_pgn_blobs(filename: str, content: bytes):
    """Yield (logical_name, pgn_text) pairs. Accepts a .pgn file or a
    .zip containing .pgn files (recursive subdirectories included)."""
    lower = filename.lower()
    if lower.endswith(".zip"):
        with zipfile.ZipFile(io.BytesIO(content)) as zf:
            for info in zf.infolist():
                if info.is_dir():
                    continue
                if not info.filename.lower().endswith(".pgn"):
                    continue
                try:
                    yield info.filename, zf.read(info).decode("utf-8", errors="replace")
                except (zipfile.BadZipFile, UnicodeDecodeError) as exc:
                    logger.warning("zip entry %s unreadable: %s", info.filename, exc)
    else:
        yield filename, content.decode("utf-8", errors="replace")


def import_pgn_payload(
    db: DbSession,
    *,
    filename: str,
    content: bytes,
    username: str | None,
    source: str = PGN_IMPORT_SOURCE,
    kind: str = "played",
) -> dict:
    """Parse and persist every game found in `content`. Returns a
    summary suitable for the API response.

    `errors` lists ONLY games that failed to persist. Parser warnings
    on games that imported successfully (e.g. illegal-SAN tolerated by
    python-chess as a stop-point) are reported separately in `warnings`
    — the frontend shouldn't conflate the two.
    """
    imported_ids: list[str] = []
    errors: list[dict] = []
    warnings: list[dict] = []
    seen = 0

    for blob_name, pgn_text in _iter_pgn_blobs(filename, content):
        stream = io.StringIO(pgn_text)
        while True:
            try:
                pgn_game = chess.pgn.read_game(stream)
            except Exception as exc:
                errors.append({"file": blob_name, "error": f"parse failed: {exc}"})
                break
            if pgn_game is None:
                break
            seen += 1
            if seen > MAX_GAMES_PER_REQUEST:
                warnings.append({
                    "file": blob_name,
                    "warning": f"truncated at {MAX_GAMES_PER_REQUEST} games",
                })
                break
            had_parser_warnings = bool(pgn_game.errors)
            try:
                # Re-serialize a clean PGN string for storage so the DB
                # always holds the canonical form (not whatever weird
                # whitespace the input had).
                exporter = chess.pgn.StringExporter(headers=True, variations=False, comments=False)
                pgn_clean = pgn_game.accept(exporter)
                gid = _persist_pgn_game(
                    db, pgn_game, pgn_clean,
                    username=username, source=source, kind=kind,
                )
                imported_ids.append(str(gid))
                if had_parser_warnings:
                    warnings.append({
                        "file": blob_name,
                        "game_id": str(gid),
                        "warning": (
                            f"imported with parser warnings (likely truncated at an "
                            f"illegal move): {'; '.join(str(e) for e in pgn_game.errors[:2])}"
                        ),
                    })
            except Exception as exc:
                logger.exception("failed to persist imported pgn game")
                errors.append({"file": blob_name, "error": f"persist failed: {exc}"})
        if seen > MAX_GAMES_PER_REQUEST:
            break

    db.commit()
    return {
        "imported": len(imported_ids),
        "imported_ids": imported_ids,
        "errors": errors,
        "warnings": warnings,
        "seen": seen,
    }
