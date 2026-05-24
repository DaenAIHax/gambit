"""Classic Elo rating computed from results vs known-rated opponents.

Walks the user's games chronologically and applies the standard Elo
update after each one:

    E = 1 / (1 + 10 ** ((R_opp - R) / 400))
    R_new = R + K * (S - E)

`S` is the user's score (1 win / 0.5 draw / 0 loss). Games without a
result or without an opponent rating are skipped.

This complements the cp_loss-based estimator in `elo_estimate.py`: the
two answer different questions — quality of moves vs outcomes against
specific opponents.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import text

from mrblunder.db import SessionLocal


@dataclass
class PerformanceEloPoint:
    played_at: datetime
    game_id: str
    opponent_type: str
    opponent_strength: int
    user_color: str
    result: str
    score: float           # 1 / 0.5 / 0 from user POV
    expected: float        # E
    rating_before: float
    rating_after: float


@dataclass
class PerformanceEloResult:
    initial_rating: float
    k_factor: float
    final_rating: int | None
    n_games: int
    n_wins: int
    n_draws: int
    n_losses: int
    history: list[PerformanceEloPoint]


def _user_score(result: str, user_color: str) -> float | None:
    if result == "1/2":
        return 0.5
    if result == "1-0":
        return 1.0 if user_color == "w" else 0.0
    if result == "0-1":
        return 1.0 if user_color == "b" else 0.0
    return None


def compute_performance_elo(
    *,
    initial_rating: float = 1100.0,
    k_factor: float = 32.0,
) -> PerformanceEloResult:
    db = SessionLocal()
    try:
        rows = db.execute(
            text(
                """
                SELECT CAST(id AS TEXT) AS id, played_at, user_color, opponent_type,
                       opponent_strength, result
                FROM games
                WHERE result IN ('1-0', '0-1', '1/2')
                  AND opponent_strength IS NOT NULL
                ORDER BY played_at ASC, id ASC
                """
            )
        ).all()

        R = float(initial_rating)
        history: list[PerformanceEloPoint] = []
        wins = draws = losses = 0

        for row in rows:
            S = _user_score(row.result, row.user_color)
            if S is None:
                continue
            R_opp = float(row.opponent_strength)
            E = 1.0 / (1.0 + 10.0 ** ((R_opp - R) / 400.0))
            R_new = R + k_factor * (S - E)
            history.append(
                PerformanceEloPoint(
                    played_at=row.played_at,
                    game_id=row.id,
                    opponent_type=row.opponent_type,
                    opponent_strength=int(R_opp),
                    user_color=row.user_color,
                    result=row.result,
                    score=S,
                    expected=round(E, 4),
                    rating_before=round(R, 2),
                    rating_after=round(R_new, 2),
                )
            )
            R = R_new
            if S == 1.0:
                wins += 1
            elif S == 0.5:
                draws += 1
            else:
                losses += 1

        return PerformanceEloResult(
            initial_rating=initial_rating,
            k_factor=k_factor,
            final_rating=round(R) if history else None,
            n_games=len(history),
            n_wins=wins,
            n_draws=draws,
            n_losses=losses,
            history=history,
        )
    finally:
        db.close()
