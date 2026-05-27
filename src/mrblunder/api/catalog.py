"""Engine catalog + download manager.

Browse a curated list of UCI engines and Lc0 weights (Stockfish, Leela
Chess Zero, Maia) and install them with one click. The catalog is a
static JSON shipped with the app (mrblunder/data/catalog/engines.json);
new entries arrive via PR.

Downloads stream into ~/.local/share/mrblunder/engines/<id>/, get
extracted if archived (.tar / .zip / .gz), and (optionally) verified
against the SHA256 declared in the catalog. Progress is tracked
in-process; the client polls /download/{task_id} for live updates.

Security note: only URLs on a small whitelist of well-known domains
are accepted. If a catalog entry slips in with a bad URL the download
refuses before any network call.
"""
from __future__ import annotations

import gzip
import hashlib
import json
import logging
import os
import platform
import shutil
import tarfile
import threading
import time
import uuid
import zipfile
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session as DbSession

from mrblunder.db.models import AppSetting

from .games import get_db

logger = logging.getLogger(__name__)

router = APIRouter()


# --- Paths ---------------------------------------------------------------

# Bundled static catalog. Lives next to the package so PyInstaller
# bundles pick it up via the normal data-files mechanism.
CATALOG_PATH = Path(__file__).resolve().parents[1] / "data" / "catalog" / "engines.json"

# Where downloaded engines land. XDG default with a fallback for older
# installs that already use ~/.mrblunder.
def _engines_dir() -> Path:
    override = os.environ.get("MRBLUNDER_ENGINES_DIR")
    if override:
        return Path(override).expanduser()
    xdg = os.environ.get("XDG_DATA_HOME") or "~/.local/share"
    return Path(xdg).expanduser() / "mrblunder" / "engines"


# Only URLs on this whitelist are accepted. If a catalog entry uses
# anything else the download refuses *before* hitting the network.
ALLOWED_HOSTS = {
    "github.com",
    "objects.githubusercontent.com",  # GitHub release file CDN
    "release-assets.githubusercontent.com",
    # Komodo (vanilla, freeware versions only — Dragon by Komodo is
    # commercial and not in the catalog). Whitelisted so the catalog
    # can ship a non-GitHub URL without weakening the host-allowlist
    # principle.
    "komodochess.com",
}


# --- OS / arch detection -------------------------------------------------

def _detect_user_os() -> Literal["linux", "macos", "windows"]:
    s = platform.system().lower()
    if s == "darwin":
        return "macos"
    if s == "windows":
        return "windows"
    return "linux"


# --- Catalog loading -----------------------------------------------------

def _load_catalog() -> dict:
    if not CATALOG_PATH.exists():
        raise RuntimeError(f"catalog file missing: {CATALOG_PATH}")
    with CATALOG_PATH.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def _is_installed(engine_id: str) -> bool:
    return (_engines_dir() / engine_id).exists()


# --- Active engine preferences -------------------------------------------
#
# Single row in app_settings with key='active_engine_binaries'.
# Value is a {kind -> engine_id} dict, e.g.
#     {"stockfish": "stockfish-18-linux-x86-64-bmi2"}
# Resolvers (engines/stockfish.py …) read this to pick the user's chosen
# binary instead of falling back to system PATH. Dict shape keeps Maia /
# Lc0 expansion to one extra key.

ACTIVE_ENGINES_KEY = "active_engine_binaries"


def _engine_kind_from_id(engine_id: str) -> str | None:
    """Map a catalog id to the resolver kind. The id prefix is the
    convention used throughout the catalog (stockfish-*, maia-*, lc0-*,
    komodo-*).
    """
    if engine_id.startswith("stockfish-"):
        return "stockfish"
    if engine_id.startswith("maia-"):
        return "maia"
    if engine_id.startswith("lc0-") or engine_id.startswith("leela-"):
        return "leela"
    if engine_id.startswith("komodo-"):
        return "komodo"
    return None


def _load_active_engines(db: DbSession) -> dict[str, str]:
    row = db.get(AppSetting, ACTIVE_ENGINES_KEY)
    if row is None:
        return {}
    return dict(row.value or {})


def _save_active_engines(db: DbSession, value: dict[str, str]) -> None:
    row = db.get(AppSetting, ACTIVE_ENGINES_KEY)
    if row is None:
        row = AppSetting(key=ACTIVE_ENGINES_KEY, value=value)
        db.add(row)
    else:
        row.value = value
    db.commit()


# --- Progress tracking ---------------------------------------------------
#
# In-memory dict keyed by task_id. Survives across requests as long as
# the uvicorn worker is alive; we don't promise restart-resilience here
# (download is fast and the catalog can be re-fetched anyway).

@dataclass
class DownloadTask:
    task_id: str
    engine_id: str
    status: Literal[
        "pending", "downloading", "extracting", "verifying", "completed", "failed"
    ] = "pending"
    downloaded_bytes: int = 0
    total_bytes: int = 0
    started_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    completed_at: str | None = None
    error: str | None = None

    @property
    def progress_pct(self) -> float:
        if not self.total_bytes:
            return 0.0
        return round(100 * self.downloaded_bytes / self.total_bytes, 2)

    def as_dict(self) -> dict:
        d = asdict(self)
        d["progress_pct"] = self.progress_pct
        return d


_tasks: dict[str, DownloadTask] = {}
_tasks_lock = threading.Lock()


# --- The actual download/extract job (runs in a background thread) -------

def _verify_url(url: str) -> None:
    host = urlparse(url).hostname or ""
    if host not in ALLOWED_HOSTS:
        raise ValueError(
            f"refusing download from non-whitelisted host '{host}'. "
            f"Allowed: {', '.join(sorted(ALLOWED_HOSTS))}"
        )


def _sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _extract_archive(archive_path: Path, kind: str | None, dest_dir: Path) -> None:
    """Extract into dest_dir. `kind` is taken from the catalog entry
    ('tar'/'zip'/'gz') so we don't guess from filename — explicit.
    For 'gz' we treat it as a single file (e.g. maia weights .pb.gz).
    """
    dest_dir.mkdir(parents=True, exist_ok=True)
    if kind == "tar":
        with tarfile.open(archive_path, "r:*") as tf:
            tf.extractall(dest_dir, filter="data")
    elif kind == "zip":
        with zipfile.ZipFile(archive_path, "r") as zf:
            dest_root = dest_dir.resolve()
            for member in zf.namelist():
                # Reject absolute paths, drive letters, and traversal.
                target = (dest_dir / member).resolve()
                try:
                    target.relative_to(dest_root)
                except ValueError:
                    raise RuntimeError(
                        f"zip entry escapes destination: {member!r}"
                    )
            zf.extractall(dest_dir)
    elif kind == "gz":
        # Single-file gzip (e.g. maia-1500.pb.gz → maia-1500.pb).
        out_name = archive_path.stem  # drops .gz
        with gzip.open(archive_path, "rb") as gz_in, (dest_dir / out_name).open("wb") as out:
            shutil.copyfileobj(gz_in, out)
    else:
        # No extraction needed — just move the file as-is.
        shutil.move(str(archive_path), dest_dir / archive_path.name)
        return
    # On successful extraction, remove the staged archive.
    try:
        archive_path.unlink()
    except OSError:
        pass


def _make_extracted_binaries_executable(
    dest_dir: Path, binary_after_extract: str | None
) -> None:
    """zipfile.extractall doesn't preserve the unix exec bit, so binaries
    extracted from a zip on Linux/macOS land as `-rw-r--r--` and refuse
    to run. Tarballs preserve mode, so this is essentially a Komodo
    workaround (its multi-platform zip is the only one in the catalog).

    Strategy: chmod +x specifically on the file the catalog entry
    points to via `binary_after_extract`. We deliberately don't walk
    the whole tree and chmod everything — that would mark PDFs and
    HTML readmes as executable too. No-op on Windows (the OS ignores
    the exec bit anyway, and .exe extension is what matters there)."""
    if not binary_after_extract:
        return
    bin_path = dest_dir / binary_after_extract
    if not bin_path.is_file():
        logger.warning(
            "binary_after_extract points at missing file: %s", bin_path
        )
        return
    try:
        current_mode = bin_path.stat().st_mode
        # Add owner/group/world execute (0o111). Idempotent if already set.
        bin_path.chmod(current_mode | 0o111)
    except OSError as exc:
        logger.warning("failed to chmod +x on %s: %s", bin_path, exc)


def _run_download(task: DownloadTask, entry: dict) -> None:
    try:
        url = entry["url"]
        _verify_url(url)

        engines_root = _engines_dir()
        # Stage in a sibling .tmp dir so a failed download never partially
        # populates the engine's real folder.
        stage_dir = engines_root / f"{entry['id']}.tmp"
        final_dir = engines_root / entry["id"]
        if stage_dir.exists():
            shutil.rmtree(stage_dir)
        stage_dir.mkdir(parents=True, exist_ok=True)

        # The archive lives temporarily inside the stage dir.
        url_path = urlparse(url).path
        archive_name = url_path.rsplit("/", 1)[-1] or "download.bin"
        archive_path = stage_dir / archive_name

        task.status = "downloading"
        task.total_bytes = int(entry.get("size_bytes") or 0)

        with httpx.Client(timeout=httpx.Timeout(60.0, read=None), follow_redirects=True) as client:
            with client.stream("GET", url) as resp:
                resp.raise_for_status()
                # Trust the actual Content-Length over the catalog estimate
                # when the server provides it.
                hdr_len = resp.headers.get("Content-Length")
                if hdr_len and hdr_len.isdigit():
                    task.total_bytes = int(hdr_len)
                with archive_path.open("wb") as out:
                    for chunk in resp.iter_bytes(chunk_size=1 << 16):
                        out.write(chunk)
                        task.downloaded_bytes += len(chunk)

        # SHA256 verification is mandatory — a missing sha256 in the
        # catalog is a packaging bug, not an acceptable state. To add a
        # new engine, compute its sha256 first (scripts/dev/compute-
        # engine-sha256.py) and commit it into engines.json.
        expected = entry.get("sha256")
        if not expected:
            raise RuntimeError(
                f"catalog entry {entry.get('id')} has no sha256 — refusing "
                "to install an unverified binary. Fill the catalog first."
            )
        task.status = "verifying"
        actual = _sha256_of(archive_path)
        if actual.lower() != expected.lower():
            raise RuntimeError(
                f"SHA256 mismatch: expected {expected[:16]}…, got {actual[:16]}…"
            )

        task.status = "extracting"
        _extract_archive(archive_path, entry.get("archive"), stage_dir)
        _make_extracted_binaries_executable(
            stage_dir, entry.get("binary_after_extract")
        )

        # Promote stage → final. If final exists from a previous attempt
        # nuke it (we just successfully replaced it).
        if final_dir.exists():
            shutil.rmtree(final_dir)
        stage_dir.rename(final_dir)

        task.status = "completed"
        task.completed_at = datetime.now(timezone.utc).isoformat()
        logger.info("engine downloaded: %s → %s", entry["id"], final_dir)
    except Exception as exc:
        task.status = "failed"
        task.error = str(exc)[:500]
        task.completed_at = datetime.now(timezone.utc).isoformat()
        logger.exception("engine download failed: %s", entry.get("id"))
        # Best-effort cleanup of half-baked stage dir.
        try:
            stage_dir = _engines_dir() / f"{entry['id']}.tmp"
            if stage_dir.exists():
                shutil.rmtree(stage_dir)
        except Exception:
            pass


# --- API models ----------------------------------------------------------

class EngineEntry(BaseModel):
    id: str
    name: str
    kind: str
    description: str
    version: str | None = None
    os: str | None = None
    arch: str | None = None
    license: str | None = None
    size_bytes: int | None = None
    elo: int | None = None
    url: str
    source_homepage: str | None = None
    notes: str | None = None
    sha256: str | None = None
    installed: bool
    active: bool = False


class EngineCatalogResponse(BaseModel):
    schema_version: int
    user_os: str
    engines: list[EngineEntry]


class DownloadStartResponse(BaseModel):
    task_id: str
    engine_id: str
    started_at: str


class DownloadStatusResponse(BaseModel):
    task_id: str
    engine_id: str
    status: str
    downloaded_bytes: int
    total_bytes: int
    progress_pct: float
    started_at: str
    completed_at: str | None
    error: str | None


# --- Endpoints -----------------------------------------------------------

@router.get("/engines", response_model=EngineCatalogResponse)
def list_engines(db: DbSession = Depends(get_db)):
    cat = _load_catalog()
    active = _load_active_engines(db)
    out: list[EngineEntry] = []
    for raw in cat.get("engines", []):
        kind_resolver = _engine_kind_from_id(raw["id"])
        is_active = (
            kind_resolver is not None
            and active.get(kind_resolver) == raw["id"]
        )
        out.append(
            EngineEntry(
                id=raw["id"],
                name=raw["name"],
                kind=raw["kind"],
                description=raw.get("description", ""),
                version=raw.get("version"),
                os=raw.get("os"),
                arch=raw.get("arch"),
                license=raw.get("license"),
                size_bytes=raw.get("size_bytes"),
                elo=raw.get("elo"),
                url=raw["url"],
                source_homepage=raw.get("source_homepage"),
                notes=raw.get("notes"),
                sha256=raw.get("sha256"),
                installed=_is_installed(raw["id"]),
                active=is_active,
            )
        )
    return EngineCatalogResponse(
        schema_version=cat.get("schema_version", 1),
        user_os=_detect_user_os(),
        engines=out,
    )


@router.post("/engines/{engine_id}/download", response_model=DownloadStartResponse)
def start_download(engine_id: str):
    cat = _load_catalog()
    entry = next((e for e in cat.get("engines", []) if e["id"] == engine_id), None)
    if entry is None:
        raise HTTPException(404, f"unknown engine id: {engine_id}")

    # Early bounce on bad URLs so the client sees the failure synchronously
    # instead of as a background-task error.
    try:
        _verify_url(entry["url"])
    except ValueError as exc:
        raise HTTPException(400, str(exc))

    task_id = uuid.uuid4().hex
    task = DownloadTask(task_id=task_id, engine_id=engine_id)
    with _tasks_lock:
        _tasks[task_id] = task

    t = threading.Thread(target=_run_download, args=(task, entry), daemon=True)
    t.start()

    return DownloadStartResponse(
        task_id=task_id, engine_id=engine_id, started_at=task.started_at
    )


@router.get(
    "/engines/download/{task_id}", response_model=DownloadStatusResponse
)
def download_status(task_id: str):
    with _tasks_lock:
        task = _tasks.get(task_id)
    if task is None:
        raise HTTPException(404, "unknown task id")
    d = task.as_dict()
    return DownloadStatusResponse(**d)


@router.delete("/engines/{engine_id}")
def uninstall(engine_id: str, db: DbSession = Depends(get_db)):
    target = _engines_dir() / engine_id
    if not target.exists():
        raise HTTPException(404, "engine is not installed")
    shutil.rmtree(target)
    # If we just removed the currently-active engine for its kind, clear
    # the preference so resolvers fall back to system PATH instead of
    # pointing at a deleted binary.
    kind = _engine_kind_from_id(engine_id)
    if kind is not None:
        active = _load_active_engines(db)
        if active.get(kind) == engine_id:
            active.pop(kind, None)
            _save_active_engines(db, active)
    return {"ok": True, "engine_id": engine_id}


class ActivateResponse(BaseModel):
    ok: bool
    engine_id: str
    kind: str
    active: dict[str, str]


@router.post("/engines/{engine_id}/activate", response_model=ActivateResponse)
def activate_engine(engine_id: str, db: DbSession = Depends(get_db)):
    """Mark a downloaded engine as the preferred binary for its kind.

    Resolvers (engines/stockfish.py, …) read this on every engine spawn,
    so the next game/analysis picks it up without a server restart.
    """
    cat = _load_catalog()
    entry = next((e for e in cat.get("engines", []) if e["id"] == engine_id), None)
    if entry is None:
        raise HTTPException(404, f"unknown engine id: {engine_id}")
    if not _is_installed(engine_id):
        raise HTTPException(400, "engine is not installed; download it first")
    kind = _engine_kind_from_id(engine_id)
    if kind is None:
        raise HTTPException(
            400, f"cannot infer resolver kind from id '{engine_id}'"
        )
    active = _load_active_engines(db)
    active[kind] = engine_id
    _save_active_engines(db, active)
    return ActivateResponse(ok=True, engine_id=engine_id, kind=kind, active=active)


@router.get("/engines/active", response_model=dict[str, str])
def get_active_engines(db: DbSession = Depends(get_db)):
    """Current {kind -> engine_id} preference map. Empty dict if nothing
    has been activated yet."""
    return _load_active_engines(db)


# --- Installed engines (for the Play view dropdown) ----------------------
#
# The Play view needs to know which engines the user can actually pick.
# That's the union of:
#   - Stockfish in system PATH (always assumed present — the app wouldn't
#     have started without it)
#   - Engines downloaded via this catalog (binaries in ~/.local/share/...)
#   - Maia/Leela weights downloaded via this catalog (still need Lc0
#     present somewhere; here we assume it is, since the nix dev shell
#     ships lc0 and the bundle ships it too)
#
# We return one "playable" entry per usable engine — Maia weights become
# separate entries (one per rating) rather than a generic "Maia" choice,
# so the user can directly pick "Maia 1500" in the dropdown.

class PlayableEngine(BaseModel):
    id: str                # unique identifier the Play view passes back to POST /api/games
    name: str              # display label ("Stockfish 18", "Maia 1500", ...)
    kind: str              # "stockfish" | "maia" | "leela" — what the backend dispatches on
    strength: int | None   # UCI_Elo for stockfish, rating for maia, None for leela
    leela_tier: str | None # "small"|"medium"|"big" for leela
    source: str            # "system" or "downloaded" — diagnostic


class PlayableEnginesResponse(BaseModel):
    engines: list[PlayableEngine]


def _maia_rating_from_id(engine_id: str) -> int | None:
    """maia-1500 → 1500, anything else → None."""
    if not engine_id.startswith("maia-"):
        return None
    try:
        return int(engine_id.split("-", 1)[1])
    except (IndexError, ValueError):
        return None


@router.get("/engines/installed", response_model=PlayableEnginesResponse)
def list_playable_engines(db: DbSession = Depends(get_db)):
    """What the Play view shows in its opponent dropdown.

    Combines the always-present Stockfish with whatever the user has
    downloaded via the catalog. Returns one entry per playable
    configuration, not per file."""
    catalog = _load_catalog()
    engines_dir = _engines_dir()
    active = _load_active_engines(db)

    out: list[PlayableEngine] = []

    # Always include the built-in Stockfish — bundled with the desktop
    # build (PyInstaller pins it via STOCKFISH_PATH) and resolved from
    # the PATH in dev mode. Either way the user can play without
    # downloading anything from the catalog. The id stays "stockfish-system"
    # for backward compat with persisted localStorage prefs.
    out.append(PlayableEngine(
        id="stockfish-system",
        name="Stockfish (built-in)",
        kind="stockfish",
        strength=1500,
        leela_tier=None,
        source="system",
    ))

    if not engines_dir.exists():
        return PlayableEnginesResponse(engines=out)

    # Downloaded Stockfish binaries — one entry each, distinguished by id.
    # Build label as "Stockfish 18 (linux, bmi2)" so two builds of the
    # same version on the same OS don't collapse into identical rows.
    # The currently-active binary picks up an "(active)" suffix so the
    # user can tell at a glance which one the backend defaults to.
    active_stockfish = active.get("stockfish")
    for entry in catalog.get("engines", []):
        if entry["kind"] != "engine":
            continue
        if not entry["id"].startswith("stockfish-"):
            continue
        if not (engines_dir / entry["id"]).exists():
            continue
        parts = [p for p in (entry.get("os"), entry.get("cpu_feature")) if p]
        label = f"{entry['name']} ({', '.join(parts)})" if parts else entry["name"]
        if entry["id"] == active_stockfish:
            label += " · active"
        out.append(PlayableEngine(
            id=entry["id"],
            name=label,
            kind="stockfish",
            strength=1500,
            leela_tier=None,
            source="downloaded",
        ))

    # Downloaded Maia weights — one entry per rating bucket.
    for entry in catalog.get("engines", []):
        if entry["kind"] != "weights":
            continue
        rating = _maia_rating_from_id(entry["id"])
        if rating is None:
            continue
        if not (engines_dir / entry["id"]).exists():
            continue
        out.append(PlayableEngine(
            id=entry["id"],
            name=f"Maia {rating}",
            kind="maia",
            strength=rating,
            leela_tier=None,
            source="downloaded",
        ))

    # Downloaded Lc0 binaries (rare on Linux/mac; the upstream releases
    # only ship Windows builds). If both an Lc0 binary AND BT4-style
    # weights are installed we'd surface a "Leela BT4" entry — for now
    # the catalog only carries Maia weights so this path is dormant.

    # Downloaded Komodo binaries — same shape as Stockfish: one entry
    # per installed catalog id, label disambiguates os/cpu_feature,
    # active id picks up "· active". Komodo accepts UCI_Elo so we
    # offer a default 1500 strength like Stockfish; the Play view's
    # strength slider drives the actual value sent on /api/games POST.
    active_komodo = active.get("komodo")
    for entry in catalog.get("engines", []):
        if entry["kind"] != "engine":
            continue
        if not entry["id"].startswith("komodo-"):
            continue
        if not (engines_dir / entry["id"]).exists():
            continue
        parts = [p for p in (entry.get("os"), entry.get("cpu_feature")) if p]
        label = f"{entry['name']} ({', '.join(parts)})" if parts else entry["name"]
        if entry["id"] == active_komodo:
            label += " · active"
        out.append(PlayableEngine(
            id=entry["id"],
            name=label,
            kind="komodo",
            strength=1500,
            leela_tier=None,
            source="downloaded",
        ))

    return PlayableEnginesResponse(engines=out)
