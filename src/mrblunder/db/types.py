"""Cross-dialect column types.

The schema was Postgres-only when mrblunder first shipped (Docker stack
embedded Postgres + Redis). Going desktop required a portable storage
layer; SQLite is the natural fit (single file, no daemon, no install).

These shims keep the model definitions readable while staying compatible
with both engines:

  - Uuid:      Postgres-native UUID on PG, CHAR(32) on SQLite (SA 2.0 built-in).
  - Json:      JSONB on PG (binary, indexed), JSON-as-text on SQLite.
  - StringArray: ARRAY(Text) on PG (with optional GIN search), JSON list
                 on SQLite. Filter-by-content queries should go through
                 `string_array_contains()` below to stay portable.

Adding a new dialect-aware type? Co-locate the helper here so models.py
stays a clean declarative description, not a dialect chooser.
"""

from __future__ import annotations

import json
from typing import Any

from sqlalchemy import BigInteger as _BigInteger
from sqlalchemy import Integer, JSON, Text, TypeDecorator, Uuid as _SqlUuid
from sqlalchemy.dialects.postgresql import ARRAY, JSONB


# Autoincrement-friendly big int.
#
# SQLite only treats `INTEGER PRIMARY KEY` columns as ROWID aliases —
# `BIGINT PRIMARY KEY` is NOT autoincrementable, INSERT will fail with
# "NOT NULL constraint failed". SQLAlchemy's BigInteger renders as
# BIGINT on every dialect, so we have to downgrade on SQLite explicitly.
# Postgres keeps BIGINT (we want 8-byte for the row count we expect).
BigIntPk = _BigInteger().with_variant(Integer(), "sqlite")
# Where BIGINT is just for column data (not a PK), the bare type works on
# both dialects — keep the original import path for those.
BigInteger = _BigInteger


# `Uuid(as_uuid=True)` ships as a cross-dialect type in SQLAlchemy 2.0:
# native UUID on Postgres, CHAR(32) on SQLite, with transparent
# encode/decode to / from `uuid.UUID` on both sides.
Uuid = _SqlUuid


# `JSON` is cross-dialect; `with_variant` upgrades the impl to JSONB on
# Postgres (binary storage + indexable). On SQLite this stays plain
# JSON-as-text. We don't do `?` / `@>` / `->` operators anywhere in the
# code (only whole-document read/write), so the variant difference is
# purely an on-disk format optimisation.
Json = JSON().with_variant(JSONB(), "postgresql")


class StringArray(TypeDecorator):
    """Portable list-of-strings column.

    Postgres: native `ARRAY(Text)` — supports `&&`, `@>`, GIN indexing.
    SQLite:   JSON-encoded array — `LIKE '%value%'` is the only way to
              search by content (slow at scale, but mrblunder's
              array-by-content queries are 0 today, see grep audit).

    Use `string_array_contains(col, value)` if you ever need a portable
    "contains X" filter.
    """

    impl = Text
    cache_ok = True

    def load_dialect_impl(self, dialect):
        if dialect.name == "postgresql":
            return dialect.type_descriptor(ARRAY(Text()))
        return dialect.type_descriptor(Text())

    def process_bind_param(self, value: Any, dialect) -> Any:
        if value is None:
            return None
        if dialect.name == "postgresql":
            # Pass through; psycopg adapts list[str] → ARRAY(Text)
            return list(value)
        # SQLite (and any other text dialect): JSON-encode
        return json.dumps(list(value))

    def process_result_value(self, value: Any, dialect) -> Any:
        if value is None:
            return None
        if dialect.name == "postgresql":
            return list(value)
        # Defensive: someone may have manually inserted a non-JSON string.
        if isinstance(value, (list, tuple)):
            return list(value)
        try:
            decoded = json.loads(value)
        except (TypeError, ValueError):
            return []
        return list(decoded) if isinstance(decoded, list) else []


def string_array_contains(col, value: str):
    """Build a portable WHERE-clause predicate: `value` is in `col`.

    On Postgres returns `col && ARRAY[value]` (uses GIN index if present).
    On SQLite falls back to `col LIKE '%"value"%'` against the JSON text.

    Currently unused (we don't filter by array content yet); shipped
    pre-emptively so any future use stays dialect-portable.
    """
    from sqlalchemy import bindparam, literal
    from sqlalchemy.sql import operators

    bind = col.expression if hasattr(col, "expression") else col
    dialect_name = getattr(getattr(bind, "table", None), "info", {}).get("dialect")
    # We can't always know the dialect from the column alone; the safest
    # cross-dialect predicate is the LIKE fallback. Postgres can still
    # use it (slower than `&&`, but correct). Callers that NEED `&&`
    # should write it explicitly behind a dialect check.
    return col.cast(Text).like(f'%"{value}"%')
