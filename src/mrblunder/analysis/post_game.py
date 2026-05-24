from __future__ import annotations

import logging
import os
import queue
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone

import chess
import chess.engine
from sqlalchemy.orm import Session as DbSession

from mrblunder.db import SessionLocal
from mrblunder.db.models import Evaluation, Game, MoveFeature, Position
from mrblunder.engines.stockfish import open_stockfish

from .classification import classify_cp_loss
from .motifs import detect_motifs
from .pawn_structures import classify_structure
from .phase import classify_phase

logger = logging.getLogger(__name__)


def _default_workers() -> int:
    """Default fan-out for parallel post-game analysis.

    Stockfish positions are embarrassingly parallel and don't benefit
    from hash sharing between unrelated positions, so we scale with the
    available CPU count. Cap at 16 to bound memory (each worker keeps
    ~32-64 MB of hash) and to stop chasing diminishing returns past what
    a typical desktop has.

    Override via env MRBLUNDER_ANALYSIS_WORKERS for headless / constrained
    boxes where 16 Stockfish processes would oversubscribe.
    """
    override = os.environ.get("MRBLUNDER_ANALYSIS_WORKERS")
    if override and override.isdigit():
        return max(1, int(override))
    n = os.cpu_count() or 4
    return max(1, min(n, 16))


# Analysis presets. "balanced" is the default. The Stockfish workload is
# split across N processes (`workers`, autoscaled to cpu_count), with one
# thread each — embarrassingly parallel positions don't share hash table
# anyway, so N×1-thread beats 1×N-thread in wall-clock time.
ANALYSIS_PRESETS: dict[str, dict[str, int]] = {
    "quick":    {"depth": 15, "multipv": 2, "threads": 4, "hash_mb": 256, "workers": _default_workers()},
    "balanced": {"depth": 18, "multipv": 3, "threads": 4, "hash_mb": 256, "workers": _default_workers()},
    "deep":     {"depth": 25, "multipv": 3, "threads": 4, "hash_mb": 512, "workers": _default_workers()},
}
DEFAULT_PRESET = "balanced"

POST_GAME_DEPTH = ANALYSIS_PRESETS[DEFAULT_PRESET]["depth"]
POST_GAME_MULTIPV = ANALYSIS_PRESETS[DEFAULT_PRESET]["multipv"]
POST_GAME_THREADS = ANALYSIS_PRESETS[DEFAULT_PRESET]["threads"]
POST_GAME_HASH_MB = ANALYSIS_PRESETS[DEFAULT_PRESET]["hash_mb"]
POST_GAME_WORKERS = ANALYSIS_PRESETS[DEFAULT_PRESET]["workers"]
PV_CAP = 8  # store at most N plies of each PV line


@dataclass
class AnalysisProgress:
    game_id: uuid.UUID
    total_positions: int = 0
    analyzed_positions: int = 0
    started_at: datetime | None = None
    completed_at: datetime | None = None
    error: str | None = None

    @property
    def status(self) -> str:
        if self.error:
            return "failed"
        if self.completed_at:
            return "completed"
        if self.started_at:
            return "running"
        return "pending"


def _analyse_multipv(
    engine: chess.engine.SimpleEngine,
    board: chess.Board,
    depth: int = POST_GAME_DEPTH,
    multipv: int = POST_GAME_MULTIPV,
) -> dict:
    if board.is_game_over(claim_draw=True):
        return {
            "depth": depth,
            "eval_cp": None,
            "eval_mate": None,
            "best_move_uci": "",
            "multipv": [],
        }

    legal = board.legal_moves.count()
    effective = min(multipv, max(legal, 1))
    info_list = engine.analyse(board, chess.engine.Limit(depth=depth), multipv=effective)

    multipv_data: list[dict] = []
    best_cp: int | None = None
    best_mate: int | None = None
    best_move = ""

    for idx, info in enumerate(info_list):
        score = info["score"].pov(board.turn)
        pv = info.get("pv", [])
        entry = {
            "rank": idx + 1,
            "move_uci": pv[0].uci() if pv else "",
            "eval_cp": score.score(mate_score=None),
            "eval_mate": score.mate(),
            "pv": [m.uci() for m in pv[:PV_CAP]],
        }
        multipv_data.append(entry)
        if idx == 0:
            best_cp = entry["eval_cp"]
            best_mate = entry["eval_mate"]
            best_move = entry["move_uci"]

    return {
        "depth": info_list[0].get("depth", depth) if info_list else depth,
        "eval_cp": best_cp,
        "eval_mate": best_mate,
        "best_move_uci": best_move,
        "multipv": multipv_data,
    }


def _cp_loss(
    prev_cp: int | None,
    prev_mate: int | None,
    next_cp: int | None,
    next_mate: int | None,
) -> int | None:
    """CP loss for the move played from a position with eval (prev_*) leading
    to a position with eval (next_*). Both evals are stored from each position's
    side-to-move POV; the side flips between them, so:

        loss = prev_cp - (-next_cp) = prev_cp + next_cp

    Mate evals are skipped for now (None) — they need a different scale.
    """
    if prev_mate is not None or next_mate is not None:
        return None
    if prev_cp is None or next_cp is None:
        return None
    return max(prev_cp + next_cp, 0)


def _upsert_evaluation(db: DbSession, position_id: int, data: dict) -> None:
    ev = db.get(Evaluation, position_id)
    if ev is None:
        ev = Evaluation(
            position_id=position_id,
            depth=data["depth"],
            eval_cp=data["eval_cp"],
            eval_mate=data["eval_mate"],
            best_move_uci=data["best_move_uci"],
            multipv=data["multipv"],
            engine="stockfish",
        )
        db.add(ev)
    else:
        ev.depth = data["depth"]
        ev.eval_cp = data["eval_cp"]
        ev.eval_mate = data["eval_mate"]
        ev.best_move_uci = data["best_move_uci"]
        ev.multipv = data["multipv"]
        ev.engine = "stockfish"


def _upsert_move_feature(
    db: DbSession,
    position_id: int,
    centipawn_loss: int | None,
    classification: str | None,
    phase: str,
    motifs: list[str] | None = None,
    pawn_structure: str | None = None,
) -> None:
    mf = db.get(MoveFeature, position_id)
    if mf is None:
        mf = MoveFeature(
            position_id=position_id,
            centipawn_loss=centipawn_loss,
            classification=classification,
            phase=phase,
            motifs=motifs,
            pawn_structure=pawn_structure,
        )
        db.add(mf)
    else:
        mf.centipawn_loss = centipawn_loss
        mf.classification = classification
        mf.phase = phase
        mf.motifs = motifs
        mf.pawn_structure = pawn_structure


def compute_move_features(
    game_id: uuid.UUID,
    db: DbSession,
    *,
    commit: bool = True,
) -> int:
    """Pass-2 only: derive `move_features` rows from already-persisted
    `evaluations`. Used both by analyze_game (after re-analysis) and by
    ingest pipelines (chess.com PGN inline evals are good enough for cp_loss).

    Returns the number of move_features upserted.
    """
    game = db.get(Game, game_id)
    if game is None:
        return 0
    positions = (
        db.query(Position)
        .filter(Position.game_id == game_id)
        .order_by(Position.id.asc())
        .all()
    )
    has_eco = bool(game.eco_code)
    count = 0
    for i, pos in enumerate(positions):
        if not pos.move_uci or i == 0:
            continue
        prev_pos = positions[i - 1]
        prev_ev = db.get(Evaluation, prev_pos.id)
        this_ev = db.get(Evaluation, pos.id)
        if prev_ev is None or this_ev is None:
            continue
        loss = _cp_loss(
            prev_ev.eval_cp, prev_ev.eval_mate,
            this_ev.eval_cp, this_ev.eval_mate,
        )
        classification = classify_cp_loss(loss) if loss is not None else None
        board_before = chess.Board(prev_pos.fen)
        phase = classify_phase(board_before, has_eco=has_eco)
        board_after = chess.Board(pos.fen)
        try:
            move = chess.Move.from_uci(pos.move_uci)
        except (ValueError, AssertionError):
            move = None
        motifs = detect_motifs(
            board_after, board_before=board_before, last_move=move
        ) or None
        structure = classify_structure(board_after)
        _upsert_move_feature(
            db, pos.id, loss, classification, phase, motifs, structure
        )
        count += 1
    if commit:
        db.commit()
    return count


def _eval_already_at_depth(
    db: DbSession, position_id: int, target_depth: int
) -> bool:
    """True iff this position already has a multipv evaluation at >= the
    target depth. Lets analyze_game skip re-work when the user re-triggers
    analysis at the same (or lower) preset, or when a partial run was
    interrupted."""
    ev = db.get(Evaluation, position_id)
    return (
        ev is not None
        and ev.depth is not None
        and ev.depth >= target_depth
        and bool(ev.multipv)
    )


def analyze_game(
    game_id: uuid.UUID,
    progress: AnalysisProgress | None = None,
    *,
    depth: int = POST_GAME_DEPTH,
    multipv: int = POST_GAME_MULTIPV,
    threads: int = POST_GAME_THREADS,
    hash_mb: int = POST_GAME_HASH_MB,
    workers: int = POST_GAME_WORKERS,
) -> AnalysisProgress:
    """Re-analyze every position of a game at high depth with multipv,
    fill `evaluations.multipv` and compute `move_features`.

    Positions are analysed in parallel across `workers` Stockfish processes
    (round-robin chunked), with `threads` and `hash_mb` divided between
    them. Positions that already carry an evaluation at >= the target
    depth are skipped — re-running at the same preset is a near-no-op.
    """
    if progress is None:
        progress = AnalysisProgress(game_id=game_id)
    progress.started_at = datetime.now(timezone.utc)

    db: DbSession = SessionLocal()
    engines: list[chess.engine.SimpleEngine] = []
    try:
        game = db.get(Game, game_id)
        if game is None:
            raise ValueError(f"game {game_id} not found")

        positions = (
            db.query(Position)
            .filter(Position.game_id == game_id)
            .order_by(Position.id.asc())
            .all()
        )
        progress.total_positions = len(positions)
        if not positions:
            progress.completed_at = datetime.now(timezone.utc)
            return progress

        # Skip positions that are already analysed at >= target depth.
        # Those still count toward analyzed_positions so the UI's
        # X/Y progress bar stays honest.
        pending: list[Position] = []
        for pos in positions:
            if _eval_already_at_depth(db, pos.id, depth):
                progress.analyzed_positions += 1
            else:
                pending.append(pos)

        if pending:
            n_workers = max(1, min(workers, len(pending)))
            threads_per_worker = max(1, threads // n_workers)
            hash_per_worker = max(32, hash_mb // n_workers)
            engines = [
                open_stockfish(threads=threads_per_worker, hash_mb=hash_per_worker)
                for _ in range(n_workers)
            ]

            # Round-robin chunk so worker load is balanced even if some
            # positions (endgames) are noticeably faster than others.
            chunks: list[list[Position]] = [[] for _ in range(n_workers)]
            for i, pos in enumerate(pending):
                chunks[i % n_workers].append(pos)

            result_q: queue.Queue[tuple[int, dict]] = queue.Queue()

            def worker(eng: chess.engine.SimpleEngine, chunk: list[Position]) -> None:
                for pos in chunk:
                    board = chess.Board(pos.fen)
                    data = _analyse_multipv(eng, board, depth=depth, multipv=multipv)
                    result_q.put((pos.id, data))

            with ThreadPoolExecutor(max_workers=n_workers) as pool:
                futures = [
                    pool.submit(worker, eng, chunk)
                    for eng, chunk in zip(engines, chunks)
                ]

                received = 0
                while received < len(pending):
                    pos_id, data = result_q.get()
                    _upsert_evaluation(db, pos_id, data)
                    db.flush()
                    progress.analyzed_positions += 1
                    received += 1

                for fut in futures:
                    fut.result()  # surface worker exceptions
        db.commit()

        # Pass 2: compute move_features (shared helper).
        compute_move_features(game_id, db)

        progress.completed_at = datetime.now(timezone.utc)
        return progress

    except Exception as exc:
        logger.exception("post-game analysis failed for game %s", game_id)
        progress.error = str(exc)
        db.rollback()
        return progress
    finally:
        for eng in engines:
            try:
                eng.quit()
            except Exception:
                pass
        db.close()
