"""CLI: `python -m mrblunder.puzzles ingest` — load Lichess Puzzle DB."""

from __future__ import annotations

import logging
import sys

from .loader import ingest_puzzle_db

USAGE = "usage: python -m mrblunder.puzzles ingest"


def main(argv: list[str]) -> int:
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    if len(argv) != 2 or argv[1] != "ingest":
        print(USAGE, file=sys.stderr)
        return 2
    p = ingest_puzzle_db()
    if p.status != "completed":
        print(f"FAILED: {p.error}", file=sys.stderr)
        return 1
    print(f"OK: ingested {p.rows_loaded} puzzles")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
