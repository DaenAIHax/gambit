"""Openings picker API.

Powers the opening browser (frontend `/openings`): the user types a
name fragment ("caro"), gets matching variations, picks one, and
the frontend spawns a new game with that variation's UCI move list
as `start_moves`.

The book itself is the `openings` table populated from the
lichess-org/chess-openings TSVs (see gambit.openings.loader). Each
row already carries the SAN `pgn` it was learned from; we convert
SAN→UCI on the fly so the new-game endpoint stays UCI-only.
"""

from __future__ import annotations

import logging

import chess
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session as DbSession

from gambit.db import SessionLocal
from gambit.db.models import Opening

logger = logging.getLogger(__name__)

router = APIRouter()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


class OpeningHit(BaseModel):
    eco: str
    name: str
    ply: int
    pgn: str            # SAN sequence as stored ("1. e4 c6 2. Nc3 d5")
    moves_uci: list[str]  # ready to feed to /api/games/new start_moves


def _pgn_san_to_uci(san_pgn: str) -> list[str] | None:
    """Replay the SAN move list on a fresh board, return UCI list.
    None if any move is invalid (shouldn't happen with loader-verified rows,
    but guard against future TSV drift)."""
    board = chess.Board()
    out: list[str] = []
    for token in san_pgn.split():
        if token and token[0].isdigit() and "." in token:
            continue  # "1." / "12..." move numbers
        try:
            mv = board.push_san(token)
        except (ValueError, chess.IllegalMoveError, chess.InvalidMoveError):
            return None
        out.append(mv.uci())
    return out


@router.get("/search", response_model=list[OpeningHit])
def search_openings(
    q: str = Query(..., min_length=1, max_length=80),
    limit: int = Query(30, ge=1, le=200),
    db: DbSession = Depends(get_db),
):
    """Case-insensitive substring match on opening name.

    Results are ordered by ply ascending so the user sees the *main* line
    of a family before its deeper sub-variations.
    """
    needle = f"%{q.strip().lower()}%"
    stmt = (
        select(Opening)
        .where(Opening.pgn.is_not(None))
        .where(Opening.name.ilike(needle))
        .order_by(Opening.ply.asc(), Opening.name.asc())
        .limit(limit)
    )
    rows = db.execute(stmt).scalars().all()

    hits: list[OpeningHit] = []
    for row in rows:
        if not row.pgn:
            continue
        uci = _pgn_san_to_uci(row.pgn)
        if uci is None:
            logger.warning("opening %s has unparseable pgn: %r", row.name, row.pgn)
            continue
        hits.append(
            OpeningHit(
                eco=row.eco,
                name=row.name,
                ply=row.ply,
                pgn=row.pgn,
                moves_uci=uci,
            )
        )
    if not hits:
        raise HTTPException(404, f"no openings matched {q!r}")
    return hits
