# PyInstaller spec for the Mr Blunder desktop bundle.
#
# Build (from repo root):
#   pyinstaller scripts/pyinstaller/mrblunder.spec --clean --noconfirm
#
# Output:
#   dist/MrBlunder            (Linux/macOS dir bundle)
#   dist/MrBlunder.exe        (Windows onefile)
#
# Per-OS quirks:
#   - Windows: onefile + windowed (no console). Code-signing is a
#     post-build step (signtool.exe) not handled here.
#   - macOS: a .app bundle gets generated alongside the binary;
#     code-signing/notarization is a separate step.
#   - Linux: AppImage is built from `dist/MrBlunder/` via a shell
#     script in the CI workflow, not by PyInstaller directly.
#
# Resources bundled (all under the resources/ tree at repo root):
#   - frontend/         → static HTML/CSS/JS, mounted by FastAPI
#   - alembic/          → migrations + alembic.ini, needed for stamp
#   - resources/stockfish/<os>/ → Stockfish binary for the host OS
#
# Stockfish binaries are platform-specific and NOT checked into the
# repo (too big, license-y); the build step downloads them per-OS.
# See scripts/pyinstaller/fetch-stockfish.sh.

import platform
from pathlib import Path

from PyInstaller.utils.hooks import collect_data_files, collect_submodules

PROJECT_ROOT = Path(SPECPATH).resolve().parents[1]

sysname = platform.system()
if sysname == "Windows":
    sf_subdir = "windows"
    sf_bin = "stockfish.exe"
elif sysname == "Darwin":
    sf_subdir = "macos"
    sf_bin = "stockfish"
else:
    sf_subdir = "linux"
    sf_bin = "stockfish"

datas = [
    # (src_path, dest_path_inside_bundle)
    (str(PROJECT_ROOT / "frontend"), "frontend"),
    (str(PROJECT_ROOT / "alembic"), "alembic"),
    (str(PROJECT_ROOT / "alembic.ini"), "."),
    # Engine catalog JSON — api/catalog.py:_load_catalog reads it via a
    # path relative to the mrblunder package, so it has to land at
    # _internal/mrblunder/data/catalog/engines.json in the frozen
    # bundle. Without it, /api/catalog/engines returns 500 and the
    # Engines tab in the SPA is unusable.
    (str(PROJECT_ROOT / "src" / "mrblunder" / "data"),
     "mrblunder/data"),
]

sf_path = PROJECT_ROOT / "resources" / "stockfish" / sf_subdir / sf_bin
if sf_path.exists():
    datas.append((str(sf_path), f"stockfish/{sf_subdir}"))

# Hidden imports — FastAPI/SQLAlchemy/etc. pull in modules via strings
# that PyInstaller's static analysis misses. Add anything that breaks
# at runtime here.
hiddenimports = [
    "uvicorn.logging",
    "uvicorn.loops.auto",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.lifespan.on",
    # SQLAlchemy dialects loaded by URL scheme — `from_url` does an
    # implicit import of the dialect module by name.
    "sqlalchemy.dialects.sqlite",
    # alembic env.py imports settings dynamically via `import_module`.
    "mrblunder.db.models",
]

# pywebview picks a GUI backend (Qt / GTK / Cocoa / EdgeChromium) at
# import time by walking webview.platforms.* and trying each. Static
# analysis can't see that walk, so without `collect_submodules` the
# frozen bundle crashes with "No Qt bindings could be found" / GTK
# "No module named 'gi'" the moment _open_window() runs. Same story
# for qtpy, which lazy-imports the actual PyQt6 binding.
hiddenimports += collect_submodules("webview")
hiddenimports += collect_submodules("qtpy")

# Qt plugin tree (platforms/, imageformats/, …) lives next to the
# PyQt6 .so files but isn't seen by the .so analysis, so we have to
# walk the package data explicitly. Without this, Qt fails to find
# the `xcb` platform plugin on Linux and pywebview never spawns a
# window.
datas += collect_data_files("PyQt6", includes=["Qt6/plugins/**/*"])


a = Analysis(
    [str(PROJECT_ROOT / "src" / "mrblunder" / "desktop" / "launcher.py")],
    pathex=[str(PROJECT_ROOT / "src")],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    runtime_hooks=[],
    excludes=[
        # Big optional deps we don't ship: bring nothing into the bundle.
        "tkinter",
        "PIL",
        "numpy.tests",
        "scipy",
        "matplotlib",
    ],
    noarchive=False,
)
pyz = PYZ(a.pure, a.zipped_data)

if sysname == "Windows":
    # Onefile on Windows so distribution is a single .exe.
    # `windowed` hides the console window the launcher opens.
    exe = EXE(
        pyz, a.scripts, a.binaries, a.zipfiles, a.datas, [],
        name="MrBlunder",
        debug=False,
        bootloader_ignore_signals=False,
        strip=False,
        upx=False,
        console=False,
        disable_windowed_traceback=False,
        argv_emulation=False,
        target_arch=None,
        codesign_identity=None,
        entitlements_file=None,
    )
else:
    # macOS / Linux: build as a directory bundle so subprocess.Popen
    # of Stockfish doesn't have to re-extract from the onefile archive
    # on every launch (cuts cold-start time substantially).
    exe = EXE(
        pyz, a.scripts, [],
        exclude_binaries=True,
        name="MrBlunder",
        debug=False,
        bootloader_ignore_signals=False,
        strip=False,
        upx=False,
        console=False,
    )
    coll = COLLECT(
        exe, a.binaries, a.zipfiles, a.datas,
        strip=False,
        upx=False,
        upx_exclude=[],
        name="MrBlunder",
    )
    if sysname == "Darwin":
        # Produce a .app bundle in addition to the directory.
        app = BUNDLE(
            coll,
            name="MrBlunder.app",
            icon=None,  # TODO: ship .icns once a logo exists
            bundle_identifier="org.mrblunder.desktop",
            info_plist={
                "NSHighResolutionCapable": True,
                "LSApplicationCategoryType": "public.app-category.games",
                # Disable App Transport Security for the local HTTP
                # connection to our embedded uvicorn server.
                "NSAppTransportSecurity": {
                    "NSAllowsLocalNetworking": True,
                },
            },
        )
