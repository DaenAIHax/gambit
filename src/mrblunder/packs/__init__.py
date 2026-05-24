"""Pack format: a peer-to-peer way to share curated game collections.

A `.mrblunder-pack.zip` bundles a small set of PGNs with metadata so
a coach can hand a student a collection by file — no OAuth, no
hosted service, no central database. The student opens the pack in
their Mr Blunder and the games land in a new collection with
`kind='study'` so the personal Elo aggregates stay untouched.

Layout:
    pack.json   metadata: title, author, description, n_games,
                created_at, format_version, generator
    games.pgn   one or many PGN games concatenated
    notes.md    optional coach commentary, rendered in the preview

This module exposes:
- `build_pack(...) -> bytes`         build a zip blob from a collection
- `read_pack(zip_bytes) -> PackInfo` parse + validate, no side effects
- `import_pack(db, pack, ...) -> ImportResult` ingest games into the DB
"""

from .builder import PACK_FORMAT_VERSION, build_pack
from .reader import (
    PackError,
    PackInfo,
    ImportResult,
    import_pack,
    read_pack,
)

__all__ = [
    "PACK_FORMAT_VERSION",
    "PackError",
    "PackInfo",
    "ImportResult",
    "build_pack",
    "read_pack",
    "import_pack",
]
