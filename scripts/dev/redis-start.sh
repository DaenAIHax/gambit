#!/usr/bin/env bash
set -euo pipefail
: "${REDIS_DATA:?run inside nix develop shell}"
: "${REDIS_PORT:?run inside nix develop shell}"

PIDFILE="$REDIS_DATA/redis.pid"
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
    echo "[redis] already running (pid $(cat "$PIDFILE"))"
    exit 0
fi

redis-server \
    --daemonize yes \
    --dir "$REDIS_DATA" \
    --port "$REDIS_PORT" \
    --bind 127.0.0.1 \
    --pidfile "$PIDFILE" \
    --logfile "$REDIS_DATA/redis.log"
echo "[redis] started on port $REDIS_PORT"
