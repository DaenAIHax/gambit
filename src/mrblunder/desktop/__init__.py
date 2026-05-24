"""Desktop bundle entry point.

The web app's server-rendered UI ships unchanged inside a native window
provided by pywebview. This package wires the two together:

  - `launcher.main` — the PyInstaller entrypoint; resolves the data
    directory and bundled Stockfish, starts uvicorn on a free port,
    opens a window pointing at it.
  - `paths.py` — per-OS file locations (user data dir, default DB path,
    bundled-resource lookup that works both in dev and inside a frozen
    PyInstaller binary).

Docker/Postgres deployments never import any of this — the FastAPI app
imports `desktop` only via the launcher.
"""
