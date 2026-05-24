"""Stream the Lichess Puzzle Database (.csv.zst) into the `puzzles` table.

The dump is ~280MB compressed / 1GB uncompressed, ~5M rows. We never
read it whole: zstd-stream → text → csv reader → psycopg COPY. COPY is
the only way to ingest at this scale without taking hours.
"""

from __future__ import annotations

import csv
import io
import logging
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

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

    # Use psycopg directly so we can drive COPY without ORM overhead.
    import psycopg

    t0 = time.monotonic()
    try:
        with psycopg.connect(settings.database_url) as conn:
            with conn.cursor() as cur:
                if truncate:
                    cur.execute("TRUNCATE TABLE puzzles CASCADE")
                copy_sql = (
                    "COPY puzzles (id, fen, moves, rating, rating_deviation, "
                    "popularity, nb_plays, themes, opening_tags) FROM STDIN"
                )
                with cur.copy(copy_sql) as cp:
                    with open(path, "rb") as fh:
                        dctx = zstd.ZstdDecompressor()
                        reader = dctx.stream_reader(fh)
                        text_stream = io.TextIOWrapper(
                            reader, encoding="utf-8", newline=""
                        )
                        csv_reader = csv.reader(text_stream)
                        header = next(csv_reader, None)
                        if header is None or header[0] != "PuzzleId":
                            progress.status = "failed"
                            progress.error = (
                                f"unexpected header: {header}"
                            )
                            return progress
                        for row in csv_reader:
                            progress.rows_seen += 1
                            try:
                                pid, fen, moves_s, rating, rd, pop, nbp, themes, _url, opening_tags = row[:10]
                            except ValueError:
                                progress.warnings.append(
                                    f"malformed row #{progress.rows_seen}"
                                )
                                continue
                            moves = moves_s.split(" ") if moves_s else []
                            rating_i = _to_int(rating)
                            if rating_i is None:
                                continue
                            cp.write_row(
                                (
                                    pid,
                                    fen,
                                    moves,
                                    rating_i,
                                    _to_int(rd),
                                    _to_int(pop),
                                    _to_int(nbp),
                                    _split_tags(themes),
                                    _split_tags(opening_tags),
                                )
                            )
                            progress.rows_loaded += 1
                            if progress.rows_loaded % PROGRESS_EVERY == 0:
                                elapsed = time.monotonic() - t0
                                rate = progress.rows_loaded / elapsed
                                logger.info(
                                    "puzzles: %d rows loaded (%.0f rows/s)",
                                    progress.rows_loaded,
                                    rate,
                                )
            conn.commit()
    except Exception as exc:
        progress.status = "failed"
        progress.error = repr(exc)
        logger.exception("puzzle ingest failed")
        return progress

    progress.status = "completed"
    progress.completed_at = datetime.now(timezone.utc)
    elapsed = time.monotonic() - t0
    logger.info(
        "puzzles: ingest done — %d rows in %.1fs", progress.rows_loaded, elapsed
    )
    return progress
