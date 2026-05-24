from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session as DbSession

from mrblunder.db import SessionLocal
from mrblunder.db.models import TrainingAttempt, TrainingSession
from mrblunder.training import (
    PuzzleSpec,
    TrainingFilter,
    build_session,
    check_attempt,
)
from mrblunder.training.builder import (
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


# --- catalog: replay candidates (positions to re-play vs engine) -----------


class ReplayCatalogItem(BaseModel):
    """One past-mistake position the user can re-play against the engine.

    `uci_prefix` is the UCI sequence the user has to ship as `start_moves`
    on POST /api/games to land on the position *just before* the mistake —
    the bad move itself is intentionally excluded so the user gets a fresh
    chance at it.
    """
    game_id: str
    move_number: int
    side: str  # 'w' | 'b' — who played the bad move
    san: str
    classification: str
    centipawn_loss: int | None
    source_eco: str | None
    source_opening: str | None
    played_at: str
    opponent_type: str
    opponent_strength: int | None
    user_color: str
    uci_prefix: list[str]


CATALOG_DEFAULT_LIMIT = 30
CATALOG_MAX_LIMIT = 100


@router.get("/catalog/replays", response_model=list[ReplayCatalogItem])
def replay_catalog(
    eco: str | None = None,
    phase: str | None = None,
    classifications: list[str] | None = Query(None),
    limit: int = CATALOG_DEFAULT_LIMIT,
    db: DbSession = Depends(get_db),
):
    """Positions where the user blundered/mistook, packaged for replay.

    Each row carries the UCI prefix the frontend needs to spawn a fresh
    game seeded right up to (but not including) the mistake — same
    opponent and color as the original game.
    """
    if limit < 1 or limit > CATALOG_MAX_LIMIT:
        raise HTTPException(400, f"limit must be 1..{CATALOG_MAX_LIMIT}")
    classes = classifications or list(DEFAULT_CLASSIFICATIONS)

    # Two-query pattern instead of a Postgres `array_agg` subquery:
    # first fetch the mistake rows, then fetch each game's move prefix
    # in one batch. Keeps the SQL portable across Postgres and SQLite
    # (no `array_agg`, no `= ANY(:array)`, no `::cast`).
    sql = """
        SELECT CAST(p_after.game_id AS TEXT) AS game_id,
               p_after.id AS p_after_id,
               p_after.move_number AS move_number,
               CASE WHEN p_after.side_to_move = 'w' THEN 'b' ELSE 'w' END AS side,
               p_after.move_san AS san,
               mf.classification AS classification,
               mf.centipawn_loss AS centipawn_loss,
               g.eco_code AS source_eco,
               g.opening_name AS source_opening,
               g.played_at AS played_at,
               g.opponent_type AS opponent_type,
               g.opponent_strength AS opponent_strength,
               g.user_color AS user_color
        FROM move_features mf
        JOIN positions p_after ON p_after.id = mf.position_id
        JOIN games g ON g.id = p_after.game_id
        WHERE p_after.move_uci IS NOT NULL
          AND p_after.side_to_move <> g.user_color
          AND mf.classification IN :classes
          AND (CAST(:eco AS TEXT) IS NULL OR g.eco_code = :eco)
          AND (CAST(:phase AS TEXT) IS NULL OR mf.phase = :phase)
        ORDER BY g.played_at DESC, p_after.id ASC
        LIMIT :limit
    """
    stmt = text(sql).bindparams(bindparam("classes", expanding=True))
    rows = db.execute(
        stmt,
        {
            "classes": classes,
            "eco": eco,
            "phase": phase,
            "limit": limit,
        },
    ).all()

    if not rows:
        return []

    # One round-trip for the move prefixes. Group by game; for each row
    # we slice the in-memory list up to its `p_after_id` cutoff.
    game_ids = list({r.game_id for r in rows})
    prefix_stmt = text(
        """
        SELECT CAST(game_id AS TEXT) AS game_id, id, move_uci
        FROM positions
        WHERE CAST(game_id AS TEXT) IN :gids
          AND move_uci IS NOT NULL
        ORDER BY game_id ASC, id ASC
        """
    ).bindparams(bindparam("gids", expanding=True))
    moves_by_game: dict[str, list[tuple[int, str]]] = {}
    for m in db.execute(prefix_stmt, {"gids": game_ids}).all():
        moves_by_game.setdefault(m.game_id, []).append((int(m.id), m.move_uci))

    out: list[ReplayCatalogItem] = []
    for r in rows:
        all_moves = moves_by_game.get(r.game_id, [])
        prefix = [uci for (pid, uci) in all_moves if pid < int(r.p_after_id)]
        out.append(
            ReplayCatalogItem(
                game_id=r.game_id,
                move_number=int(r.move_number),
                side=r.side,
                san=r.san or "?",
                classification=r.classification,
                centipawn_loss=int(r.centipawn_loss) if r.centipawn_loss is not None else None,
                source_eco=r.source_eco,
                source_opening=r.source_opening,
                # SQLite raw-text returns datetime as ISO string already;
                # Postgres returns datetime objects.
                played_at=r.played_at if isinstance(r.played_at, str)
                          else r.played_at.isoformat(),
                opponent_type=r.opponent_type,
                opponent_strength=int(r.opponent_strength) if r.opponent_strength is not None else None,
                user_color=r.user_color,
                uci_prefix=prefix,
            )
        )
    return out
