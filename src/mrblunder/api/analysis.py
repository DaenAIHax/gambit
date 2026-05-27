"""Stateless engine analysis endpoints.

Used by the review page's exploration mode: when the user drags a piece
on the board to explore a branch, the frontend calls /quick to get the
eval + top multipv lines + legal moves for the new position in a single
round-trip.

No game context needed — caller supplies the FEN.
"""
from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor

import chess
import chess.engine
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from mrblunder.analysis.post_game import _analyse_multipv
from mrblunder.engines import (
    LEELA_TIERS,
    MAIA_RATINGS,
    leela_available,
    leela_installed_tiers,
    maia_available,
    maia_installed_ratings,
    maia_play_move,
    open_leela,
    open_maia,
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
        # Filter to ratings/tiers whose weights actually exist — callers
        # use this list to populate the analysis stack; offering a rating
        # we can't run would just produce a "engine not installed" card.
        maia_ratings=list(maia_installed_ratings()) if maia_ok else [],
        leela_tiers=list(leela_installed_tiers()) if leela_ok else [],
    )


# ---------- Multi-engine comparison (task #4) ----------
# Run several UCI engines on the same position concurrently and return
# their evaluations side-by-side. Mostly useful when the two engines
# disagree — a signal that the position is genuinely ambiguous.
# Each engine runs in its own subprocess; we fan out with threads
# because python-chess engine I/O is blocking on the UCI pipe.

MULTI_ENGINE_DEPTH_DEFAULT = 18
MULTI_ENGINE_DEPTH_MAX = 24
MULTI_ENGINE_MULTIPV_DEFAULT = 3
MULTI_ENGINE_MULTIPV_MAX = 5
# Supported engine identifiers: "stockfish", "leela:<tier>", "maia:<rating>".
# Maia is a 1-node policy network, so its result carries the predicted move
# but no centipawn eval and no real multi-line PV — the multi-engine path
# special-cases it.
MULTI_ENGINE_DEFAULT_SET = ("stockfish", "leela:medium")


class MultiEngineRequest(BaseModel):
    fen: str
    depth: int = Field(default=MULTI_ENGINE_DEPTH_DEFAULT, ge=8, le=MULTI_ENGINE_DEPTH_MAX)
    multipv: int = Field(default=MULTI_ENGINE_MULTIPV_DEFAULT, ge=1, le=MULTI_ENGINE_MULTIPV_MAX)
    # Engine IDs: "stockfish" or "leela:<tier>" (tier ∈ small|medium|big).
    # Empty list means "pick the default set" so the UI doesn't have to
    # know which engines are installed.
    engines: list[str] = Field(default_factory=list)


class MultiEngineResult(BaseModel):
    engine: str
    label: str
    available: bool
    error: str | None = None
    depth: int | None = None
    eval_cp: int | None = None
    eval_mate: int | None = None
    best_move_uci: str | None = None
    multipv: list[QuickMultipvLine] = Field(default_factory=list)


class MultiEngineResponse(BaseModel):
    fen: str
    side_to_move: str
    is_game_over: bool
    results: list[MultiEngineResult]


def _engine_label(engine_id: str) -> str:
    if engine_id == "stockfish":
        return "Stockfish"
    if engine_id.startswith("leela:"):
        return f"Leela ({engine_id.split(':', 1)[1]})"
    if engine_id.startswith("maia:"):
        return f"Maia {engine_id.split(':', 1)[1]}"
    return engine_id


def _open_engine(engine_id: str) -> chess.engine.SimpleEngine:
    if engine_id == "stockfish":
        # 2 threads per engine — running >1 engine in parallel splits the host CPU,
        # so this stays safe on a typical 4-8 core dev machine.
        return open_stockfish(threads=2)
    if engine_id.startswith("leela:"):
        tier = engine_id.split(":", 1)[1]
        return open_leela(tier=tier, threads=2)
    if engine_id.startswith("maia:"):
        rating = int(engine_id.split(":", 1)[1])
        return open_maia(rating)
    raise ValueError(f"unknown engine id: {engine_id}")


def _engine_is_available(engine_id: str) -> bool:
    if engine_id == "stockfish":
        return True  # process required at boot
    if engine_id.startswith("leela:"):
        if not leela_available():
            return False
        tier = engine_id.split(":", 1)[1]
        return tier in leela_installed_tiers()
    if engine_id.startswith("maia:"):
        if not maia_available():
            return False
        try:
            rating = int(engine_id.split(":", 1)[1])
        except ValueError:
            return False
        return rating in maia_installed_ratings()
    return False


def _run_one(engine_id: str, fen: str, depth: int, multipv: int) -> MultiEngineResult:
    label = _engine_label(engine_id)
    if not _engine_is_available(engine_id):
        return MultiEngineResult(
            engine=engine_id, label=label, available=False,
            error="engine not installed",
        )
    try:
        board = chess.Board(fen)
    except ValueError as exc:
        return MultiEngineResult(
            engine=engine_id, label=label, available=True, error=str(exc),
        )
    # Maia is a 1-node policy network — `engine.analyse` at any meaningful
    # depth doesn't apply and `multipv` isn't surfaced. Special-case it:
    # ask Maia for its single predicted move and ship it as a one-line
    # "multipv" with no eval, so the frontend can render it uniformly.
    if engine_id.startswith("maia:"):
        if board.is_game_over(claim_draw=True):
            return MultiEngineResult(
                engine=engine_id, label=label, available=True, depth=None,
                multipv=[],
            )
        engine = _open_engine(engine_id)
        try:
            move = maia_play_move(engine, board)
        except Exception as exc:  # noqa: BLE001
            logger.warning("maia analysis failed for %s: %s", engine_id, exc)
            return MultiEngineResult(
                engine=engine_id, label=label, available=True, error=str(exc),
            )
        finally:
            engine.quit()
        uci = move.uci()
        return MultiEngineResult(
            engine=engine_id, label=label, available=True,
            depth=None, eval_cp=None, eval_mate=None,
            best_move_uci=uci,
            multipv=[QuickMultipvLine(rank=1, move_uci=uci, eval_cp=None, eval_mate=None, pv=[uci])],
        )
    engine = _open_engine(engine_id)
    try:
        data = _analyse_multipv(engine, board, depth=depth, multipv=multipv)
    except Exception as exc:  # noqa: BLE001 — propagate as error field
        logger.warning("multi-engine analysis failed for %s: %s", engine_id, exc)
        return MultiEngineResult(
            engine=engine_id, label=label, available=True, error=str(exc),
        )
    finally:
        engine.quit()
    return MultiEngineResult(
        engine=engine_id,
        label=label,
        available=True,
        depth=data.get("depth"),
        eval_cp=data.get("eval_cp"),
        eval_mate=data.get("eval_mate"),
        best_move_uci=data.get("best_move_uci"),
        multipv=[QuickMultipvLine(**line) for line in data.get("multipv", [])],
    )


@router.post("/multi-engine", response_model=MultiEngineResponse)
def multi_engine(req: MultiEngineRequest) -> MultiEngineResponse:
    try:
        board = chess.Board(req.fen)
    except ValueError as exc:
        raise HTTPException(400, f"invalid FEN: {exc}") from exc

    side = "w" if board.turn == chess.WHITE else "b"
    if board.is_game_over(claim_draw=True):
        return MultiEngineResponse(
            fen=req.fen, side_to_move=side, is_game_over=True, results=[],
        )

    engines = req.engines or list(MULTI_ENGINE_DEFAULT_SET)
    # Deduplicate but keep order — users can pass ["stockfish", "stockfish"]
    # by mistake; better to silently collapse than fail.
    seen: set[str] = set()
    ordered: list[str] = []
    for eid in engines:
        if eid not in seen:
            seen.add(eid)
            ordered.append(eid)

    with ThreadPoolExecutor(max_workers=max(1, len(ordered))) as pool:
        futures = [
            pool.submit(_run_one, eid, req.fen, req.depth, req.multipv)
            for eid in ordered
        ]
        results = [f.result() for f in futures]

    return MultiEngineResponse(
        fen=req.fen, side_to_move=side, is_game_over=False, results=results,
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
