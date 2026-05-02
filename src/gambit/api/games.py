from __future__ import annotations

import logging
import uuid
from typing import Literal

logger = logging.getLogger(__name__)

import chess
import chess.engine
import chess.pgn
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.orm import Session as DbSession

from gambit.analysis import (
    AnalysisProgress,
    BatchProgress,
    analyze_game,
    compute_move_features,
    run_batch_analysis,
)
from gambit.analysis.post_game import _analyse_multipv
from gambit.coach import (
    DEFAULT_PERSONA,
    REACTIVE_CP_LOSS_THRESHOLD,
    LLMClient,
    MockLLMClient,
)
from gambit.coach.context import build_reactive_hint_context
from gambit.coach.hint import generate_reactive_hint
from gambit.coach.inplay import (
    build_inplay_context,
    generate_idea,
    generate_move_help,
    generate_position_analysis,
)
from gambit.coach.review import generate_post_game_review
from gambit.db import SessionLocal
from gambit.db.models import Evaluation, Game, GameReview, MoveFeature, Position
from gambit.engines.stockfish import analyze_position, open_stockfish, play_move
from gambit.openings import classify_pgn
from gambit.orchestrator import session as session_module

router = APIRouter()

ANALYZER_DEPTH = 18
OPPONENT_DEPTH = 18

# in-memory progress tracking for post-game analysis
_analysis_progress: dict[uuid.UUID, AnalysisProgress] = {}

# only one batch may run at a time (CPU-bound, single shared resource)
_batch_progress: BatchProgress | None = None

# default LLM client — the Ollama agent will swap this for a real backend
_llm_client: LLMClient = MockLLMClient()


def get_llm() -> LLMClient:
    return _llm_client


def set_llm(client: LLMClient) -> None:
    """Hook for the Ollama agent (or tests) to inject a real LLM backend."""
    global _llm_client
    _llm_client = client


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


class NewGameRequest(BaseModel):
    user_color: Literal["w", "b"] = "w"
    opponent_strength: int | None = None  # ignored for now (full strength)
    coach_mode: Literal["silent", "reactive", "socratic"] = "silent"


class MoveRequest(BaseModel):
    uci: str


class GameStateResponse(BaseModel):
    id: str
    fen: str
    user_color: str
    pgn: str
    last_user_move: str | None = None
    last_engine_move: str | None = None
    user_to_move: bool
    legal_moves_uci: list[str]
    is_game_over: bool
    result: str | None = None
    termination: str | None = None
    coach_mode: str = "silent"
    last_user_cp_loss: int | None = None
    coach_hint_available: bool = False
    # Live eval of the current position, white-POV (positive = white better).
    # Populated from the latest Evaluation row; null if not yet evaluated.
    current_eval_cp: int | None = None
    current_eval_mate: int | None = None


def _persist_position(
    db: DbSession,
    game_id: uuid.UUID,
    board: chess.Board,
    move_played: chess.Move | None,
    move_san: str | None,
    eval_data: dict,
) -> None:
    pos = Position(
        game_id=game_id,
        move_number=board.fullmove_number,
        side_to_move="w" if board.turn == chess.WHITE else "b",
        fen=board.fen(),
        move_san=move_san,
        move_uci=move_played.uci() if move_played else None,
    )
    db.add(pos)
    db.flush()
    db.add(
        Evaluation(
            position_id=pos.id,
            depth=eval_data["depth"],
            eval_cp=eval_data["eval_cp"],
            eval_mate=eval_data["eval_mate"],
            best_move_uci=eval_data["best_move_uci"],
            engine="stockfish",
        )
    )


def _stage_position(
    sess: session_module.GameSession,
    board: chess.Board,
    move_played: chess.Move | None,
    move_san: str | None,
    eval_data: dict,
) -> None:
    """Buffer a position+eval on the session, to be flushed on first persist."""
    sess.pending_positions.append(
        {
            "move_number": board.fullmove_number,
            "side_to_move": "w" if board.turn == chess.WHITE else "b",
            "fen": board.fen(),
            "move_uci": move_played.uci() if move_played else None,
            "move_san": move_san,
            "eval": eval_data,
        }
    )
    # Update white-POV eval for the live UI.
    cp, mate = eval_data["eval_cp"], eval_data["eval_mate"]
    sign = 1 if board.turn == chess.WHITE else -1
    sess.pending_eval_white_cp = cp * sign if cp is not None else None
    sess.pending_eval_white_mate = mate * sign if mate is not None else None


def _persist_session(
    sess: session_module.GameSession,
    db: DbSession,
) -> Game:
    """Flush a session's deferred Game + initial positions to the DB."""
    user_color_str = "w" if sess.user_color == chess.WHITE else "b"
    game = Game(
        id=sess.game_id,
        user_color=user_color_str,
        opponent_type="stockfish",
        opponent_strength=sess.opponent_strength,
        source="in-app",
        pgn=_build_pgn(sess.board, sess.user_color),
    )
    db.add(game)
    db.flush()
    for p in sess.pending_positions:
        pos = Position(
            game_id=game.id,
            move_number=p["move_number"],
            side_to_move=p["side_to_move"],
            fen=p["fen"],
            move_san=p["move_san"],
            move_uci=p["move_uci"],
        )
        db.add(pos)
        db.flush()
        ev = p["eval"]
        db.add(
            Evaluation(
                position_id=pos.id,
                depth=ev["depth"],
                eval_cp=ev["eval_cp"],
                eval_mate=ev["eval_mate"],
                best_move_uci=ev["best_move_uci"],
                engine="stockfish",
            )
        )
    sess.persisted = True
    sess.pending_positions = []
    return game


def _termination(board: chess.Board) -> tuple[str, str] | None:
    outcome = board.outcome(claim_draw=True)
    if outcome is None:
        return None
    if outcome.winner is None:
        result = "1/2"
    elif outcome.winner == chess.WHITE:
        result = "1-0"
    else:
        result = "0-1"
    return (result, outcome.termination.name.lower())


def _build_pgn(board: chess.Board, user_color: chess.Color) -> str:
    g = chess.pgn.Game()
    g.headers["Event"] = "gambit local"
    g.headers["White"] = "User" if user_color == chess.WHITE else "Stockfish"
    g.headers["Black"] = "Stockfish" if user_color == chess.WHITE else "User"
    node: chess.pgn.GameNode = g
    for move in board.move_stack:
        node = node.add_variation(move)
    outcome = board.outcome(claim_draw=True)
    if outcome:
        g.headers["Result"] = outcome.result()
    return str(g)


def _latest_eval(db: DbSession, game_id: uuid.UUID) -> tuple[int | None, int | None]:
    """Read the side-to-move-POV eval of the latest persisted position and
    return it converted to WHITE POV (positive = white better)."""
    row = db.execute(
        text(
            """
            SELECT e.eval_cp, e.eval_mate, p.side_to_move
            FROM positions p
            JOIN evaluations e ON e.position_id = p.id
            WHERE p.game_id = :gid
            ORDER BY p.id DESC
            LIMIT 1
            """
        ),
        {"gid": str(game_id)},
    ).first()
    if row is None:
        return None, None
    cp, mate, stm = row.eval_cp, row.eval_mate, row.side_to_move
    sign = 1 if stm == "w" else -1
    return (
        cp * sign if cp is not None else None,
        mate * sign if mate is not None else None,
    )


def _state_response(
    sess: session_module.GameSession,
    game: Game | None,
    db: DbSession,
    last_user: str | None = None,
    last_engine: str | None = None,
) -> GameStateResponse:
    board = sess.board
    user_to_move = board.turn == sess.user_color
    if game is not None:
        eval_cp, eval_mate = _latest_eval(db, game.id)
        result = game.result
        termination = game.termination
        pgn = game.pgn
        user_color_str = game.user_color
    else:
        # session not persisted yet: read live state from session
        eval_cp = sess.pending_eval_white_cp
        eval_mate = sess.pending_eval_white_mate
        result = None
        termination = None
        pgn = _build_pgn(board, sess.user_color)
        user_color_str = "w" if sess.user_color == chess.WHITE else "b"
    return GameStateResponse(
        id=str(sess.game_id),
        fen=board.fen(),
        user_color=user_color_str,
        pgn=pgn,
        last_user_move=last_user,
        last_engine_move=last_engine,
        user_to_move=user_to_move and not board.is_game_over(claim_draw=True),
        legal_moves_uci=[m.uci() for m in board.legal_moves],
        is_game_over=board.is_game_over(claim_draw=True),
        coach_mode=sess.coach_mode,
        last_user_cp_loss=sess.last_user_cp_loss,
        coach_hint_available=sess.last_hint_ctx is not None,
        result=result,
        termination=termination,
        current_eval_cp=eval_cp,
        current_eval_mate=eval_mate,
    )


class GameListItem(BaseModel):
    id: str
    played_at: str
    source: str
    user_color: str
    opponent_type: str
    opponent_strength: int | None
    time_control: str | None
    result: str | None
    termination: str | None
    eco_code: str | None
    opening_name: str | None
    mean_user_cp_loss: float | None
    n_user_moves_with_cpl: int


@router.get("", response_model=list[GameListItem])
def list_games(
    db: DbSession = Depends(get_db),
    limit: int = 200,
    offset: int = 0,
    source: str | None = None,
    min_moves: int = 5,
):
    sql = """
        WITH per_game AS (
            SELECT p.game_id,
                   AVG(mf.centipawn_loss::numeric)::numeric(10, 2) AS avg_user_cp_loss,
                   COUNT(*) AS n_user_moves_with_cpl
            FROM positions p
            JOIN move_features mf ON mf.position_id = p.id
            JOIN games gg ON gg.id = p.game_id
            WHERE p.move_uci IS NOT NULL
              AND p.side_to_move <> gg.user_color
              AND mf.centipawn_loss IS NOT NULL
            GROUP BY p.game_id
        ),
        ply_counts AS (
            SELECT p.game_id, COUNT(*) AS plies
            FROM positions p
            WHERE p.move_uci IS NOT NULL
            GROUP BY p.game_id
        )
        SELECT g.id, g.played_at, g.source, g.user_color, g.opponent_type,
               g.opponent_strength, g.time_control, g.result, g.termination,
               g.eco_code, g.opening_name,
               per_game.avg_user_cp_loss,
               COALESCE(per_game.n_user_moves_with_cpl, 0)
        FROM games g
        LEFT JOIN per_game ON per_game.game_id = g.id
        LEFT JOIN ply_counts ON ply_counts.game_id = g.id
        WHERE COALESCE(ply_counts.plies, 0) >= :min_moves
    """
    params: dict[str, object] = {"limit": limit, "offset": offset, "min_moves": min_moves}
    if source is not None:
        sql += " AND g.source = :source"
        params["source"] = source
    sql += " ORDER BY g.played_at DESC LIMIT :limit OFFSET :offset"
    rows = db.execute(text(sql), params).all()
    return [
        GameListItem(
            id=str(r[0]),
            played_at=r[1].isoformat(),
            source=r[2],
            user_color=r[3],
            opponent_type=r[4],
            opponent_strength=r[5],
            time_control=r[6],
            result=r[7],
            termination=r[8],
            eco_code=r[9],
            opening_name=r[10],
            mean_user_cp_loss=float(r[11]) if r[11] is not None else None,
            n_user_moves_with_cpl=int(r[12]),
        )
        for r in rows
    ]


@router.post("", response_model=GameStateResponse)
def new_game(req: NewGameRequest, db: DbSession = Depends(get_db)):
    """Start a new game in memory only; the DB row is materialized lazily on
    the first user move (see `_persist_session` in `make_move`). This avoids
    leaving 'opened then closed' empty games in the DB."""
    board = chess.Board()
    user_color = chess.WHITE if req.user_color == "w" else chess.BLACK

    # opponent gets the rating cap (if any); analyzer always plays full strength
    opponent = open_stockfish(uci_elo=req.opponent_strength)
    analyzer = open_stockfish()
    sess = session_module.GameSession(
        game_id=uuid.uuid4(),
        board=board,
        user_color=user_color,
        opponent=opponent,
        analyzer=analyzer,
        opponent_strength=req.opponent_strength,
        coach_mode=req.coach_mode,
    )

    # stage starting position with its eval
    eval_data = analyze_position(analyzer, board, depth=ANALYZER_DEPTH)
    _stage_position(sess, board, None, None, eval_data)

    last_engine_uci: str | None = None

    if user_color == chess.BLACK:
        engine_move = play_move(opponent, board, depth=OPPONENT_DEPTH)
        san = board.san(engine_move)
        board.push(engine_move)
        eval_data = analyze_position(analyzer, board, depth=ANALYZER_DEPTH)
        _stage_position(sess, board, engine_move, san, eval_data)
        last_engine_uci = engine_move.uci()

    session_module.add(sess)

    return _state_response(sess, None, db, last_engine=last_engine_uci)


@router.post("/{game_id}/move", response_model=GameStateResponse)
def make_move(game_id: uuid.UUID, req: MoveRequest, db: DbSession = Depends(get_db)):
    sess = session_module.get(game_id)
    if sess is None:
        raise HTTPException(404, "no live session for this game (server may have restarted)")

    with sess.lock:
        try:
            user_move = chess.Move.from_uci(req.uci)
        except (ValueError, chess.InvalidMoveError):
            raise HTTPException(400, f"invalid uci: {req.uci}")
        if user_move not in sess.board.legal_moves:
            raise HTTPException(400, f"illegal move: {req.uci}")

        # First user move: flush the deferred Game + initial positions so
        # subsequent code paths (cp_loss, persistence, features) can read
        # from the DB as usual.
        if not sess.persisted:
            _persist_session(sess, db)

        # capture state of the position BEFORE the user moves
        fen_before = sess.board.fen()
        prev_pos = (
            db.query(Position)
            .filter(Position.game_id == game_id)
            .order_by(Position.id.desc())
            .first()
        )
        prev_eval = db.get(Evaluation, prev_pos.id) if prev_pos else None

        # apply user move
        user_san = sess.board.san(user_move)
        sess.board.push(user_move)
        eval_data = analyze_position(sess.analyzer, sess.board, depth=ANALYZER_DEPTH)
        fen_after = sess.board.fen()
        _persist_position(db, game_id, sess.board, user_move, user_san, eval_data)

        # cp_loss for the user's move (reset hint state every move)
        sess.last_hint_ctx = None
        sess.last_user_cp_loss = None
        if (
            prev_eval is not None
            and prev_eval.eval_cp is not None
            and eval_data["eval_cp"] is not None
            and prev_eval.eval_mate is None
            and eval_data["eval_mate"] is None
        ):
            sess.last_user_cp_loss = max(
                prev_eval.eval_cp + eval_data["eval_cp"], 0
            )
            if (
                sess.coach_mode == "reactive"
                and sess.last_user_cp_loss >= REACTIVE_CP_LOSS_THRESHOLD
            ):
                actual_pv_after = []
                if isinstance(eval_data.get("multipv"), list) and eval_data["multipv"]:
                    # in-game analyzer doesn't fill multipv, but stay forward-compatible
                    actual_pv_after = list(eval_data["multipv"][0].get("pv", []))
                sess.last_hint_ctx = build_reactive_hint_context(
                    fen_before=fen_before,
                    san_played=user_san,
                    fen_after=fen_after,
                    cp_loss=sess.last_user_cp_loss,
                    best_move_uci=prev_eval.best_move_uci or "",
                    best_pv_uci=[],  # depth-18 in-game eval is single-line
                    user_move_uci=user_move.uci(),
                    actual_pv_uci_after=actual_pv_after,
                    persona=DEFAULT_PERSONA,
                )

        last_engine_uci: str | None = None

        # engine reply
        if not sess.board.is_game_over(claim_draw=True):
            engine_move = play_move(sess.opponent, sess.board, depth=OPPONENT_DEPTH)
            engine_san = sess.board.san(engine_move)
            sess.board.push(engine_move)
            eval_data = analyze_position(sess.analyzer, sess.board, depth=ANALYZER_DEPTH)
            _persist_position(db, game_id, sess.board, engine_move, engine_san, eval_data)
            last_engine_uci = engine_move.uci()

        game = db.get(Game, game_id)
        if game is None:
            raise HTTPException(500, "game record missing")
        game.pgn = _build_pgn(sess.board, sess.user_color)
        term = _termination(sess.board)
        if term is not None:
            game.result, game.termination = term

        db.commit()

        response = _state_response(sess, game, db, last_user=user_move.uci(), last_engine=last_engine_uci)

        if response.is_game_over:
            # Populate move_features from the depth-18 evals already
            # persisted during play, so cp_loss / classification show up
            # in the profile and replay immediately. The user can still
            # click "Analyze game" later for the depth-25 multipv pass.
            try:
                compute_move_features(game_id, db)
            except Exception:
                # never let a feature-computation failure mask the move response
                logger.exception("auto compute_move_features failed for %s", game_id)
            if game.eco_code is None:
                try:
                    match = classify_pgn(game.pgn, db)
                    if match is not None:
                        game.eco_code, game.opening_name = match
                        db.commit()
                except Exception:
                    logger.exception("opening classification failed for %s", game_id)
            session_module.remove(game_id)

        return response


@router.get("/{game_id}", response_model=GameStateResponse)
def get_game(game_id: uuid.UUID, db: DbSession = Depends(get_db)):
    sess = session_module.get(game_id)
    game = db.get(Game, game_id)

    if sess is not None:
        # session alive: serve from session, with DB row if it's been persisted
        return _state_response(sess, game, db)

    if game is None:
        raise HTTPException(404, "game not found")

    # no live session: synthesize a read-only view from the last persisted position
    last_pos = (
        db.query(Position)
        .filter(Position.game_id == game_id)
        .order_by(Position.id.desc())
        .first()
    )
    fen = last_pos.fen if last_pos else chess.STARTING_FEN
    board = chess.Board(fen)
    return GameStateResponse(
        id=str(game.id),
        fen=fen,
        user_color=game.user_color,
        pgn=game.pgn,
        user_to_move=False,
        legal_moves_uci=[],
        is_game_over=game.result is not None or board.is_game_over(claim_draw=True),
        result=game.result,
        termination=game.termination,
    )


class AnalyzeStatusResponse(BaseModel):
    status: str  # 'none' | 'pending' | 'running' | 'completed' | 'failed'
    total_positions: int = 0
    analyzed_positions: int = 0
    error: str | None = None
    started_at: str | None = None
    completed_at: str | None = None


@router.post("/{game_id}/analyze")
def trigger_analysis(
    game_id: uuid.UUID,
    background_tasks: BackgroundTasks,
    db: DbSession = Depends(get_db),
):
    if db.get(Game, game_id) is None:
        raise HTTPException(404, "game not found")

    existing = _analysis_progress.get(game_id)
    if existing is not None and existing.status == "running":
        raise HTTPException(409, "analysis already in progress")

    progress = AnalysisProgress(game_id=game_id)
    _analysis_progress[game_id] = progress

    def _run() -> None:
        analyze_game(game_id, progress)

    background_tasks.add_task(_run)
    return {"status": "started", "game_id": str(game_id)}


@router.get("/{game_id}/analyze/status", response_model=AnalyzeStatusResponse)
def analysis_status(game_id: uuid.UUID):
    p = _analysis_progress.get(game_id)
    if p is None:
        return AnalyzeStatusResponse(status="none")
    return AnalyzeStatusResponse(
        status=p.status,
        total_positions=p.total_positions,
        analyzed_positions=p.analyzed_positions,
        error=p.error,
        started_at=p.started_at.isoformat() if p.started_at else None,
        completed_at=p.completed_at.isoformat() if p.completed_at else None,
    )


class BatchAnalyzeRequest(BaseModel):
    workers: int = 12
    depth: int = 25
    multipv: int = 3
    threads_per_worker: int = 1
    hash_mb_per_worker: int = 192
    only_missing: bool = True
    source: str | None = None  # e.g. 'chesscom-import' to limit
    limit: int | None = None  # cap how many games to analyze (smoke testing)


class BatchAnalyzeStatusResponse(BaseModel):
    status: str
    total_games: int
    completed_games: int
    failed_games: int
    started_at: str | None
    completed_at: str | None
    error: str | None
    failures: list[dict]
    params: dict


@router.post("/batch-analyze")
def trigger_batch_analyze(req: BatchAnalyzeRequest, background_tasks: BackgroundTasks):
    global _batch_progress
    if _batch_progress is not None and _batch_progress.status == "running":
        raise HTTPException(409, "a batch is already running")

    progress = BatchProgress()
    _batch_progress = progress

    def _run() -> None:
        run_batch_analysis(
            progress,
            workers=req.workers,
            depth=req.depth,
            multipv=req.multipv,
            threads_per_worker=req.threads_per_worker,
            hash_mb_per_worker=req.hash_mb_per_worker,
            only_missing=req.only_missing,
            source=req.source,
            limit=req.limit,
        )

    background_tasks.add_task(_run)
    return {"status": "started"}


@router.get("/batch-analyze/status", response_model=BatchAnalyzeStatusResponse)
def batch_analyze_status():
    p = _batch_progress
    if p is None:
        return BatchAnalyzeStatusResponse(
            status="none",
            total_games=0,
            completed_games=0,
            failed_games=0,
            started_at=None,
            completed_at=None,
            error=None,
            failures=[],
            params={},
        )
    return BatchAnalyzeStatusResponse(
        status=p.status,
        total_games=p.total_games,
        completed_games=p.completed_games,
        failed_games=p.failed_games,
        started_at=p.started_at.isoformat() if p.started_at else None,
        completed_at=p.completed_at.isoformat() if p.completed_at else None,
        error=p.error,
        failures=p.failures[-10:],
        params=p.params,
    )


class ReviewResponse(BaseModel):
    id: int
    game_id: str
    generated_at: str
    model: str
    persona: str | None
    review: str


def _review_to_response(review: GameReview) -> ReviewResponse:
    return ReviewResponse(
        id=review.id,
        game_id=str(review.game_id),
        generated_at=review.generated_at.isoformat(),
        model=review.model,
        persona=review.persona,
        review=review.review,
    )


@router.post("/{game_id}/review", response_model=ReviewResponse)
def create_review(
    game_id: uuid.UUID,
    db: DbSession = Depends(get_db),
    llm: LLMClient = Depends(get_llm),
):
    if db.get(Game, game_id) is None:
        raise HTTPException(404, "game not found")
    review = generate_post_game_review(game_id, llm)
    return _review_to_response(review)


@router.get("/{game_id}/review", response_model=ReviewResponse)
def get_latest_review(game_id: uuid.UUID, db: DbSession = Depends(get_db)):
    review = (
        db.query(GameReview)
        .filter(GameReview.game_id == game_id)
        .order_by(GameReview.id.desc())
        .first()
    )
    if review is None:
        raise HTTPException(404, "no review for this game")
    return _review_to_response(review)


class MoveListItem(BaseModel):
    ply: int  # half-move index, starts at 1 (positions[1] is after the first half-move)
    move_number: int  # full-move number in which the move was played
    side: str  # 'w' | 'b' — who played
    san: str | None
    uci: str | None
    by_user: bool
    classification: str | None
    centipawn_loss: int | None
    phase: str | None
    fen_after: str


class MoveListResponse(BaseModel):
    game_id: str
    user_color: str
    moves: list[MoveListItem]


@router.get("/{game_id}/moves", response_model=MoveListResponse)
def list_moves(game_id: uuid.UUID, db: DbSession = Depends(get_db)):
    game = db.get(Game, game_id)
    if game is None:
        raise HTTPException(404, "game not found")

    positions = (
        db.query(Position)
        .filter(Position.game_id == game_id)
        .order_by(Position.id.asc())
        .all()
    )
    mfs = {
        mf.position_id: mf
        for mf in db.query(MoveFeature)
        .filter(MoveFeature.position_id.in_([p.id for p in positions]))
        .all()
    }

    moves: list[MoveListItem] = []
    for i, pos in enumerate(positions):
        if i == 0 or not pos.move_uci:
            continue
        mover = "w" if pos.side_to_move == "b" else "b"
        prev_pos = positions[i - 1]
        mf = mfs.get(pos.id)
        moves.append(
            MoveListItem(
                ply=i,
                move_number=prev_pos.move_number,
                side=mover,
                san=pos.move_san,
                uci=pos.move_uci,
                by_user=mover == game.user_color,
                classification=mf.classification if mf else None,
                centipawn_loss=mf.centipawn_loss if mf else None,
                phase=mf.phase if mf else None,
                fen_after=pos.fen,
            )
        )
    return MoveListResponse(
        game_id=str(game.id), user_color=game.user_color, moves=moves
    )


class FullMove(BaseModel):
    ply: int
    move_number: int
    side: str  # 'w' | 'b' — who played
    san: str | None
    uci: str | None
    by_user: bool
    fen_before: str
    fen_after: str
    eval_cp: int | None
    eval_mate: int | None
    eval_depth: int | None
    best_move_uci: str | None
    engine: str | None
    multipv: list | None
    classification: str | None
    centipawn_loss: int | None
    phase: str | None


class FullGameResponse(BaseModel):
    id: str
    user_color: str
    source: str
    opponent_type: str
    opponent_strength: int | None
    time_control: str | None
    played_at: str
    opening_name: str | None
    eco_code: str | None
    result: str | None
    termination: str | None
    pgn: str
    starting_fen: str
    moves: list[FullMove]


@router.get("/{game_id}/full", response_model=FullGameResponse)
def get_full_game(game_id: uuid.UUID, db: DbSession = Depends(get_db)):
    game = db.get(Game, game_id)
    if game is None:
        raise HTTPException(404, "game not found")

    positions = (
        db.query(Position)
        .filter(Position.game_id == game_id)
        .order_by(Position.id.asc())
        .all()
    )
    pids = [p.id for p in positions]
    evals = {
        ev.position_id: ev
        for ev in db.query(Evaluation).filter(Evaluation.position_id.in_(pids)).all()
    }
    mfs = {
        mf.position_id: mf
        for mf in db.query(MoveFeature).filter(MoveFeature.position_id.in_(pids)).all()
    }

    starting_fen = positions[0].fen if positions else chess.STARTING_FEN
    moves: list[FullMove] = []
    for i, pos in enumerate(positions):
        if i == 0 or not pos.move_uci:
            continue
        prev = positions[i - 1]
        ev = evals.get(pos.id)
        mf = mfs.get(pos.id)
        mover = "w" if pos.side_to_move == "b" else "b"
        moves.append(
            FullMove(
                ply=i,
                move_number=prev.move_number,
                side=mover,
                san=pos.move_san,
                uci=pos.move_uci,
                by_user=mover == game.user_color,
                fen_before=prev.fen,
                fen_after=pos.fen,
                eval_cp=ev.eval_cp if ev else None,
                eval_mate=ev.eval_mate if ev else None,
                eval_depth=ev.depth if ev else None,
                best_move_uci=ev.best_move_uci if ev else None,
                engine=ev.engine if ev else None,
                multipv=ev.multipv if ev and ev.multipv else None,
                classification=mf.classification if mf else None,
                centipawn_loss=mf.centipawn_loss if mf else None,
                phase=mf.phase if mf else None,
            )
        )

    return FullGameResponse(
        id=str(game.id),
        user_color=game.user_color,
        source=game.source,
        opponent_type=game.opponent_type,
        opponent_strength=game.opponent_strength,
        time_control=game.time_control,
        played_at=game.played_at.isoformat(),
        opening_name=game.opening_name,
        eco_code=game.eco_code,
        result=game.result,
        termination=game.termination,
        pgn=game.pgn,
        starting_fen=starting_fen,
        moves=moves,
    )


class HintResponse(BaseModel):
    model: str
    cp_loss: int
    san_played: str
    hint: str


@router.post("/{game_id}/coach/hint", response_model=HintResponse)
def coach_hint(game_id: uuid.UUID, llm: LLMClient = Depends(get_llm)):
    sess = session_module.get(game_id)
    if sess is None:
        raise HTTPException(404, "no live session for this game")
    if sess.coach_mode != "reactive":
        raise HTTPException(409, "coach mode is not 'reactive'")
    if sess.last_hint_ctx is None:
        raise HTTPException(409, "no hint pending — last move was not flagged")

    hint_text = generate_reactive_hint(sess.last_hint_ctx, llm)
    return HintResponse(
        model=llm.model_name,
        cp_loss=sess.last_hint_ctx.cp_loss,
        san_played=sess.last_hint_ctx.san_played,
        hint=hint_text,
    )


# --- on-demand in-game coach: idea / help / deep position analysis ----------

# Defaults for the 3 buttons. Idea & help share the same engine pass; deep
# analysis spends more depth in exchange for a richer prompt.
COACH_INPLAY_DEPTH = 18
COACH_DEEP_DEPTH = 22
COACH_INPLAY_MULTIPV = 3


class CoachInplayResponse(BaseModel):
    model: str
    fen: str
    side_to_move: str
    eval_text: str
    depth: int
    n_pv: int
    text: str


def _run_inplay_coach(
    game_id: uuid.UUID,
    llm: LLMClient,
    *,
    depth: int,
    generator,
) -> CoachInplayResponse:
    sess = session_module.get(game_id)
    if sess is None:
        raise HTTPException(404, "no live session for this game")
    with sess.lock:
        if sess.board.is_game_over(claim_draw=True):
            raise HTTPException(409, "game is over")
        multipv_data = _analyse_multipv(
            sess.analyzer, sess.board, depth=depth, multipv=COACH_INPLAY_MULTIPV
        )
        ctx = build_inplay_context(sess.board, multipv_data, persona=DEFAULT_PERSONA)
        text_out = generator(ctx, llm)
    return CoachInplayResponse(
        model=llm.model_name,
        fen=ctx.fen,
        side_to_move=ctx.side_to_move,
        eval_text=ctx.eval_text,
        depth=ctx.depth,
        n_pv=ctx.n_pv,
        text=text_out,
    )


@router.post("/{game_id}/coach/idea", response_model=CoachInplayResponse)
def coach_idea(game_id: uuid.UUID, llm: LLMClient = Depends(get_llm)):
    """Idea-level hint: names a theme/motif, NOT a specific move."""
    return _run_inplay_coach(
        game_id, llm, depth=COACH_INPLAY_DEPTH, generator=generate_idea
    )


@router.post("/{game_id}/coach/help", response_model=CoachInplayResponse)
def coach_help(game_id: uuid.UUID, llm: LLMClient = Depends(get_llm)):
    """Concrete move + reasoning."""
    return _run_inplay_coach(
        game_id, llm, depth=COACH_INPLAY_DEPTH, generator=generate_move_help
    )


@router.post("/{game_id}/coach/analyze-position", response_model=CoachInplayResponse)
def coach_analyze_position(game_id: uuid.UUID, llm: LLMClient = Depends(get_llm)):
    """Deeper analysis: structured multi-paragraph commentary."""
    return _run_inplay_coach(
        game_id, llm, depth=COACH_DEEP_DEPTH, generator=generate_position_analysis
    )
