"""Coach pipeline for explaining an opponent's move.

Sibling of `inplay.py` and `context.py` — same shape (Stockfish multipv
→ structured context → LLM prompt) but the framing is different:

- The user did NOT play this move. So we don't talk about "your mistake".
- The opponent might be a human-style net (Maia), a strong neural engine
  (Leela), a CPU Stockfish at fixed Elo, or a specialized handicap bot
  (LeelaKnightOdds & co.). Each optimizes a different objective, and the
  prompt has to give the LLM enough context to explain the move in its
  *own* terms instead of grading it against Stockfish.

Entry points:
    describe_opponent(opponent_type, opponent_label)
        → OpponentDescriptor (free-form context string + short label)
    build_opponent_move_context(...)
        → OpponentMoveContext (ready for the LLM)
    generate_opponent_explanation(ctx, llm)
        → str
"""

from __future__ import annotations

from dataclasses import dataclass

import chess

from mrblunder.analysis.maia_judge import format_maia_line, judge_position
from mrblunder.analysis.tactical_facts import build_tactical_facts, format_tactical_block

from .inplay import _candidate_block, _format_eval
from .llm import LLMClient
from .persona import DEFAULT_PERSONA, CoachPersona
from .prompts import OPPONENT_MOVE_SYSTEM, OPPONENT_MOVE_USER_TEMPLATE


@dataclass
class OpponentDescriptor:
    label: str          # short human label e.g. "Maia 1500", "Leela (medium)"
    context_block: str  # multi-line block describing how this opponent plays
    rating: int | None = None  # extracted from opponent_type when numeric


def describe_opponent(
    opponent_type: str | None,
    *,
    free_label: str | None = None,
) -> OpponentDescriptor:
    """Map a stored `Game.opponent_type` (or a free-form label) to a coach
    context block. Recognized prefixes:

        stockfish-{elo}       → Stockfish at UCI_Elo {elo}
        maia-{rating}         → Maia rating bot (human-style)
        leela-{tier}          → strong Leela network (small/medium/big)

    Anything else is treated as a free-form opponent description (useful
    for "I'm playing LeelaKnightOdds on Lichess, explain its move").
    """
    label = (free_label or opponent_type or "Unknown opponent").strip()
    raw = (opponent_type or "").lower().strip()

    if raw.startswith("stockfish"):
        elo = raw.split("-", 1)[1] if "-" in raw else "full strength"
        try:
            numeric_rating = int(elo)
        except ValueError:
            numeric_rating = None
        return OpponentDescriptor(
            label=f"Stockfish ({elo})",
            context_block=(
                f"- Engine: Stockfish, alpha-beta search.\n"
                f"- Strength setting: UCI_Elo {elo}.\n"
                "- Optimizes pure centipawn eval. Moves that deviate from the engine\n"
                "  pick at full strength are usually the result of the strength cap,\n"
                "  not a stylistic choice."
            ),
            rating=numeric_rating,
        )
    if raw.startswith("maia"):
        rating = raw.split("-", 1)[1] if "-" in raw else "?"
        try:
            numeric_rating = int(rating)
        except ValueError:
            numeric_rating = None
        return OpponentDescriptor(
            label=f"Maia {rating}",
            context_block=(
                f"- Engine: Maia (Leela network trained to imitate humans at ~{rating} Elo).\n"
                "- Runs at 1 node per move — pure policy, no search.\n"
                "- Goal is to play LIKE a human of that rating, not as strongly as\n"
                "  possible. Picks moves a real player at that level would pick,\n"
                "  including the typical human inaccuracies for that bracket."
            ),
            rating=numeric_rating,
        )
    if raw.startswith("leela"):
        tier = raw.split("-", 1)[1] if "-" in raw else "medium"
        return OpponentDescriptor(
            label=f"Leela ({tier})",
            context_block=(
                f"- Engine: Lc0 with the '{tier}' Leela network, MCTS search enabled.\n"
                "- Strong neural-net engine. May prefer subtle positional or\n"
                "  prophylactic moves where Stockfish would prefer a sharper line —\n"
                "  the two engines often disagree on style but agree on winners."
            ),
        )
    # Free-form opponent (anything the user types — including Lichess bots)
    return OpponentDescriptor(
        label=label,
        context_block=(
            f"- Opponent label: {label}.\n"
            "- Specifics unknown. If the label suggests an unusual style (handicap\n"
            "  bot, themed bot, stylistic net), assume the move is consistent with\n"
            "  that style and explain accordingly rather than treating eval loss\n"
            "  as an error."
        ),
    )


@dataclass
class OpponentMoveContext:
    fen_before: str
    san_played: str
    side_to_move: str        # "white" | "black" — the OPPONENT's side
    eval_before_text: str    # from opponent's POV
    eval_after_text: str     # from the user's POV (i.e. after opponent moved)
    eval_shift_text: str     # how much worse vs engine's preferred line
    best_san: str
    best_pv_san: list[str]
    n_pv: int
    candidates_block: str
    opponent: OpponentDescriptor
    persona: CoachPersona
    maia_line: str = ""
    tactical_block: str = ""


def _shift_text(
    best_cp: int | None,
    best_mate: int | None,
    played_cp: int | None,
    played_mate: int | None,
) -> str:
    """Describe how much worse the played move is vs the engine top pick,
    *from the side that moved* (so positive = lost value)."""
    if best_mate is not None or played_mate is not None:
        return "(involves mate scoring — not directly comparable)"
    if best_cp is None or played_cp is None:
        return "(unknown — incomplete analysis)"
    # `best_cp` is from the opponent's POV BEFORE moving.
    # `played_cp` is from the user's POV AFTER opponent moved → negate it
    # to put both on the same (opponent's) POV.
    loss = best_cp - (-played_cp)
    if loss <= 5:
        return "essentially matches the engine's preferred move"
    if loss <= 30:
        return f"slightly off the top line (~{loss}cp)"
    if loss <= 100:
        return f"~{loss}cp below the engine's preferred move"
    return f"~{loss}cp below the engine's preferred move — a clearly off-engine choice"


def build_opponent_move_context(
    *,
    board_before: chess.Board,
    move: chess.Move,
    multipv_before: dict,
    multipv_after: dict,
    opponent: OpponentDescriptor,
    persona: CoachPersona = DEFAULT_PERSONA,
    opponent_rating: int | None = None,
) -> OpponentMoveContext:
    """Assemble everything the LLM needs. Caller is responsible for running
    Stockfish twice (before and after the opponent's move) and passing the
    `_analyse_multipv` output for each.
    """
    san_played = board_before.san(move)
    best_uci = multipv_before.get("best_move_uci") or ""
    try:
        best_san = (
            board_before.san(chess.Move.from_uci(best_uci))
            if best_uci
            else "?"
        )
    except (ValueError, AssertionError):
        best_san = best_uci or "?"

    # Best PV in SAN
    best_pv_san: list[str] = []
    mpv_before = multipv_before.get("multipv") or []
    if mpv_before:
        b = board_before.copy(stack=False)
        for uci in (mpv_before[0].get("pv") or [])[:5]:
            try:
                m = chess.Move.from_uci(uci)
                best_pv_san.append(b.san(m))
                b.push(m)
            except (ValueError, AssertionError):
                break

    eval_before_text = _format_eval(
        multipv_before.get("eval_cp"), multipv_before.get("eval_mate")
    )
    eval_after_text = _format_eval(
        multipv_after.get("eval_cp"), multipv_after.get("eval_mate")
    )
    eval_shift_text = _shift_text(
        best_cp=mpv_before[0].get("eval_cp") if mpv_before else None,
        best_mate=mpv_before[0].get("eval_mate") if mpv_before else None,
        played_cp=multipv_after.get("eval_cp"),
        played_mate=multipv_after.get("eval_mate"),
    )

    # Rich tactical facts of the resulting position (after opponent's move),
    # so the coach can ground its plan-explanation in what's literally on
    # the board instead of guessing.
    board_after = board_before.copy(stack=False)
    board_after.push(move)
    tactical_block = ""
    try:
        facts = build_tactical_facts(
            board_after, board_before=board_before, last_move=move
        )
        tactical_block = format_tactical_block(facts)
    except (ValueError, AssertionError):
        tactical_block = ""

    # Maia-as-judge: for non-Maia opponents (Stockfish capped, Leela, free-form
    # bot), show what a human at the opponent's rating would naturally pick.
    # Skipped when the opponent IS Maia at the same rating — would be tautological.
    rating_for_judge = opponent_rating if opponent_rating is not None else opponent.rating
    maia_line = ""
    if (
        rating_for_judge is not None
        and not opponent.label.lower().startswith("maia")
    ):
        try:
            cands = judge_position(board_before.fen(), rating_for_judge, k=3)
            maia_line = format_maia_line(cands, rating_for_judge, role="the opponent")
        except Exception:  # noqa: BLE001 — best-effort, never block the explanation
            maia_line = ""

    return OpponentMoveContext(
        fen_before=board_before.fen(),
        san_played=san_played,
        side_to_move="white" if board_before.turn == chess.WHITE else "black",
        eval_before_text=eval_before_text,
        eval_after_text=eval_after_text,
        eval_shift_text=eval_shift_text,
        best_san=best_san,
        best_pv_san=best_pv_san,
        n_pv=len(mpv_before),
        candidates_block=_candidate_block(board_before, mpv_before),
        opponent=opponent,
        persona=persona,
        maia_line=maia_line,
        tactical_block=tactical_block,
    )


def build_opponent_messages(ctx: OpponentMoveContext) -> list[dict[str, str]]:
    p = ctx.persona
    system = OPPONENT_MOVE_SYSTEM.format(
        name=p.name, tone=p.tone, style=p.style_notes, language=p.language
    )
    user = OPPONENT_MOVE_USER_TEMPLATE.format(
        opponent_block=ctx.opponent.context_block,
        fen_before=ctx.fen_before,
        side_to_move=ctx.side_to_move,
        eval_before=ctx.eval_before_text,
        best_san=ctx.best_san,
        best_pv_san=" ".join(ctx.best_pv_san) if ctx.best_pv_san else "(no line)",
        n_pv=ctx.n_pv,
        candidates_block=ctx.candidates_block,
        san_played=ctx.san_played,
        eval_after=ctx.eval_after_text,
        eval_shift_text=ctx.eval_shift_text,
        tactical_block=ctx.tactical_block,
        maia_line=ctx.maia_line,
    )
    return [
        {"role": "system", "content": system},
        {"role": "user", "content": user},
    ]


def generate_opponent_explanation(
    ctx: OpponentMoveContext,
    llm: LLMClient,
) -> str:
    messages = build_opponent_messages(ctx)
    return llm.generate(messages, temperature=0.6, max_tokens=400)
