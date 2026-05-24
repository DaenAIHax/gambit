"""Parallel post-game analysis across many games.

Uses ProcessPoolExecutor with `spawn` start method (NOT fork) so each
worker re-imports the package cleanly: avoids sharing forked Postgres
connections / Stockfish process state with the parent.
"""

from __future__ import annotations

import logging
import multiprocessing as mp
import uuid
from concurrent.futures import ProcessPoolExecutor, as_completed
from dataclasses import dataclass, field
from datetime import datetime, timezone

from sqlalchemy import bindparam, text

from mrblunder.db import SessionLocal

from .post_game import analyze_game

logger = logging.getLogger(__name__)


@dataclass
class BatchProgress:
    total_games: int = 0
    completed_games: int = 0
    failed_games: int = 0
    started_at: datetime | None = None
    completed_at: datetime | None = None
    error: str | None = None
    failures: list[dict] = field(default_factory=list)
    params: dict = field(default_factory=dict)

    @property
    def status(self) -> str:
        if self.error:
            return "failed"
        if self.completed_at:
            return "completed"
        if self.started_at:
            return "running"
        return "pending"


def list_games_to_analyze(
    *,
    only_missing: bool = True,
    source: str | None = None,
    limit: int | None = None,
    game_ids: list[uuid.UUID] | None = None,
) -> list[uuid.UUID]:
    """Return game ids that need (or all that match the source filter).

    When `game_ids` is provided, the result is restricted to that explicit
    list (preserving its order, intersected with other filters). Used by
    the "analyze selected games" UI flow.
    """
    db = SessionLocal()
    try:
        if only_missing:
            sql = """
                SELECT g.id
                FROM games g
                WHERE EXISTS (
                    SELECT 1
                    FROM positions p
                    LEFT JOIN move_features mf ON mf.position_id = p.id
                    WHERE p.game_id = g.id
                      AND p.move_uci IS NOT NULL
                      AND mf.position_id IS NULL
                )
            """
        else:
            sql = "SELECT g.id FROM games g WHERE TRUE"
        params: dict = {}
        if source is not None:
            sql += " AND g.source = :source"
            params["source"] = source
        if game_ids:
            sql += " AND g.id IN :ids"
            params["ids"] = game_ids
        sql += " ORDER BY g.played_at DESC"
        if limit is not None:
            sql += f" LIMIT {int(limit)}"
        stmt = text(sql)
        if game_ids:
            stmt = stmt.bindparams(bindparam("ids", expanding=True))
        rows = db.execute(stmt, params).all()
        return [row[0] for row in rows]
    finally:
        db.close()


def _worker(args: tuple[str, int, int, int, int]) -> tuple[str, str | None, int]:
    """Top-level so it can be pickled by the spawn-based pool.
    Returns (game_id, error_message_or_None, n_positions_analyzed).
    """
    game_id_str, depth, multipv, threads, hash_mb = args
    game_id = uuid.UUID(game_id_str)
    try:
        # workers=1 inside each game: batch already parallelizes across
        # games via ProcessPoolExecutor, so a second layer of thread-level
        # parallelism would oversubscribe the CPU.
        result = analyze_game(
            game_id,
            depth=depth,
            multipv=multipv,
            threads=threads,
            hash_mb=hash_mb,
            workers=1,
        )
        return game_id_str, result.error, result.analyzed_positions
    except Exception as exc:
        return game_id_str, f"{type(exc).__name__}: {exc}", 0


def run_batch_analysis(
    progress: BatchProgress,
    *,
    workers: int = 12,
    depth: int = 25,
    multipv: int = 3,
    threads_per_worker: int = 1,
    hash_mb_per_worker: int = 192,
    only_missing: bool = True,
    source: str | None = None,
    limit: int | None = None,
    game_ids: list[uuid.UUID] | None = None,
) -> BatchProgress:
    progress.started_at = datetime.now(timezone.utc)
    progress.params = {
        "workers": workers,
        "depth": depth,
        "multipv": multipv,
        "threads_per_worker": threads_per_worker,
        "hash_mb_per_worker": hash_mb_per_worker,
        "only_missing": only_missing,
        "source": source,
        "limit": limit,
        "n_selected": len(game_ids) if game_ids else 0,
    }

    try:
        game_ids = list_games_to_analyze(
            only_missing=only_missing,
            source=source,
            limit=limit,
            game_ids=game_ids,
        )
        progress.total_games = len(game_ids)
        if not game_ids:
            progress.completed_at = datetime.now(timezone.utc)
            return progress

        args_list = [
            (
                str(gid),
                depth,
                multipv,
                threads_per_worker,
                hash_mb_per_worker,
            )
            for gid in game_ids
        ]

        ctx = mp.get_context("spawn")
        with ProcessPoolExecutor(max_workers=workers, mp_context=ctx) as ex:
            futures = [ex.submit(_worker, a) for a in args_list]
            for fut in as_completed(futures):
                gid_str, error, n_pos = fut.result()
                if error is None:
                    progress.completed_games += 1
                else:
                    progress.failed_games += 1
                    progress.failures.append(
                        {"game_id": gid_str, "error": error, "n_positions": n_pos}
                    )

        # Refresh profile MV once at the end (cheap)
        try:
            from mrblunder.profile import refresh_profile_views

            refresh_profile_views()
        except Exception as exc:
            logger.warning("MV refresh after batch failed: %s", exc)

        progress.completed_at = datetime.now(timezone.utc)
        return progress
    except Exception as exc:
        progress.error = f"{type(exc).__name__}: {exc}"
        logger.exception("batch analysis crashed")
        return progress
