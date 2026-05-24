"""Pack export/import HTTP endpoints.

Exports build a `.mrblunder-pack.zip` from a collection (returns the
binary so the browser can download it). Imports take a zip via raw
body (same pattern as `/api/ingest/pgn`) and run preview or commit.
"""

from __future__ import annotations

import re
import uuid

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy.orm import Session as DbSession

from mrblunder.db import SessionLocal
from mrblunder.packs import (
    PackError,
    build_pack,
    import_pack,
    read_pack,
)

router = APIRouter()

PACK_UPLOAD_MAX_BYTES = 25 * 1024 * 1024


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def _safe_filename(name: str) -> str:
    """Convert a collection name into a filesystem-safe slug for the
    download filename. Falls back to 'mrblunder-pack' if nothing is
    left after stripping.
    """
    s = re.sub(r"[^a-zA-Z0-9._-]+", "-", name).strip("-.")
    return s.lower() or "mrblunder-pack"


@router.get("/export/{collection_id}")
def export_pack(
    collection_id: str,
    author: str | None = Query(None, max_length=200),
    notes: str | None = Query(None, max_length=20_000),
    db: DbSession = Depends(get_db),
):
    """Build + return a `.mrblunder-pack.zip` for the given collection."""
    try:
        coll_uuid = uuid.UUID(collection_id)
    except ValueError:
        raise HTTPException(400, f"collection_id must be a UUID, got {collection_id!r}")
    try:
        blob = build_pack(
            db, coll_uuid, author=author, notes_markdown=notes,
        )
    except ValueError as exc:
        raise HTTPException(404, str(exc))

    # Use the collection's name for the download filename so the user
    # sees something recognisable in their downloads folder.
    from sqlalchemy import select
    from mrblunder.db.models import Collection

    coll = db.execute(
        select(Collection).where(Collection.id == coll_uuid)
    ).scalar_one()
    filename = f"{_safe_filename(coll.name)}.mrblunder-pack.zip"

    return Response(
        content=blob,
        media_type="application/zip",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
        },
    )


class PackPreviewResponse(BaseModel):
    title: str
    description: str
    author: str
    n_games: int
    created_at: str
    format_version: int
    generator: str
    has_notes: bool
    notes_markdown: str | None = None


@router.post("/preview", response_model=PackPreviewResponse)
async def preview_pack(request: Request):
    """Read a pack and return its metadata without importing anything.

    The body is the raw zip bytes (same content-type pattern as
    /api/ingest/pgn). On the UI side this powers the
    "you're about to import N games called X by Y, ok?" dialog.
    """
    content = await request.body()
    if not content:
        raise HTTPException(400, "empty body")
    if len(content) > PACK_UPLOAD_MAX_BYTES:
        raise HTTPException(
            413,
            f"pack too large ({len(content) // (1024 * 1024)} MB; cap "
            f"{PACK_UPLOAD_MAX_BYTES // (1024 * 1024)} MB)",
        )
    try:
        pack = read_pack(content)
    except PackError as exc:
        raise HTTPException(400, str(exc))

    meta = pack.meta
    return PackPreviewResponse(
        title=str(meta.get("title", "")),
        description=str(meta.get("description", "")),
        author=str(meta.get("author", "")),
        n_games=int(meta.get("n_games", 0)),
        created_at=str(meta.get("created_at", "")),
        format_version=int(meta.get("format_version", 0)),
        generator=str(meta.get("generator", "")),
        has_notes=pack.notes_markdown is not None,
        notes_markdown=pack.notes_markdown,
    )


class PackImportResponse(BaseModel):
    collection_id: str
    collection_name: str
    imported: int
    seen: int
    errors: list[dict]
    warnings: list[dict]


@router.post("/import", response_model=PackImportResponse)
async def import_pack_endpoint(
    request: Request,
    x_target_collection: str | None = Header(None, alias="X-Target-Collection"),
    db: DbSession = Depends(get_db),
):
    """Import a pack. If `X-Target-Collection` (a collection UUID) is
    provided, games go there; otherwise a new collection is auto-created
    from the pack's title (deduped on collision).

    All imported games are flagged `kind='study'`.
    """
    content = await request.body()
    if not content:
        raise HTTPException(400, "empty body")
    if len(content) > PACK_UPLOAD_MAX_BYTES:
        raise HTTPException(
            413,
            f"pack too large ({len(content) // (1024 * 1024)} MB; cap "
            f"{PACK_UPLOAD_MAX_BYTES // (1024 * 1024)} MB)",
        )
    try:
        pack = read_pack(content)
    except PackError as exc:
        raise HTTPException(400, str(exc))

    try:
        result = import_pack(db, pack, target_collection_id=x_target_collection)
    except PackError as exc:
        raise HTTPException(400, str(exc))
    return PackImportResponse(
        collection_id=result.collection_id,
        collection_name=result.collection_name,
        imported=result.imported,
        seen=result.seen,
        errors=result.errors,
        warnings=result.warnings,
    )
