"""Stateless engine analysis endpoints.

Used by the review page's exploration mode: when the user drags a piece
on the board to explore a branch, the frontend calls /quick to get the
eval + top multipv lines + legal moves for the new position in a single
round-trip.

No game context needed — caller supplies the FEN.
"""
from __future__ import annotations

import logging

import chess
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from mrblunder.analysis.post_game import _analyse_multipv
from mrblunder.engines import (
    LEELA_TIERS,
    MAIA_RATINGS,
    leela_available,
    leela_installed_tiers,
    maia_available,
    open_stockfish,
)

logger = logging.getLogger(__name__)

router = APIRouter()

QUICK_DEPTH_DEFAULT = 16
QUICK_MULTIPV_DEFAULT = 3
QUICK_DEPTH_MAX = 22
QUICK_MULTIPV_MAX = 5


class QuickAnalysisRequest(BaseModel):
    fen: str
    depth: int = Field(default=QUICK_DEPTH_DEFAULT, ge=1, le=QUICK_DEPTH_MAX)
    multipv: int = Field(default=QUICK_MULTIPV_DEFAULT, ge=1, le=QUICK_MULTIPV_MAX)


class QuickMultipvLine(BaseModel):
    rank: int
    move_uci: str
    eval_cp: int | None
    eval_mate: int | None
    pv: list[str]


class QuickAnalysisResponse(BaseModel):
    fen: str
    side_to_move: str  # "w" | "b"
    is_game_over: bool
    eval_cp: int | None
    eval_mate: int | None
    best_move_uci: str
    depth: int
    multipv: list[QuickMultipvLine]
    legal_moves_uci: list[str]


class EnginesStatusResponse(BaseModel):
    """Which opponent engines are actually playable in the running
    install. The New Game dialog uses this to disable radios for
    engines that aren't installed (e.g. Maia/Leela in the lean
    Stockfish-only Docker image)."""
    stockfish: bool
    maia: bool
    leela: bool
    maia_ratings: list[int]    # buckets the user can pick if maia=true
    leela_tiers: list[str]     # network tiers if leela=true


@router.get("/engines", response_model=EnginesStatusResponse)
def engines_status() -> EnginesStatusResponse:
    """Detect which engine binaries + weights are present on the host
    (or in the container). Cheap — just checks the filesystem."""
    maia_ok = maia_available()
    leela_ok = leela_available()
    return EnginesStatusResponse(
        stockfish=True,  # required; if it's missing the app wouldn't have started
        maia=maia_ok,
        leela=leela_ok,
        maia_ratings=list(MAIA_RATINGS) if maia_ok else [],
        leela_tiers=list(leela_installed_tiers()) if leela_ok else [],
    )


@router.post("/quick", response_model=QuickAnalysisResponse)
def quick_analysis(req: QuickAnalysisRequest) -> QuickAnalysisResponse:
    try:
        board = chess.Board(req.fen)
    except ValueError as exc:
        raise HTTPException(400, f"invalid FEN: {exc}") from exc

    legal_uci = [m.uci() for m in board.legal_moves]
    side = "w" if board.turn == chess.WHITE else "b"
    if board.is_game_over(claim_draw=True):
        return QuickAnalysisResponse(
            fen=req.fen,
            side_to_move=side,
            is_game_over=True,
            eval_cp=None,
            eval_mate=None,
            best_move_uci="",
            depth=req.depth,
            multipv=[],
            legal_moves_uci=legal_uci,
        )

    engine = open_stockfish(threads=2)
    try:
        data = _analyse_multipv(engine, board, depth=req.depth, multipv=req.multipv)
    finally:
        engine.quit()

    return QuickAnalysisResponse(
        fen=req.fen,
        side_to_move=side,
        is_game_over=False,
        eval_cp=data.get("eval_cp"),
        eval_mate=data.get("eval_mate"),
        best_move_uci=data.get("best_move_uci", ""),
        depth=data.get("depth", req.depth),
        multipv=[QuickMultipvLine(**line) for line in data.get("multipv", [])],
        legal_moves_uci=legal_uci,
    )
