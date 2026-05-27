"""Stateless engine analysis endpoints.

Used by the review page's exploration mode: when the user drags a piece
on the board to explore a branch, the frontend calls /quick to get the
eval + top multipv lines + legal moves for the new position in a single
round-trip.

No game context needed — caller supplies the FEN.
"""
from __future__ import annotations

import asyncio
import json
import logging
import threading
import time as _time
from concurrent.futures import ThreadPoolExecutor

import chess
import chess.engine
from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from mrblunder.analysis.post_game import _analyse_multipv
from mrblunder.engines import (
    LEELA_TIERS,
    MAIA_RATINGS,
    komodo_available,
    leela_available,
    leela_installed_tiers,
    maia_available,
    maia_installed_ratings,
    maia_play_move,
    maia_policy_top,
)
from mrblunder.engines.pool import get_engine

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
    komodo: bool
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
        komodo=komodo_available(),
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
    # Total seconds each engine may search. Used by the streaming
    # endpoint only — /multi-engine still uses `depth` since it returns
    # one snapshot at the end. None = server picks 3.0s.
    time_limit: float | None = Field(default=None, ge=0.2, le=30.0)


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
    if engine_id == "komodo":
        return "Komodo"
    if engine_id.startswith("leela:"):
        return f"Leela ({engine_id.split(':', 1)[1]})"
    if engine_id.startswith("maia:"):
        return f"Maia {engine_id.split(':', 1)[1]}"
    return engine_id


def _engine_is_available(engine_id: str) -> bool:
    if engine_id == "stockfish":
        return True  # process required at boot
    if engine_id == "komodo":
        return komodo_available()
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
    # Maia is a 1-node policy network — depth-based search doesn't apply.
    # We surface the top-N most likely moves via `analyse(nodes=1, multipv=n)`
    # so the user sees "an 1800 human would most likely play Nf6, then e4,
    # then Bc5" instead of just the single top pick. The Lc0 score with 1
    # node is the policy prior (Q-value scaled to cp) — useful as a
    # relative confidence signal, not a hard eval.
    if engine_id.startswith("maia:"):
        if board.is_game_over(claim_draw=True):
            return MultiEngineResult(
                engine=engine_id, label=label, available=True, depth=None,
                multipv=[],
            )
        try:
            with get_engine(engine_id) as engine:
                top_moves = maia_policy_top(engine, board, n=multipv)
        except Exception as exc:  # noqa: BLE001
            logger.warning("maia analysis failed for %s: %s", engine_id, exc)
            return MultiEngineResult(
                engine=engine_id, label=label, available=True, error=str(exc),
            )
        if not top_moves:
            return MultiEngineResult(
                engine=engine_id, label=label, available=True, depth=None,
                multipv=[],
            )
        lines = [
            QuickMultipvLine(
                rank=i + 1,
                move_uci=mv.uci(),
                eval_cp=cp,
                eval_mate=None,
                pv=[mv.uci()],
            )
            for i, (mv, cp) in enumerate(top_moves)
        ]
        return MultiEngineResult(
            engine=engine_id, label=label, available=True,
            depth=None,
            eval_cp=lines[0].eval_cp,
            eval_mate=None,
            best_move_uci=lines[0].move_uci,
            multipv=lines,
        )
    try:
        with get_engine(engine_id) as engine:
            data = _analyse_multipv(engine, board, depth=depth, multipv=multipv)
    except Exception as exc:  # noqa: BLE001 — propagate as error field
        logger.warning("multi-engine analysis failed for %s: %s", engine_id, exc)
        return MultiEngineResult(
            engine=engine_id, label=label, available=True, error=str(exc),
        )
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


# ---------- Streaming multi-engine ----------------------------------------
# Same shape as /multi-engine but as SSE events: each engine emits "update"
# events as its search deepens, plus a final "done" when its time budget
# expires. Lets the UI show eval refining live instead of waiting for the
# slowest engine. Especially relevant for lc0 (Leela): depth 18 in MCTS
# can take 30s+, but the user sees usable d8 / d12 numbers within a second.
#
# Format: one `data: {...}\n\n` per event. Each event JSON has:
#   - engine: id ("stockfish", "maia:1900", "leela:big")
#   - label: human-readable label
#   - type:  "update" | "done" | "error"
#   - depth, eval_cp, eval_mate, multipv  (when type=update/done)
#   - error (when type=error)
# A final `event: end\ndata: {}\n\n` closes the stream.

STREAM_DEFAULT_TIME = 3.0
STREAM_EMIT_THROTTLE_S = 0.25


def _stream_engine_worker(engine_id: str, fen: str, multipv: int,
                          time_limit: float,
                          cancel_event: threading.Event,
                          loop: asyncio.AbstractEventLoop,
                          queue: asyncio.Queue) -> None:
    """Run one engine inside a thread, push partial results to a queue
    consumed by the async SSE generator."""
    label = _engine_label(engine_id)

    def emit(payload: dict) -> None:
        # Drop emits after cancel — the consumer is gone.
        if cancel_event.is_set():
            return
        try:
            asyncio.run_coroutine_threadsafe(queue.put(payload), loop)
        except Exception:  # noqa: BLE001 — loop may be closed
            pass

    if not _engine_is_available(engine_id):
        emit({"engine": engine_id, "label": label, "type": "error",
              "error": "engine not installed"})
        return

    try:
        board = chess.Board(fen)
    except ValueError as exc:
        emit({"engine": engine_id, "label": label, "type": "error",
              "error": str(exc)})
        return

    try:
        with get_engine(engine_id) as eng:
            # Maia is a 1-node policy network — single emit, no streaming
            # (there's no progressive deepening to stream). We surface the
            # top-N policy moves via maia_policy_top so the UI can show
            # the trained model's full preference distribution.
            if engine_id.startswith("maia:"):
                if board.is_game_over(claim_draw=True):
                    emit({"engine": engine_id, "label": label, "type": "done",
                          "multipv": []})
                    return
                top_moves = maia_policy_top(eng, board, n=multipv)
                if not top_moves:
                    emit({"engine": engine_id, "label": label, "type": "done",
                          "multipv": []})
                    return
                lines = [
                    {
                        "rank": i + 1,
                        "move_uci": mv.uci(),
                        "eval_cp": cp,
                        "eval_mate": None,
                        "pv": [mv.uci()],
                    }
                    for i, (mv, cp) in enumerate(top_moves)
                ]
                emit({
                    "engine": engine_id, "label": label, "type": "done",
                    "depth": None,
                    "eval_cp": lines[0]["eval_cp"],
                    "eval_mate": None,
                    "best_move_uci": lines[0]["move_uci"],
                    "multipv": lines,
                })
                return

            # Stockfish / Leela: iterate over partial `info` updates as
            # the engine deepens its search. Each `info` carries one
            # multipv index; we accumulate them by index and emit a
            # snapshot every STREAM_EMIT_THROTTLE_S so the wire isn't
            # flooded on a fast Stockfish.
            limit = chess.engine.Limit(time=time_limit)
            lines: dict[int, dict] = {}
            last_emit = 0.0
            last_depth = None
            with eng.analysis(board, limit, multipv=multipv) as analysis:
                for info in analysis:
                    if cancel_event.is_set():
                        break
                    mpv = info.get("multipv", 1)
                    score = info.get("score")
                    pv = info.get("pv", [])
                    if not pv:
                        continue
                    lines[mpv] = {
                        "rank": mpv,
                        "move_uci": pv[0].uci(),
                        "eval_cp": (score.pov(board.turn).score(mate_score=None)
                                    if score else None),
                        "eval_mate": score.pov(board.turn).mate() if score else None,
                        "pv": [m.uci() for m in pv[:8]],
                    }
                    last_depth = info.get("depth", last_depth)
                    now = _time.monotonic()
                    if now - last_emit >= STREAM_EMIT_THROTTLE_S:
                        sorted_lines = [lines[k] for k in sorted(lines)]
                        top = sorted_lines[0]
                        emit({
                            "engine": engine_id, "label": label,
                            "type": "update",
                            "depth": last_depth,
                            "eval_cp": top["eval_cp"],
                            "eval_mate": top["eval_mate"],
                            "best_move_uci": top["move_uci"],
                            "multipv": sorted_lines,
                        })
                        last_emit = now
            # Final snapshot.
            sorted_lines = [lines[k] for k in sorted(lines)]
            top = sorted_lines[0] if sorted_lines else None
            emit({
                "engine": engine_id, "label": label, "type": "done",
                "depth": last_depth,
                "eval_cp": top["eval_cp"] if top else None,
                "eval_mate": top["eval_mate"] if top else None,
                "best_move_uci": top["move_uci"] if top else None,
                "multipv": sorted_lines,
            })
    except Exception as exc:  # noqa: BLE001
        logger.warning("stream worker failed for %s: %s", engine_id, exc)
        emit({"engine": engine_id, "label": label, "type": "error",
              "error": str(exc)})


@router.post("/multi-engine-stream")
async def multi_engine_stream(req: MultiEngineRequest):
    """SSE stream of incremental engine evaluations.

    Same input as /multi-engine, but instead of a single JSON response
    we push one event per partial update plus a `done` per engine.
    Frontend reads via fetch() ReadableStream (EventSource doesn't
    support POST)."""
    try:
        chess.Board(req.fen)
    except ValueError as exc:
        raise HTTPException(400, f"invalid FEN: {exc}") from exc

    engines = req.engines or list(MULTI_ENGINE_DEFAULT_SET)
    seen: set[str] = set()
    ordered: list[str] = []
    for eid in engines:
        if eid not in seen:
            seen.add(eid)
            ordered.append(eid)

    time_limit = req.time_limit or STREAM_DEFAULT_TIME
    multipv = req.multipv

    async def event_stream():
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue = asyncio.Queue()
        cancel_event = threading.Event()
        threads: list[threading.Thread] = []
        for eid in ordered:
            t = threading.Thread(
                target=_stream_engine_worker,
                args=(eid, req.fen, multipv, time_limit, cancel_event,
                      loop, queue),
                daemon=True,
            )
            t.start()
            threads.append(t)

        finished = 0
        total = len(ordered)
        try:
            while finished < total:
                item = await queue.get()
                yield f"data: {json.dumps(item)}\n\n"
                if item.get("type") in ("done", "error"):
                    finished += 1
            yield "event: end\ndata: {}\n\n"
        finally:
            # Signal workers to stop iterating; they release their
            # engine lock and the next request can grab it. We don't
            # join the threads — they exit quickly once the analysis
            # context manager closes.
            cancel_event.set()

    return StreamingResponse(event_stream(), media_type="text/event-stream")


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

    with get_engine("stockfish") as engine:
        data = _analyse_multipv(engine, board, depth=req.depth, multipv=req.multipv)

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
