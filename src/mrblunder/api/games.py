from __future__ import annotations

import logging
import os
import time
import uuid
from typing import Literal

logger = logging.getLogger(__name__)

import chess
import chess.engine
import chess.pgn
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select, text
from sqlalchemy.orm import Session as DbSession

from mrblunder.analysis import pgn_tree
from mrblunder.analysis import (
    AnalysisProgress,
    BatchProgress,
    analyze_game,
    compute_move_features,
    run_batch_analysis,
)
from mrblunder.analysis.post_game import (
    ANALYSIS_PRESETS,
    DEFAULT_PRESET,
    _analyse_multipv,
)
from mrblunder.coach import (
    REACTIVE_CP_LOSS_THRESHOLD,
    AnthropicClient,
    CoachPersona,
    LLMClient,
    LLMRouter,
    MockLLMClient,
    build_opponent_move_context,
    describe_opponent,
    generate_opponent_explanation,
    make_persona,
)
from mrblunder.coach.context import DEFAULT_TURNING_POINT_LIMIT, build_reactive_hint_context
from mrblunder.coach.hint import generate_reactive_hint
from mrblunder.coach.inplay import (
    build_inplay_context,
    generate_idea,
    generate_move_help,
    generate_position_analysis,
)
from mrblunder.coach.review import generate_post_game_review
from mrblunder.db import SessionLocal
from mrblunder.db.models import AppSetting, Evaluation, Game, GameReview, MoveFeature, Position
from mrblunder.profile.elo_estimate import estimate_user_elo


def _user_rating_for_coach() -> int | None:
    """Best-effort user ELO estimate. Returns None when there's no
    analyzed history yet (cold-start) or anything in the estimator
    fails — the coach prompt just skips the Maia block in that case."""
    try:
        est = estimate_user_elo(phase="all")
        return est.estimated_rating
    except Exception:  # noqa: BLE001 — never block the coach on profile errors
        return None


# Default upgrade for post-game review: Sonnet is dramatically less
# hallucinatory than Haiku on multi-paragraph structured analysis. The
# cost delta is ~10c per review vs ~3c — worth it given how visible
# this output is. Override via env MRBLUNDER_REVIEW_MODEL.
_REVIEW_MODEL_UPGRADE = {
    "anthropic": "claude-sonnet-4-6",
}


def _review_llm(default_llm: LLMClient) -> LLMClient:
    """Pick the LLM to use for a post-game review.

    Strategy: keep the cheap default model for in-game stuff, upgrade
    to a stronger model only when the user reaches the review screen.
    Reads the saved provider/key from app_settings; if anything is off
    (no key, unknown provider) falls back to the default LLM without
    failing the request.
    """
    override = os.environ.get("MRBLUNDER_REVIEW_MODEL", "").strip() or None
    db = SessionLocal()
    try:
        row = db.get(AppSetting, "llm")
        cfg = dict(row.value or {}) if row else {}
    finally:
        db.close()
    provider = (cfg.get("provider") or "").lower()
    api_key = cfg.get("api_key")
    upgrade = override or _REVIEW_MODEL_UPGRADE.get(provider)
    if not (provider == "anthropic" and api_key and upgrade):
        return default_llm
    try:
        return AnthropicClient(api_key=api_key, model=upgrade)
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "review model upgrade to %s failed (%s); using default %s",
            upgrade,
            exc,
            default_llm.model_name,
        )
        return default_llm
from mrblunder.engines import (
    LEELA_TIERS,
    MAIA_RATINGS,
    analyze_position,
    komodo_available,
    komodo_path_for_id,
    leela_available,
    leela_installed_tiers,
    leela_play_move,
    maia_available,
    maia_play_move,
    open_komodo,
    open_leela,
    open_maia,
    open_stockfish,
    play_move,
    stockfish_path_for_id,
)
from mrblunder.openings import classify_pgn
from mrblunder.orchestrator import session as session_module

router = APIRouter()

ANALYZER_DEPTH = 18
OPPONENT_DEPTH = 18

# in-memory progress tracking for post-game analysis
_analysis_progress: dict[uuid.UUID, AnalysisProgress] = {}

# only one batch may run at a time (CPU-bound, single shared resource)
_batch_progress: BatchProgress | None = None

# Single LLMRouter holds the current backend. The user can swap it from
# /settings (Anthropic, Gemini, OpenAI, Ollama) and every dependency that
# resolved Depends(get_llm) keeps working — no restart needed.
_llm_router: LLMRouter = LLMRouter(MockLLMClient())


def get_llm() -> LLMClient:
    return _llm_router


def get_llm_router() -> LLMRouter:
    return _llm_router


def set_llm(client: LLMClient) -> None:
    """Swap the underlying LLM client at runtime."""
    _llm_router.swap(client)


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def _coach_persona_from_db(db: DbSession) -> CoachPersona:
    """Build the active persona from the persisted coach_language setting.

    Inline (vs. importing from api.app_settings) to avoid an import cycle —
    app_settings.py already depends on this module for get_db/get_llm_router.
    """
    row = db.get(AppSetting, "llm")
    lang = (dict(row.value or {}).get("coach_language") if row else None)
    return make_persona(lang)


def get_coach_persona(db: DbSession = Depends(get_db)) -> CoachPersona:
    return _coach_persona_from_db(db)


class NewGameRequest(BaseModel):
    user_color: Literal["w", "b"] = "w"
    # 'stockfish' = current default; opponent_strength then maps to UCI_Elo
    # (None = full strength). 'maia' = Lc0 with Maia weights; opponent_strength
    # picks the rating bucket and MUST be one of MAIA_RATINGS. 'leela' = Lc0
    # with a strong Leela network; opponent_tier picks small/medium/big.
    opponent_engine: Literal["stockfish", "maia", "leela", "komodo"] = "stockfish"
    opponent_strength: int | None = None
    opponent_tier: str | None = None  # only used when opponent_engine == "leela"
    # Pin the exact Stockfish (or Komodo) binary for this game — e.g.
    # "stockfish-18-linux-bmi2", "komodo-14.1-linux-x86-64-bmi2", or the
    # sentinel "stockfish-system". When None the resolver falls back to
    # the user's globally-activated binary. Lets Play override the default
    # for a single game without touching the activation preference.
    opponent_engine_id: str | None = None
    # Move budget for neural engines that benefit from time-based search.
    # Ignored by Stockfish (uses depth) and Maia (always 1 node).
    leela_move_time_s: float = 1.0
    coach_mode: Literal["silent", "reactive", "socratic"] = "silent"
    # Pre-played UCI moves from the starting position — used by the
    # opening picker to spawn the game already in a chosen variation.
    # When set, the engine doesn't get an automatic first move if the
    # user is Black; whatever side is to move after the replay plays next.
    start_moves: list[str] | None = None
    # Custom starting position — used by the /explore "Setup position"
    # editor. Standard FEN string; the board is initialised from this
    # instead of the regular chess starting position. start_moves are
    # still applied on top if both are present.
    starting_fen: str | None = None
    # Fischer-increment time control. Both fields together: None = untimed.
    # Set both > 0 to enable the clock — backend decrements wall-time
    # spent on each move from the mover's clock and adds the increment
    # back. Time-out ends the game with termination="time".
    time_initial_seconds: int | None = None
    time_increment_seconds: int | None = None
    # Persist the Game + initial positions to the DB before returning,
    # instead of deferring until the first user move. Used by callers
    # that want the new game to be immediately readable through endpoints
    # that go to the DB (e.g. /full, /pgn-tree) — Openings "Open in
    # review" spawns a game purely to analyze, so the lazy default would
    # 404 from the Review view. Default off keeps Play's "opened then
    # closed" guard intact.
    persist_immediately: bool = False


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
    # Fischer time-control state. None across the board means untimed.
    time_initial_seconds: int | None = None
    time_increment_seconds: int | None = None
    # Clock at the moment the response was built (no in-flight elapsed —
    # the client ticks its own counter between requests). Client should
    # treat these as the authoritative ground truth on every refresh.
    white_clock_ms: int | None = None
    black_clock_ms: int | None = None
    # Opponent identity surfaced to the client so the Play view can label
    # the player strip ("Stockfish · 1500", "Maia 1500", "Komodo"). Mirrors
    # the persisted Game.opponent_type / opponent_strength so resumed games
    # render the same as live ones.
    opponent_type: str | None = None
    opponent_strength: int | None = None


def _persist_position(
    db: DbSession,
    game_id: uuid.UUID,
    board: chess.Board,
    move_played: chess.Move | None,
    move_san: str | None,
    eval_data: dict,
    elapsed_ms: int | None = None,
) -> None:
    pos = Position(
        game_id=game_id,
        move_number=board.fullmove_number,
        side_to_move="w" if board.turn == chess.WHITE else "b",
        fen=board.fen(),
        position_key=board.epd(),
        move_san=move_san,
        move_uci=move_played.uci() if move_played else None,
        elapsed_ms=elapsed_ms,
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
            "position_key": board.epd(),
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
        opponent_type=sess.opponent_label,
        opponent_strength=sess.opponent_strength,
        source="in-app",
        pgn=_build_pgn(sess.board, sess.user_color, sess.opponent_label, sess.opponent_strength),
        time_initial_seconds=sess.time_initial_seconds,
        time_increment_seconds=sess.time_increment_seconds,
    )
    db.add(game)
    db.flush()
    for p in sess.pending_positions:
        pos = Position(
            game_id=game.id,
            move_number=p["move_number"],
            side_to_move=p["side_to_move"],
            fen=p["fen"],
            position_key=p["position_key"],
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


def _build_pgn(
    board: chess.Board,
    user_color: chess.Color,
    opponent_label: str = "Stockfish",
    opponent_strength: int | None = None,
) -> str:
    g = chess.pgn.Game()
    # Honor custom starting positions (games spawned from /explore or
    # the repertoire "Play vs engine from here" CTA). Without setup(),
    # PGN reconstruction replays board.move_stack on top of the regular
    # starting position and trips san() with an "illegal move" assertion.
    root_fen = board.root().fen()
    if root_fen != chess.STARTING_FEN:
        g.setup(root_fen)
    # `opponent_label` is the same string we persist in Game.opponent_type
    # ("stockfish", "komodo", "maia-1500", "leela-medium") — capitalize the
    # first segment so it reads naturally in PGN viewers ("Stockfish",
    # "Komodo", "Maia-1500") instead of the lowercase resolver kind.
    raw = (opponent_label or "Stockfish")
    opponent_name = raw.capitalize() or "Engine"
    # Tack on the rating when it's a meaningful tunable — Stockfish/Komodo
    # honour UCI_Elo / Skill, so "Stockfish 1500" reads the way it should.
    # Maia's "rating" is baked into the label already ("Maia-1500"), so
    # skip it there to avoid "Maia-1500 1500".
    if opponent_strength and not raw.lower().startswith(("maia", "leela")):
        opponent_name = f"{opponent_name} {opponent_strength}"
    g.headers["Event"] = "mrblunder local"
    g.headers["White"] = "User" if user_color == chess.WHITE else opponent_name
    g.headers["Black"] = opponent_name if user_color == chess.WHITE else "User"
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
        pgn = _build_pgn(board, sess.user_color, sess.opponent_label, sess.opponent_strength)
        user_color_str = "w" if sess.user_color == chess.WHITE else "b"
    board_over = board.is_game_over(claim_draw=True)
    time_over = sess.timed_out_color is not None
    return GameStateResponse(
        id=str(sess.game_id),
        fen=board.fen(),
        user_color=user_color_str,
        pgn=pgn,
        last_user_move=last_user,
        last_engine_move=last_engine,
        user_to_move=user_to_move and not board_over and not time_over,
        legal_moves_uci=[m.uci() for m in board.legal_moves],
        is_game_over=board_over or time_over,
        coach_mode=sess.coach_mode,
        last_user_cp_loss=sess.last_user_cp_loss,
        coach_hint_available=sess.last_hint_ctx is not None,
        result=result,
        termination=termination,
        current_eval_cp=eval_cp,
        current_eval_mate=eval_mate,
        time_initial_seconds=sess.time_initial_seconds,
        time_increment_seconds=sess.time_increment_seconds,
        white_clock_ms=sess.white_clock_ms,
        black_clock_ms=sess.black_clock_ms,
        opponent_type=sess.opponent_label,
        opponent_strength=sess.opponent_strength,
    )


class GameListItem(BaseModel):
    id: str
    played_at: str
    source: str
    kind: str
    user_color: str
    opponent_type: str
    opponent_strength: int | None
    time_control: str | None
    # Fischer increment fields (v1.0.48+). null = untimed or pre-v1.0.48
    # game; the UI shows "—" for both cases.
    time_initial_seconds: int | None
    time_increment_seconds: int | None
    result: str | None
    termination: str | None
    eco_code: str | None
    opening_name: str | None
    mean_user_cp_loss: float | None
    n_user_moves_with_cpl: int


# Lichess-style category buckets (estimated_total = initial + 40*increment):
#   < 30 s         → ultraBullet (skipped — no engine support)
#   < 180 s        → bullet
#   < 480 s        → blitz
#   < 1500 s       → rapid
#   >= 1500 s      → classical
def _time_category(initial: int | None, increment: int | None) -> str:
    if initial is None:
        return "untimed"
    total = initial + 40 * (increment or 0)
    if total < 30:
        return "ultraBullet"
    if total < 180:
        return "bullet"
    if total < 480:
        return "blitz"
    if total < 1500:
        return "rapid"
    return "classical"


_TIME_CATEGORY_BOUNDS = {
    # category → (min_total_inclusive, max_total_exclusive) over `initial+40*inc`
    "untimed":   None,  # handled separately (NULL initial)
    "bullet":    (30, 180),
    "blitz":     (180, 480),
    "rapid":     (480, 1500),
    "classical": (1500, 10**9),
}


@router.get("", response_model=list[GameListItem])
def list_games(
    db: DbSession = Depends(get_db),
    limit: int = 200,
    offset: int = 0,
    source: str | None = None,
    kind: str | None = None,
    min_moves: int = 5,
    collection_id: str | None = None,
    time_category: str | None = None,
):
    if kind is not None and kind not in ("played", "study"):
        raise HTTPException(400, f"kind must be 'played' or 'study', got {kind!r}")
    if time_category is not None and time_category not in _TIME_CATEGORY_BOUNDS:
        raise HTTPException(
            400,
            f"time_category must be one of "
            f"{sorted(_TIME_CATEGORY_BOUNDS)}, got {time_category!r}",
        )
    sql = """
        WITH per_game AS (
            SELECT p.game_id,
                   CAST(AVG(CAST(mf.centipawn_loss AS NUMERIC)) AS NUMERIC(10, 2)) AS avg_user_cp_loss,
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
        SELECT g.id, g.played_at, g.source, g.kind, g.user_color, g.opponent_type,
               g.opponent_strength, g.time_control,
               g.time_initial_seconds, g.time_increment_seconds,
               g.result, g.termination,
               g.eco_code, g.opening_name,
               per_game.avg_user_cp_loss,
               COALESCE(per_game.n_user_moves_with_cpl, 0)
        FROM games g
        LEFT JOIN per_game ON per_game.game_id = g.id
        LEFT JOIN ply_counts ON ply_counts.game_id = g.id
    """
    params: dict[str, object] = {"limit": limit, "offset": offset, "min_moves": min_moves}
    if collection_id is not None:
        # Validate UUID early so a bad input returns 400 instead of a SQL error.
        try:
            uuid.UUID(collection_id)
        except ValueError:
            raise HTTPException(400, f"collection_id must be a UUID, got {collection_id!r}")
        sql += " INNER JOIN game_collections gc ON gc.game_id = g.id AND gc.collection_id = :collection_id"
        params["collection_id"] = collection_id
    sql += " WHERE COALESCE(ply_counts.plies, 0) >= :min_moves"
    if source is not None:
        sql += " AND g.source = :source"
        params["source"] = source
    if kind is not None:
        sql += " AND g.kind = :kind"
        params["kind"] = kind
    if time_category == "untimed":
        sql += " AND g.time_initial_seconds IS NULL"
    elif time_category is not None:
        lo, hi = _TIME_CATEGORY_BOUNDS[time_category]
        sql += (
            " AND g.time_initial_seconds IS NOT NULL"
            " AND (g.time_initial_seconds + 40 * COALESCE(g.time_increment_seconds, 0)) >= :tc_lo"
            " AND (g.time_initial_seconds + 40 * COALESCE(g.time_increment_seconds, 0)) <  :tc_hi"
        )
        params["tc_lo"] = lo
        params["tc_hi"] = hi
    sql += " ORDER BY g.played_at DESC LIMIT :limit OFFSET :offset"
    rows = db.execute(text(sql), params).all()
    # SQLite returns DATETIME as ISO strings via raw text() (no ORM
    # auto-coerce). It also stores UUID as a 32-hex-char CHAR with no
    # dashes — `str(uuid)` in canonical form has dashes, so the frontend
    # would see two different forms for the same id depending on which
    # endpoint surfaced it. Normalise both here.
    def _iso(v):
        return v if isinstance(v, str) else v.isoformat()

    def _uuid(v):
        if isinstance(v, uuid.UUID):
            return str(v)
        s = str(v).replace("-", "")
        try:
            return str(uuid.UUID(s)) if len(s) == 32 else str(v)
        except ValueError:
            return str(v)

    return [
        GameListItem(
            id=_uuid(r[0]),
            played_at=_iso(r[1]),
            source=r[2],
            kind=r[3],
            user_color=r[4],
            opponent_type=r[5],
            opponent_strength=r[6],
            time_control=r[7],
            time_initial_seconds=r[8],
            time_increment_seconds=r[9],
            result=r[10],
            termination=r[11],
            eco_code=r[12],
            opening_name=r[13],
            mean_user_cp_loss=float(r[14]) if r[14] is not None else None,
            n_user_moves_with_cpl=int(r[15]),
        )
        for r in rows
    ]


def _open_opponent(req: NewGameRequest):
    """Resolve the opponent engine choice → (engine, kind, label).

    `kind` drives runtime move dispatch. `label` is what we store in
    Game.opponent_type so the games list can show 'maia-1500' etc.
    """
    if req.opponent_engine == "maia":
        if not maia_available():
            raise HTTPException(
                503,
                "Maia is not available — start the API from the nix devShell "
                "(it must include lc0) and ensure .data/maia/*.pb.gz exist.",
            )
        rating = req.opponent_strength
        if rating is None or rating not in MAIA_RATINGS:
            raise HTTPException(
                400,
                f"Maia requires opponent_strength in {list(MAIA_RATINGS)}",
            )
        return open_maia(rating), "maia", f"maia-{rating}"
    if req.opponent_engine == "leela":
        if not leela_available():
            raise HTTPException(
                503,
                "Leela is not available — start the API from the nix devShell "
                "(it must include lc0) and run scripts/leela/fetch-weights.sh.",
            )
        tier = req.opponent_tier or "medium"
        if tier not in LEELA_TIERS:
            raise HTTPException(
                400, f"opponent_tier must be one of {list(LEELA_TIERS)}"
            )
        if tier not in leela_installed_tiers():
            raise HTTPException(
                503,
                f"Leela tier '{tier}' weights are not installed — "
                f"run scripts/leela/fetch-weights.sh {tier}",
            )
        return open_leela(tier, threads=2), "leela", f"leela-{tier}"
    if req.opponent_engine == "komodo":
        k_path = komodo_path_for_id(req.opponent_engine_id)
        if k_path is None:
            raise HTTPException(
                503,
                "Komodo is not installed — download it from the Engines tab "
                "(or pick a different opponent).",
            )
        try:
            engine = open_komodo(path=k_path, uci_elo=req.opponent_strength)
        except FileNotFoundError as exc:
            raise HTTPException(503, str(exc)) from exc
        # opponent_label is the persisted Game.opponent_type; "komodo" plays
        # the same role "stockfish" does for the SF branch — kept short so
        # the Games list stays readable.
        return engine, "komodo", "komodo"
    sf_path = stockfish_path_for_id(req.opponent_engine_id)
    return (
        open_stockfish(path=sf_path, uci_elo=req.opponent_strength),
        "stockfish",
        "stockfish",
    )


def _opponent_play(sess: session_module.GameSession, board: chess.Board) -> chess.Move:
    """Dispatch a move request to whichever engine kind the session uses.

    When the game has a Fischer clock and the opponent is Stockfish,
    we pass the per-side clocks + increments as a UCI-style Limit so
    Stockfish budgets its think-time the way it would in a real
    tournament. Maia plays one-shot (1 node), Leela uses its own
    fixed `leela_move_time_s` — neither is wall-clock-aware here, but
    `_consume_clock_for_mover` still drains their side of the clock
    based on the actual time they took, so the user can win on time."""
    if sess.opponent_kind == "maia":
        return maia_play_move(sess.opponent, board)
    if sess.opponent_kind == "leela":
        return leela_play_move(sess.opponent, board, time=sess.leela_move_time_s)
    clock_limit = _engine_clock_limit(sess)
    if clock_limit is not None:
        return sess.opponent.play(board, clock_limit).move
    return play_move(sess.opponent, board, depth=OPPONENT_DEPTH)


def _consume_clock_for_mover(
    sess: session_module.GameSession, mover_color: chess.Color
) -> int | None:
    """Apply the wall time spent since `last_move_at` to the mover's
    clock and add back the Fischer increment. Returns the elapsed time
    in ms (None for untimed games). Also stamps `last_move_at` to now
    so the next ply measures from the right baseline.

    Mutates sess in-place. Caller checks `sess.timed_out_color` afterwards
    to see if the move triggered a flag-fall."""
    if sess.time_initial_seconds is None:
        return None
    now = time.monotonic()
    last = sess.last_move_at if sess.last_move_at is not None else now
    elapsed_ms = max(0, int((now - last) * 1000))
    inc_ms = (sess.time_increment_seconds or 0) * 1000

    if mover_color == chess.WHITE:
        new_clock = (sess.white_clock_ms or 0) - elapsed_ms
        if new_clock <= 0:
            sess.white_clock_ms = 0
            sess.timed_out_color = "w"
        else:
            sess.white_clock_ms = new_clock + inc_ms
    else:
        new_clock = (sess.black_clock_ms or 0) - elapsed_ms
        if new_clock <= 0:
            sess.black_clock_ms = 0
            sess.timed_out_color = "b"
        else:
            sess.black_clock_ms = new_clock + inc_ms

    sess.last_move_at = now
    return elapsed_ms


def _engine_clock_limit(
    sess: session_module.GameSession,
) -> chess.engine.Limit | None:
    """Build a `chess.engine.Limit` honoring the per-side clock if the
    game has time control; None falls back to the engine kind's default
    (depth-based for Stockfish, time-based for Leela).

    We pick an explicit per-move time budget rather than handing the
    raw `wtime/btime/winc/binc` over to UCI. Stockfish's clock-mode
    time management combines poorly with `UCI_LimitStrength=true` —
    in practice it burns 50s on the first move of a 10+0 game even at
    1500 Elo. The simple budget below (`clock/30 + 0.5*increment`,
    capped at 5 seconds) keeps the engine snappy without giving the
    user an unfair advantage, since the clock still drains by wall
    time anyway."""
    if sess.time_initial_seconds is None:
        return None
    color = sess.board.turn
    clock_ms = sess.white_clock_ms if color == chess.WHITE else sess.black_clock_ms
    inc_s = float(sess.time_increment_seconds or 0)
    remaining_s = max(0.1, (clock_ms or 0) / 1000.0)
    # Burn ~1/30 of remaining clock plus half the increment per move.
    # Cap to 5s so even classical games don't make the user wait too
    # long; floor to 0.1s so flag-falling positions still resolve.
    budget = max(0.1, min(5.0, remaining_s / 30.0 + inc_s * 0.5))
    return chess.engine.Limit(time=budget)


@router.post("", response_model=GameStateResponse)
def new_game(req: NewGameRequest, db: DbSession = Depends(get_db)):
    """Start a new game in memory only; the DB row is materialized lazily on
    the first user move (see `_persist_session` in `make_move`). This avoids
    leaving 'opened then closed' empty games in the DB."""
    try:
        board = chess.Board(req.starting_fen) if req.starting_fen else chess.Board()
    except ValueError as exc:
        raise HTTPException(400, f"invalid starting_fen: {exc}") from exc
    user_color = chess.WHITE if req.user_color == "w" else chess.BLACK

    opponent, kind, label = _open_opponent(req)
    # analyzer always Stockfish at full strength regardless of opponent
    analyzer = open_stockfish()
    # Time control. Pair must be both non-null or both null; treat any
    # half-specification as "untimed" so the clock state stays consistent.
    if req.time_initial_seconds and req.time_initial_seconds > 0:
        time_initial = req.time_initial_seconds
        time_increment = (
            req.time_increment_seconds
            if req.time_increment_seconds and req.time_increment_seconds >= 0
            else 0
        )
        starting_clock_ms = time_initial * 1000
    else:
        time_initial = None
        time_increment = None
        starting_clock_ms = None

    sess = session_module.GameSession(
        game_id=uuid.uuid4(),
        board=board,
        user_color=user_color,
        opponent=opponent,
        analyzer=analyzer,
        opponent_strength=req.opponent_strength,
        opponent_kind=kind,
        opponent_label=label,
        leela_move_time_s=req.leela_move_time_s,
        coach_mode=req.coach_mode,
        time_initial_seconds=time_initial,
        time_increment_seconds=time_increment,
        white_clock_ms=starting_clock_ms,
        black_clock_ms=starting_clock_ms,
        last_move_at=(
            time.monotonic() if time_initial is not None else None
        ),
    )

    # stage starting position with its eval
    eval_data = analyze_position(analyzer, board, depth=ANALYZER_DEPTH)
    _stage_position(sess, board, None, None, eval_data)

    last_engine_uci: str | None = None

    if req.start_moves:
        # Replay the requested opening variation. We analyze each resulting
        # position so the eval bar / history are immediately useful, and we
        # stage everything onto the session (still no DB persist until the
        # user actually plays — keeps the "opened-then-closed" guard intact).
        for uci in req.start_moves:
            try:
                mv = chess.Move.from_uci(uci)
            except (ValueError, chess.InvalidMoveError) as exc:
                raise HTTPException(400, f"bad start_move {uci!r}: {exc}") from exc
            if mv not in board.legal_moves:
                raise HTTPException(
                    400, f"start_move {uci!r} not legal in resulting position"
                )
            san = board.san(mv)
            board.push(mv)
            eval_data = analyze_position(analyzer, board, depth=ANALYZER_DEPTH)
            _stage_position(sess, board, mv, san, eval_data)
        # If the engine is to move after the replay, let it move once so the
        # user sees a turn cleanly handed back to them.
        if board.turn != user_color and not board.is_game_over(claim_draw=True):
            engine_move = _opponent_play(sess, board)
            san = board.san(engine_move)
            board.push(engine_move)
            eval_data = analyze_position(analyzer, board, depth=ANALYZER_DEPTH)
            _stage_position(sess, board, engine_move, san, eval_data)
            last_engine_uci = engine_move.uci()
    elif user_color == chess.BLACK:
        engine_move = _opponent_play(sess, board)
        san = board.san(engine_move)
        board.push(engine_move)
        eval_data = analyze_position(analyzer, board, depth=ANALYZER_DEPTH)
        _stage_position(sess, board, engine_move, san, eval_data)
        last_engine_uci = engine_move.uci()

    # Reset the clock timestamp so the setup work above (start_moves
    # replay + engine auto first move when user is black) doesn't get
    # billed to the player who's about to move. Without this the user
    # could start their first move already behind on time.
    if sess.time_initial_seconds is not None:
        sess.last_move_at = time.monotonic()

    session_module.add(sess)

    persisted_game: Game | None = None
    if req.persist_immediately:
        persisted_game = _persist_session(sess, db)
        db.commit()

    return _state_response(sess, persisted_game, db, last_engine=last_engine_uci)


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

        # Snapshot the move-stack depth so we can roll back in-memory state
        # if the engine fails partway (e.g. Leela TimeoutError). Without this
        # rollback, sess.board advances but the client never sees the new
        # position and every subsequent move comes back "illegal".
        prev_move_count = len(sess.board.move_stack)

        try:
            # Charge the user's clock for the wall time spent on this
            # move. Returns None for untimed games. If the deduction
            # would flag-fall we still play the move (it was legal) and
            # let the termination check below close out as time-loss.
            user_color_for_clock = sess.board.turn  # before push
            user_elapsed_ms = _consume_clock_for_mover(sess, user_color_for_clock)

            # apply user move
            user_san = sess.board.san(user_move)
            sess.board.push(user_move)
            eval_data = analyze_position(sess.analyzer, sess.board, depth=ANALYZER_DEPTH)
            fen_after = sess.board.fen()
            _persist_position(
                db, game_id, sess.board, user_move, user_san, eval_data,
                elapsed_ms=user_elapsed_ms,
            )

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
                        persona=_coach_persona_from_db(db),
                        user_rating=_user_rating_for_coach(),
                    )

            last_engine_uci: str | None = None

            # If the user just flagged, skip the engine reply — the
            # game is over on time and the rest of the move endpoint
            # falls through to the result-writing branch below.
            if sess.timed_out_color is None and not sess.board.is_game_over(claim_draw=True):
                engine_color_for_clock = sess.board.turn  # before push
                engine_move = _opponent_play(sess, sess.board)
                engine_elapsed_ms = _consume_clock_for_mover(sess, engine_color_for_clock)
                engine_san = sess.board.san(engine_move)
                sess.board.push(engine_move)
                eval_data = analyze_position(sess.analyzer, sess.board, depth=ANALYZER_DEPTH)
                _persist_position(
                    db, game_id, sess.board, engine_move, engine_san, eval_data,
                    elapsed_ms=engine_elapsed_ms,
                )
                last_engine_uci = engine_move.uci()

            game = db.get(Game, game_id)
            if game is None:
                raise HTTPException(500, "game record missing")
            game.pgn = _build_pgn(sess.board, sess.user_color, sess.opponent_label, sess.opponent_strength)
            term = _termination(sess.board)
            if term is not None:
                game.result, game.termination = term
            elif sess.timed_out_color is not None:
                # Whoever flagged loses; opponent wins. "1/2-1/2" if the
                # winner couldn't theoretically deliver mate is a
                # FIDE-ish niche we skip — engine + king can always mate
                # in practice for our purposes.
                game.result = "0-1" if sess.timed_out_color == "w" else "1-0"
                game.termination = "time"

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
        except HTTPException:
            # Typed error: keep status code, but unwind in-memory + DB.
            while len(sess.board.move_stack) > prev_move_count:
                sess.board.pop()
            db.rollback()
            raise
        except Exception as exc:
            # Engine crash/timeout, persistence error, anything else.
            # Roll the in-memory board and the DB back to the pre-move state
            # so the next client request sees the same position the user is
            # looking at. Without this, a Leela TimeoutError leaves sess.board
            # one move ahead and every retry comes back "illegal move".
            logger.exception("make_move failed for game %s", game_id)
            while len(sess.board.move_stack) > prev_move_count:
                sess.board.pop()
            db.rollback()
            raise HTTPException(
                503,
                f"engine error ({type(exc).__name__}): your move was rolled back. "
                "Try again, or pick a faster engine (lower Leela tier / shorter move time / Stockfish).",
            ) from exc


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


@router.delete("/{game_id}", status_code=204)
def delete_game(game_id: uuid.UUID, db: DbSession = Depends(get_db)):
    """Hard-delete a game and everything attached.

    Cascades via FK ON DELETE CASCADE to: positions → (evaluations,
    move_features, training_attempts), game_reviews, game_collections.
    Also evicts any live in-memory session so a half-played game can't
    keep a closed engine handle around.
    """
    game = db.get(Game, game_id)
    if game is None:
        raise HTTPException(404, "game not found")
    # Drop the in-memory session first; if the DB delete fails the engine
    # handle is gone but the row stays, which is recoverable. The opposite
    # (row gone, session still serving moves for a missing id) is not.
    session_module.remove(game_id)
    db.delete(game)
    db.commit()


class BulkDeleteRequest(BaseModel):
    ids: list[uuid.UUID]


class BulkDeleteResponse(BaseModel):
    deleted: int
    missing: int


@router.post("/bulk-delete", response_model=BulkDeleteResponse)
def bulk_delete_games(
    body: BulkDeleteRequest, db: DbSession = Depends(get_db)
) -> BulkDeleteResponse:
    """Bulk-delete a batch of games. Same cascade as DELETE /{id}, but
    issued in a single transaction so the SQLite case stays fast for
    50-id selections (separate POSTs would each open a transaction).

    Returns counts so the UI can tell the user how many actually
    landed — missing ids are not an error.
    """
    if not body.ids:
        return BulkDeleteResponse(deleted=0, missing=0)
    games = db.execute(
        select(Game).where(Game.id.in_(body.ids))
    ).scalars().all()
    found = {g.id for g in games}
    missing = sum(1 for i in body.ids if i not in found)
    for g in games:
        session_module.remove(g.id)
        db.delete(g)
    db.commit()
    return BulkDeleteResponse(deleted=len(games), missing=missing)


class AnalyzeStatusResponse(BaseModel):
    status: str  # 'none' | 'pending' | 'running' | 'completed' | 'failed'
    total_positions: int = 0
    analyzed_positions: int = 0
    error: str | None = None
    started_at: str | None = None
    completed_at: str | None = None


class AnalyzeRequest(BaseModel):
    # Frontend sends the preset name; backend resolves it to engine params.
    # Unknown / missing → DEFAULT_PRESET (currently "balanced").
    preset: str | None = None


@router.post("/{game_id}/analyze")
def trigger_analysis(
    game_id: uuid.UUID,
    background_tasks: BackgroundTasks,
    db: DbSession = Depends(get_db),
    req: AnalyzeRequest | None = None,
):
    if db.get(Game, game_id) is None:
        raise HTTPException(404, "game not found")

    existing = _analysis_progress.get(game_id)
    if existing is not None and existing.status == "running":
        raise HTTPException(409, "analysis already in progress")

    preset_name = (req.preset if req else None) or DEFAULT_PRESET
    params = ANALYSIS_PRESETS.get(preset_name) or ANALYSIS_PRESETS[DEFAULT_PRESET]

    progress = AnalysisProgress(game_id=game_id)
    _analysis_progress[game_id] = progress

    def _run() -> None:
        analyze_game(game_id, progress, **params)

    background_tasks.add_task(_run)
    return {"status": "started", "game_id": str(game_id), "preset": preset_name}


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
    # When supplied, restrict the batch to these specific game ids.
    # Used by the "Analyze selected games" UI flow on /games.
    game_ids: list[str] | None = None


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

    parsed_ids: list[uuid.UUID] | None = None
    if req.game_ids:
        try:
            parsed_ids = [uuid.UUID(s) for s in req.game_ids]
        except ValueError as exc:
            raise HTTPException(400, f"invalid game_id in selection: {exc}") from exc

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
            game_ids=parsed_ids,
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
    persona: CoachPersona = Depends(get_coach_persona),
):
    if db.get(Game, game_id) is None:
        raise HTTPException(404, "game not found")
    review = generate_post_game_review(game_id, _review_llm(llm), persona=persona)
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


class ExplainOpponentResponse(BaseModel):
    game_id: str
    ply: int
    san_played: str
    eval_before: int | None
    eval_after: int | None
    explanation: str


def _opponent_descriptor_for_game(game: Game):
    """Map a Game row to an OpponentDescriptor for the coach prompt."""
    strength = getattr(game, "opponent_strength", None)
    engine = getattr(game, "opponent_engine", None) or "stockfish"
    key = f"{engine}-{strength}" if strength is not None else engine
    return describe_opponent(key)


@router.post(
    "/{game_id}/explain-opponent",
    response_model=ExplainOpponentResponse,
)
def explain_opponent_move(
    game_id: uuid.UUID,
    ply: int,
    db: DbSession = Depends(get_db),
    llm: LLMClient = Depends(get_llm),
):
    """Coach explanation of the opponent's move at half-move index `ply`
    (the move that *led to* positions[ply] in the recorded game)."""
    game = db.get(Game, game_id)
    if game is None:
        raise HTTPException(404, "game not found")

    positions = (
        db.query(Position)
        .filter(Position.game_id == game_id)
        .order_by(Position.id.asc())
        .all()
    )
    if ply < 1 or ply >= len(positions):
        raise HTTPException(400, f"ply {ply} out of range (1..{len(positions) - 1})")

    pos_after = positions[ply]
    pos_before = positions[ply - 1]
    if not pos_after.move_uci:
        raise HTTPException(400, "no move recorded at that ply")

    mover = "w" if pos_after.side_to_move == "b" else "b"
    if mover == game.user_color:
        raise HTTPException(
            400,
            "that ply was played by the user, not the opponent — "
            "use the reactive-hint endpoint instead",
        )

    try:
        board_before = chess.Board(pos_before.fen)
        move = chess.Move.from_uci(pos_after.move_uci)
    except (ValueError, AssertionError) as exc:
        raise HTTPException(500, f"bad stored position: {exc}") from exc

    engine = open_stockfish(threads=2)
    try:
        multipv_before = _analyse_multipv(
            engine, board_before, depth=ANALYZER_DEPTH, multipv=3
        )
        board_after = board_before.copy(stack=False)
        board_after.push(move)
        multipv_after = _analyse_multipv(
            engine, board_after, depth=ANALYZER_DEPTH, multipv=1
        )
    finally:
        engine.quit()

    descriptor = _opponent_descriptor_for_game(game)
    ctx = build_opponent_move_context(
        board_before=board_before,
        move=move,
        multipv_before=multipv_before,
        multipv_after=multipv_after,
        opponent=descriptor,
        opponent_rating=game.opponent_strength,
    )
    text = generate_opponent_explanation(ctx, llm)

    return ExplainOpponentResponse(
        game_id=str(game_id),
        ply=ply,
        san_played=ctx.san_played,
        eval_before=multipv_before.get("eval_cp"),
        eval_after=multipv_after.get("eval_cp"),
        explanation=text,
    )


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
    # Eval of the position BEFORE this move was played — i.e. what the
    # side that just moved actually had on the board. Lets the review UI
    # show "you should have played X instead" arrows + alternative-line
    # multipv. Sourced from the previous position's Evaluation row.
    best_move_before_uci: str | None = None
    multipv_before: list | None = None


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
    turning_points: list[int]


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
        ev = evals.get(pos.id)        # eval AFTER this move (= opponent's POV)
        prev_ev = evals.get(prev.id)  # eval BEFORE this move (= what the mover should have played)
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
                best_move_before_uci=prev_ev.best_move_uci if prev_ev else None,
                multipv_before=prev_ev.multipv if prev_ev and prev_ev.multipv else None,
            )
        )

    # Turning points: same selection criterion as coach/context.find_turning_points
    # — the LLM coach sees exactly these moves in its prompt, so highlighting
    # them on the chart matches what the review text actually discusses.
    tp_candidates = [
        m for m in moves
        if m.by_user
        and m.classification in ("inaccuracy", "mistake", "blunder")
        and m.centipawn_loss is not None
    ]
    tp_candidates.sort(key=lambda m: m.centipawn_loss or 0, reverse=True)
    turning_points = sorted(m.ply for m in tp_candidates[:DEFAULT_TURNING_POINT_LIMIT])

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
        turning_points=turning_points,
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


# --- Show-hint (Chess.com style): Stockfish best move for current position --

class HintMoveResponse(BaseModel):
    from_square: str   # e.g. "e2"
    to_square: str     # e.g. "e4"
    uci: str           # e.g. "e2e4"
    san: str           # e.g. "e4"
    eval_cp: int | None
    eval_mate: int | None
    depth: int


@router.get("/{game_id}/hint", response_model=HintMoveResponse)
def show_hint_move(game_id: uuid.UUID):
    """Stockfish best move for the current live position.

    Deterministic, no LLM. Powers the progressive 'Show hint' affordance
    in the in-game sidebar (piece highlight → arrow).
    """
    sess = session_module.get(game_id)
    if sess is None:
        raise HTTPException(404, "no live session for this game")
    with sess.lock:
        if sess.board.is_game_over(claim_draw=True):
            raise HTTPException(409, "game is over")
        if not sess.board.legal_moves:
            raise HTTPException(409, "no legal moves")
        eval_data = analyze_position(
            sess.analyzer, sess.board, depth=ANALYZER_DEPTH
        )
        best_uci = eval_data.get("best_move_uci")
        if not best_uci:
            raise HTTPException(500, "engine returned no best move")
        move = chess.Move.from_uci(best_uci)
        san = sess.board.san(move)
    return HintMoveResponse(
        from_square=best_uci[:2],
        to_square=best_uci[2:4],
        uci=best_uci,
        san=san,
        eval_cp=eval_data.get("eval_cp"),
        eval_mate=eval_data.get("eval_mate"),
        depth=eval_data.get("depth", ANALYZER_DEPTH),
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
    persona: CoachPersona,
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
        ctx = build_inplay_context(
            sess.board,
            multipv_data,
            persona=persona,
            user_rating=_user_rating_for_coach(),
        )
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
def coach_idea(
    game_id: uuid.UUID,
    llm: LLMClient = Depends(get_llm),
    persona: CoachPersona = Depends(get_coach_persona),
):
    """Idea-level hint: names a theme/motif, NOT a specific move."""
    return _run_inplay_coach(
        game_id, llm, persona, depth=COACH_INPLAY_DEPTH, generator=generate_idea
    )


@router.post("/{game_id}/coach/help", response_model=CoachInplayResponse)
def coach_help(
    game_id: uuid.UUID,
    llm: LLMClient = Depends(get_llm),
    persona: CoachPersona = Depends(get_coach_persona),
):
    """Concrete move + reasoning."""
    return _run_inplay_coach(
        game_id, llm, persona, depth=COACH_INPLAY_DEPTH, generator=generate_move_help
    )


@router.post("/{game_id}/coach/analyze-position", response_model=CoachInplayResponse)
def coach_analyze_position(
    game_id: uuid.UUID,
    llm: LLMClient = Depends(get_llm),
    persona: CoachPersona = Depends(get_coach_persona),
):
    """Deeper analysis: structured multi-paragraph commentary."""
    return _run_inplay_coach(
        game_id, llm, persona, depth=COACH_DEEP_DEPTH, generator=generate_position_analysis
    )


# ---------- Variation tree + annotations (task #2) ----------
# Source of truth: `Game.pgn` (TEXT). python-chess parses/serializes
# nested variations, NAGs and comments natively, so no schema change
# is needed. See `mrblunder.analysis.pgn_tree` for the helper layer.
# V1: NAG/comment editing only on the mainline; new variations only at
# the top level. Storage is fully nested-capable for later iterations.

class AnnotationUpdate(BaseModel):
    # `nag=0` clears the move-quality NAG; `nag=None` leaves it alone.
    nag: int | None = None
    # Empty string clears; None leaves alone.
    comment: str | None = None


class VariationCreate(BaseModel):
    after_ply: int = Field(ge=0)
    moves_uci: list[str] = Field(min_length=1)
    comment: str | None = None


class PgnTreeResponse(BaseModel):
    mainline: list[dict]
    variations: list[dict]


class VariationCreateResponse(BaseModel):
    variation_id: int


def _save_pgn(db: DbSession, game: Game, new_pgn: str) -> None:
    game.pgn = new_pgn
    db.commit()


@router.get("/{game_id}/pgn-tree", response_model=PgnTreeResponse)
def get_pgn_tree(game_id: uuid.UUID, db: DbSession = Depends(get_db)):
    game = db.get(Game, game_id)
    if game is None:
        raise HTTPException(404, "game not found")
    try:
        tree = pgn_tree.parse_tree(game.pgn or "")
    except pgn_tree.PgnTreeError as exc:
        raise HTTPException(500, f"pgn parse error: {exc}") from exc
    return PgnTreeResponse(**tree.to_dict())


@router.put("/{game_id}/annotations/{ply}", response_model=PgnTreeResponse)
def set_mainline_annotation(
    game_id: uuid.UUID,
    ply: int,
    body: AnnotationUpdate,
    db: DbSession = Depends(get_db),
):
    game = db.get(Game, game_id)
    if game is None:
        raise HTTPException(404, "game not found")
    try:
        new_pgn = pgn_tree.set_annotation(
            game.pgn or "", ply, body.nag, body.comment
        )
    except pgn_tree.PgnTreeError as exc:
        raise HTTPException(400, str(exc)) from exc
    _save_pgn(db, game, new_pgn)
    return PgnTreeResponse(**pgn_tree.parse_tree(new_pgn).to_dict())


@router.post("/{game_id}/variations", response_model=VariationCreateResponse)
def create_variation(
    game_id: uuid.UUID,
    body: VariationCreate,
    db: DbSession = Depends(get_db),
):
    game = db.get(Game, game_id)
    if game is None:
        raise HTTPException(404, "game not found")
    try:
        new_pgn, var_id = pgn_tree.add_variation(
            game.pgn or "", body.after_ply, body.moves_uci, body.comment
        )
    except pgn_tree.PgnTreeError as exc:
        raise HTTPException(400, str(exc)) from exc
    _save_pgn(db, game, new_pgn)
    return VariationCreateResponse(variation_id=var_id)


@router.delete("/{game_id}/variations/{var_id}", status_code=204)
def delete_variation(
    game_id: uuid.UUID,
    var_id: int,
    db: DbSession = Depends(get_db),
):
    game = db.get(Game, game_id)
    if game is None:
        raise HTTPException(404, "game not found")
    try:
        new_pgn = pgn_tree.delete_variation(game.pgn or "", var_id)
    except pgn_tree.PgnTreeError as exc:
        raise HTTPException(400, str(exc)) from exc
    _save_pgn(db, game, new_pgn)
    return None
