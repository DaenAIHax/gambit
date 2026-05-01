from fastapi import APIRouter
from pydantic import BaseModel

from gambit.profile import profile_by_opening, refresh_profile_views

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


@router.post("/refresh")
def refresh():
    refresh_profile_views()
    return {"status": "refreshed"}


@router.get("/by-opening", response_model=list[OpeningProfile])
def by_opening():
    return profile_by_opening()
