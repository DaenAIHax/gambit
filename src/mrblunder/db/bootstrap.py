"""Schema bootstrap for SQLite installs.

Postgres relies on Alembic migrations (run from the Docker entrypoint
or by hand). On a fresh SQLite install, most of the older migrations
use Postgres-only types (JSONB, ARRAY, UUID-as-PG-type) and would fail
on creation. Rather than back-port every old migration, we shortcut:
when SQLite is the target and the DB has no Alembic version recorded
yet, we create the entire schema from `Base.metadata` in one shot, then
stamp Alembic to head so future schema changes can flow through
migrations normally.

Existing Postgres installs are untouched — they continue along the
Alembic path. SQLite installs that have already been bootstrapped also
just see "alembic already at head, no-op".

This is the right cut for a single-user desktop app: simpler than
porting 14 historical migrations to be dialect-aware, with no real
downside (the only thing we lose is the audit trail of how the schema
evolved on SQLite — and that audit lives in git anyway).
"""

from __future__ import annotations

import logging
from pathlib import Path

from sqlalchemy import inspect

from mrblunder.config import settings
from mrblunder.db import Base, engine
from mrblunder.db import models  # noqa: F401 — register tables with Base.metadata

logger = logging.getLogger(__name__)


def ensure_schema() -> None:
    """Bring the database up to the current schema.

    Postgres: no-op — the Alembic flow in docker-entrypoint.sh owns it.
    SQLite: always run `create_all(checkfirst=True)`. This both
    bootstraps a fresh DB AND back-fills any new tables that have been
    added to the model since the user's DB was first created (we don't
    port every old migration to SQLite — see file docstring — so the
    only way to get a *new* table onto an *existing* SQLite install is
    via this idempotent metadata pass).

    The first time it runs we also `alembic stamp head` so future
    migration-based changes can flow normally. Subsequent boots find
    `alembic_version` already populated and skip the stamp.
    """
    if not settings.is_sqlite:
        return

    inspector = inspect(engine)

    # Always-safe idempotent table backfill. `checkfirst=True` skips any
    # table that already exists, so the cost is one cheap `sqlite_master`
    # scan per boot.
    logger.info("ensuring SQLite schema at %s", settings.database_url)
    Base.metadata.create_all(engine, checkfirst=True)

    if not inspector.has_table("alembic_version"):
        _stamp_alembic_head()


def _stamp_alembic_head() -> None:
    """Mark the DB as at-head for Alembic so future migrations can run."""
    try:
        from alembic.config import Config
        from alembic import command
    except ImportError:
        logger.warning("alembic not installed; skipping stamp")
        return

    cfg_path = Path(__file__).resolve().parents[3] / "alembic.ini"
    if not cfg_path.exists():
        logger.warning("alembic.ini not found at %s; skipping stamp", cfg_path)
        return
    cfg = Config(str(cfg_path))
    cfg.set_main_option("sqlalchemy.url", settings.sqlalchemy_url)
    command.stamp(cfg, "head")
    logger.info("alembic stamped to head")
