"""Stream the Lichess Puzzle Database (.csv.zst) into the `puzzles` table.

The dump is ~280MB compressed / 1GB uncompressed, ~5M rows. We never
read it whole: zstd-stream → text → csv reader → bulk write.

Two write paths, switched on `settings.is_sqlite()`:
  - Postgres: psycopg COPY (the only way to ingest at this scale fast
    enough — minutes, not hours).
  - SQLite:   stdlib sqlite3 executemany() in batches, with WAL +
    synchronous=OFF for the duration of the load. Same ~5M rows take
    ~3-6 minutes on a desktop SSD.

Both paths share the same CSV parsing + row transform pipeline so the
column normalisation stays in one place.
"""

from __future__ import annotations

import csv
import io
import json
import logging
import sqlite3
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator

import zstandard as zstd

from mrblunder.config import settings

logger = logging.getLogger(__name__)

DEFAULT_DUMP_PATH = (
    Path(__file__).resolve().parents[3]
    / ".data"
    / "lichess"
    / "lichess_db_puzzle.csv.zst"
)
PROGRESS_EVERY = 200_000
# SQLite executemany() chunk size. 10k rows fits comfortably under the
# default 999-parameter SQLite limit (we have 9 columns per row, so
# this would only hit the limit at chunk_size > 110); the real ceiling
# is memory, and 10k keeps the working set small.
SQLITE_BATCH = 10_000


@dataclass
class IngestProgress:
    rows_seen: int = 0
    rows_loaded: int = 0
    started_at: datetime | None = None
    completed_at: datetime | None = None
    status: str = "pending"  # pending | running | completed | failed
    error: str | None = None
    warnings: list[str] = field(default_factory=list)


def _split_tags(s: str | None) -> list[str] | None:
    if not s:
        return None
    parts = [p for p in s.split(" ") if p]
    return parts or None


def _to_int(s: str) -> int | None:
    if s == "" or s is None:
        return None
    try:
        return int(s)
    except ValueError:
        return None


def _open_csv_stream(path: Path):
    """Open the .zst → text → csv pipeline. Returns (file_handle,
    csv_reader, header). Caller owns the file handle's lifetime."""
    fh = open(path, "rb")
    dctx = zstd.ZstdDecompressor()
    reader = dctx.stream_reader(fh)
    text_stream = io.TextIOWrapper(reader, encoding="utf-8", newline="")
    csv_reader = csv.reader(text_stream)
    header = next(csv_reader, None)
    return fh, csv_reader, header


def _iter_rows(
    csv_reader, progress: IngestProgress
) -> Iterator[tuple]:
    """Parse the CSV and yield (pid, fen, moves, rating, rd, pop, nbp,
    themes, opening_tags). Skips malformed or rating-less rows, logging
    the count via `progress.rows_seen` / warnings."""
    for row in csv_reader:
        progress.rows_seen += 1
        try:
            (pid, fen, moves_s, rating, rd, pop, nbp,
             themes, _url, opening_tags) = row[:10]
        except ValueError:
            progress.warnings.append(
                f"malformed row #{progress.rows_seen}"
            )
            continue
        moves = moves_s.split(" ") if moves_s else []
        rating_i = _to_int(rating)
        if rating_i is None:
            continue
        yield (
            pid, fen, moves, rating_i,
            _to_int(rd), _to_int(pop), _to_int(nbp),
            _split_tags(themes), _split_tags(opening_tags),
        )


def _log_progress(progress: IngestProgress, t0: float) -> None:
    if progress.rows_loaded % PROGRESS_EVERY != 0:
        return
    elapsed = time.monotonic() - t0
    if elapsed <= 0:
        return
    rate = progress.rows_loaded / elapsed
    logger.info(
        "puzzles: %d rows loaded (%.0f rows/s)",
        progress.rows_loaded, rate,
    )


def _ingest_postgres(path: Path, progress: IngestProgress,
                     truncate: bool, t0: float) -> None:
    import psycopg
    with psycopg.connect(settings.database_url) as conn:
        with conn.cursor() as cur:
            if truncate:
                cur.execute("TRUNCATE TABLE puzzles CASCADE")
            copy_sql = (
                "COPY puzzles (id, fen, moves, rating, rating_deviation, "
                "popularity, nb_plays, themes, opening_tags) FROM STDIN"
            )
            fh, csv_reader, header = _open_csv_stream(path)
            try:
                if header is None or header[0] != "PuzzleId":
                    raise RuntimeError(f"unexpected header: {header}")
                with cur.copy(copy_sql) as cp:
                    for row in _iter_rows(csv_reader, progress):
                        # Postgres ARRAY adapter understands list[str]
                        # natively via psycopg.
                        cp.write_row(row)
                        progress.rows_loaded += 1
                        _log_progress(progress, t0)
            finally:
                fh.close()
        conn.commit()


def _ingest_sqlite(path: Path, progress: IngestProgress,
                   truncate: bool, t0: float) -> None:
    # Strip the `sqlite:///` URL prefix to a real filesystem path.
    db_path = settings.database_url
    if db_path.startswith("sqlite:////"):
        db_path = "/" + db_path[len("sqlite:////"):]
    elif db_path.startswith("sqlite:///"):
        db_path = db_path[len("sqlite:///"):]
    conn = sqlite3.connect(db_path)
    try:
        # Bulk-load tuning: turn off sync writes + journal for the
        # duration of the import. We're loading reference data; if the
        # process crashes mid-load the user re-runs `puzzles ingest`.
        conn.execute("PRAGMA journal_mode = OFF")
        conn.execute("PRAGMA synchronous = OFF")
        conn.execute("PRAGMA temp_store = MEMORY")
        if truncate:
            conn.execute("DELETE FROM puzzles")

        fh, csv_reader, header = _open_csv_stream(path)
        try:
            if header is None or header[0] != "PuzzleId":
                raise RuntimeError(f"unexpected header: {header}")
            insert_sql = (
                "INSERT OR REPLACE INTO puzzles "
                "(id, fen, moves, rating, rating_deviation, "
                " popularity, nb_plays, themes, opening_tags) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
            )
            batch: list[tuple] = []
            for row in _iter_rows(csv_reader, progress):
                # SQLite stores StringArray as JSON text (see
                # db/types.py). The TypeDecorator does this through
                # SQLAlchemy; here we're going behind it via raw
                # sqlite3, so encode manually.
                (pid, fen, moves, rating_i, rd, pop, nbp,
                 themes, opening_tags) = row
                batch.append((
                    pid, fen,
                    json.dumps(moves),
                    rating_i, rd, pop, nbp,
                    json.dumps(themes) if themes is not None else None,
                    json.dumps(opening_tags)
                    if opening_tags is not None else None,
                ))
                if len(batch) >= SQLITE_BATCH:
                    conn.executemany(insert_sql, batch)
                    progress.rows_loaded += len(batch)
                    batch.clear()
                    _log_progress(progress, t0)
            if batch:
                conn.executemany(insert_sql, batch)
                progress.rows_loaded += len(batch)
        finally:
            fh.close()
        conn.commit()
    finally:
        # Restore default journaling so subsequent app sessions are
        # crash-safe again. SQLite remembers PRAGMA across connections
        # for the file's lifetime, so this matters.
        try:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("PRAGMA synchronous = NORMAL")
            conn.commit()
        except sqlite3.Error:
            pass
        conn.close()


def ingest_puzzle_db(
    dump_path: Path | None = None,
    *,
    progress: IngestProgress | None = None,
    truncate: bool = True,
) -> IngestProgress:
    """Load the full puzzle DB. Truncates the table by default so re-runs
    don't pile up duplicates (the table is reference data, not user data).
    """
    progress = progress or IngestProgress()
    progress.status = "running"
    progress.started_at = datetime.now(timezone.utc)
    path = dump_path or DEFAULT_DUMP_PATH
    if not path.exists():
        progress.status = "failed"
        progress.error = f"dump not found: {path}"
        return progress

    t0 = time.monotonic()
    try:
        if settings.is_sqlite:
            _ingest_sqlite(path, progress, truncate, t0)
        else:
            _ingest_postgres(path, progress, truncate, t0)
    except Exception as exc:
        progress.status = "failed"
        progress.error = repr(exc)
        logger.exception("puzzle ingest failed")
        return progress

    progress.status = "completed"
    progress.completed_at = datetime.now(timezone.utc)
    elapsed = time.monotonic() - t0
    logger.info(
        "puzzles: ingest done — %d rows in %.1fs",
        progress.rows_loaded, elapsed,
    )
    return progress
