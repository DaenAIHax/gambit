import chess

from mrblunder.analysis.phase import classify_phase, material_total, queens_present


def test_starting_position_is_opening():
    board = chess.Board()
    assert classify_phase(board) == "opening"


def test_move_5_no_eco_still_opening():
    board = chess.Board()
    for uci in ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4", "g8f6"]:
        board.push_uci(uci)
    # fullmove=4, no ECO known → still opening (cap=10)
    assert classify_phase(board, has_eco=False) == "opening"


def test_starting_material_is_78_points():
    # 8 pawns + 2 knights + 2 bishops + 2 rooks + 1 queen = 39 per side, 78 total
    board = chess.Board()
    assert material_total(board) == 78


def test_queens_present_in_starting():
    assert queens_present(chess.Board()) is True


def test_endgame_when_queens_off_and_low_material():
    # K+R vs K+R is 10 points total, queens off → endgame
    board = chess.Board("4k2r/8/8/8/8/8/8/4K2R w Kk - 0 30")
    assert queens_present(board) is False
    assert material_total(board) == 10
    assert classify_phase(board) == "endgame"


def test_middlegame_with_queens_and_full_pieces_after_opening():
    # Move 15, queens still on, plenty of material → middlegame
    board = chess.Board("r1bq1rk1/ppp2ppp/2n2n2/3pp3/3PP3/2N2N2/PPP2PPP/R1BQ1RK1 w - - 0 15")
    assert queens_present(board) is True
    assert classify_phase(board) == "middlegame"


def test_eco_known_extends_opening_to_move_12():
    # Move 11 with ECO known should still be opening
    board = chess.Board("r1bq1rk1/ppp2ppp/2n2n2/3pp3/3PP3/2N2N2/PPP2PPP/R1BQ1RK1 w - - 0 11")
    assert classify_phase(board, has_eco=True) == "opening"
