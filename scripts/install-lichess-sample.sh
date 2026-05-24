#!/usr/bin/env bash
# Download a Lichess monthly PGN dump and ingest a sample as study material.
#
# Intended to run *inside the mrblunder app container*:
#   docker compose exec app /app/scripts/install-lichess-sample.sh
#
# Defaults to the 2014-08 dump (~100MB, hundreds of thousands of games)
# and ingests the first 10K games as `kind='study'`, `source='lichess-sample'`.
# Imported games never tilt your personal Elo / accuracy aggregates.
#
# Re-runs are idempotent: the dump is reused if already on disk; the
# import always inserts new rows (use `docker compose exec app
# psql ... DELETE FROM games WHERE source='lichess-sample'` to wipe).
#
# Usage:
#   install-lichess-sample.sh                              # 2014-08, 10K games
#   install-lichess-sample.sh --month 2014-10 --limit 5000
#   install-lichess-sample.sh --min-rating 1800 --max-rating 2200
set -euo pipefail

MONTH="2014-08"
LIMIT="10000"
EXTRA_ARGS=()

while [[ $# -gt 0 ]]; do
    case "$1" in
        --month) MONTH="$2"; shift 2 ;;
        --limit) LIMIT="$2"; shift 2 ;;
        -h|--help)
            sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'
            exit 0
            ;;
        *) EXTRA_ARGS+=("$1"); shift ;;
    esac
done

echo "[install-lichess-sample] month=$MONTH limit=$LIMIT"

python -m mrblunder.ingest.lichess_sample import \
    --month "$MONTH" --limit "$LIMIT" --also-download \
    "${EXTRA_ARGS[@]}"

echo "[install-lichess-sample] done. Try /search or /games to explore the imported corpus."
