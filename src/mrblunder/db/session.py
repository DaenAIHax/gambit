"""SQLAlchemy engine + session factory.

Two storage backends ride on top of the same SQLAlchemy URL:

- `postgresql://…`  — multi-process/multi-thread native, used by the
  Docker dev stack. No setup hooks needed beyond psycopg.
- `sqlite:///…`     — single-file, used by the desktop bundle. SQLite
  needs three knobs to behave under FastAPI's worker threads:

    1. `check_same_thread=False` — uvicorn pools connections across
       threads; without this we'd get spurious "SQLite objects created
       in a thread can only be used in that same thread" errors.
    2. WAL journal mode — lets readers proceed while a writer is
       active. Without WAL, every read blocks while any write is
       in flight. Set per-connection via PRAGMA on first connect.
    3. `PRAGMA foreign_keys = ON` — SQLite ships foreign-key enforcement
       OFF by default (back-compat with very old code). We rely on
       FK cascades for cleanup, so this must be on.
"""

from sqlalchemy import create_engine, event
from sqlalchemy.orm import Session, sessionmaker

from mrblunder.config import settings

if settings.is_sqlite:
    engine = create_engine(
        settings.sqlalchemy_url,
        future=True,
        connect_args={"check_same_thread": False},
    )

    @event.listens_for(engine, "connect")
    def _sqlite_on_connect(dbapi_connection, _connection_record):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA foreign_keys=ON")
        # 30s busy timeout: if a writer holds the DB, readers wait
        # rather than failing with SQLITE_BUSY. WAL makes contention
        # rare, this is the belt-and-suspenders fallback.
        cursor.execute("PRAGMA busy_timeout=30000")
        cursor.close()
else:
    engine = create_engine(settings.sqlalchemy_url, future=True)

SessionLocal = sessionmaker(
    bind=engine,
    autoflush=False,
    expire_on_commit=False,
    class_=Session,
)
