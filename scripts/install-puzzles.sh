#!/usr/bin/env bash
# Download the Lichess Puzzle Database and ingest it into Postgres.
#
# Intended to run *inside the mrblunder app container*:
#   docker compose exec app /app/scripts/install-puzzles.sh
#
# The dump is ~280MB compressed (~5M puzzles). On first run we fetch it
# into /app/.data/lichess/, which is mounted as a named Docker volume
# so subsequent restarts don't re-download.
#
# Re-runs are idempotent: if the dump is already on disk we skip the
# download. Pass --force to re-download.
set -euo pipefail

DUMP_URL="https://database.lichess.org/lichess_db_puzzle.csv.zst"
DUMP_DIR="/app/.data/lichess"
DUMP_FILE="$DUMP_DIR/lichess_db_puzzle.csv.zst"

force=0
for arg in "$@"; do
    case "$arg" in
        -f|--force) force=1 ;;
        -h|--help)
            sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *)
            echo "unknown arg: $arg" >&2
            exit 2
            ;;
    esac
done

mkdir -p "$DUMP_DIR"

if [[ ! -f "$DUMP_FILE" || "$force" -eq 1 ]]; then
    echo "[install-puzzles] downloading $DUMP_URL"
    echo "[install-puzzles] this is ~280MB; takes a few minutes on a typical connection"
    # Stream to a temp file then move into place so an interrupted download
    # doesn't leave a corrupted file at the canonical path.
    tmp="$DUMP_FILE.partial"
    curl --fail --location --output "$tmp" "$DUMP_URL"
    mv "$tmp" "$DUMP_FILE"
else
    echo "[install-puzzles] dump already present at $DUMP_FILE (use --force to re-download)"
fi

echo "[install-puzzles] ingesting into Postgres (this can take a few minutes)..."
python -m mrblunder.puzzles ingest

echo "[install-puzzles] done. Visit /puzzles to start solving."
