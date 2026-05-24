"""Leela engine wrapper — runs Lc0 with the strong Leela networks.

Same lc0 binary as the Maia wrapper, but loaded with competitive
networks (BT4 / T2 / T1 distilled) and configured for actual search
instead of policy-only play. Use this when you want Leela to *think*;
use the Maia wrapper when you want human-like 1-node play.

Weights live in `.data/leela/leela-{tier}.pb.gz`, where tier is one of
`small`, `medium`, `big`. Download with `scripts/leela/fetch-weights.sh`.
The lc0 binary comes from the nix devShell (see flake.nix); set
`LC0_PATH` to override.
"""

from __future__ import annotations

import os
import shutil
from pathlib import Path

import chess
import chess.engine

DEFAULT_BIN = os.environ.get("LC0_PATH", "lc0")
WEIGHTS_DIR = Path(__file__).resolve().parents[3] / ".data" / "leela"

AVAILABLE_TIERS: tuple[str, ...] = ("small", "medium", "big")


def leela_available() -> bool:
    """True iff the lc0 binary is callable and at least one tier of weights exists."""
    if shutil.which(DEFAULT_BIN) is None:
        return False
    return any((WEIGHTS_DIR / f"leela-{t}.pb.gz").exists() for t in AVAILABLE_TIERS)


def installed_tiers() -> tuple[str, ...]:
    return tuple(t for t in AVAILABLE_TIERS if (WEIGHTS_DIR / f"leela-{t}.pb.gz").exists())


def weights_path(tier: str) -> Path:
    if tier not in AVAILABLE_TIERS:
        raise ValueError(
            f"unsupported leela tier {tier!r}; choose one of {AVAILABLE_TIERS}"
        )
    p = WEIGHTS_DIR / f"leela-{tier}.pb.gz"
    if not p.exists():
        raise FileNotFoundError(f"leela weights not found: {p}")
    return p


def open_leela(
    tier: str = "medium",
    *,
    path: str = DEFAULT_BIN,
    threads: int = 2,
    backend: str | None = None,
) -> chess.engine.SimpleEngine:
    """Spawn lc0 loaded with the chosen Leela tier weights, full search enabled.

    On a CPU-only build (nix default) the backend is `eigen`. Passing
    `backend="opencl"` or `"cuda"` only works if the lc0 binary was
    compiled with that backend.
    """
    weights = weights_path(tier)
    eng = chess.engine.SimpleEngine.popen_uci(path)
    options: dict[str, object] = {
        "WeightsFile": str(weights),
        "Threads": threads,
    }
    if backend is not None:
        options["Backend"] = backend
    eng.configure(options)
    return eng


def play_move(
    engine: chess.engine.SimpleEngine,
    board: chess.Board,
    *,
    nodes: int | None = None,
    time: float | None = None,
    depth: int | None = None,
) -> chess.Move:
    """Pick a move from Leela. Defaults to 1s/move if no limit is given."""
    if nodes is not None:
        limit = chess.engine.Limit(nodes=nodes)
    elif depth is not None:
        limit = chess.engine.Limit(depth=depth)
    elif time is not None:
        limit = chess.engine.Limit(time=time)
    else:
        limit = chess.engine.Limit(time=1.0)
    return engine.play(board, limit).move
