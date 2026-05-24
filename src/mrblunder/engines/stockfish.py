from __future__ import annotations

import os

import chess
import chess.engine

DEFAULT_BIN = os.environ.get("STOCKFISH_PATH", "stockfish")


# Stockfish official `UCI_Elo` clamp range
UCI_ELO_MIN = 1320
UCI_ELO_MAX = 3190


def open_stockfish(
    path: str = DEFAULT_BIN,
    *,
    threads: int = 1,
    hash_mb: int = 64,
    uci_elo: int | None = None,
) -> chess.engine.SimpleEngine:
    """Spawn a Stockfish UCI subprocess. Caller owns the lifecycle.

    `threads` and `hash_mb` tune compute. `uci_elo` enables
    `UCI_LimitStrength` and pins playing strength to a target rating
    (clamped to Stockfish's 1320-3190 range). When `uci_elo` is None
    the engine plays at full strength.
    """
    eng = chess.engine.SimpleEngine.popen_uci(path)
    config: dict[str, object] = {}
    if threads != 1:
        config["Threads"] = threads
    if hash_mb != 64:
        config["Hash"] = hash_mb
    if uci_elo is not None:
        clamped = max(UCI_ELO_MIN, min(UCI_ELO_MAX, int(uci_elo)))
        config["UCI_LimitStrength"] = True
        config["UCI_Elo"] = clamped
    if config:
        eng.configure(config)
    return eng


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
