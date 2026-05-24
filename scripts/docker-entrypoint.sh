#!/usr/bin/env bash
# Entrypoint for the mrblunder Docker image. Two responsibilities:
#   1) Wait for Postgres to accept connections (compose's depends_on
#      only waits for the container to start, not for the server to be
#      ready, so the first migration call would otherwise race).
#   2) Run alembic migrations (idempotent — fast no-op once caught up).
# Then exec the CMD (uvicorn).

set -euo pipefail

# Best-effort wait for the DB. Caps at ~30 s so a misconfigured
# DATABASE_URL still fails loudly instead of hanging forever.
if [ -n "${DATABASE_URL:-}" ]; then
    echo "[entrypoint] waiting for database…"
    for i in $(seq 1 30); do
        if python -c "
import os, sys
from sqlalchemy import create_engine, text
url = os.environ['DATABASE_URL']
if url.startswith('postgresql://') and '+psycopg' not in url:
    url = url.replace('postgresql://', 'postgresql+psycopg://', 1)
try:
    create_engine(url).connect().execute(text('SELECT 1')).close()
except Exception as exc:
    sys.exit(1)
" 2>/dev/null; then
            echo "[entrypoint] database ready"
            break
        fi
        sleep 1
    done
fi

echo "[entrypoint] running alembic migrations…"
alembic upgrade head

echo "[entrypoint] starting: $*"
exec "$@"
