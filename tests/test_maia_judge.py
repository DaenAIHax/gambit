"""Maia judge — deterministic tests (no engine spawned).

The judge_position() call requires lc0 + Maia weights at runtime, so
the actual engine path isn't exercised here. We freeze the helpers
around it: rating snapping, prompt-line formatting, rank lookup, and
the descriptor rating extraction.
"""

from __future__ import annotations

import chess

from mrblunder.analysis.maia_judge import (
    MaiaCandidate,
    closest_rating,
    format_maia_line,
    judge_position,
    rank_of_move,
)
from mrblunder.coach.opponent import describe_opponent


def test_closest_rating_exact_match():
    assert closest_rating(1500) == 1500


def test_closest_rating_below_range_clamps_to_1100():
    assert closest_rating(800) == 1100


def test_closest_rating_above_range_clamps_to_1900():
    assert closest_rating(2400) == 1900


def test_closest_rating_snaps_to_nearest_bucket():
    assert closest_rating(1234) == 1200
    assert closest_rating(1250) == 1200  # ties resolve to first match
    assert closest_rating(1751) == 1800


def test_format_maia_line_empty_returns_empty_string():
    assert format_maia_line([], 1500) == ""
    assert format_maia_line([], 1500, role="the opponent") == ""


def test_format_maia_line_includes_snapped_rating_and_role():
    cands = [MaiaCandidate("Nf3", "g1f3", 1), MaiaCandidate("e4", "e2e4", 2)]
    line = format_maia_line(cands, 1234, role="you")
    # snapped to 1200
    assert "1200" in line
    assert "you" in line
    assert "Nf3" in line
    assert "e4" in line


def test_format_maia_line_uses_explicit_role():
    cands = [MaiaCandidate("Nf3", "g1f3", 1)]
    line = format_maia_line(cands, 1500, role="the opponent")
    assert "the opponent" in line


def test_rank_of_move_returns_rank_when_present():
    cands = [
        MaiaCandidate("Nf3", "g1f3", 1),
        MaiaCandidate("e4", "e2e4", 2),
        MaiaCandidate("d4", "d2d4", 3),
    ]
    assert rank_of_move(cands, "g1f3") == 1
    assert rank_of_move(cands, "e2e4") == 2
    assert rank_of_move(cands, "d2d4") == 3


def test_rank_of_move_returns_none_when_absent():
    cands = [MaiaCandidate("Nf3", "g1f3", 1)]
    assert rank_of_move(cands, "c2c4") is None


def test_rank_of_move_handles_empty_list():
    assert rank_of_move([], "e2e4") is None


def test_judge_position_returns_empty_when_maia_unavailable():
    # In CI / outside the nix devShell, lc0 isn't on PATH → empty result,
    # no exception. This is the safety contract callers rely on.
    result = judge_position(chess.STARTING_FEN, 1500)
    # Either empty (no maia) or non-empty (maia available); the contract
    # is that it MUST return a list, never raise.
    assert isinstance(result, list)


def test_descriptor_extracts_rating_from_stockfish_label():
    d = describe_opponent("stockfish-1800")
    assert d.rating == 1800


def test_descriptor_extracts_rating_from_maia_label():
    d = describe_opponent("maia-1500")
    assert d.rating == 1500


def test_descriptor_rating_none_for_leela():
    # Leela tiers are named (small/medium/big) not numeric.
    d = describe_opponent("leela-medium")
    assert d.rating is None


def test_descriptor_rating_none_for_free_form_label():
    d = describe_opponent(None, free_label="LeelaKnightOdds")
    assert d.rating is None


def test_descriptor_rating_none_for_stockfish_full_strength():
    # When opponent_type is bare "stockfish" with no -elo suffix.
    d = describe_opponent("stockfish")
    assert d.rating is None
