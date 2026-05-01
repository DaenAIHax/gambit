"""Heuristic phase classification (opening / middlegame / endgame).

Deliberately simple — the LLM coach can refine reading the position itself.
"""

import chess

OPENING_MAX_FULLMOVE_WITH_ECO = 12
OPENING_MAX_FULLMOVE_FALLBACK = 10
ENDGAME_MATERIAL_THRESHOLD = 14  # total non-king points across both sides

PIECE_VALUES = {
    chess.PAWN: 1,
    chess.KNIGHT: 3,
    chess.BISHOP: 3,
    chess.ROOK: 5,
    chess.QUEEN: 9,
}


def material_total(board: chess.Board) -> int:
    total = 0
    for piece_type, value in PIECE_VALUES.items():
        total += value * len(board.pieces(piece_type, chess.WHITE))
        total += value * len(board.pieces(piece_type, chess.BLACK))
    return total


def queens_present(board: chess.Board) -> bool:
    return bool(board.pieces(chess.QUEEN, chess.WHITE)) or bool(
        board.pieces(chess.QUEEN, chess.BLACK)
    )


def classify_phase(board: chess.Board, has_eco: bool = False) -> str:
    move = board.fullmove_number
    opening_cap = OPENING_MAX_FULLMOVE_WITH_ECO if has_eco else OPENING_MAX_FULLMOVE_FALLBACK
    if move <= opening_cap:
        return "opening"
    if not queens_present(board) or material_total(board) <= ENDGAME_MATERIAL_THRESHOLD:
        return "endgame"
    return "middlegame"
