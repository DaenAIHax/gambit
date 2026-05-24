"""CLI: `python -m mrblunder.openings load` / `... backfill` / `... all`."""

from __future__ import annotations

import logging
import sys

from mrblunder.db import SessionLocal

from .backfill import backfill_unclassified
from .loader import load_openings_tsvs

USAGE = "usage: python -m mrblunder.openings {load|backfill|all}"


def main(argv: list[str]) -> int:
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    if len(argv) != 2 or argv[1] not in {"load", "backfill", "all"}:
        print(USAGE, file=sys.stderr)
        return 2
    cmd = argv[1]
    with SessionLocal() as db:
        if cmd in {"load", "all"}:
            n = load_openings_tsvs(db)
            print(f"loaded {n} openings")
        if cmd in {"backfill", "all"}:
            matched, total = backfill_unclassified(db)
            print(f"backfilled {matched} / {total} previously unclassified games")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
