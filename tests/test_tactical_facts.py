"""Tactical-facts builder — detail-level contract tests.

Where test_motifs.py freezes "is the label present?", this file
freezes "are the *details* right?" — which piece forks what,
who pins whom against which target, exactly which squares hang.

A regression here means the LLM prompt is showing wrong facts.
That's worse than no facts at all (the LLM grounds in wrong data),
so the contract is locked down with specific FEN-by-FEN expectations.
"""

from __future__ import annotations

import chess

from mrblunder.analysis.tactical_facts import (
    TacticalFacts,
    build_tactical_facts,
    detect_forks,
    detect_hanging,
    detect_pins,
    format_tactical_block,
)


def test_fork_names_attacker_and_targets():
    # White knight on d6 forks black king e8 and black queen f7.
    facts = build_tactical_facts(chess.Board("4k3/5q2/3N4/8/8/8/8/4K3 b - - 0 1"))
    assert len(facts.forks) == 1
    fork = facts.forks[0]
    assert fork.attacker == "Nd6"
    assert fork.attacker_color == "white"
    assert set(fork.targets) == {"Ke8", "Qf7"}


def test_pin_names_full_chain():
    # Black queen d5 pinned by white bishop h1 against black king a8.
    facts = build_tactical_facts(chess.Board("k7/8/8/3q4/8/8/8/K6B b - - 0 1"))
    pin = next(p for p in facts.pins if p.pinned_piece == "Qd5")
    assert pin.pinner == "Bh1"
    assert pin.against == "Ka8"
    assert pin.color == "black"


def test_hanging_lists_attackers():
    # White knight f3 attacked by black pawn g4, no white defenders.
    facts = build_tactical_facts(chess.Board("4k3/8/8/8/6p1/5N2/8/4K3 b - - 0 1"))
    hang = next(h for h in facts.hanging if h.piece == "Nf3")
    assert hang.side == "white"
    assert hang.attackers == ["g4"]


def test_discovered_attack_flag_set_with_before_and_move():
    board_before = chess.Board("8/8/7r/8/8/8/3P4/2B4K w - - 0 1")
    board_after = board_before.copy()
    mv = chess.Move.from_uci("d2d4")
    board_after.push(mv)
    facts = build_tactical_facts(
        board_after, board_before=board_before, last_move=mv
    )
    assert facts.discovered_attack is True


def test_startpos_quiet_returns_empty_block():
    facts = build_tactical_facts(chess.Board())
    assert facts.forks == []
    assert facts.pins == []
    assert facts.hanging == []
    assert format_tactical_block(facts) == ""


def test_format_tactical_block_renders_each_section():
    facts = build_tactical_facts(chess.Board("4k3/5q2/3N4/8/8/8/8/4K3 b - - 0 1"))
    block = format_tactical_block(facts)
    assert "TACTICAL FACTS" in block
    assert "Forks present" in block
    assert "Nd6" in block
    assert "Qf7" in block
    assert "Ke8" in block


def test_format_tactical_block_includes_pin_phrasing():
    facts = build_tactical_facts(chess.Board("k7/8/8/3q4/8/8/8/K6B b - - 0 1"))
    block = format_tactical_block(facts)
    assert "Pins:" in block
    assert "Qd5" in block and "Bh1" in block and "Ka8" in block
    assert "pinned by" in block


def test_format_tactical_block_announces_discovered_attack():
    board_before = chess.Board("8/8/7r/8/8/8/3P4/2B4K w - - 0 1")
    board_after = board_before.copy()
    mv = chess.Move.from_uci("d2d4")
    board_after.push(mv)
    facts = build_tactical_facts(
        board_after, board_before=board_before, last_move=mv
    )
    block = format_tactical_block(facts)
    assert "Discovered attack" in block


def test_format_tactical_block_renders_structural_pawn_facts():
    # White has h6 passed pawn (no black pawns ahead on g/h files).
    facts = build_tactical_facts(chess.Board("4k3/8/7P/8/8/8/8/4K3 b - - 0 1"))
    block = format_tactical_block(facts)
    assert "Pawn structure" in block
    assert "white has a passed pawn" in block


def test_detect_pins_returns_no_results_on_quiet_position():
    assert detect_pins(chess.Board()) == []


def test_detect_forks_returns_no_results_on_quiet_position():
    assert detect_forks(chess.Board()) == []


def test_detect_hanging_returns_no_results_on_quiet_position():
    assert detect_hanging(chess.Board()) == []


def test_fake_fork_is_skipped_when_attacker_hanging_and_no_check():
    # White knight d6 attacks black queen f7 and black rook b7 (two
    # high-value targets) but the knight is itself attacked by black
    # pawn c7 with no white defender, and no target is the king. The
    # defender just plays cxd6 — this isn't a real fork.
    facts = build_tactical_facts(chess.Board("k7/1rp2q2/3N4/8/8/8/8/4K3 b - - 0 1"))
    assert facts.forks == []
    assert "fork" not in facts.raw_labels


def test_fork_with_check_still_counts_even_if_attacker_hanging():
    # Same idea but the second target IS the king (so it's check). Now
    # the defender can't grab the attacker — they must respond to check
    # first. So the fork stays surfaced even though the knight is hanging.
    # White N on d6 forks black king e8 + queen f7; pawn c7 attacks d6.
    facts = build_tactical_facts(chess.Board("4k3/2p2q2/3N4/8/8/8/8/4K3 b - - 0 1"))
    assert any(f.attacker == "Nd6" for f in facts.forks)
    assert "fork" in facts.raw_labels


def test_build_tactical_facts_preserves_raw_labels_for_db_writes():
    # The legacy motifs label list still needs to come out alongside the
    # rich facts so post_game.compute_move_features can write it to the
    # DB column move_features.motifs without a second detector pass.
    facts = build_tactical_facts(chess.Board("4k3/5q2/3N4/8/8/8/8/4K3 b - - 0 1"))
    assert "fork" in facts.raw_labels
