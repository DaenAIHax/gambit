"""Named pawn-structure classification.

Distinct from the per-feature detection in `motifs.py` (which flags
*individual* anomalies — doubled pawns, passed pawn, etc.). Here we
return a SINGLE descriptor for the position's dominant pawn structure,
the kind chess teachers actually name in commentary: IQP, hanging
pawns, closed/open center, …

Stored in `move_features.pawn_structure` (Text, nullable) so the
profile dashboard can answer "how do I do with IQP middlegames?".

V1 vocabulary (in priority order):

  iqp_w / iqp_b              one side has an isolated d-pawn
  hanging_w / hanging_b      one side has c+d "hanging pawns"
  closed_center              central pawns mutually blocked
  open_center                no pawns on d4/d5/e4/e5
  None                       no named pattern (most positions)

Many real middlegame positions don't match a named pattern, and that's
fine — `None` is a meaningful value.

Adding new structures (Carlsbad, Maroczy bind, Stonewall, hedgehog) is
a follow-up: write a detector with the same `(board) -> bool` shape
and slot it into `classify_structure` in priority order.
"""

from __future__ import annotations

import chess


# Central squares used for closed/open-center detection.
_CENTRAL = (chess.D4, chess.D5, chess.E4, chess.E5)


def _pawns_on_file(board: chess.Board, color: chess.Color, file_idx: int) -> int:
    bb = board.pieces(chess.PAWN, color) & chess.BB_FILES[file_idx]
    return bin(bb).count("1")


_FILE_A, _FILE_B, _FILE_C, _FILE_D, _FILE_E = 0, 1, 2, 3, 4


def _has_iqp(board: chess.Board, color: chess.Color) -> bool:
    """Side has a d-pawn and no c- or e-pawn (= no support possible)."""
    if _pawns_on_file(board, color, _FILE_D) < 1:
        return False
    return (
        _pawns_on_file(board, color, _FILE_C) == 0
        and _pawns_on_file(board, color, _FILE_E) == 0
    )


def _has_hanging_pawns(board: chess.Board, color: chess.Color) -> bool:
    """c+d pawns present, b+e files empty for that color (no flank
    support). We also require the c-pawn to have advanced past its
    home rank — otherwise we'd flag every opening before c-pawn moves.
    """
    if _pawns_on_file(board, color, _FILE_C) < 1:
        return False
    if _pawns_on_file(board, color, _FILE_D) < 1:
        return False
    if _pawns_on_file(board, color, _FILE_B) > 0:
        return False
    if _pawns_on_file(board, color, _FILE_E) > 0:
        return False
    home_rank = 1 if color == chess.WHITE else 6  # 0-indexed
    for sq in board.pieces(chess.PAWN, color):
        if chess.square_file(sq) == _FILE_C and chess.square_rank(sq) == home_rank:
            return False  # c-pawn still on c2/c7
    return True


def _piece_at(board: chess.Board, sq: int, color: chess.Color, ptype: int) -> bool:
    p = board.piece_at(sq)
    return p is not None and p.color == color and p.piece_type == ptype


def _is_closed_center(board: chess.Board) -> bool:
    """At least 3 of {d4 white pawn, d5 black pawn, e4 white pawn,
    e5 black pawn} are present — the central pawns are blocking each
    other and can't easily be liquidated. Captures the King's-Indian /
    French / Bird-style closed positions.
    """
    flags = (
        _piece_at(board, chess.D4, chess.WHITE, chess.PAWN),
        _piece_at(board, chess.D5, chess.BLACK, chess.PAWN),
        _piece_at(board, chess.E4, chess.WHITE, chess.PAWN),
        _piece_at(board, chess.E5, chess.BLACK, chess.PAWN),
    )
    return sum(flags) >= 3


_HOME_CENTER_PAWNS = (
    (chess.D2, chess.WHITE),
    (chess.D7, chess.BLACK),
    (chess.E2, chess.WHITE),
    (chess.E7, chess.BLACK),
)


def _is_open_center(board: chess.Board) -> bool:
    """No pawns on d4/d5/e4/e5, AND at least one central home pawn has
    been moved/exchanged. Without the home-pawn check we'd label the
    starting position and any "1.Nf3" line as an "open center", which
    misleads on the dashboard.
    """
    for sq in _CENTRAL:
        p = board.piece_at(sq)
        if p is not None and p.piece_type == chess.PAWN:
            return False
    # At least one of d2/d7/e2/e7 must be missing (= central pawns have moved).
    for sq, color in _HOME_CENTER_PAWNS:
        p = board.piece_at(sq)
        if p is None or p.piece_type != chess.PAWN or p.color != color:
            return True
    return False


def classify_structure(board: chess.Board) -> str | None:
    """Return a label for the dominant pawn structure, or None.

    Priority order picks the more specific patterns first (IQP vs the
    generic "open center" they often coexist with). Each call is cheap;
    safe to invoke once per persisted position.
    """
    if _has_iqp(board, chess.WHITE):
        return "iqp_w"
    if _has_iqp(board, chess.BLACK):
        return "iqp_b"
    if _has_hanging_pawns(board, chess.WHITE):
        return "hanging_w"
    if _has_hanging_pawns(board, chess.BLACK):
        return "hanging_b"
    if _is_closed_center(board):
        return "closed_center"
    if _is_open_center(board):
        return "open_center"
    return None


# Human-readable labels for the UI. Single source of truth so the
# dashboard and any future filters never drift from this module.
STRUCTURE_LABELS: dict[str, str] = {
    "iqp_w": "Isolated d-pawn (white)",
    "iqp_b": "Isolated d-pawn (black)",
    "hanging_w": "Hanging pawns (white c+d)",
    "hanging_b": "Hanging pawns (black c+d)",
    "closed_center": "Closed center",
    "open_center": "Open center",
}
