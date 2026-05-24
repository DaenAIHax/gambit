"""Score a single puzzle attempt against Stockfish's best move.

This slim slice uses strict equality with `evaluations.best_move_uci`.
A future iteration can widen "correct" to any move within X cp using
the multipv data when present — but in-game evals are single-line, so
we'd need to re-analyze on demand for puzzles drawn from in-app games
that were never put through the depth-25 batch.
"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import text
from sqlalchemy.orm import Session


@dataclass
class AttemptResult:
    correct: bool
    best_move_uci: str | None


def check_attempt(
    db: Session, position_id: int, user_move_uci: str
) -> AttemptResult:
    row = db.execute(
        text("SELECT best_move_uci FROM evaluations WHERE position_id = :pid"),
        {"pid": position_id},
    ).first()
    if row is None or not row.best_move_uci:
        return AttemptResult(correct=False, best_move_uci=None)
    best = row.best_move_uci
    return AttemptResult(correct=(user_move_uci == best), best_move_uci=best)
