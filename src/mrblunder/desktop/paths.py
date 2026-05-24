"""Per-OS path resolution for the desktop bundle.

Two distinct concerns live here:

1. **User data directory** — where mrblunder.db, the engine pack
   and any future user-generated artefacts live. Survives uninstall;
   should be a place the user could find with a file manager.
       Windows: %USERPROFILE%\\Documents\\MrBlunder
       macOS:   ~/Documents/MrBlunder
       Linux:   ~/.local/share/MrBlunder (XDG-aware), fall back to ~/MrBlunder

2. **Bundled resource directory** — where the PyInstaller-packed
   binaries live at runtime. Different from the source tree:
       Frozen build: sys._MEIPASS (PyInstaller's temp extract dir)
       Dev runs:     <repo>/resources/<platform>/

Why two layers? Resources are shipped with the app and re-extracted
every launch (PyInstaller's onefile mode); user data must persist.
Mixing them causes either data loss on upgrade or read-only crashes
when the app tries to write into a frozen bundle.
"""

from __future__ import annotations

import os
import platform
import sys
from pathlib import Path


APP_NAME = "MrBlunder"


def is_frozen() -> bool:
    """True iff we're running inside a PyInstaller bundle."""
    return getattr(sys, "frozen", False)


def user_data_dir() -> Path:
    """Where to put mrblunder.db and any user-owned artefacts."""
    home = Path.home()
    sysname = platform.system()
    if sysname == "Windows":
        # `%USERPROFILE%\\Documents` is the conventional spot for
        # user-visible app data on Windows. Falls back to home if
        # Documents isn't there (rare; some setups disable it).
        docs = home / "Documents"
        base = docs if docs.exists() else home
        return base / APP_NAME
    if sysname == "Darwin":
        return home / "Documents" / APP_NAME
    # Linux + everything else: XDG_DATA_HOME first, then ~/.local/share.
    xdg = os.environ.get("XDG_DATA_HOME")
    if xdg:
        return Path(xdg) / APP_NAME
    return home / ".local" / "share" / APP_NAME


def default_sqlite_url() -> str:
    """SQLite URL for the user's main mrblunder DB."""
    db_path = user_data_dir() / "mrblunder.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    return f"sqlite:///{db_path.as_posix()}"


def bundle_resource_dir() -> Path:
    """Directory containing files shipped with the binary.

    Frozen → PyInstaller's _MEIPASS (re-extracted on every launch in
    onefile mode). Source → a `resources/` dir next to pyproject.toml.
    The dev fallback exists so contributors can iterate without rebuilding
    the PyInstaller bundle on every change.
    """
    if is_frozen():
        return Path(getattr(sys, "_MEIPASS"))
    # Dev path: repo root / resources
    return Path(__file__).resolve().parents[3] / "resources"


def bundled_stockfish() -> Path | None:
    """Path to the Stockfish binary that ships with the bundle.

    Per-OS naming inside the resources tree:
        resources/stockfish/windows/stockfish.exe
        resources/stockfish/macos/stockfish
        resources/stockfish/linux/stockfish

    Returns None if the binary isn't where we expect; the launcher
    falls back to PATH lookup in that case (useful for dev where the
    system Stockfish is installed via apt/brew/nix).
    """
    sysname = platform.system()
    subdir = {
        "Windows": "windows",
        "Darwin": "macos",
        "Linux": "linux",
    }.get(sysname)
    if not subdir:
        return None
    name = "stockfish.exe" if subdir == "windows" else "stockfish"
    candidate = bundle_resource_dir() / "stockfish" / subdir / name
    return candidate if candidate.exists() else None


def frontend_dir() -> Path:
    """Static frontend files. Live in the bundle's resource tree (for
    frozen builds) or under <repo>/frontend (for dev).
    """
    if is_frozen():
        return bundle_resource_dir() / "frontend"
    return Path(__file__).resolve().parents[3] / "frontend"
