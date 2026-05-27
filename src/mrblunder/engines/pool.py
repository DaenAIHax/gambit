"""Long-lived UCI engine pool for analysis endpoints.

Stockless analysis endpoints (`/api/analysis/multi-engine`, `/api/explore/
analyze`, `/api/coach/...`) used to open + quit a Stockfish/Maia/Leela
subprocess on every request. That's fine for one call at a time but
melts the host under concurrency: lc0 weights take 1-3s to load and
~1.4GB RAM each; a navigation burst of 5-10 requests piles up 10+
processes and the OS starts swap-thrashing.

This module keeps one subprocess per engine identity alive for the
lifetime of the FastAPI process and serializes access to each with a
threading.Lock — python-chess's SimpleEngine isn't thread-safe, so
"share the process" means "share, but only one analyse() call at a
time per process". Callers use it as a context manager:

    from mrblunder.engines.pool import get_engine

    with get_engine("stockfish") as engine:
        info = engine.analyse(board, chess.engine.Limit(depth=18))

Callers MUST NOT call `engine.quit()` — the pool owns lifecycle.

Engine identities follow the same scheme as the /multi-engine API:
"stockfish", "leela:<tier>", "maia:<rating>". The opponent-side engines
in `games.py` stay outside the pool: they carry per-game UCI options
(UCI_Elo) and live for the duration of one game session.
"""
from __future__ import annotations

import logging
import threading
from contextlib import contextmanager
from typing import Iterator

import chess.engine

from .komodo import open_komodo
from .leela import open_leela
from .maia import open_maia
from .stockfish import open_stockfish

logger = logging.getLogger(__name__)


class _PooledEngine:
    """A spawned subprocess plus the lock that serializes calls into it.

    SimpleEngine wraps a single UCI stdin/stdout pair; interleaved
    analyse() calls would corrupt the protocol. The lock makes the pool
    safe under FastAPI's threadpool dispatch."""

    __slots__ = ("engine", "lock")

    def __init__(self, engine: chess.engine.SimpleEngine):
        self.engine = engine
        self.lock = threading.Lock()


# Guards the dict, NOT the engines. Engines are guarded by their own
# per-instance lock.
_pool_lock = threading.Lock()
_engines: dict[str, _PooledEngine] = {}


def _open_for_id(engine_id: str) -> chess.engine.SimpleEngine:
    if engine_id == "stockfish":
        # 2 threads keeps analysis snappy without monopolizing a typical
        # 4-8 core dev machine when several engines run in parallel.
        return open_stockfish(threads=2)
    if engine_id == "komodo":
        # Komodo (vanilla) is UCI-standard so it slots in the same way
        # as Stockfish — the resolver picks the user's activated binary.
        return open_komodo(threads=2)
    if engine_id.startswith("leela:"):
        tier = engine_id.split(":", 1)[1]
        return open_leela(tier=tier, threads=2)
    if engine_id.startswith("maia:"):
        rating = int(engine_id.split(":", 1)[1])
        return open_maia(rating)
    raise ValueError(f"unknown engine id: {engine_id!r}")


def _get_or_create(engine_id: str) -> _PooledEngine:
    # Fast path: already pooled.
    with _pool_lock:
        existing = _engines.get(engine_id)
        if existing is not None:
            return existing
    # Slow path: open OUTSIDE the global lock so a slow lc0 boot for one
    # engine doesn't block lookups for the others.
    logger.info("engine pool: spawning %s", engine_id)
    engine = _open_for_id(engine_id)
    pooled = _PooledEngine(engine)
    with _pool_lock:
        # Another thread may have created the same id concurrently; if
        # so, ours loses the race — close it cleanly and use theirs.
        winner = _engines.get(engine_id)
        if winner is not None:
            try:
                engine.quit()
            except Exception:  # noqa: BLE001
                pass
            return winner
        _engines[engine_id] = pooled
        return pooled


@contextmanager
def get_engine(engine_id: str) -> Iterator[chess.engine.SimpleEngine]:
    """Yield a pooled engine for `engine_id`, serialized per-id.

    The first call for a given id spawns the subprocess (slow: 100ms
    for Stockfish, up to 3s for leela:big cold). Subsequent calls
    reuse it. Concurrent callers for the same id are queued; callers
    for different ids run in parallel.
    """
    pooled = _get_or_create(engine_id)
    with pooled.lock:
        yield pooled.engine


def shutdown_all() -> None:
    """Close every pooled engine. Idempotent; called from FastAPI
    lifespan teardown."""
    with _pool_lock:
        items = list(_engines.items())
        _engines.clear()
    for engine_id, pooled in items:
        try:
            pooled.engine.quit()
        except Exception:  # noqa: BLE001
            logger.warning("engine pool: failed to quit %s", engine_id,
                           exc_info=True)
