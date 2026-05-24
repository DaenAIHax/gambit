from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.orm import Session as DbSession

from mrblunder.db import SessionLocal
from mrblunder.db.models import PuzzleAttempt, PuzzleUserState
from mrblunder.puzzles import INITIAL_USER_RATING, pick_next, update_rating

router = APIRouter()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def _get_or_init_state(db: DbSession) -> PuzzleUserState:
    """Single-row state; create it lazily on first request."""
    state = db.get(PuzzleUserState, 1)
    if state is None:
        state = PuzzleUserState(
            id=1,
            current_rating=INITIAL_USER_RATING,
            n_solved=0,
            n_attempted=0,
        )
        db.add(state)
        db.commit()
        db.refresh(state)
    return state


# --- response models -------------------------------------------------------


class PuzzleResponse(BaseModel):
    id: str
    fen: str
    moves: list[str]
    rating: int
    themes: list[str] | None
    opening_tags: list[str] | None
    popularity: int | None


class StateResponse(BaseModel):
    current_rating: int
    n_solved: int
    n_attempted: int
    accuracy: float | None
    last_attempts: list["AttemptSummary"]


class AttemptSummary(BaseModel):
    puzzle_id: str
    solved: bool
    rating_before: int
    rating_after: int
    ms: int | None
    attempted_at: str


class ResultRequest(BaseModel):
    solved: bool
    ms: int | None = None


class ResultResponse(BaseModel):
    rating_before: int
    rating_after: int
    delta: int
    state: StateResponse


# --- routes ----------------------------------------------------------------


@router.get("/state", response_model=StateResponse)
def get_state(db: DbSession = Depends(get_db)):
    state = _get_or_init_state(db)
    return _state_response(db, state)


def _state_response(db: DbSession, state: PuzzleUserState) -> StateResponse:
    rows = (
        db.query(PuzzleAttempt)
        .order_by(PuzzleAttempt.id.desc())
        .limit(20)
        .all()
    )
    accuracy = (state.n_solved / state.n_attempted) if state.n_attempted else None
    return StateResponse(
        current_rating=state.current_rating,
        n_solved=state.n_solved,
        n_attempted=state.n_attempted,
        accuracy=accuracy,
        last_attempts=[
            AttemptSummary(
                puzzle_id=a.puzzle_id,
                solved=a.solved,
                rating_before=a.rating_before,
                rating_after=a.rating_after,
                ms=a.ms,
                attempted_at=a.attempted_at.isoformat(),
            )
            for a in rows
        ],
    )


@router.post("/next", response_model=PuzzleResponse)
def next_puzzle(theme: str | None = None, db: DbSession = Depends(get_db)):
    state = _get_or_init_state(db)
    hit = pick_next(db, state.current_rating, theme=theme)
    if hit is None:
        raise HTTPException(404, "no puzzle matches your rating + filters")
    return PuzzleResponse(
        id=hit.id,
        fen=hit.fen,
        moves=hit.moves,
        rating=hit.rating,
        themes=hit.themes,
        opening_tags=hit.opening_tags,
        popularity=hit.popularity,
    )


@router.post("/{puzzle_id}/result", response_model=ResultResponse)
def submit_result(
    puzzle_id: str, req: ResultRequest, db: DbSession = Depends(get_db)
):
    state = _get_or_init_state(db)
    # need the puzzle's rating for the Elo update
    row = db.execute(
        text("SELECT rating FROM puzzles WHERE id = :pid"),
        {"pid": puzzle_id},
    ).first()
    if row is None:
        raise HTTPException(404, "puzzle not found")

    before = state.current_rating
    after = update_rating(before, int(row.rating), req.solved)

    db.add(
        PuzzleAttempt(
            puzzle_id=puzzle_id,
            solved=req.solved,
            ms=req.ms,
            rating_before=before,
            rating_after=after,
        )
    )
    state.current_rating = after
    state.n_attempted += 1
    if req.solved:
        state.n_solved += 1
    db.execute(
        text("UPDATE puzzle_user_state SET updated_at = now() WHERE id = 1")
    )
    db.commit()
    db.refresh(state)

    return ResultResponse(
        rating_before=before,
        rating_after=after,
        delta=after - before,
        state=_state_response(db, state),
    )
