"""Parse and import a .mrblunder-pack.zip on the receiving side."""

from __future__ import annotations

import io
import json
import zipfile
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session as DbSession

from mrblunder.db.models import Collection, GameCollection
from mrblunder.ingest.pgn_import import import_pgn_payload

MAX_PACK_BYTES = 25 * 1024 * 1024  # 25 MB; ~10K-game cap


class PackError(Exception):
    """Raised when a pack is malformed, corrupt, or above size limits."""


@dataclass
class PackInfo:
    """What `read_pack` returns: parsed metadata + a re-bundled PGN
    blob ready to hand to `import_pgn_payload`. The blob is kept
    separate from `meta` so the importer can stream it without
    re-opening the zip.
    """

    meta: dict[str, Any]
    games_pgn: bytes
    notes_markdown: str | None = None


@dataclass
class ImportResult:
    collection_id: str
    collection_name: str
    imported: int
    seen: int
    errors: list[dict] = field(default_factory=list)
    warnings: list[dict] = field(default_factory=list)


def read_pack(zip_bytes: bytes) -> PackInfo:
    """Validate + extract a pack. Cheap; no DB side effects.

    Raises PackError on any structural problem.
    """
    if len(zip_bytes) > MAX_PACK_BYTES:
        raise PackError(
            f"pack too large ({len(zip_bytes) // (1024 * 1024)} MB; cap "
            f"{MAX_PACK_BYTES // (1024 * 1024)} MB)"
        )
    try:
        zf = zipfile.ZipFile(io.BytesIO(zip_bytes), "r")
    except zipfile.BadZipFile as exc:
        raise PackError(f"not a valid zip: {exc}") from exc

    names = set(zf.namelist())
    if "pack.json" not in names:
        raise PackError("pack.json missing — not an mrblunder pack")
    if "games.pgn" not in names:
        raise PackError("games.pgn missing")

    try:
        meta = json.loads(zf.read("pack.json").decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise PackError(f"pack.json is malformed: {exc}") from exc
    if not isinstance(meta, dict):
        raise PackError("pack.json must be a JSON object")

    fmt = meta.get("format_version")
    # Be lenient on the upper bound — forward-compat readers just
    # ignore unknown extra keys. Lower bound is hard: format 1 is the
    # baseline. Anything older or missing → bail.
    if not isinstance(fmt, int) or fmt < 1:
        raise PackError(
            f"unsupported pack format_version: {fmt!r} (expected >= 1)"
        )

    games_pgn = zf.read("games.pgn")
    notes_md = None
    if "notes.md" in names:
        try:
            notes_md = zf.read("notes.md").decode("utf-8")
        except UnicodeDecodeError:
            # Non-fatal: drop notes if they aren't utf-8
            notes_md = None

    return PackInfo(meta=meta, games_pgn=games_pgn, notes_markdown=notes_md)


def import_pack(
    db: DbSession,
    pack: PackInfo,
    *,
    target_collection_id: str | None = None,
) -> ImportResult:
    """Persist `pack`'s games as `kind='study'` and associate them with
    a collection.

    If `target_collection_id` is provided, games go into that existing
    collection. Otherwise a new collection is created using the pack's
    title (deduped with a numeric suffix if it collides).
    """
    if target_collection_id is not None:
        coll = db.execute(
            select(Collection).where(Collection.id == target_collection_id)
        ).scalar_one_or_none()
        if coll is None:
            raise PackError(
                f"target collection not found: {target_collection_id}"
            )
    else:
        coll = _create_collection_from_pack(db, pack)

    summary = import_pgn_payload(
        db,
        filename="pack.pgn",
        content=pack.games_pgn,
        username=None,
        source="pack-import",
        kind="study",
    )

    for gid_str in summary["imported_ids"]:
        try:
            link = GameCollection(collection_id=coll.id, game_id=gid_str)
            db.add(link)
        except Exception:
            # Defensive: keep the import going even if one association fails
            continue
    db.commit()

    return ImportResult(
        collection_id=str(coll.id),
        collection_name=coll.name,
        imported=summary["imported"],
        seen=summary["seen"],
        errors=summary["errors"],
        warnings=summary["warnings"],
    )


def _create_collection_from_pack(
    db: DbSession, pack: PackInfo
) -> Collection:
    title = (pack.meta.get("title") or "Imported pack").strip()[:120] or "Imported pack"
    desc = (pack.meta.get("description") or None)
    base = title
    suffix = 0
    while True:
        candidate = base if suffix == 0 else f"{base} ({suffix})"
        exists = db.execute(
            select(Collection).where(Collection.name == candidate)
        ).scalar_one_or_none()
        if exists is None:
            coll = Collection(name=candidate, description=desc)
            db.add(coll)
            db.flush()
            return coll
        suffix += 1
        if suffix > 99:
            raise PackError(
                "could not auto-name target collection (too many name collisions)"
            )
