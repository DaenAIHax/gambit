"""Motif detector — canonical positions, one assertion per motif.

Detector is rule-based; the tests freeze the contract so prompt-side
changes don't quietly desync from what the labels mean.
"""

from __future__ import annotations

import chess

from mrblunder.analysis.motifs import detect_motifs, format_motifs_line


def _detect(fen: str) -> list[str]:
    return detect_motifs(chess.Board(fen))


def test_fork_knight_on_king_and_queen():
    # White knight on d6 attacks black king e8 and black queen f7.
    # Black to move (white just played).
    motifs = _detect("4k3/5q2/3N4/8/8/8/8/4K3 b - - 0 1")
    assert "fork" in motifs


def test_pin_absolute_queen_to_king():
    # Black king a8, black queen d5, white bishop h1 — diagonal a8-h1.
    # Queen is pinned to the king (absolute pin).
    motifs = _detect("k7/8/8/3q4/8/8/8/K6B b - - 0 1")
    assert "pin" in motifs


def test_discovered_attack_pawn_uncovers_bishop():
    board_before = chess.Board("8/8/7r/8/8/8/3P4/2B4K w - - 0 1")
    board_after = board_before.copy()
    move = chess.Move.from_uci("d2d4")
    board_after.push(move)
    motifs = detect_motifs(board_after, board_before=board_before, last_move=move)
    assert "discovered_attack" in motifs


def test_hanging_piece_undefended_knight():
    # White knight f3 attacked by black pawn g4, no white defenders.
    motifs = _detect("4k3/8/8/8/6p1/5N2/8/4K3 b - - 0 1")
    assert "hanging_piece" in motifs


def test_doubled_pawns_white():
    # White pawns doubled on d-file (d2, d3).
    motifs = _detect("rnbqkbnr/pppppppp/8/8/8/3P4/PPPP1PPP/RNBQKBNR w KQkq - 0 1")
    assert "doubled_pawns_w" in motifs


def test_passed_pawn_white_clear_file():
    # White pawn h6, no black pawns ahead on g/h files.
    motifs = _detect("4k3/8/7P/8/8/8/8/4K3 b - - 0 1")
    assert "passed_pawn_w" in motifs


def test_startpos_no_tactical_motifs():
    # Starting position has structural neutrality and no tactics.
    motifs = _detect(chess.STARTING_FEN)
    # No tactical motifs at all
    assert "fork" not in motifs
    assert "pin" not in motifs
    assert "hanging_piece" not in motifs


def test_format_motifs_line_empty():
    assert format_motifs_line(None) == ""
    assert format_motifs_line([]) == ""


def test_format_motifs_line_renames_to_user_friendly():
    line = format_motifs_line(["fork", "passed_pawn_w"])
    assert "fork" in line
    assert "white passed pawn" in line
    assert "passed_pawn_w" not in line  # raw key not exposed


def test_format_motifs_line_unknown_label_passes_through():
    # If a new motif sneaks in without a label entry, it's passed
    # through rather than dropped — better visible than silent.
    line = format_motifs_line(["something_new"])
    assert "something_new" in line
