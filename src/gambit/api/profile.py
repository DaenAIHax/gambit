from typing import Literal

from fastapi import APIRouter
from pydantic import BaseModel

from gambit.profile import estimate_user_elo, profile_by_opening, refresh_profile_views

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
):
    est = estimate_user_elo(phase=phase, source=source, baseline_source=baseline_source)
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
