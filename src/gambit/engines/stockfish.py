from __future__ import annotations

import os

import chess
import chess.engine

DEFAULT_BIN = os.environ.get("STOCKFISH_PATH", "stockfish")


def open_stockfish(path: str = DEFAULT_BIN) -> chess.engine.SimpleEngine:
    """Spawn a Stockfish UCI subprocess. Caller owns the lifecycle."""
    return chess.engine.SimpleEngine.popen_uci(path)


def analyze_position(
    engine: chess.engine.SimpleEngine,
    board: chess.Board,
    depth: int = 18,
) -> dict:
    """Single-line analysis from the side-to-move POV.

    Returned dict matches the columns we persist in `evaluations`
    (multipv left to the post-game pipeline in Phase 2).
    """
    info = engine.analyse(board, chess.engine.Limit(depth=depth))
    score = info["score"].pov(board.turn)
    pv = info.get("pv", [])
    return {
        "depth": info.get("depth", depth),
        "eval_cp": score.score(mate_score=None),
        "eval_mate": score.mate(),
        "best_move_uci": pv[0].uci() if pv else "",
    }


def play_move(
    engine: chess.engine.SimpleEngine,
    board: chess.Board,
    depth: int = 18,
) -> chess.Move:
    """Ask the engine for its best move at the given depth."""
    return engine.play(board, chess.engine.Limit(depth=depth)).move
