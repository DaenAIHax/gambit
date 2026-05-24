"""Classify a game's opening by replaying its moves and looking up the
deepest EPD that appears in the `openings` reference table.

There is no fallback heuristic — if no position matches, the game is left
unclassified (eco/name = None), which is the honest answer.
"""

from __future__ import annotations

import io
from typing import Iterable

import chess
import chess.pgn
from sqlalchemy import bindparam, text
from sqlalchemy.orm import Session


# Realistically no opening in the lichess book extends past ~30 moves; the
# cap also bounds the SQL IN-list when classifying long games.
MAX_PLY_TO_CHECK = 60


def _lookup_deepest(db: Session, epds: list[str]) -> tuple[str, str] | None:
    """Pick the EPD with the highest ply among those we recognize."""
    if not epds:
        return None
    rows = db.execute(
        text(
            "SELECT epd, eco, name, ply FROM openings "
            "WHERE epd IN :epds "
            "ORDER BY ply DESC LIMIT 1"
        ).bindparams(bindparam("epds", expanding=True)),
        {"epds": epds},
    ).first()
    if rows is None:
        return None
    return rows.eco, rows.name


def classify_uci_moves(
    moves_uci: Iterable[str], db: Session
) -> tuple[str, str] | None:
    """Replay UCI moves and return (eco, name) of the deepest match, or None."""
    board = chess.Board()
    epds: list[str] = []
    for i, uci in enumerate(moves_uci):
        if i >= MAX_PLY_TO_CHECK:
            break
        try:
            move = chess.Move.from_uci(uci)
        except (ValueError, chess.InvalidMoveError):
            break
        if move not in board.legal_moves:
            break
        board.push(move)
        epds.append(board.epd())
    return _lookup_deepest(db, epds)


def classify_pgn(pgn_str: str, db: Session) -> tuple[str, str] | None:
    """Parse a full PGN string and classify by deepest EPD match."""
    if not pgn_str.strip():
        return None
    game = chess.pgn.read_game(io.StringIO(pgn_str))
    if game is None:
        return None
    board = game.board()
    epds: list[str] = []
    for i, move in enumerate(game.mainline_moves()):
        if i >= MAX_PLY_TO_CHECK:
            break
        board.push(move)
        epds.append(board.epd())
    return _lookup_deepest(db, epds)
