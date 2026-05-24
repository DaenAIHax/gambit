"""Build a .mrblunder-pack.zip from a Collection."""

from __future__ import annotations

import io
import json
import zipfile
from datetime import datetime, timezone
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import Session as DbSession

from mrblunder.db.models import Collection, Game, GameCollection

PACK_FORMAT_VERSION = 1
GENERATOR = "mrblunder/0.2.0"


def build_pack(
    db: DbSession,
    collection_id: UUID,
    *,
    author: str | None = None,
    notes_markdown: str | None = None,
) -> bytes:
    """Build a zip blob containing all games in `collection_id`.

    The pack's title + description default to the collection's own;
    `author` and `notes_markdown` are optional add-ons the maintainer
    can pass at export time. PGNs are concatenated into a single
    `games.pgn` (lichess study export style) — simpler to parse on
    the receiving end than N separate files.

    Raises ValueError if the collection doesn't exist.
    """
    coll = db.execute(
        select(Collection).where(Collection.id == collection_id)
    ).scalar_one_or_none()
    if coll is None:
        raise ValueError(f"collection not found: {collection_id}")

    games = (
        db.execute(
            select(Game)
            .join(GameCollection, GameCollection.game_id == Game.id)
            .where(GameCollection.collection_id == collection_id)
            .order_by(Game.played_at)
        )
        .scalars()
        .all()
    )

    # Concatenate PGNs. Each game's pgn already ends in a blank line per
    # python-chess output convention; we still insert a separator to be
    # robust against PGNs that weren't built by us.
    pgn_parts: list[str] = []
    for g in games:
        if not g.pgn:
            continue
        pgn_parts.append(g.pgn.rstrip())
    games_pgn = "\n\n".join(pgn_parts) + ("\n" if pgn_parts else "")

    meta = {
        "format_version": PACK_FORMAT_VERSION,
        "generator": GENERATOR,
        "title": coll.name,
        "description": coll.description or "",
        "author": author or "",
        "n_games": len(games),
        "created_at": datetime.now(timezone.utc).isoformat(),
    }

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "pack.json",
            json.dumps(meta, indent=2, ensure_ascii=False, sort_keys=True),
        )
        zf.writestr("games.pgn", games_pgn)
        if notes_markdown and notes_markdown.strip():
            zf.writestr("notes.md", notes_markdown)
    return buf.getvalue()
