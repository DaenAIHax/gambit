"""Tactical and structural motif detection from a chess position.

Detectors are deliberately rule-based, not engine-driven. They report
what's *visually true* on the board ("a knight forks queen and king",
"the d-file is doubled") and leave the question of whether it's
*good* to the LLM that consumes the labels.

Conventions:
- Tactical motifs (fork/pin/discovered_attack) are reported from the
  perspective of the side that just moved: they describe what THAT
  side has created.
- Hanging is also keyed to the side that just moved — i.e. did the
  mover leave a piece hanging by their own last move.
- Structural motifs (doubled/passed pawns) are reported per color via
  suffix: 'doubled_pawns_w' / 'doubled_pawns_b'.
"""

from __future__ import annotations

import chess

_PIECE_VALUE: dict[int, int] = {
    chess.PAWN: 1,
    chess.KNIGHT: 3,
    chess.BISHOP: 3,
    chess.ROOK: 5,
    chess.QUEEN: 9,
    chess.KING: 100,
}

MOTIF_LABELS: dict[str, str] = {
    "fork": "fork",
    "pin": "pin",
    "discovered_attack": "discovered attack",
    "hanging_piece": "hanging piece (mover left undefended)",
    "doubled_pawns_w": "white doubled pawns",
    "doubled_pawns_b": "black doubled pawns",
    "passed_pawn_w": "white passed pawn",
    "passed_pawn_b": "black passed pawn",
}


def format_motifs_line(motifs: list[str] | None) -> str:
    """Format motifs as a prompt-friendly line. Empty if no motifs, so
    the surrounding template can stay compact when nothing was detected."""
    if not motifs:
        return ""
    labels = [MOTIF_LABELS.get(m, m) for m in motifs]
    return f"\n  Detected motifs: {', '.join(labels)}"


def detect_motifs(
    board_after: chess.Board,
    *,
    board_before: chess.Board | None = None,
    last_move: chess.Move | None = None,
) -> list[str]:
    """Return a sorted list of motif labels present after `last_move`.

    `board_before` + `last_move` are required for `discovered_attack`
    (the only motif that needs a before/after comparison). The others
    work from `board_after` alone.
    """
    motifs: set[str] = set()
    mover = not board_after.turn  # side that just moved

    if _has_fork(board_after, mover):
        motifs.add("fork")
    if _has_pin(board_after, attacker=mover):
        motifs.add("pin")
    if _has_hanging_piece(board_after, owner=mover):
        motifs.add("hanging_piece")

    if board_before is not None and last_move is not None:
        if _has_discovered_attack(board_after, board_before, last_move, mover):
            motifs.add("discovered_attack")

    for color in (chess.WHITE, chess.BLACK):
        suffix = "w" if color == chess.WHITE else "b"
        if _has_doubled_pawns(board_after, color):
            motifs.add(f"doubled_pawns_{suffix}")
        if _has_passed_pawn(board_after, color):
            motifs.add(f"passed_pawn_{suffix}")

    return sorted(motifs)


# ---- tactical ----------------------------------------------------------------


def _has_fork(board: chess.Board, attacker: chess.Color) -> bool:
    """A piece of `attacker` attacks ≥2 enemy pieces such that EITHER
    the enemy king is one of the targets (plus another piece), OR both
    targets are of value >= the attacker's value (so winning material
    is realistic). Fake forks (attacker hanging, no check) are filtered
    so the label matches what `detect_forks` surfaces.
    """
    defender = not attacker
    for sq in chess.scan_forward(board.occupied_co[attacker]):
        piece = board.piece_at(sq)
        if piece is None:
            continue
        attacker_val = _PIECE_VALUE[piece.piece_type]
        target_mask = int(board.attacks(sq)) & board.occupied_co[defender]
        if chess.popcount(target_mask) < 2:
            continue
        worthwhile = 0
        king_in = False
        for t in chess.scan_forward(target_mask):
            target_piece = board.piece_at(t)
            if target_piece is None:
                continue
            if target_piece.piece_type == chess.KING:
                king_in = True
                worthwhile += 1
                continue
            if _PIECE_VALUE[target_piece.piece_type] >= attacker_val:
                worthwhile += 1
        if worthwhile < 2:
            continue
        if not king_in:
            enemy_attackers = int(board.attackers_mask(defender, sq))
            own_defenders = int(board.attackers_mask(attacker, sq))
            if enemy_attackers and not own_defenders:
                continue  # fake fork — defender just captures
        return True
    return False


def _has_pin(board: chess.Board, *, attacker: chess.Color) -> bool:
    """At least one piece of `not attacker` is pinned (any kind of pin,
    against any piece — python-chess only reports pins against the king,
    so this is effectively 'absolute pin')."""
    defender = not attacker
    for sq in chess.scan_forward(board.occupied_co[defender]):
        if board.is_pinned(defender, sq):
            return True
    return False


def _has_discovered_attack(
    board_after: chess.Board,
    board_before: chess.Board,
    last_move: chess.Move,
    attacker: chess.Color,
) -> bool:
    """True if `last_move` uncovers a NEW attacker (not the moved piece
    itself) onto a defender's rook+, queen, or king."""
    defender = not attacker
    moved_to = last_move.to_square

    for target_sq in chess.scan_forward(board_after.occupied_co[defender]):
        target = board_after.piece_at(target_sq)
        if target is None:
            continue
        if target.piece_type not in (chess.ROOK, chess.QUEEN, chess.KING):
            continue
        after_attackers = int(board_after.attackers_mask(attacker, target_sq))
        before_attackers = int(board_before.attackers_mask(attacker, target_sq))
        # New attackers, excluding the piece that just moved (its attack
        # isn't "discovered" — it's the move itself).
        new = after_attackers & ~before_attackers & ~chess.BB_SQUARES[moved_to]
        if new:
            return True
    return False


def _has_hanging_piece(board: chess.Board, *, owner: chess.Color) -> bool:
    """`owner` has a non-pawn, non-king piece attacked by the opponent
    and undefended by any of its own pieces."""
    enemy = not owner
    for sq in chess.scan_forward(board.occupied_co[owner]):
        piece = board.piece_at(sq)
        if piece is None or piece.piece_type in (chess.KING, chess.PAWN):
            continue
        attackers = int(board.attackers_mask(enemy, sq))
        if not attackers:
            continue
        defenders = int(board.attackers_mask(owner, sq))
        if not defenders:
            return True
    return False


# ---- structural (pawns) ------------------------------------------------------


def _has_doubled_pawns(board: chess.Board, color: chess.Color) -> bool:
    pawns = board.pieces(chess.PAWN, color)
    counts = [0] * 8
    for sq in pawns:
        counts[chess.square_file(sq)] += 1
    return any(c >= 2 for c in counts)


def _has_passed_pawn(board: chess.Board, color: chess.Color) -> bool:
    pawns = board.pieces(chess.PAWN, color)
    enemy_pawns = board.pieces(chess.PAWN, not color)
    if not pawns:
        return False
    for sq in pawns:
        f = chess.square_file(sq)
        r = chess.square_rank(sq)
        ahead_ranks = range(r + 1, 8) if color == chess.WHITE else range(r - 1, -1, -1)
        blocked = False
        for ef in (f - 1, f, f + 1):
            if ef < 0 or ef > 7:
                continue
            for er in ahead_ranks:
                if chess.square(ef, er) in enemy_pawns:
                    blocked = True
                    break
            if blocked:
                break
        if not blocked:
            return True
    return False


