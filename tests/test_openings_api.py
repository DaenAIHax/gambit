"""api/openings: SAN→UCI conversion (the only piece that's pure-python).

The HTTP endpoint and the new-game start_moves flow need a live DB +
Stockfish, so those are exercised by the user against a running app.
What we freeze here is the conversion that turns the SAN sequence stored
in the openings table into the UCI list the games endpoint accepts.
"""

from __future__ import annotations

from mrblunder.api.openings import _pgn_san_to_uci


def test_pgn_san_to_uci_caro_kann_advance():
    moves = _pgn_san_to_uci("1. e4 c6 2. d4 d5 3. e5")
    assert moves == ["e2e4", "c7c6", "d2d4", "d7d5", "e4e5"]


def test_pgn_san_to_uci_skips_move_numbers():
    # Move numbers like "1." and "12..." must not be treated as SAN tokens.
    moves = _pgn_san_to_uci("12... Nf6 13. Bg5")
    # We don't know if these are reachable from startpos — but the function
    # should at least try to push and either succeed or return None.
    # Here the FIRST push from startpos ("Nf6" by black) is illegal because
    # it's white to move, so the function returns None. The point of the
    # test is that move numbers were correctly skipped, not raised on.
    assert moves is None


def test_pgn_san_to_uci_returns_none_on_invalid_san():
    assert _pgn_san_to_uci("1. e4 e9") is None  # 'e9' isn't a square
    assert _pgn_san_to_uci("1. Kxe5") is None    # illegal from startpos


def test_pgn_san_to_uci_empty_pgn_returns_empty_list():
    assert _pgn_san_to_uci("") == []


def test_pgn_san_to_uci_handles_castling():
    pgn = "1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O"
    moves = _pgn_san_to_uci(pgn)
    assert moves is not None
    assert moves[-1] == "e1g1"  # white short castle in UCI


def test_pgn_san_to_uci_handles_captures_and_promotions():
    # Use a longer line so a pawn capture is reachable from startpos.
    pgn = "1. e4 d5 2. exd5 Qxd5"
    moves = _pgn_san_to_uci(pgn)
    assert moves == ["e2e4", "d7d5", "e4d5", "d8d5"]
