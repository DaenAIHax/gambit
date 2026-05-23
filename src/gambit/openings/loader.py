"""Load the lichess-org/chess-openings TSV files into the `openings` table.

Each TSV row has columns: eco, name, pgn (SAN moves). We replay the moves
on a fresh board and key the row by the resulting EPD (board+side+castling+ep,
which is what `python-chess`'s `board.epd()` returns).

If two TSV rows resolve to the same EPD we keep the most specific (deepest
ply); on a tie we keep the lexicographically first name to stay deterministic.
"""

from __future__ import annotations

import csv
import logging
from pathlib import Path

import chess
from sqlalchemy import text
from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)

DEFAULT_TSV_DIR = Path(__file__).resolve().parents[3] / ".data" / "openings"
TSV_FILES = ("a.tsv", "b.tsv", "c.tsv", "d.tsv", "e.tsv")


def _epd_for_pgn_san(san_pgn: str) -> tuple[str, int] | None:
    """Replay a SAN move sequence (e.g. '1. e4 c5 2. Nf3') and return
    (epd, ply). Returns None if any move is invalid."""
    board = chess.Board()
    ply = 0
    for token in san_pgn.split():
        # skip move numbers like "1." or "12..."
        if token[0].isdigit() and "." in token:
            continue
        try:
            board.push_san(token)
        except (ValueError, chess.IllegalMoveError, chess.InvalidMoveError):
            return None
        ply += 1
    return board.epd(), ply


def load_openings_tsvs(db: Session, tsv_dir: Path | None = None) -> int:
    """Populate the openings table from the TSVs. Returns rows written."""
    tsv_dir = tsv_dir or DEFAULT_TSV_DIR
    if not tsv_dir.exists():
        raise FileNotFoundError(f"openings TSV dir not found: {tsv_dir}")

    # epd -> (eco, name, ply, pgn); resolve collisions in memory before insert
    book: dict[str, tuple[str, str, int, str]] = {}
    skipped = 0

    for fname in TSV_FILES:
        path = tsv_dir / fname
        if not path.exists():
            logger.warning("missing %s", path)
            continue
        with path.open(newline="", encoding="utf-8") as fh:
            reader = csv.DictReader(fh, delimiter="\t")
            for row in reader:
                eco = (row.get("eco") or "").strip()
                name = (row.get("name") or "").strip()
                pgn = (row.get("pgn") or "").strip()
                if not (eco and name and pgn):
                    skipped += 1
                    continue
                result = _epd_for_pgn_san(pgn)
                if result is None:
                    skipped += 1
                    continue
                epd, ply = result
                existing = book.get(epd)
                if existing is None:
                    book[epd] = (eco, name, ply, pgn)
                else:
                    # prefer deeper ply (more specific); tie-break on shorter name
                    _, e_name, e_ply, _ = existing
                    if ply > e_ply or (ply == e_ply and name < e_name):
                        book[epd] = (eco, name, ply, pgn)

    db.execute(text("TRUNCATE TABLE openings"))
    if book:
        db.execute(
            text(
                "INSERT INTO openings (epd, eco, name, ply, pgn) "
                "VALUES (:epd, :eco, :name, :ply, :pgn)"
            ),
            [
                {"epd": epd, "eco": eco, "name": name, "ply": ply, "pgn": pgn}
                for epd, (eco, name, ply, pgn) in book.items()
            ],
        )
    db.commit()
    logger.info("loaded %d openings (%d skipped)", len(book), skipped)
    return len(book)
