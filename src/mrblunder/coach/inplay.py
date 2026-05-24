"""On-demand in-game coach helpers.

Three flavours, all driven by the user clicking a button mid-game:

- `generate_idea`              — 1-2 sentences, idea/motif only, NO move
- `generate_move_help`         — 2-3 sentences, names the move + why
- `generate_position_analysis` — multi-paragraph structured analysis

All three share the same context builder (`build_inplay_context`) which
runs Stockfish at the requested depth/multipv on the current board and
hands the LLM a ranked candidates block.
"""

from __future__ import annotations

from dataclasses import dataclass

import chess
import chess.engine

from mrblunder.analysis.maia_judge import format_maia_line, judge_position
from mrblunder.analysis.motifs import detect_motifs, format_motifs_line  # legacy export
from mrblunder.analysis.tactical_facts import build_tactical_facts, format_tactical_block

from .llm import LLMClient
from .persona import DEFAULT_PERSONA, CoachPersona
from .prompts import (
    IDEA_SYSTEM,
    IDEA_USER_TEMPLATE,
    MOVE_HELP_SYSTEM,
    MOVE_HELP_USER_TEMPLATE,
    POSITION_ANALYSIS_SYSTEM,
    POSITION_ANALYSIS_USER_TEMPLATE,
)


@dataclass
class InplayContext:
    fen: str
    side_to_move: str  # "white" | "black"
    eval_text: str     # human-friendly e.g. "+0.42" or "M5" or "0.00"
    depth: int
    n_pv: int
    candidates_block: str
    persona: CoachPersona
    motifs: list[str]
    maia_line: str = ""
    tactical_block: str = ""


def _format_eval(cp: int | None, mate: int | None) -> str:
    if mate is not None:
        return f"M{mate}" if mate > 0 else f"-M{abs(mate)}"
    if cp is None:
        return "?"
    sign = "+" if cp >= 0 else ""
    return f"{sign}{cp / 100:.2f}"


def _candidate_block(
    board: chess.Board, multipv_entries: list[dict], max_pv_plies: int = 6
) -> str:
    """Render the engine's top-N candidates as a small numbered block.

    Each line: `1. Nf3   eval +0.32   line: Nf3 d5 d4 Nf6`
    Lines (PVs) are converted UCI → SAN against a copy of the live board.
    """
    if not multipv_entries:
        return "(no candidates)"

    lines: list[str] = []
    for entry in multipv_entries:
        move_uci = entry.get("move_uci") or ""
        eval_text = _format_eval(entry.get("eval_cp"), entry.get("eval_mate"))
        san_first = "?"
        san_pv: list[str] = []
        if move_uci:
            try:
                first = chess.Move.from_uci(move_uci)
                san_first = board.san(first)
            except (ValueError, AssertionError):
                san_first = move_uci
        # build SAN PV by walking a board copy
        b = board.copy(stack=False)
        for uci in entry.get("pv", [])[:max_pv_plies]:
            try:
                m = chess.Move.from_uci(uci)
                san_pv.append(b.san(m))
                b.push(m)
            except (ValueError, AssertionError):
                break
        pv_str = " ".join(san_pv) if san_pv else "(no line)"
        lines.append(
            f"{entry.get('rank', '?')}. {san_first}   eval {eval_text}   line: {pv_str}"
        )
    return "\n".join(lines)


def build_inplay_context(
    board: chess.Board,
    multipv_data: dict,
    *,
    persona: CoachPersona = DEFAULT_PERSONA,
    user_rating: int | None = None,
) -> InplayContext:
    # On-demand hints have no last_move context (the user is mid-think,
    # no move has just been played), so discovered_attack stays off here.
    facts = build_tactical_facts(board)
    motifs = facts.raw_labels
    tactical_block = format_tactical_block(facts)
    maia_line = ""
    if user_rating is not None:
        try:
            cands = judge_position(board.fen(), user_rating, k=3)
            maia_line = format_maia_line(cands, user_rating, role="you")
        except Exception:  # noqa: BLE001 — best-effort, must not block the hint
            maia_line = ""
    return InplayContext(
        fen=board.fen(),
        side_to_move="white" if board.turn == chess.WHITE else "black",
        eval_text=_format_eval(multipv_data.get("eval_cp"), multipv_data.get("eval_mate")),
        depth=int(multipv_data.get("depth") or 0),
        n_pv=len(multipv_data.get("multipv") or []),
        candidates_block=_candidate_block(board, multipv_data.get("multipv") or []),
        persona=persona,
        motifs=motifs,
        maia_line=maia_line,
        tactical_block=tactical_block,
    )


def _build_messages(
    ctx: InplayContext, system_template: str, user_template: str
) -> list[dict[str, str]]:
    p = ctx.persona
    system = system_template.format(
        name=p.name,
        tone=p.tone,
        style=p.style_notes,
        language=p.language,
    )
    user = user_template.format(
        fen=ctx.fen,
        side_to_move=ctx.side_to_move,
        eval_text=ctx.eval_text,
        depth=ctx.depth,
        n_pv=ctx.n_pv,
        candidates_block=ctx.candidates_block,
        tactical_block=ctx.tactical_block,
        maia_line=ctx.maia_line,
    )
    return [
        {"role": "system", "content": system},
        {"role": "user", "content": user},
    ]


def build_idea_messages(ctx: InplayContext) -> list[dict[str, str]]:
    return _build_messages(ctx, IDEA_SYSTEM, IDEA_USER_TEMPLATE)


def build_move_help_messages(ctx: InplayContext) -> list[dict[str, str]]:
    return _build_messages(ctx, MOVE_HELP_SYSTEM, MOVE_HELP_USER_TEMPLATE)


def build_position_analysis_messages(ctx: InplayContext) -> list[dict[str, str]]:
    return _build_messages(ctx, POSITION_ANALYSIS_SYSTEM, POSITION_ANALYSIS_USER_TEMPLATE)


def generate_idea(ctx: InplayContext, llm: LLMClient) -> str:
    return llm.generate(build_idea_messages(ctx), temperature=0.7, max_tokens=180)


def generate_move_help(ctx: InplayContext, llm: LLMClient) -> str:
    return llm.generate(build_move_help_messages(ctx), temperature=0.5, max_tokens=300)


def generate_position_analysis(ctx: InplayContext, llm: LLMClient) -> str:
    return llm.generate(
        build_position_analysis_messages(ctx), temperature=0.6, max_tokens=600
    )
