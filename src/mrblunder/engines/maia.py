"""Maia engine wrapper — runs Lc0 with Maia weights.

Maia is a neural-net engine trained to play like a human at a target
rating. It works as a vanilla UCI engine (Lc0 binary + `WeightsFile`),
but is meant to be played at "1 node per move" — pure policy, no search
— so its move choices reflect the trained human style rather than
deeper calculation.

The 9 v1 weight files (1100..1900, step 100) live in `.data/maia/`.
The Lc0 binary comes from the nix devShell (see flake.nix); set
`LC0_PATH` to override.
"""

from __future__ import annotations

import os
import shutil
from pathlib import Path

import chess
import chess.engine

DEFAULT_BIN = os.environ.get("LC0_PATH", "lc0")
WEIGHTS_DIR = Path(__file__).resolve().parents[3] / ".data" / "maia"

AVAILABLE_RATINGS: tuple[int, ...] = (1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900)


def maia_available() -> bool:
    """True iff the lc0 binary is callable and at least one weights file exists."""
    if shutil.which(DEFAULT_BIN) is None:
        return False
    return any((WEIGHTS_DIR / f"maia-{r}.pb.gz").exists() for r in AVAILABLE_RATINGS)


def weights_path(rating: int) -> Path:
    if rating not in AVAILABLE_RATINGS:
        raise ValueError(
            f"unsupported maia rating {rating}; choose one of {AVAILABLE_RATINGS}"
        )
    p = WEIGHTS_DIR / f"maia-{rating}.pb.gz"
    if not p.exists():
        raise FileNotFoundError(f"maia weights not found: {p}")
    return p


def open_maia(rating: int, *, path: str = DEFAULT_BIN) -> chess.engine.SimpleEngine:
    """Spawn lc0 loaded with Maia-`rating` weights, configured for human-like
    move selection (no search, no temperature)."""
    weights = weights_path(rating)
    eng = chess.engine.SimpleEngine.popen_uci(path)
    # Maia is meant to be sampled greedily from the policy head — limit
    # search to 1 node (see play_move). lc0 0.31 removed the older
    # Temperature/TemperatureWinpctCutoff/TemperatureVisitOffset knobs;
    # at 1 node those knobs no longer have anywhere to bite, so the
    # plain WeightsFile + single-threaded setup gives the trained style.
    eng.configure({"WeightsFile": str(weights), "Threads": 1})
    return eng


def play_move(engine: chess.engine.SimpleEngine, board: chess.Board) -> chess.Move:
    """Maia plays at 1 node per move — that's the whole point of the model."""
    return engine.play(board, chess.engine.Limit(nodes=1)).move


def policy_top(
    engine: chess.engine.SimpleEngine,
    board: chess.Board,
    n: int = 3,
) -> list[tuple[chess.Move, int | None]]:
    """Top-N most likely moves at the Maia rating. Returns (move, score_cp).

    Maia is a 1-node policy network — `engine.analyse(..., multipv=n)`
    here surfaces the raw policy distribution, not a search ladder.
    Lc0's score is a Q-value scaled to centipawns; with 1 node it's
    largely the policy prior, so treat it as a relative confidence
    signal ("this is how strongly the NN prefers this move") rather
    than a hard eval. Useful for showing "an 1800-rated human would
    most likely play Nf6, then e4, then Bc5" instead of just the top one.
    """
    infos = engine.analyse(
        board,
        chess.engine.Limit(nodes=1),
        multipv=max(1, n),
    )
    # python-chess returns a list when multipv is set, but a dict when
    # the engine ignores the option — normalize so callers don't care.
    if isinstance(infos, dict):
        infos = [infos]
    out: list[tuple[chess.Move, int | None]] = []
    for info in infos:
        pv = info.get("pv") or []
        if not pv:
            continue
        score = info.get("score")
        cp = None
        if score is not None:
            cp = score.pov(board.turn).score(mate_score=None)
        out.append((pv[0], cp))
    return out


def installed_ratings() -> tuple[int, ...]:
    """Subset of AVAILABLE_RATINGS whose weights file is actually on disk.

    Lets the analysis API surface only Maia variants the user can run,
    without round-tripping through the catalog table."""
    return tuple(
        r for r in AVAILABLE_RATINGS
        if (WEIGHTS_DIR / f"maia-{r}.pb.gz").exists()
    )
