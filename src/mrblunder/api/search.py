"""Cross-game position search.

Given a position (as FEN) and a set of optional filters, return every
position in the user's database that matches. Matching is canonical:
we compare on EPD (board + side + castling + en-passant), so the same
position reached in different move numbers in different games all match.

V1 is exact-match only. Partial / material / pattern search is deferred
to a later iteration — see task #1 in the project tasklist.
"""

from __future__ import annotations

from datetime import datetime
from typing import Literal

import chess
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import and_, func, select
from sqlalchemy.orm import Session as DbSession

from mrblunder.db import SessionLocal
from mrblunder.db.models import Game, Position

router = APIRouter()


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


class PositionSearchFilters(BaseModel):
    kind: Literal["played", "study"] | None = None
    user_color: Literal["w", "b"] | None = None
    date_from: datetime | None = None
    date_to: datetime | None = None
    # ECO prefix match — "B" matches B00–B99, "B22" matches B22 only.
    eco_prefix: str | None = Field(default=None, max_length=3)
    result: Literal["1-0", "0-1", "1/2"] | None = None


class PositionSearchRequest(BaseModel):
    fen: str
    filters: PositionSearchFilters = Field(default_factory=PositionSearchFilters)
    limit: int = Field(default=100, ge=1, le=500)


class SearchHitPosition(BaseModel):
    id: int
    move_number: int
    side_to_move: str
    move_san: str | None


class SearchHit(BaseModel):
    game_id: str
    played_at: datetime
    user_color: str
    opponent_type: str
    opponent_strength: int | None
    result: str | None
    eco_code: str | None
    opening_name: str | None
    kind: str
    position: SearchHitPosition


class PositionSearchResponse(BaseModel):
    query_key: str
    total: int
    truncated: bool
    results: list[SearchHit]


@router.post("/positions", response_model=PositionSearchResponse)
def search_positions(
    req: PositionSearchRequest,
    db: DbSession = Depends(get_db),
):
    try:
        board = chess.Board(req.fen)
    except ValueError as exc:
        raise HTTPException(400, f"invalid fen: {exc}") from exc

    query_key = board.epd()

    conditions = [Position.position_key == query_key]

    f = req.filters
    if f.kind is not None:
        conditions.append(Game.kind == f.kind)
    if f.user_color is not None:
        conditions.append(Game.user_color == f.user_color)
    if f.date_from is not None:
        conditions.append(Game.played_at >= f.date_from)
    if f.date_to is not None:
        conditions.append(Game.played_at <= f.date_to)
    if f.eco_prefix is not None:
        conditions.append(Game.eco_code.like(f.eco_prefix + "%"))
    if f.result is not None:
        conditions.append(Game.result == f.result)

    where = and_(*conditions)

    total = db.execute(
        select(func.count())
        .select_from(Position)
        .join(Game, Game.id == Position.game_id)
        .where(where)
    ).scalar_one()

    rows = db.execute(
        select(Position, Game)
        .join(Game, Game.id == Position.game_id)
        .where(where)
        .order_by(Game.played_at.desc(), Position.move_number.asc())
        .limit(req.limit)
    ).all()

    results = [
        SearchHit(
            game_id=str(g.id),
            played_at=g.played_at,
            user_color=g.user_color,
            opponent_type=g.opponent_type,
            opponent_strength=g.opponent_strength,
            result=g.result,
            eco_code=g.eco_code,
            opening_name=g.opening_name,
            kind=g.kind,
            position=SearchHitPosition(
                id=p.id,
                move_number=p.move_number,
                side_to_move=p.side_to_move,
                move_san=p.move_san,
            ),
        )
        for p, g in rows
    ]

    return PositionSearchResponse(
        query_key=query_key,
        total=total,
        truncated=total > len(results),
        results=results,
    )
