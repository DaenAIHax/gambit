from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, BackgroundTasks, Depends, Header, HTTPException, Query, Request
from pydantic import BaseModel, StringConstraints
from sqlalchemy.orm import Session as DbSession

# Platform username constraints. Chess.com allows 3-25 chars alphanumeric
# + underscore/hyphen; Lichess allows 2-29 chars same alphabet. Anything
# else means user-error (typo) or malicious shaping (path-segment
# injection into the outbound API call) — reject at the API boundary.
#
# Two surfaces: Pydantic body models (StringConstraints), and FastAPI
# query params (Query(pattern=…)). StringConstraints in Annotated only
# fires for BaseModel fields, not for query params — keep both forms.
CHESSCOM_USERNAME_RE = r"^[A-Za-z0-9_-]{3,25}$"
LICHESS_USERNAME_RE = r"^[A-Za-z0-9_-]{2,29}$"
ChesscomUsername = Annotated[
    str, StringConstraints(pattern=CHESSCOM_USERNAME_RE)
]
LichessUsername = Annotated[
    str, StringConstraints(pattern=LICHESS_USERNAME_RE)
]

from datetime import datetime, timezone

from mrblunder.api.app_settings import (
    INGEST_ACCOUNTS_KEY,
    get_saved_lichess_token,
)
from mrblunder.api.games import get_db
from mrblunder.db import SessionLocal
from mrblunder.db.models import AppSetting
from mrblunder.ingest import (
    BaselineProgress,
    IngestProgress,
    build_elo_baseline,
    ingest_chesscom_selected,
    ingest_chesscom_user,
    ingest_lichess_user,
    list_chesscom_archive_months,
    list_chesscom_month,
)
from mrblunder.ingest.pgn_import import import_pgn_payload


def _stamp_last_synced(provider: str) -> None:
    """Record the wall-clock time of the most recent successful sync for
    the given provider in app_settings.ingest_accounts.

    Called from the background task at the *end* of an ingest so the UI
    can show "last synced 5 minutes ago" without the user reloading."""
    db = SessionLocal()
    try:
        row = db.get(AppSetting, INGEST_ACCOUNTS_KEY)
        value = dict(row.value) if row and row.value else {}
        value[f"{provider}_last_synced"] = datetime.now(timezone.utc).isoformat()
        if row is None:
            db.add(AppSetting(key=INGEST_ACCOUNTS_KEY, value=value))
        else:
            row.value = value
        db.commit()
    finally:
        db.close()

router = APIRouter()

PGN_UPLOAD_MAX_BYTES = 25 * 1024 * 1024  # 25 MB cap

# in-memory progress store, keyed by (provider, username)
_progress: dict[tuple[str, str], IngestProgress] = {}

# only one baseline build at a time
_baseline_progress: BaselineProgress | None = None


class ChesscomIngestRequest(BaseModel):
    username: ChesscomUsername


class IngestStatusResponse(BaseModel):
    username: str
    status: str
    total_archives: int
    processed_archives: int
    games_seen: int
    games_imported: int
    games_skipped_bot: int
    games_skipped_dup: int
    games_skipped_other: int
    started_at: str | None
    completed_at: str | None
    error: str | None
    warnings: list[str]


def _to_response(p: IngestProgress) -> IngestStatusResponse:
    return IngestStatusResponse(
        username=p.username,
        status=p.status,
        total_archives=p.total_archives,
        processed_archives=p.processed_archives,
        games_seen=p.games_seen,
        games_imported=p.games_imported,
        games_skipped_bot=p.games_skipped_bot,
        games_skipped_dup=p.games_skipped_dup,
        games_skipped_other=p.games_skipped_other,
        started_at=p.started_at.isoformat() if p.started_at else None,
        completed_at=p.completed_at.isoformat() if p.completed_at else None,
        error=p.error,
        warnings=p.warnings[-20:],  # cap so the response stays small
    )


@router.post("/chesscom")
def trigger_chesscom_ingest(
    req: ChesscomIngestRequest,
    background_tasks: BackgroundTasks,
):
    key = ("chesscom", req.username)
    existing = _progress.get(key)
    if existing is not None and existing.status == "running":
        raise HTTPException(409, "ingest already running for this user")

    progress = IngestProgress(username=req.username)
    _progress[key] = progress

    def _run() -> None:
        ingest_chesscom_user(req.username, progress)
        if progress.status == "completed":
            _stamp_last_synced("chesscom")

    background_tasks.add_task(_run)
    return {"status": "started", "username": req.username, "provider": "chesscom"}


@router.get("/chesscom/status", response_model=IngestStatusResponse)
def chesscom_status(username: str = Query(..., pattern=CHESSCOM_USERNAME_RE)):
    p = _progress.get(("chesscom", username))
    if p is None:
        raise HTTPException(404, "no ingest started for this username")
    return _to_response(p)


@router.get("/chesscom/archives")
def chesscom_archive_months(username: str = Query(..., pattern=CHESSCOM_USERNAME_RE)):
    """List available monthly archives for the user, newest first.
    Powers the month dropdown in the browse-and-select UI."""
    try:
        months = list_chesscom_archive_months(username)
    except Exception as exc:
        raise HTTPException(502, f"chess.com archives lookup failed: {exc}")
    return {
        "username": username,
        "months": [{"year": y, "month": m} for (y, m) in months],
    }


@router.get("/chesscom/preview")
def chesscom_preview(
    username: str = Query(..., pattern=CHESSCOM_USERNAME_RE),
    year: int = Query(...),
    month: int = Query(..., ge=1, le=12),
):
    """Fetch one month's metadata (no DB writes). The frontend then lets
    the user tick which games to import."""
    try:
        games = list_chesscom_month(username, year, month)
    except Exception as exc:
        raise HTTPException(502, f"chess.com preview failed: {exc}")
    return {
        "username": username,
        "year": year,
        "month": month,
        "games": games,
    }


class ChesscomSelectedRequest(BaseModel):
    username: ChesscomUsername
    year: int
    month: int
    urls: list[str]


@router.post("/chesscom/import-selected")
def trigger_chesscom_import_selected(
    req: ChesscomSelectedRequest,
    background_tasks: BackgroundTasks,
):
    """Import only the chess.com game URLs explicitly chosen by the user."""
    key = ("chesscom", req.username)
    existing = _progress.get(key)
    if existing is not None and existing.status == "running":
        raise HTTPException(409, "ingest already running for this user")

    progress = IngestProgress(username=req.username)
    _progress[key] = progress

    def _run() -> None:
        ingest_chesscom_selected(
            req.username, req.year, req.month, req.urls, progress
        )
        if progress.status == "completed":
            _stamp_last_synced("chesscom")

    background_tasks.add_task(_run)
    return {
        "status": "started",
        "username": req.username,
        "provider": "chesscom",
        "requested": len(req.urls),
    }


class LichessIngestRequest(BaseModel):
    username: LichessUsername
    # Lichess streams in reverse chronological order; capping max_games lets
    # quick "import recent games" runs finish in seconds instead of minutes.
    max_games: int | None = None
    since_ms: int | None = None
    until_ms: int | None = None
    # Filter to a subset of perfs (e.g. ["blitz","rapid"]); None = all.
    perf_types: list[str] | None = None
    # Optional personal API token to bypass shared rate limits. Read-only;
    # we never write to lichess.
    token: str | None = None


@router.post("/lichess")
def trigger_lichess_ingest(
    req: LichessIngestRequest,
    background_tasks: BackgroundTasks,
    db: DbSession = Depends(get_db),
):
    key = ("lichess", req.username)
    existing = _progress.get(key)
    if existing is not None and existing.status == "running":
        raise HTTPException(409, "ingest already running for this user")

    # If the caller didn't supply a token explicitly, fall back to the one
    # saved in settings.ingest-accounts. Saves the user from re-entering
    # it on every "Sync now" click.
    effective_token = req.token or get_saved_lichess_token(db)

    progress = IngestProgress(username=req.username)
    _progress[key] = progress

    def _run() -> None:
        ingest_lichess_user(
            req.username,
            progress,
            max_games=req.max_games,
            since_ms=req.since_ms,
            until_ms=req.until_ms,
            perf_types=req.perf_types,
            token=effective_token,
        )
        if progress.status == "completed":
            _stamp_last_synced("lichess")

    background_tasks.add_task(_run)
    return {"status": "started", "username": req.username, "provider": "lichess"}


@router.get("/lichess/status", response_model=IngestStatusResponse)
def lichess_status(username: str = Query(..., pattern=LICHESS_USERNAME_RE)):
    p = _progress.get(("lichess", username))
    if p is None:
        raise HTTPException(404, "no ingest started for this username")
    return _to_response(p)


class LichessBaselineRequest(BaseModel):
    dump_path: str  # absolute path to a lichess_db_*.pgn.zst file
    sample_per_band: int = 5000
    max_games_seen: int | None = None  # safety cap (None = unlimited)


class LichessBaselineStatusResponse(BaseModel):
    source: str
    status: str
    games_seen: int
    games_with_eval: int
    games_used: int
    bands_completed: list[str]
    rows_written: int
    started_at: str | None
    completed_at: str | None
    error: str | None


@router.post("/lichess-baseline")
def trigger_lichess_baseline(
    req: LichessBaselineRequest,
    background_tasks: BackgroundTasks,
):
    global _baseline_progress
    if _baseline_progress is not None and _baseline_progress.status == "running":
        raise HTTPException(409, "baseline build already running")

    progress = BaselineProgress(source="(pending)")
    _baseline_progress = progress

    def _run() -> None:
        build_elo_baseline(
            req.dump_path,
            sample_per_band=req.sample_per_band,
            progress=progress,
            max_games_seen=req.max_games_seen,
        )

    background_tasks.add_task(_run)
    return {"status": "started"}


class PgnImportResponse(BaseModel):
    imported: int
    seen: int
    imported_ids: list[str]
    errors: list[dict]
    warnings: list[dict] = []


@router.post("/pgn", response_model=PgnImportResponse)
async def upload_pgn(
    request: Request,
    x_filename: str = Header(..., alias="X-Filename"),
    x_username: str | None = Header(None, alias="X-Username"),
    x_kind: str = Header("played", alias="X-Kind"),
    db: DbSession = Depends(get_db),
):
    """Upload a `.pgn` file or a `.zip` of pgn files via raw body.

    The frontend sends the file bytes as the request body and the file
    name + (optional) username + (optional) kind as headers. Raw body
    avoids needing the `python-multipart` dep, which the venv can't
    install in this setup.

    `X-Kind` is 'played' (default) or 'study'. Study imports are
    excluded from personal Elo / accuracy aggregates.
    """
    filename = (x_filename or "upload.pgn").strip()
    lower = filename.lower()
    if not (lower.endswith(".pgn") or lower.endswith(".zip")):
        raise HTTPException(400, "expected .pgn or .zip file (set X-Filename)")

    kind = (x_kind or "played").strip().lower()
    if kind not in ("played", "study"):
        raise HTTPException(400, f"X-Kind must be 'played' or 'study', got {kind!r}")

    content = await request.body()
    if not content:
        raise HTTPException(400, "empty body")
    if len(content) > PGN_UPLOAD_MAX_BYTES:
        raise HTTPException(
            413,
            f"file too large ({len(content) // (1024 * 1024)} MB; cap "
            f"{PGN_UPLOAD_MAX_BYTES // (1024 * 1024)} MB)",
        )

    summary = import_pgn_payload(
        db, filename=filename, content=content, username=x_username, kind=kind,
    )
    return PgnImportResponse(**summary)


@router.get("/lichess-baseline/status", response_model=LichessBaselineStatusResponse)
def lichess_baseline_status():
    p = _baseline_progress
    if p is None:
        raise HTTPException(404, "no baseline build started yet")
    return LichessBaselineStatusResponse(
        source=p.source,
        status=p.status,
        games_seen=p.games_seen,
        games_with_eval=p.games_with_eval,
        games_used=p.games_used,
        bands_completed=p.bands_completed,
        rows_written=p.rows_written,
        started_at=p.started_at.isoformat() if p.started_at else None,
        completed_at=p.completed_at.isoformat() if p.completed_at else None,
        error=p.error,
    )
