from typing import Literal

from fastapi import APIRouter
from pydantic import BaseModel

from mrblunder.profile import (
    compute_performance_elo,
    estimate_user_elo,
    profile_by_opening,
    refresh_profile_views,
)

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
