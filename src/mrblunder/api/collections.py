"""Collections API: user-defined folders for games.

A `collection` is a named folder the user creates (e.g. "King's Gambit",
"To review"). Membership is many-to-many: a game can sit in multiple
collections. The endpoints below let the UI manage collections and
assign/unassign games. Filtering the games list by collection is done
via `GET /api/games?collection_id=X` (see `mrblunder.api.games`).
"""

from __future__ import annotations

import re
import uuid
from datetime import datetime

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session as DbSession

from mrblunder.db import SessionLocal
from mrblunder.db.models import Collection, Game, GameCollection
from mrblunder.ingest.pgn_import import import_pgn_payload

router = APIRouter()

# Hex color like "#c8a560". Empty/None is allowed (no tint).
_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


class CollectionCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    color: str | None = None
    description: str | None = None
    sort_order: int = 0


class CollectionUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    color: str | None = None
    description: str | None = None
    sort_order: int | None = None


class CollectionOut(BaseModel):
    id: str
    name: str
    color: str | None
    description: str | None
    sort_order: int
    created_at: str
    game_count: int


def _validate_color(color: str | None) -> str | None:
    if color is None or color == "":
        return None
    if not _HEX_COLOR_RE.match(color):
        raise HTTPException(400, f"color must be hex like '#c8a560', got {color!r}")
    return color


def _to_out(c: Collection, game_count: int) -> CollectionOut:
    return CollectionOut(
        id=str(c.id),
        name=c.name,
        color=c.color,
        description=c.description,
        sort_order=c.sort_order,
        created_at=c.created_at.isoformat() if c.created_at else datetime.utcnow().isoformat(),
        game_count=game_count,
    )


@router.get("", response_model=list[CollectionOut])
def list_collections(db: DbSession = Depends(get_db)) -> list[CollectionOut]:
    # One query: collection + count of associated games via LEFT JOIN.
    stmt = (
        select(Collection, func.count(GameCollection.game_id))
        .outerjoin(GameCollection, GameCollection.collection_id == Collection.id)
        .group_by(Collection.id)
        .order_by(Collection.sort_order.asc(), Collection.name.asc())
    )
    return [_to_out(c, int(n)) for c, n in db.execute(stmt).all()]


@router.post("", response_model=CollectionOut, status_code=201)
def create_collection(
    payload: CollectionCreate, db: DbSession = Depends(get_db)
) -> CollectionOut:
    color = _validate_color(payload.color)
    c = Collection(
        name=payload.name.strip(),
        color=color,
        description=payload.description,
        sort_order=payload.sort_order,
    )
    db.add(c)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, f"a collection named {payload.name!r} already exists")
    db.refresh(c)
    return _to_out(c, 0)


def _get_or_404(db: DbSession, collection_id: str) -> Collection:
    try:
        cid = uuid.UUID(collection_id)
    except ValueError:
        raise HTTPException(404, f"collection {collection_id!r} not found")
    c = db.get(Collection, cid)
    if c is None:
        raise HTTPException(404, f"collection {collection_id!r} not found")
    return c


@router.get("/{collection_id}", response_model=CollectionOut)
def get_collection(
    collection_id: str, db: DbSession = Depends(get_db)
) -> CollectionOut:
    c = _get_or_404(db, collection_id)
    n = db.scalar(
        select(func.count(GameCollection.game_id)).where(
            GameCollection.collection_id == c.id
        )
    )
    return _to_out(c, int(n or 0))


@router.patch("/{collection_id}", response_model=CollectionOut)
def update_collection(
    collection_id: str,
    payload: CollectionUpdate,
    db: DbSession = Depends(get_db),
) -> CollectionOut:
    c = _get_or_404(db, collection_id)
    if payload.name is not None:
        c.name = payload.name.strip()
    if payload.color is not None:
        c.color = _validate_color(payload.color)
    if payload.description is not None:
        c.description = payload.description
    if payload.sort_order is not None:
        c.sort_order = payload.sort_order
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, f"a collection named {payload.name!r} already exists")
    db.refresh(c)
    n = db.scalar(
        select(func.count(GameCollection.game_id)).where(
            GameCollection.collection_id == c.id
        )
    )
    return _to_out(c, int(n or 0))


@router.delete("/{collection_id}", status_code=204)
def delete_collection(collection_id: str, db: DbSession = Depends(get_db)) -> None:
    c = _get_or_404(db, collection_id)
    db.delete(c)
    db.commit()


def _ensure_game_exists(db: DbSession, game_id: str) -> uuid.UUID:
    try:
        gid = uuid.UUID(game_id)
    except ValueError:
        raise HTTPException(404, f"game {game_id!r} not found")
    if db.get(Game, gid) is None:
        raise HTTPException(404, f"game {game_id!r} not found")
    return gid


@router.post("/{collection_id}/games/{game_id}", status_code=204)
def add_game(
    collection_id: str, game_id: str, db: DbSession = Depends(get_db)
) -> None:
    c = _get_or_404(db, collection_id)
    gid = _ensure_game_exists(db, game_id)
    # Idempotent: skip if already linked.
    existing = db.get(GameCollection, (c.id, gid))
    if existing is not None:
        return
    db.add(GameCollection(collection_id=c.id, game_id=gid))
    db.commit()


class BulkAddRequest(BaseModel):
    game_ids: list[uuid.UUID]


class BulkAddResponse(BaseModel):
    added: int
    skipped_existing: int
    requested: int


@router.post("/{collection_id}/games/bulk-add", response_model=BulkAddResponse)
def bulk_add_games(
    collection_id: str,
    req: BulkAddRequest,
    db: DbSession = Depends(get_db),
) -> BulkAddResponse:
    """Attach many games to one collection in a single transaction.
    Idempotent per id (skips already-linked games)."""
    c = _get_or_404(db, collection_id)
    if not req.game_ids:
        return BulkAddResponse(added=0, skipped_existing=0, requested=0)
    if len(req.game_ids) > 1000:
        raise HTTPException(400, "too many ids (max 1000 per request)")

    added = 0
    skipped = 0
    for gid in req.game_ids:
        if db.get(Game, gid) is None:
            continue  # silently skip missing — partial requests are fine
        if db.get(GameCollection, (c.id, gid)) is not None:
            skipped += 1
            continue
        db.add(GameCollection(collection_id=c.id, game_id=gid))
        added += 1
    db.commit()
    return BulkAddResponse(
        added=added, skipped_existing=skipped, requested=len(req.game_ids),
    )


@router.delete("/{collection_id}/games/{game_id}", status_code=204)
def remove_game(
    collection_id: str, game_id: str, db: DbSession = Depends(get_db)
) -> None:
    c = _get_or_404(db, collection_id)
    try:
        gid = uuid.UUID(game_id)
    except ValueError:
        return  # nothing to remove
    db.execute(
        delete(GameCollection).where(
            GameCollection.collection_id == c.id,
            GameCollection.game_id == gid,
        )
    )
    db.commit()


@router.get("/by-game/{game_id}", response_model=list[str])
def collections_for_game(
    game_id: str, db: DbSession = Depends(get_db)
) -> list[str]:
    """Return collection IDs that contain the given game.

    Used by the games-list UI to show which folders a row belongs to
    and to seed the assign popover. Unknown game_id returns [] rather
    than 404 — the answer is naturally "no memberships".
    """
    try:
        gid = uuid.UUID(game_id)
    except ValueError:
        return []
    rows = db.execute(
        select(GameCollection.collection_id).where(GameCollection.game_id == gid)
    ).all()
    return [str(r[0]) for r in rows]


@router.get("/{collection_id}/games", response_model=list[str])
def list_collection_games(
    collection_id: str, db: DbSession = Depends(get_db)
) -> list[str]:
    """Return just the game IDs in a collection.

    Use `GET /api/games?collection_id=X` to fetch enriched rows
    (date / opening / result / cp_loss). This endpoint is the
    raw membership and is cheap to call.
    """
    c = _get_or_404(db, collection_id)
    rows = db.execute(
        select(GameCollection.game_id)
        .where(GameCollection.collection_id == c.id)
        .order_by(GameCollection.added_at.desc())
    ).all()
    return [str(r[0]) for r in rows]


# --- PGN export/import scoped to a collection ----------------------------
#
# Mirrors the per-folder repertoire endpoints (v1.0.44) so games can be
# shared as plain PGN — the universal interchange format. Internally
# different from `/api/packs/export/{id}` which builds a custom
# `.mrblunder-pack.zip` for in-app sharing with metadata; this is the
# raw PGN any chess tool understands.

def _safe_pgn_filename(name: str) -> str:
    """Filesystem-safe slug for the Content-Disposition filename."""
    cleaned = "".join(
        ch for ch in name.strip()
        if ch.isalnum() or ch in " -_.()[]"
    )
    return (cleaned[:60] or "collection") + ".pgn"


@router.get("/{collection_id}/export.pgn")
def export_collection_pgn(
    collection_id: str, db: DbSession = Depends(get_db),
):
    """Stream every game in the collection as a multi-game PGN file.

    Each game's stored `pgn` text is concatenated with a blank line
    separator (the standard PGN multi-game format). Games without a
    stored PGN string are silently skipped — they shouldn't exist in
    a healthy DB but we don't want one bad row to break the export.
    """
    c = _get_or_404(db, collection_id)
    rows = db.execute(
        select(Game.pgn, Game.played_at)
        .join(GameCollection, GameCollection.game_id == Game.id)
        .where(GameCollection.collection_id == c.id)
        .order_by(Game.played_at.asc())
    ).all()
    pgns = [r[0] for r in rows if r[0] and r[0].strip()]
    if not pgns:
        raise HTTPException(400, "collection has no exportable games")
    body = ("\n\n".join(pgn.rstrip() for pgn in pgns)) + "\n"
    return Response(
        content=body,
        media_type="application/x-chess-pgn",
        headers={
            "Content-Disposition": (
                f'attachment; filename="{_safe_pgn_filename(c.name)}"'
            ),
        },
    )


class CollectionImportResponse(BaseModel):
    collection_id: str
    imported: int           # newly created games
    added_to_collection: int  # games attached to this collection
                              # (= imported + any pre-existing membership)
    errors: list[dict]      # forwarded from import_pgn_payload
    warnings: list[dict]


@router.post(
    "/{collection_id}/import",
    response_model=CollectionImportResponse,
    status_code=201,
)
def import_collection_pgn(
    collection_id: str,
    file: UploadFile = File(...),
    kind: str = Query(
        "study",
        pattern="^(played|study)$",
        description=(
            "How to label imported games. 'study' (default) keeps them out "
            "of personal stats; 'played' counts them as the user's own."
        ),
    ),
    username: str | None = Query(None),
    db: DbSession = Depends(get_db),
):
    """Import a PGN file directly into a collection.

    Each game is parsed + persisted via the normal ingest pipeline
    (`import_pgn_payload`), then auto-attached to this collection. New
    games default to `kind='study'` so a freshly-imported pack of master
    games doesn't pollute the user's accuracy / Elo aggregates — pass
    `?kind=played` to override (e.g. when importing your own historical
    games into a folder).

    Mirrors POST /api/repertoires/folders/{id}/import semantically but
    routes through the existing PGN ingest path so all the
    classification / featurization happens.
    """
    c = _get_or_404(db, collection_id)

    raw = file.file.read()
    summary = import_pgn_payload(
        db,
        filename=file.filename or "imported.pgn",
        content=raw,
        username=username,
        source="pgn-import",
        kind=kind,
    )

    imported_ids = [uuid.UUID(gid) for gid in summary.get("imported_ids", [])]
    if imported_ids:
        # Auto-attach to the target collection. INSERT … ON CONFLICT DO
        # NOTHING semantics via per-row try (the join table has a
        # composite PK that would already raise on duplicate); easier
        # in our small batches to just iterate.
        for gid in imported_ids:
            try:
                db.add(GameCollection(collection_id=c.id, game_id=gid))
                db.flush()
            except IntegrityError:
                db.rollback()  # already in the collection — fine
        db.commit()

    return CollectionImportResponse(
        collection_id=str(c.id),
        imported=len(imported_ids),
        added_to_collection=len(imported_ids),
        errors=summary.get("errors", []),
        warnings=summary.get("warnings", []),
    )
