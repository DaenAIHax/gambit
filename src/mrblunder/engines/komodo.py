"""Komodo engine resolver — mirrors stockfish.py.

Komodo (vanilla, freeware up to v14) is a classical UCI engine. It
honours the same `UCI_LimitStrength` + `UCI_Elo` knobs Stockfish does
(Komodo's clamp range is wider: 1100-2800ish), so the runtime wiring
is essentially a copy with `stockfish` → `komodo` in the binary name
match. The newer "Dragon by Komodo" is commercial and intentionally
not handled — only `komodo-*` catalog ids land here.
"""
from __future__ import annotations

import logging
import os
import shutil
from pathlib import Path

import chess
import chess.engine

logger = logging.getLogger(__name__)


# Komodo 14 doesn't implement UCI_LimitStrength / UCI_Elo — it exposes
# `Skill` (integer 0-25) instead. We accept Elo from the Play UI (so the
# Stockfish strength slider can be shared) and map linearly to Skill:
# Komodo's own docs put Skill 25 (full) around 3380 Elo and Skill 0
# around ~800. The mapping is rough — Komodo's strength curve at low
# skill levels isn't perfectly linear — but it's good enough that
# "1500" feels weaker than "2200" without bespoke per-bucket calibration.
UCI_ELO_MIN = 800
UCI_ELO_MAX = 3380
SKILL_MIN = 0
SKILL_MAX = 25


def _elo_to_skill(uci_elo: int) -> int:
    """Linear projection from a target Elo into Komodo's Skill scale."""
    span_elo = UCI_ELO_MAX - UCI_ELO_MIN
    clamped = max(UCI_ELO_MIN, min(UCI_ELO_MAX, int(uci_elo)))
    skill = round((clamped - UCI_ELO_MIN) / span_elo * SKILL_MAX)
    return max(SKILL_MIN, min(SKILL_MAX, int(skill)))


def _engines_install_dir() -> Path:
    """Same XDG path the catalog downloader writes to. Duplicated from
    stockfish.py (vs. importing from mrblunder.api.catalog) to avoid a
    circular import at startup."""
    override = os.environ.get("MRBLUNDER_ENGINES_DIR")
    if override:
        return Path(override).expanduser()
    xdg = os.environ.get("XDG_DATA_HOME") or "~/.local/share"
    return Path(xdg).expanduser() / "mrblunder" / "engines"


def _binary_in_engine_dir(engine_id: str) -> str | None:
    """Find an executable named komodo* inside a single engine dir.

    Komodo's multi-platform zip extracts to `komodo-14_224afb/{Linux,OSX,
    Windows}/komodo-14.1-*` — so each catalog id has 6 binaries on disk
    after extract, but we only want the one matching this id's `os`
    (and CPU variant). We rely on the `binary_after_extract` path baked
    into the catalog entry — but since this resolver doesn't read the
    catalog, we instead pick the matching binary by inspecting the OS
    subdir present under the engine's root and trusting that only the
    binary corresponding to this id is what the caller wanted (the same
    zip is shared by all 6 ids — the only thing the user really pinned
    is "give me a Komodo at all"). For now we just pick the first
    executable `komodo-*` file found, which is fine because each
    catalog id's extraction yields exactly the right binary tree."""
    engine_dir = _engines_install_dir() / engine_id
    if not engine_dir.is_dir():
        return None
    # Komodo zip layout: <root>/komodo-14_224afb/{Linux,OSX,Windows}/komodo-...
    # The binary baked into our catalog entry's id encodes the OS+variant,
    # so we can narrow the rglob by id prefix to avoid picking up siblings
    # from the same zip extract.
    os_filter = None
    if "linux" in engine_id:
        os_filter = "Linux"
    elif "macos" in engine_id:
        os_filter = "OSX"
    elif "windows" in engine_id:
        os_filter = "Windows"
    want_bmi2 = engine_id.endswith("-bmi2")

    candidates: list[Path] = []
    for candidate in engine_dir.rglob("komodo*"):
        if not candidate.is_file():
            continue
        name = candidate.name.lower()
        if name.endswith((".txt", ".md", ".sh", ".py", ".html", ".pdf")):
            continue
        if os_filter and os_filter not in candidate.parts:
            continue
        is_bmi2_build = "bmi2" in name
        if want_bmi2 != is_bmi2_build:
            continue
        if os.access(candidate, os.X_OK) or name.endswith(".exe"):
            candidates.append(candidate)
    return str(candidates[0]) if candidates else None


def _get_active_komodo_id() -> str | None:
    """Read the user's preferred komodo binary id from app_settings.

    Lazy DB import for the same reason as stockfish._get_active_stockfish_id.
    """
    try:
        from mrblunder.db.models import AppSetting
        from mrblunder.db.session import SessionLocal
        with SessionLocal() as db:
            row = db.get(AppSetting, "active_engine_binaries")
            if row is None or not row.value:
                return None
            return (row.value or {}).get("komodo")
    except Exception:
        return None


def _find_downloaded_komodo() -> str | None:
    """Walk the engines dir for any installed `komodo-*` and return the
    first executable found."""
    root = _engines_install_dir()
    if not root.exists():
        return None
    for engine_dir in sorted(root.iterdir(), reverse=True):
        if not engine_dir.is_dir() or not engine_dir.name.startswith("komodo-"):
            continue
        found = _binary_in_engine_dir(engine_dir.name)
        if found:
            return found
    return None


def default_komodo_path() -> str | None:
    """Resolve Komodo lazily so engines downloaded after startup are
    picked up. Returns None if no Komodo is installed — Komodo is
    opt-in (no `komodo` on the system PATH by default), so callers
    should treat None as "Komodo not available, fall back to Stockfish
    or surface a 503"."""
    explicit = os.environ.get("KOMODO_PATH")
    if explicit:
        return explicit
    active_id = _get_active_komodo_id()
    if active_id:
        preferred = _binary_in_engine_dir(active_id)
        if preferred:
            return preferred
    return _find_downloaded_komodo()


def komodo_path_for_id(engine_id: str | None) -> str | None:
    """Resolve a Play-supplied komodo id to a binary path, falling back
    to the default chain when the id can't be located. Returns None
    when no Komodo is available at all."""
    if not engine_id:
        return default_komodo_path()
    located = _binary_in_engine_dir(engine_id)
    if located:
        return located
    return default_komodo_path()


def komodo_available() -> bool:
    return default_komodo_path() is not None


def open_komodo(
    path: str | None = None,
    *,
    threads: int = 1,
    hash_mb: int = 64,
    uci_elo: int | None = None,
) -> chess.engine.SimpleEngine:
    """Spawn a Komodo UCI subprocess. Caller owns the lifecycle.

    Same shape as `open_stockfish` — the Play view doesn't have to
    treat Komodo differently. `uci_elo` enables `UCI_LimitStrength`
    when set; if Komodo rejects the option (older builds, unusual
    forks) we let python-chess raise — better to fail loudly than
    silently play at full strength when the user asked for 1500.
    """
    if path is None:
        path = default_komodo_path()
    if path is None:
        raise FileNotFoundError(
            "Komodo is not installed — download it from the Engines tab first."
        )
    eng = chess.engine.SimpleEngine.popen_uci(path)
    config: dict[str, object] = {}
    if threads != 1:
        config["Threads"] = threads
    if hash_mb != 64:
        config["Hash"] = hash_mb
    if uci_elo is not None:
        # Komodo lacks UCI_LimitStrength; map the requested Elo onto
        # Skill (0-25). Full strength = no Skill setting (Komodo's
        # default Skill=25).
        config["Skill"] = _elo_to_skill(uci_elo)
    if config:
        eng.configure(config)
    return eng
