#!/usr/bin/env bash
set -euo pipefail
: "${REDIS_DATA:?run inside nix develop shell}"

PIDFILE="$REDIS_DATA/redis.pid"
if [ -f "$PIDFILE" ]; then
    kill "$(cat "$PIDFILE")" 2>/dev/null || true
    rm -f "$PIDFILE"
    echo "[redis] stopped"
else
    echo "[redis] not running"
fi
