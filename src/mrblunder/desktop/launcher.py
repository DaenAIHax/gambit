"""Desktop entry point.

Boots an in-process uvicorn server on a free local port, then opens a
native window via pywebview pointing at it. When the window closes,
the server is shut down and the process exits.

The launcher is the PyInstaller entry point — see scripts/pyinstaller/
for the spec files. It's also runnable from source during development:

    python -m mrblunder.desktop.launcher

In dev mode it expects Stockfish on PATH and reads the frontend from
the source tree. In the frozen build it uses bundled Stockfish + the
PyInstaller-extracted resource tree.
"""

from __future__ import annotations

import contextlib
import logging
import os
import shutil
import socket
import sys
import threading
import time
from typing import Optional

from mrblunder.desktop.paths import (
    APP_NAME,
    bundled_stockfish,
    default_sqlite_url,
    frontend_dir,
    is_frozen,
)


logger = logging.getLogger(__name__)


def _free_port() -> int:
    """Ask the OS for a free TCP port we can bind uvicorn to.

    Picked via `SO_REUSEADDR` + bind to 0 → kernel picks an ephemeral.
    We then close the socket; uvicorn will rebind to the same port a
    fraction of a second later. Race-window is irrelevant on a desktop
    install where nothing else competes for ephemeral ports.
    """
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def _resolve_stockfish() -> Optional[str]:
    """Pick the Stockfish binary to use.

    Priority:
      1. Caller's STOCKFISH_PATH env var (lets advanced users override)
      2. Bundled binary inside the PyInstaller resource tree
      3. System `stockfish` on PATH (dev mode + Linux users who already
         have it installed)

    Returns the absolute path, or None if none is available — the app
    boots either way; coach/analysis features will surface the missing
    engine on first use.
    """
    override = os.environ.get("STOCKFISH_PATH")
    if override and os.path.exists(override):
        return override
    bundled = bundled_stockfish()
    if bundled is not None:
        return str(bundled)
    on_path = shutil.which("stockfish")
    return on_path


def _wait_for_server(port: int, *, timeout_s: float = 30.0) -> bool:
    """Poll /api/coach/status until the server responds (or we time out).

    Cheaper than instrumenting uvicorn's startup events: the launcher
    is single-threaded and we don't really care about precision here.
    """
    import urllib.request
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(
                f"http://127.0.0.1:{port}/api/coach/status", timeout=0.5
            ) as resp:
                if resp.status == 200:
                    return True
        except Exception:  # noqa: BLE001 — connection refused / no route yet
            pass
        time.sleep(0.15)
    return False


def _start_server(port: int) -> threading.Thread:
    """Run uvicorn in a daemon thread so the GUI thread can drive
    pywebview. The thread dies with the process when the window closes.
    """
    import uvicorn

    # Inline import: pulling FastAPI early means schema bootstrap runs
    # before the window opens, so the first request the user makes
    # doesn't pay migration latency.
    from mrblunder.main import app  # noqa: F401 — imported for side effects

    config = uvicorn.Config(
        "mrblunder.main:app",
        host="127.0.0.1",
        port=port,
        log_level="info",
        # In dev we'd reload on file change; the bundled binary can't
        # — there are no source files on disk to watch.
        reload=False,
        # Single worker is correct for SQLite (one writer at a time)
        # and avoids the multiprocessing fork that PyInstaller doesn't
        # play nicely with on Windows.
        workers=1,
    )
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True, name="uvicorn")
    thread.start()
    return thread


def _wire_environment() -> None:
    """Set the env vars the FastAPI app reads at import time.

    Done BEFORE `mrblunder.main` is imported so `config.Settings()`
    sees the right values. Idempotent — `os.environ.setdefault`
    preserves anything the user (or PyInstaller bootstrap) already set.
    """
    os.environ.setdefault("DATABASE_URL", default_sqlite_url())

    sf = _resolve_stockfish()
    if sf is not None:
        os.environ.setdefault("STOCKFISH_PATH", sf)

    # The default Ollama URL (`172.17.0.1:11434`) assumes a Docker
    # bridge — wrong for the desktop binary. Repoint to localhost.
    os.environ.setdefault("OLLAMA_URL", "http://127.0.0.1:11434")


def _open_window(port: int) -> None:
    """Open the native window. Blocks until the user closes it."""
    try:
        import webview
    except ImportError as exc:
        raise RuntimeError(
            "pywebview not installed. `pip install '.[desktop]'` to enable the GUI."
        ) from exc

    window = webview.create_window(
        title=APP_NAME,
        # /app is the Preact shell; / is the legacy homepage we kept around
        # for backwards-compat with deep links from older PGN annotations
        # but it shouldn't be the front door any more.
        url=f"http://127.0.0.1:{port}/app",
        width=1280,
        height=860,
        min_size=(960, 700),
        confirm_close=False,
        background_color="#1a1c1f",  # match the app's dark theme
    )
    webview.start()  # blocks until window closes
    _ = window  # keep reference alive for the GUI loop


def _setup_logging() -> None:
    level = os.environ.get("MRBLUNDER_LOG_LEVEL", "INFO")
    logging.basicConfig(
        level=level,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )


def main() -> int:
    _setup_logging()
    _wire_environment()

    port = _free_port()
    logger.info("starting uvicorn on 127.0.0.1:%d", port)
    _start_server(port)

    if not _wait_for_server(port):
        logger.error("server failed to come up within 30s")
        return 1

    # Headless mode for smoke testing the bundled server without
    # spawning pywebview. The CI smoke test and the manual probe on
    # the embodied-demo VM rely on this — pywebview's Qt backend
    # needs a real display, which neither CI nor a headless VM has.
    # Block forever; the test harness kills us when it's done.
    if os.environ.get("MRBLUNDER_NO_WINDOW") == "1":
        logger.info(
            "MRBLUNDER_NO_WINDOW=1 — running server-only on port %d", port,
        )
        try:
            while True:
                time.sleep(60)
        except (KeyboardInterrupt, SystemExit):
            pass
        return 0

    logger.info("server ready; opening window")
    try:
        _open_window(port)
    finally:
        # Daemon threads die with the process; nothing more to do.
        logger.info("window closed; shutting down")
    return 0


if __name__ == "__main__":
    sys.exit(main())
