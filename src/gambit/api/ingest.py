from __future__ import annotations

from fastapi import APIRouter, BackgroundTasks, HTTPException
from pydantic import BaseModel

from gambit.ingest import IngestProgress, ingest_chesscom_user

router = APIRouter()

# in-memory progress store, keyed by username
_progress: dict[str, IngestProgress] = {}


class ChesscomIngestRequest(BaseModel):
    username: str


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
    existing = _progress.get(req.username)
    if existing is not None and existing.status == "running":
        raise HTTPException(409, "ingest already running for this user")

    progress = IngestProgress(username=req.username)
    _progress[req.username] = progress

    def _run() -> None:
        ingest_chesscom_user(req.username, progress)

    background_tasks.add_task(_run)
    return {"status": "started", "username": req.username}


@router.get("/chesscom/status", response_model=IngestStatusResponse)
def chesscom_status(username: str):
    p = _progress.get(username)
    if p is None:
        raise HTTPException(404, "no ingest started for this username")
    return _to_response(p)
