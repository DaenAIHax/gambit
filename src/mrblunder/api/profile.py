from typing import Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.orm import Session as DbSession

from mrblunder.analysis.pawn_structures import STRUCTURE_LABELS
from mrblunder.db import SessionLocal
from mrblunder.profile import (
    compute_performance_elo,
    estimate_user_elo,
    profile_by_opening,
    refresh_profile_views,
)


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()

router = APIRouter()


class OpeningProfile(BaseModel):
    eco_code: str | None
    opening_name: str | None
    user_color: str
    games_played: int
    wins: int
    draws: int
    losses: int
    mean_user_cp_loss: float | None
    games_with_cp_loss: int
    first_played_at: str | None
    last_played_at: str | None


@router.post("/refresh")
def refresh():
    refresh_profile_views()
    return {"status": "refreshed"}


@router.get("/by-opening", response_model=list[OpeningProfile])
def by_opening():
    return profile_by_opening()


class BandStatModel(BaseModel):
    rating_band: str
    midpoint: int
    mean_cp_loss: float
    n_games: int
    n_moves: int


class EloEstimateResponse(BaseModel):
    user_mean_cp_loss: float | None
    user_n_moves: int
    phase: str
    source: str | None
    estimated_rating: int | None
    estimated_band: str | None
    interpolation: str
    bracket_lower: BandStatModel | None
    bracket_upper: BandStatModel | None
    all_bands: list[BandStatModel]


@router.get("/elo-estimate", response_model=EloEstimateResponse)
def elo_estimate(
    phase: Literal["all", "opening", "middlegame", "endgame"] = "all",
    source: str | None = None,
    baseline_source: str | None = None,
    half_life_days: float | None = 180.0,
):
    est = estimate_user_elo(
        phase=phase,
        source=source,
        baseline_source=baseline_source,
        half_life_days=half_life_days,
    )
    return EloEstimateResponse(
        user_mean_cp_loss=est.user_mean_cp_loss,
        user_n_moves=est.user_n_moves,
        phase=est.phase,
        source=est.source,
        estimated_rating=est.estimated_rating,
        estimated_band=est.estimated_band,
        interpolation=est.interpolation,
        bracket_lower=BandStatModel(**est.bracket_lower.__dict__) if est.bracket_lower else None,
        bracket_upper=BandStatModel(**est.bracket_upper.__dict__) if est.bracket_upper else None,
        all_bands=[BandStatModel(**b.__dict__) for b in est.all_bands],
    )


class PerformanceEloPointModel(BaseModel):
    played_at: str
    game_id: str
    opponent_type: str
    opponent_strength: int
    user_color: str
    result: str
    score: float
    expected: float
    rating_before: float
    rating_after: float


class PerformanceEloResponse(BaseModel):
    initial_rating: float
    k_factor: float
    final_rating: int | None
    n_games: int
    n_wins: int
    n_draws: int
    n_losses: int
    history: list[PerformanceEloPointModel]


@router.get("/performance-elo", response_model=PerformanceEloResponse)
def performance_elo(initial_rating: float = 1100.0, k_factor: float = 32.0):
    res = compute_performance_elo(initial_rating=initial_rating, k_factor=k_factor)
    return PerformanceEloResponse(
        initial_rating=res.initial_rating,
        k_factor=res.k_factor,
        final_rating=res.final_rating,
        n_games=res.n_games,
        n_wins=res.n_wins,
        n_draws=res.n_draws,
        n_losses=res.n_losses,
        history=[
            PerformanceEloPointModel(
                played_at=p.played_at.isoformat(),
                game_id=p.game_id,
                opponent_type=p.opponent_type,
                opponent_strength=p.opponent_strength,
                user_color=p.user_color,
                result=p.result,
                score=p.score,
                expected=p.expected,
                rating_before=p.rating_before,
                rating_after=p.rating_after,
            )
            for p in res.history
        ],
    )


class PawnStructureStat(BaseModel):
    structure: str
    label: str
    games_played: int
    wins: int
    draws: int
    losses: int
    win_rate: float | None
    # Mean centipawn loss across the user's moves played WHILE this
    # structure was on the board. Tells you "how well do you play in
    # IQP middlegames?" — null if no such positions have evals yet.
    mean_user_cp_loss: float | None


# Aggregate stats per named pawn structure.
# Counts each (game, structure) pair once even if the structure
# persists across many positions — otherwise long middlegames in one
# structure would dominate the histogram.
_PAWN_STRUCTURE_SQL = """
WITH game_structures AS (
    SELECT DISTINCT p.game_id, mf.pawn_structure
    FROM positions p
    JOIN move_features mf ON mf.position_id = p.id
    JOIN games g ON g.id = p.game_id
    WHERE mf.pawn_structure IS NOT NULL
      AND g.kind = 'played'
      AND g.result IS NOT NULL
), structure_cp_loss AS (
    -- mean CP loss over the USER'S moves (side_to_move = opponent
    -- after the user's move) while a structure is on the board.
    SELECT
        p.game_id,
        mf.pawn_structure,
        AVG(CAST(mf.centipawn_loss AS NUMERIC)) AS avg_cp_loss
    FROM positions p
    JOIN move_features mf ON mf.position_id = p.id
    JOIN games g ON g.id = p.game_id
    WHERE mf.pawn_structure IS NOT NULL
      AND mf.centipawn_loss IS NOT NULL
      AND p.move_uci IS NOT NULL
      AND p.side_to_move <> g.user_color
      AND g.kind = 'played'
    GROUP BY p.game_id, mf.pawn_structure
)
SELECT
    gs.pawn_structure AS structure,
    COUNT(*) AS games_played,
    SUM(CASE
        WHEN (g.result = '1-0' AND g.user_color = 'w')
          OR (g.result = '0-1' AND g.user_color = 'b') THEN 1 ELSE 0
    END) AS wins,
    SUM(CASE WHEN g.result = '1/2' THEN 1 ELSE 0 END) AS draws,
    SUM(CASE
        WHEN (g.result = '0-1' AND g.user_color = 'w')
          OR (g.result = '1-0' AND g.user_color = 'b') THEN 1 ELSE 0
    END) AS losses,
    CAST(AVG(scl.avg_cp_loss) AS NUMERIC(10, 2)) AS mean_user_cp_loss
FROM game_structures gs
JOIN games g ON g.id = gs.game_id
LEFT JOIN structure_cp_loss scl
    ON scl.game_id = gs.game_id
    AND scl.pawn_structure = gs.pawn_structure
GROUP BY gs.pawn_structure
ORDER BY games_played DESC
"""


@router.get("/by-pawn-structure", response_model=list[PawnStructureStat])
def by_pawn_structure(db: DbSession = Depends(get_db)):
    rows = db.execute(text(_PAWN_STRUCTURE_SQL)).all()
    out: list[PawnStructureStat] = []
    for r in rows:
        n = r.games_played or 0
        decisive = (r.wins or 0) + (r.losses or 0)
        win_rate = (
            (r.wins / decisive) if decisive > 0 else None
        )
        out.append(PawnStructureStat(
            structure=r.structure,
            label=STRUCTURE_LABELS.get(r.structure, r.structure),
            games_played=n,
            wins=r.wins or 0,
            draws=r.draws or 0,
            losses=r.losses or 0,
            win_rate=win_rate,
            mean_user_cp_loss=(float(r.mean_user_cp_loss) if r.mean_user_cp_loss is not None else None),
        ))
    return out
