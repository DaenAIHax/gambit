"""Maia-as-judge: estimate what moves a human at a given rating would play.

Stockfish tells you the *best* move. Maia tells you what a *real* player
at rating X is likely to play. Used by the coach to frame suggestions:
if the engine's best move is invisible to a 1500 player (not in Maia's
top picks), the coach should explain the IDEA, not just name the move.

Single-node analysis only — Maia is a policy network, the value of
running it is the policy itself, not the search.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass

import chess
import chess.engine

from mrblunder.engines.maia import (
    AVAILABLE_RATINGS,
    maia_available,
    open_maia,
)

logger = logging.getLogger(__name__)


@dataclass
class MaiaCandidate:
    san: str
    uci: str
    rank: int  # 1 = most human-likely at this rating


def closest_rating(rating: int) -> int:
    """Snap an arbitrary rating to the closest Maia bucket."""
    return min(AVAILABLE_RATINGS, key=lambda r: abs(r - rating))


def judge_position(
    fen: str,
    rating: int,
    *,
    k: int = 3,
) -> list[MaiaCandidate]:
    """Top-k moves a Maia-`rating` player would consider in this position.

    Returns empty list when Maia is unavailable (lc0 missing from PATH,
    or weights missing) — callers should treat empty as "skip the Maia
    block in the prompt" rather than erroring.
    """
    if not maia_available():
        return []

    snapped = closest_rating(rating)
    try:
        board = chess.Board(fen)
    except ValueError:
        return []

    eng = open_maia(snapped)
    try:
        infos = eng.analyse(
            board,
            chess.engine.Limit(nodes=1),
            multipv=k,
        )
    except chess.engine.EngineError as exc:
        logger.warning("maia analyse failed (%s)", exc)
        return []
    finally:
        try:
            eng.quit()
        except Exception:  # noqa: BLE001 — shutdown errors are non-actionable
            pass

    out: list[MaiaCandidate] = []
    for i, info in enumerate(infos, start=1):
        pv = info.get("pv") or []
        if not pv:
            continue
        move = pv[0]
        try:
            san = board.san(move)
        except (ValueError, AssertionError):
            san = move.uci()
        out.append(MaiaCandidate(san=san, uci=move.uci(), rank=i))
    return out


def format_maia_line(
    candidates: list[MaiaCandidate],
    rating: int,
    *,
    role: str = "you",
) -> str:
    """Render a single-line summary suitable for inclusion in a prompt.

    `role` is the noun for whose human-likely picks these are
    ("you" for the user, "the opponent" for an opponent block).
    Empty string when no candidates.
    """
    if not candidates:
        return ""
    snapped = closest_rating(rating)
    ranked = " > ".join(c.san for c in candidates)
    return (
        f"\n  Human-likely picks for {role} at ~{snapped} (Maia): {ranked}"
    )


def rank_of_move(
    candidates: list[MaiaCandidate], uci: str
) -> int | None:
    """If `uci` appears in Maia's top-k, return its rank (1-indexed),
    else None. Useful for framing: 'the engine's best move is not in
    Maia's top picks for your rating'."""
    for c in candidates:
        if c.uci == uci:
            return c.rank
    return None
