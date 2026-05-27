from __future__ import annotations

import logging
import os
import shutil
from pathlib import Path

import chess
import chess.engine

logger = logging.getLogger(__name__)


# Stockfish official `UCI_Elo` clamp range
UCI_ELO_MIN = 1320
UCI_ELO_MAX = 3190


def _engines_install_dir() -> Path:
    """Same XDG path the catalog downloader writes to.

    Kept duplicated (vs. importing from mrblunder.api.catalog) to avoid
    a circular import — engines must be importable before the API layer
    is wired up at startup."""
    override = os.environ.get("MRBLUNDER_ENGINES_DIR")
    if override:
        return Path(override).expanduser()
    xdg = os.environ.get("XDG_DATA_HOME") or "~/.local/share"
    return Path(xdg).expanduser() / "mrblunder" / "engines"


def _binary_in_engine_dir(engine_id: str) -> str | None:
    """Find an executable named stockfish* inside a single engine dir."""
    engine_dir = _engines_install_dir() / engine_id
    if not engine_dir.is_dir():
        return None
    for candidate in engine_dir.rglob("stockfish*"):
        if not candidate.is_file():
            continue
        name = candidate.name.lower()
        if name.endswith((".txt", ".md", ".sh", ".py", ".cff", ".yml", ".cpp", ".h")):
            continue
        if os.access(candidate, os.X_OK) or name.endswith(".exe"):
            return str(candidate)
    return None


def _get_active_stockfish_id() -> str | None:
    """Read the user's preferred stockfish engine id from app_settings.

    Lazy DB import — at import-time the API layer isn't wired yet and the
    DB session factory may not exist. Catching any exception is intentional:
    if the DB is unreachable, the schema is missing, or there's no
    preference saved, we silently fall through to the legacy resolver
    so the app keeps working."""
    try:
        from mrblunder.db.models import AppSetting
        from mrblunder.db.session import SessionLocal
        with SessionLocal() as db:
            row = db.get(AppSetting, "active_engine_binaries")
            if row is None or not row.value:
                return None
            return (row.value or {}).get("stockfish")
    except Exception:
        return None


def _find_downloaded_stockfish() -> str | None:
    """Return the path of a Stockfish binary inside the user's downloaded
    engines dir, or None if nothing is installed.

    We walk every `stockfish-*` subdir and pick the first file whose name
    starts with 'stockfish' and is executable. The official tarballs
    extract to <id>/stockfish/stockfish-<platform>-<arch>; the official
    zips drop stockfish-<platform>-<arch>.exe at the root."""
    root = _engines_install_dir()
    if not root.exists():
        return None
    # Newest-first by directory name (versions sort lexicographically
    # well enough — sf_18 > sf_17).
    for engine_dir in sorted(root.iterdir(), reverse=True):
        if not engine_dir.is_dir() or not engine_dir.name.startswith("stockfish-"):
            continue
        found = _binary_in_engine_dir(engine_dir.name)
        if found:
            return found
    return None


def default_stockfish_path() -> str:
    """Resolve Stockfish at call time so engines downloaded after
    startup are picked up without a server restart.

    Order:
      1. STOCKFISH_PATH env override
      2. User-activated binary (preference saved in app_settings via
         POST /api/catalog/engines/{id}/activate)
      3. Newest binary in the catalog's engines dir (downloaded via the
         in-app download manager)
      4. `stockfish` on the system PATH (nix devshell, system pkg, …)
      5. literal 'stockfish' — lets python-chess raise its own
         FileNotFoundError with a helpful message.
    """
    explicit = os.environ.get("STOCKFISH_PATH")
    if explicit:
        return explicit
    active_id = _get_active_stockfish_id()
    if active_id:
        preferred = _binary_in_engine_dir(active_id)
        if preferred:
            return preferred
        # Fall through if the user activated something that's no longer
        # on disk (manually deleted, dir corrupted, …).
    downloaded = _find_downloaded_stockfish()
    if downloaded:
        return downloaded
    on_path = shutil.which("stockfish")
    if on_path:
        return on_path
    return "stockfish"


# Resolve a Play-supplied engine id to a binary path, falling back to the
# usual default chain when the id is the system sentinel or can't be
# located on disk. The Play view sends this per-game so picking
# "Stockfish 18 (linux, bmi2)" in the opponent dropdown actually
# instantiates that binary, independent of which engine is globally
# activated for analysis.
SYSTEM_STOCKFISH_ID = "stockfish-system"


def stockfish_path_for_id(engine_id: str | None) -> str:
    if not engine_id or engine_id == SYSTEM_STOCKFISH_ID:
        # Built-in sentinel — skip the active-binary lookup, but DO honour
        # the launcher-pinned STOCKFISH_PATH (which points at the
        # PyInstaller-bundled binary on desktop installs). Without that
        # check, picking "built-in" on a desktop build would fall through
        # to a non-existent system stockfish.
        explicit = os.environ.get("STOCKFISH_PATH")
        if explicit:
            return explicit
        on_path = shutil.which("stockfish")
        if on_path:
            return on_path
        return "stockfish"
    located = _binary_in_engine_dir(engine_id)
    if located:
        return located
    # Unknown / missing id — best-effort fallback to the default chain so
    # the game still starts instead of 500-ing.
    return default_stockfish_path()


# Kept for backward-compat with anything that imports DEFAULT_BIN —
# captured at import time so the value is stable per worker; callers
# that want freshness should use default_stockfish_path() directly.
DEFAULT_BIN = default_stockfish_path()


def open_stockfish(
    path: str | None = None,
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

    `path=None` resolves lazily via default_stockfish_path() so engines
    downloaded after server startup are picked up automatically.
    """
    if path is None:
        path = default_stockfish_path()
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
