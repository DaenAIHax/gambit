from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.orm import Session as DbSession

from gambit.db import SessionLocal
from gambit.db.models import TrainingAttempt, TrainingSession
from gambit.training import (
    PuzzleSpec,
    TrainingFilter,
    build_session,
    check_attempt,
)
from gambit.training.builder import (
    DEFAULT_CLASSIFICATIONS,
    DEFAULT_LIMIT,
    MAX_LIMIT,
    hydrate_puzzles,
)

router = APIRouter()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


# --- request / response models ---------------------------------------------


class CreateSessionRequest(BaseModel):
    eco: str | None = None
    classifications: list[str] | None = None  # default: blunder + mistake
    phase: str | None = None  # 'opening' | 'middlegame' | 'endgame'
    since: datetime | None = None
    limit: int = DEFAULT_LIMIT
    name: str | None = None


class PuzzlePayload(BaseModel):
    position_id: int
    fen: str
    side_to_move: str
    move_number: int
    game_id: str
    source_eco: str | None
    source_opening: str | None


def _to_payload(p: PuzzleSpec) -> PuzzlePayload:
    return PuzzlePayload(
        position_id=p.position_id,
        fen=p.fen,
        side_to_move=p.side_to_move,
        move_number=p.move_number,
        game_id=p.game_id,
        source_eco=p.source_eco,
        source_opening=p.source_opening,
    )


class AttemptSummary(BaseModel):
    position_id: int
    user_move_uci: str
    correct: bool
    ms: int | None


class SessionResponse(BaseModel):
    id: int
    name: str | None
    created_at: str
    completed_at: str | None
    filter: dict
    puzzles: list[PuzzlePayload]
    attempts: list[AttemptSummary]


class AttemptRequest(BaseModel):
    position_id: int
    user_move_uci: str
    ms: int | None = None


class AttemptResponse(BaseModel):
    correct: bool
    best_move_uci: str | None
    ordinal: int
    is_last: bool


# --- routes ----------------------------------------------------------------


@router.post("", response_model=SessionResponse)
def create_session(req: CreateSessionRequest, db: DbSession = Depends(get_db)):
    classifications = req.classifications or list(DEFAULT_CLASSIFICATIONS)
    if req.limit < 1 or req.limit > MAX_LIMIT:
        raise HTTPException(400, f"limit must be 1..{MAX_LIMIT}")
    f = TrainingFilter(
        eco=req.eco,
        classifications=classifications,
        phase=req.phase,
        since=req.since,
        limit=req.limit,
    )
    session, puzzles = build_session(db, f, name=req.name)
    if not puzzles:
        # leave the empty session in place so the user can see "0 matches"
        # in their history; UI will surface it as "no puzzles match".
        pass
    return SessionResponse(
        id=session.id,
        name=session.name,
        created_at=session.created_at.isoformat(),
        completed_at=None,
        filter=session.filter_json,
        puzzles=[_to_payload(p) for p in puzzles],
        attempts=[],
    )


@router.get("/{session_id}", response_model=SessionResponse)
def get_session(session_id: int, db: DbSession = Depends(get_db)):
    session = db.get(TrainingSession, session_id)
    if session is None:
        raise HTTPException(404, "session not found")
    puzzles = hydrate_puzzles(db, list(session.position_ids))
    attempts_rows = (
        db.query(TrainingAttempt)
        .filter(TrainingAttempt.session_id == session_id)
        .order_by(TrainingAttempt.id.asc())
        .all()
    )
    return SessionResponse(
        id=session.id,
        name=session.name,
        created_at=session.created_at.isoformat(),
        completed_at=session.completed_at.isoformat() if session.completed_at else None,
        filter=session.filter_json,
        puzzles=[_to_payload(p) for p in puzzles],
        attempts=[
            AttemptSummary(
                position_id=a.position_id,
                user_move_uci=a.user_move_uci,
                correct=a.correct,
                ms=a.ms,
            )
            for a in attempts_rows
        ],
    )


@router.post("/{session_id}/attempt", response_model=AttemptResponse)
def submit_attempt(
    session_id: int, req: AttemptRequest, db: DbSession = Depends(get_db)
):
    session = db.get(TrainingSession, session_id)
    if session is None:
        raise HTTPException(404, "session not found")
    if req.position_id not in session.position_ids:
        raise HTTPException(400, "position is not part of this session")

    # ordinal = 0-based index of this position in the playlist
    ordinal = list(session.position_ids).index(req.position_id)
    is_last = ordinal == len(session.position_ids) - 1

    result = check_attempt(db, req.position_id, req.user_move_uci)
    db.add(
        TrainingAttempt(
            session_id=session_id,
            position_id=req.position_id,
            ordinal=ordinal,
            user_move_uci=req.user_move_uci,
            correct=result.correct,
            ms=req.ms,
        )
    )
    if is_last:
        # mark complete the first time the user submits for the last puzzle
        db.execute(
            text(
                "UPDATE training_sessions SET completed_at = now() "
                "WHERE id = :sid AND completed_at IS NULL"
            ),
            {"sid": session_id},
        )
    db.commit()
    return AttemptResponse(
        correct=result.correct,
        best_move_uci=result.best_move_uci,
        ordinal=ordinal,
        is_last=is_last,
    )


# --- catalog: openings the user actually has mistakes in -------------------


class OpeningChoice(BaseModel):
    eco: str
    name: str | None
    n_mistakes: int


@router.get("/catalog/openings", response_model=list[OpeningChoice])
def opening_catalog(db: DbSession = Depends(get_db)):
    """Openings where the user has at least one blunder/mistake on record,
    ranked by count. Drives the filter dropdown on the /train page."""
    rows = db.execute(
        text(
            """
            SELECT g.eco_code,
                   MAX(g.opening_name) AS name,
                   COUNT(*) AS n
            FROM move_features mf
            JOIN positions p ON p.id = mf.position_id
            JOIN games g ON g.id = p.game_id
            WHERE g.eco_code IS NOT NULL
              AND p.side_to_move <> g.user_color
              AND mf.classification IN ('blunder', 'mistake')
            GROUP BY g.eco_code
            ORDER BY n DESC, g.eco_code ASC
            """
        )
    ).all()
    return [
        OpeningChoice(eco=r.eco_code, name=r.name, n_mistakes=int(r.n))
        for r in rows
    ]
