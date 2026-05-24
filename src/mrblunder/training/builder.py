"""Build a training session from the user's own past mistakes.

A puzzle is a position where it was the user's move, the user played a
mistake/blunder, and Stockfish has a recommended best move. The puzzle
itself is the position BEFORE the bad move (so the user can re-attempt).

Source-A only (per DESIGN §3.3); source-B (master games) needs Phase 6.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import datetime
from typing import Sequence

from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session

from mrblunder.db.models import TrainingSession

logger = logging.getLogger(__name__)

DEFAULT_CLASSIFICATIONS = ("blunder", "mistake")
DEFAULT_LIMIT = 10
MAX_LIMIT = 50


@dataclass
class TrainingFilter:
    eco: str | None = None
    classifications: Sequence[str] = field(default_factory=lambda: DEFAULT_CLASSIFICATIONS)
    since: datetime | None = None
    phase: str | None = None  # 'opening' | 'middlegame' | 'endgame'
    limit: int = DEFAULT_LIMIT


@dataclass
class PuzzleSpec:
    """Hydrated puzzle metadata, returned to the frontend at session start.

    `position_id` is the position the user FACES (i.e., before the bad move
    they previously made). `solution_uci` is the engine's best move from
    that position — kept on the server, not exposed to the client.
    """

    position_id: int
    fen: str
    side_to_move: str
    move_number: int
    game_id: str
    source_eco: str | None
    source_opening: str | None


def _select_puzzle_positions(db: Session, f: TrainingFilter) -> list[int]:
    """Return up to f.limit position_ids (positions the user FACED, not the
    bad-move positions themselves) that match the filter."""
    sql = """
        WITH bad_moves AS (
            SELECT mf.position_id AS bad_pos_id, p_after.game_id, p_after.move_number
            FROM move_features mf
            JOIN positions p_after ON p_after.id = mf.position_id
            JOIN games g ON g.id = p_after.game_id
            WHERE p_after.move_uci IS NOT NULL
              AND p_after.side_to_move <> g.user_color  -- user just moved
              AND mf.classification IN :classes
              AND (CAST(:eco AS TEXT) IS NULL OR g.eco_code = :eco)
              AND (CAST(:phase AS TEXT) IS NULL OR mf.phase = :phase)
              AND (:since IS NULL OR g.played_at >= :since)
        ),
        with_before AS (
            SELECT b.bad_pos_id,
                   (SELECT p.id
                    FROM positions p
                    WHERE p.game_id = b.game_id
                      AND p.id < b.bad_pos_id
                    ORDER BY p.id DESC LIMIT 1) AS before_pos_id
            FROM bad_moves b
        )
        SELECT before_pos_id
        FROM with_before
        WHERE before_pos_id IS NOT NULL
        ORDER BY random()
        LIMIT :limit
    """
    rows = db.execute(
        text(sql).bindparams(bindparam("classes", expanding=True)),
        {
            "classes": list(f.classifications),
            "eco": f.eco,
            "phase": f.phase,
            "since": f.since,
            "limit": min(f.limit, MAX_LIMIT),
        },
    ).all()
    return [int(r[0]) for r in rows]


def hydrate_puzzles(db: Session, position_ids: list[int]) -> list[PuzzleSpec]:
    """Fetch FEN/metadata for the playlist, in the playlist's order."""
    if not position_ids:
        return []
    rows = db.execute(
        text(
            """
            SELECT p.id, p.fen, p.side_to_move, p.move_number,
                   CAST(g.id AS TEXT) AS game_id, g.eco_code, g.opening_name
            FROM positions p
            JOIN games g ON g.id = p.game_id
            WHERE p.id IN :ids
            """
        ).bindparams(bindparam("ids", expanding=True)),
        {"ids": position_ids},
    ).all()
    by_id = {int(r.id): r for r in rows}
    out: list[PuzzleSpec] = []
    for pid in position_ids:
        r = by_id.get(pid)
        if r is None:
            continue
        out.append(
            PuzzleSpec(
                position_id=int(r.id),
                fen=r.fen,
                side_to_move=r.side_to_move,
                move_number=int(r.move_number),
                game_id=r.game_id,
                source_eco=r.eco_code,
                source_opening=r.opening_name,
            )
        )
    return out


def _default_name(f: TrainingFilter) -> str:
    bits: list[str] = []
    if f.eco:
        bits.append(f.eco)
    if f.phase:
        bits.append(f.phase)
    label = " · ".join(bits) if bits else "all openings"
    return f"Drill: {label}"


def build_session(
    db: Session,
    f: TrainingFilter,
    *,
    name: str | None = None,
) -> tuple[TrainingSession, list[PuzzleSpec]]:
    """Pick positions matching the filter, persist the session, return
    (session, hydrated puzzle list). Returns an empty puzzle list if
    nothing matches; caller decides how to surface that to the user."""
    position_ids = _select_puzzle_positions(db, f)
    sess = TrainingSession(
        name=name or _default_name(f),
        filter_json={
            "eco": f.eco,
            "classifications": list(f.classifications),
            "phase": f.phase,
            "since": f.since.isoformat() if f.since else None,
            "limit": f.limit,
        },
        position_ids=position_ids,
    )
    db.add(sess)
    db.commit()
    db.refresh(sess)
    return sess, hydrate_puzzles(db, position_ids)
