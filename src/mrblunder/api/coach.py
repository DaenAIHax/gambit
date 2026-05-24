"""Coach endpoints that don't depend on a stored game.

Sibling of `api/games.py` — same LLM, same Stockfish pipeline, but
accepts an arbitrary position + move + opponent label. Useful for
explaining moves seen outside Mr Blunder (Lichess screenshots, PGN pasted
from elsewhere, etc.).
"""

from __future__ import annotations

import logging

import chess
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from mrblunder.analysis.post_game import _analyse_multipv
from mrblunder.coach import (
    CoachPersona,
    LLMClient,
    build_opponent_move_context,
    describe_opponent,
    generate_opponent_explanation,
)
from mrblunder.engines import open_stockfish

from .games import (  # share the same LLM singleton wired by main.py
    get_coach_persona,
    get_llm,
    get_llm_router,
)

logger = logging.getLogger(__name__)

router = APIRouter()

EXPLAIN_DEPTH = 18


class CoachStatusResponse(BaseModel):
    available: bool
    provider: str
    model: str
    reason: str | None = None


_PROVIDER_BY_CLIENT: dict[str, str] = {
    "AnthropicClient": "anthropic",
    "GeminiClient": "gemini",
    "OpenAIClient": "openai",
    "OllamaClient": "ollama",
    "MockLLMClient": "mock",
}


@router.get("/status", response_model=CoachStatusResponse)
def coach_status() -> CoachStatusResponse:
    """Is the coach LLM actually wired to something usable?

    Reads from the in-memory router (no DB). When the active client is
    `MockLLMClient` the coach surfaces stub text, so the frontend should
    disable LLM-triggering buttons and point the user to /settings.
    """
    router_obj = get_llm_router()
    client = router_obj.inner
    client_name = type(client).__name__
    provider = _PROVIDER_BY_CLIENT.get(client_name, client_name.lower())
    is_mock = client_name == "MockLLMClient"
    return CoachStatusResponse(
        available=not is_mock,
        provider=provider,
        model=router_obj.model_name,
        reason=(
            "Coach LLM not configured. Open Settings and add an API key "
            "(Anthropic / Gemini / OpenAI), or start Ollama locally."
            if is_mock else None
        ),
    )


class ExplainOpponentMoveRequest(BaseModel):
    fen_before: str
    move_uci: str
    # Free-form label for the opponent. Recognized shorthands:
    #   "stockfish-2200", "maia-1500", "leela-medium", ...
    # Anything else is passed through verbatim (e.g. "LeelaKnightOdds").
    opponent_label: str | None = None


class ExplainOpponentMoveResponse(BaseModel):
    san_played: str
    opponent_label: str
    eval_before: int | None
    eval_after: int | None
    explanation: str


@router.post("/explain-opponent-move", response_model=ExplainOpponentMoveResponse)
def explain_opponent_move(
    req: ExplainOpponentMoveRequest,
    llm: LLMClient = Depends(get_llm),
    persona: CoachPersona = Depends(get_coach_persona),
):
    try:
        board_before = chess.Board(req.fen_before)
    except ValueError as exc:
        raise HTTPException(400, f"invalid FEN: {exc}") from exc
    try:
        move = chess.Move.from_uci(req.move_uci)
    except ValueError as exc:
        raise HTTPException(400, f"invalid UCI move: {exc}") from exc
    if move not in board_before.legal_moves:
        raise HTTPException(400, "move is not legal in the given position")

    label = req.opponent_label or "Unknown opponent"
    # If the label looks like a known shorthand, treat it as opponent_type;
    # otherwise pass it as a free-form label.
    raw = label.lower().strip()
    known_prefixes = ("stockfish", "maia", "leela")
    if raw.startswith(known_prefixes):
        descriptor = describe_opponent(label)
    else:
        descriptor = describe_opponent(None, free_label=label)

    engine = open_stockfish(threads=2)
    try:
        multipv_before = _analyse_multipv(
            engine, board_before, depth=EXPLAIN_DEPTH, multipv=3
        )
        board_after = board_before.copy(stack=False)
        board_after.push(move)
        multipv_after = _analyse_multipv(
            engine, board_after, depth=EXPLAIN_DEPTH, multipv=1
        )
    finally:
        engine.quit()

    ctx = build_opponent_move_context(
        board_before=board_before,
        move=move,
        multipv_before=multipv_before,
        multipv_after=multipv_after,
        opponent=descriptor,
        persona=persona,
    )
    text = generate_opponent_explanation(ctx, llm)

    return ExplainOpponentMoveResponse(
        san_played=ctx.san_played,
        opponent_label=descriptor.label,
        eval_before=multipv_before.get("eval_cp"),
        eval_after=multipv_after.get("eval_cp"),
        explanation=text,
    )
