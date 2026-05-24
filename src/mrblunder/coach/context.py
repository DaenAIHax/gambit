"""Builds the prompt context for the coach from a game's persisted state."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Iterable

import chess

from mrblunder.analysis.maia_judge import format_maia_line, judge_position
from mrblunder.analysis.motifs import format_motifs_line  # legacy export
from mrblunder.analysis.tactical_facts import build_tactical_facts, format_tactical_block

if TYPE_CHECKING:
    from mrblunder.db.models import Evaluation, Game, MoveFeature, Position

from .persona import CoachPersona
from .prompts import (
    POST_GAME_SYSTEM,
    POST_GAME_USER_TEMPLATE,
    REACTIVE_SYSTEM,
    REACTIVE_USER_TEMPLATE,
    TURNING_POINT_TEMPLATE,
    USER_PROFILE_BLOCK,
)

DEFAULT_TURNING_POINT_LIMIT = 5
DEFAULT_DEPTH = 25
DEFAULT_MULTIPV = 3


@dataclass
class TurningPoint:
    move_number: int
    side: str  # 'w' or 'b' — the side that played the move
    san_played: str
    cp_loss: int
    classification: str
    fen_before: str
    best_san: str
    best_pv_san: list[str]
    actual_pv_san: list[str]
    motifs: list[str]
    tactical_block: str = ""


@dataclass
class GameReviewContext:
    game: Game
    positions: list[Position]
    evaluations: dict[int, Evaluation]
    move_features: dict[int, MoveFeature]
    persona: CoachPersona


def _uci_pv_to_san(starting_fen: str, uci_pv: Iterable[str]) -> list[str]:
    board = chess.Board(starting_fen)
    out: list[str] = []
    for uci in uci_pv:
        try:
            move = chess.Move.from_uci(uci)
            out.append(board.san(move))
            board.push(move)
        except (ValueError, AssertionError):
            break
    return out


def _move_label(move_number: int, side: str) -> str:
    return f"{move_number}." if side == "w" else f"{move_number}..."


def _user_played_at(pos: Position, user_color: str) -> bool:
    """The mover at `pos.move_uci` is the side opposite to pos.side_to_move."""
    if not pos.move_uci:
        return False
    mover = "w" if pos.side_to_move == "b" else "b"
    return mover == user_color


def aggregate_user_stats(ctx: GameReviewContext) -> dict[str, float | int]:
    losses: list[int] = []
    n_inacc = n_mist = n_blund = 0
    for pos in ctx.positions:
        if not _user_played_at(pos, ctx.game.user_color):
            continue
        mf = ctx.move_features.get(pos.id)
        if mf is None or mf.centipawn_loss is None:
            continue
        losses.append(mf.centipawn_loss)
        if mf.classification == "inaccuracy":
            n_inacc += 1
        elif mf.classification == "mistake":
            n_mist += 1
        elif mf.classification == "blunder":
            n_blund += 1
    avg = round(sum(losses) / len(losses), 1) if losses else 0
    return {
        "avg_cp_loss": avg,
        "n_inaccuracies": n_inacc,
        "n_mistakes": n_mist,
        "n_blunders": n_blund,
        "n_user_moves_scored": len(losses),
    }


def find_turning_points(
    ctx: GameReviewContext,
    limit: int = DEFAULT_TURNING_POINT_LIMIT,
) -> list[TurningPoint]:
    candidates: list[TurningPoint] = []
    for i, pos in enumerate(ctx.positions):
        if i == 0 or not _user_played_at(pos, ctx.game.user_color):
            continue
        mf = ctx.move_features.get(pos.id)
        if mf is None or mf.centipawn_loss is None:
            continue
        if mf.classification not in ("inaccuracy", "mistake", "blunder"):
            continue

        prev_pos = ctx.positions[i - 1]
        prev_ev = ctx.evaluations.get(prev_pos.id)
        this_ev = ctx.evaluations.get(pos.id)
        if prev_ev is None:
            continue

        # SAN of the engine's best move (from the position BEFORE the user's move)
        try:
            board_before = chess.Board(prev_pos.fen)
            best_san = (
                board_before.san(chess.Move.from_uci(prev_ev.best_move_uci))
                if prev_ev.best_move_uci
                else "?"
            )
        except (ValueError, AssertionError):
            best_san = prev_ev.best_move_uci or "?"

        # Best PV in SAN, starting from prev_pos
        best_pv_uci: list[str] = []
        if prev_ev.multipv:
            best_pv_uci = list(prev_ev.multipv[0].get("pv", []))[:5]
        best_pv_san = _uci_pv_to_san(prev_pos.fen, best_pv_uci)

        # Actual line: the user's move + the top continuation from that resulting position
        actual_pv_uci: list[str] = [pos.move_uci or ""]
        if this_ev and this_ev.multipv:
            actual_pv_uci.extend(list(this_ev.multipv[0].get("pv", []))[:4])
        actual_pv_san = _uci_pv_to_san(prev_pos.fen, [u for u in actual_pv_uci if u])

        mover = "w" if pos.side_to_move == "b" else "b"
        # Rich tactical facts for the prompt — replays the played move
        # on a board built from fen_before so we can also surface
        # discovered_attack details when present.
        tactical_block = ""
        try:
            board_before_obj = chess.Board(prev_pos.fen)
            board_after_obj = chess.Board(pos.fen)
            mv_obj = (
                chess.Move.from_uci(pos.move_uci) if pos.move_uci else None
            )
            facts = build_tactical_facts(
                board_after_obj,
                board_before=board_before_obj,
                last_move=mv_obj,
            )
            tactical_block = format_tactical_block(facts)
        except (ValueError, AssertionError):
            tactical_block = ""

        candidates.append(
            TurningPoint(
                move_number=prev_pos.move_number,
                side=mover,
                san_played=pos.move_san or "?",
                cp_loss=mf.centipawn_loss,
                classification=mf.classification,
                fen_before=prev_pos.fen,
                best_san=best_san,
                best_pv_san=best_pv_san,
                actual_pv_san=actual_pv_san,
                motifs=list(mf.motifs or []),
                tactical_block=tactical_block,
            )
        )

    candidates.sort(key=lambda t: t.cp_loss, reverse=True)
    return candidates[:limit]


def _user_profile_block() -> str:
    """Best-effort ELO estimate from the global profile. Returns empty string
    if the data isn't there yet (no analyzed user moves, or no baselines)."""
    try:
        from mrblunder.profile import estimate_user_elo  # local to avoid cycles

        est = estimate_user_elo(phase="all")
    except Exception:
        return ""
    if est.user_n_moves == 0 or est.estimated_rating is None:
        return ""

    rating_label = f"~{est.estimated_rating}"
    if est.bracket_lower and est.bracket_upper:
        rating_label += (
            f" (between {est.bracket_lower.rating_band} and "
            f"{est.bracket_upper.rating_band} bands)"
        )
    elif est.estimated_band:
        rating_label += f" ({est.estimated_band} band, clamped)"

    return USER_PROFILE_BLOCK.format(
        rating_label=rating_label,
        overall_cp_loss=est.user_mean_cp_loss,
        n_user_moves=est.user_n_moves,
    )


def build_review_messages(ctx: GameReviewContext) -> list[dict[str, str]]:
    p = ctx.persona
    system_msg = POST_GAME_SYSTEM.format(
        name=p.name,
        tone=p.tone,
        style=p.style_notes,
        focus=", ".join(p.focus_areas),
        language=p.language,
    )

    stats = aggregate_user_stats(ctx)
    tps = find_turning_points(ctx)
    user_profile_block = _user_profile_block()

    if not tps:
        tp_block = "(no inaccuracy/mistake/blunder by the user in this game)"
    else:
        tp_block = "\n".join(
            TURNING_POINT_TEMPLATE.format(
                move_label=_move_label(t.move_number, t.side),
                san_played=t.san_played,
                classification=t.classification,
                cp_loss=t.cp_loss,
                fen_before=t.fen_before,
                best_san=t.best_san,
                best_pv_san=" ".join(t.best_pv_san) if t.best_pv_san else "(no line)",
                actual_pv_san=" ".join(t.actual_pv_san) if t.actual_pv_san else "(no line)",
                tactical_block=t.tactical_block,
            )
            for t in tps
        )

    ply_count = sum(1 for pos in ctx.positions if pos.move_uci)

    user_msg = POST_GAME_USER_TEMPLATE.format(
        white="User" if ctx.game.user_color == "w" else (ctx.game.opponent_type or "Engine"),
        black=(ctx.game.opponent_type or "Engine") if ctx.game.user_color == "w" else "User",
        result=ctx.game.result or "*",
        termination=ctx.game.termination or "ongoing",
        opening=ctx.game.opening_name or "(unknown)",
        ply_count=ply_count,
        user_color="White" if ctx.game.user_color == "w" else "Black",
        user_profile_block=user_profile_block,
        depth=DEFAULT_DEPTH,
        mpv=DEFAULT_MULTIPV,
        avg_cp_loss=stats["avg_cp_loss"],
        n_inaccuracies=stats["n_inaccuracies"],
        n_mistakes=stats["n_mistakes"],
        n_blunders=stats["n_blunders"],
        n_tp=len(tps),
        turning_points=tp_block,
        pgn=ctx.game.pgn or "(no pgn)",
    )

    return [
        {"role": "system", "content": system_msg},
        {"role": "user", "content": user_msg},
    ]


@dataclass
class ReactiveHintContext:
    """Snapshot of one user move + its engine context, enough to produce
    an in-game reactive hint. Built and stashed at make-move time so the
    hint endpoint can be served quickly."""

    fen_before: str
    san_played: str
    fen_after: str
    cp_loss: int
    best_san: str
    best_pv_san: list[str]
    actual_pv_san: list[str]
    persona: CoachPersona
    motifs: list[str]
    maia_line: str = ""
    tactical_block: str = ""


def build_reactive_hint_context(
    *,
    fen_before: str,
    san_played: str,
    fen_after: str,
    cp_loss: int,
    best_move_uci: str,
    best_pv_uci: list[str],
    user_move_uci: str,
    actual_pv_uci_after: list[str],
    persona: CoachPersona,
    user_rating: int | None = None,
) -> ReactiveHintContext:
    """Convert raw UCI inputs into a ReactiveHintContext (SAN-rendered)."""
    try:
        board_before = chess.Board(fen_before)
        best_san = (
            board_before.san(chess.Move.from_uci(best_move_uci))
            if best_move_uci
            else "?"
        )
    except (ValueError, AssertionError):
        best_san = best_move_uci or "?"

    best_pv_san = _uci_pv_to_san(fen_before, best_pv_uci[:5])
    actual_full_uci = [user_move_uci] + list(actual_pv_uci_after[:4])
    actual_pv_san = _uci_pv_to_san(fen_before, [u for u in actual_full_uci if u])

    # Compute rich tactical facts from the resulting position — needs
    # board_before + the user move for discovered_attack detection.
    # We also keep the flat motifs labels in the dataclass for callers
    # that still touch them (DB writes, evals harness).
    motifs: list[str] = []
    tactical_block = ""
    try:
        board_before_obj = chess.Board(fen_before)
        board_after_obj = chess.Board(fen_after)
        move = chess.Move.from_uci(user_move_uci) if user_move_uci else None
        facts = build_tactical_facts(
            board_after_obj, board_before=board_before_obj, last_move=move
        )
        motifs = facts.raw_labels
        tactical_block = format_tactical_block(facts)
    except (ValueError, AssertionError):
        pass

    maia_line = ""
    if user_rating is not None:
        try:
            cands = judge_position(fen_before, user_rating, k=3)
            maia_line = format_maia_line(cands, user_rating, role="you")
        except Exception:  # noqa: BLE001 — maia is best-effort, never block the hint
            maia_line = ""

    return ReactiveHintContext(
        fen_before=fen_before,
        san_played=san_played,
        fen_after=fen_after,
        cp_loss=cp_loss,
        best_san=best_san,
        best_pv_san=best_pv_san,
        actual_pv_san=actual_pv_san,
        persona=persona,
        motifs=motifs,
        maia_line=maia_line,
        tactical_block=tactical_block,
    )


def build_reactive_messages(ctx: ReactiveHintContext) -> list[dict[str, str]]:
    p = ctx.persona
    system = REACTIVE_SYSTEM.format(
        name=p.name, tone=p.tone, style=p.style_notes, language=p.language
    )
    user = REACTIVE_USER_TEMPLATE.format(
        fen_before=ctx.fen_before,
        san_played=ctx.san_played,
        fen_after=ctx.fen_after,
        cp_loss=ctx.cp_loss,
        best_san=ctx.best_san,
        best_pv_san=" ".join(ctx.best_pv_san) if ctx.best_pv_san else "(no line)",
        actual_pv_san=" ".join(ctx.actual_pv_san) if ctx.actual_pv_san else "(no line)",
        tactical_block=ctx.tactical_block,
        maia_line=ctx.maia_line,
    )
    return [
        {"role": "system", "content": system},
        {"role": "user", "content": user},
    ]
