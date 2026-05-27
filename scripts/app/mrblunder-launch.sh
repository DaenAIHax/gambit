#!/usr/bin/env bash
# Click-to-play launcher.
#
# Lifecycle, in order:
#   1. cd to the project root (set by the flake wrapper or defaulted)
#   2. start Postgres + Redis (idempotent; reuses scripts/dev/*-start.sh)
#   3. start uvicorn in the background, capture its PID
#   4. wait for the port to accept connections
#   5. open Brave in --app mode against a dedicated user-data-dir
#   6. when the Brave window exits, shut down uvicorn + Redis + Postgres
#
# This script assumes it is invoked from inside `nix develop` — that's
# what sets PGDATA / PGPORT / REDIS_DATA / REDIS_PORT and puts lc0,
# stockfish, postgres, redis, uv on PATH. The flake's mrblunder-app
# wrapper does `nix develop --command` to guarantee that.
set -euo pipefail

PROJECT_ROOT="${MRBLUNDER_ROOT:-$HOME/projects/mrblunder}"
cd "$PROJECT_ROOT"

# Find the first free port starting from $MRBLUNDER_PORT (default 8000).
# Without this, clicking the launcher while a dev uvicorn is on 8000
# silently fails — uvicorn can't bind, the wait loop times out, exit.
START_PORT="${MRBLUNDER_PORT:-8000}"
PORT="$START_PORT"
for _ in $(seq 0 20); do
    if ! (exec 3<>/dev/tcp/127.0.0.1/"$PORT") 2>/dev/null; then
        # connect failed → nothing listening → port is free
        break
    fi
    exec 3<&- 2>/dev/null || true
    exec 3>&- 2>/dev/null || true
    PORT=$((PORT + 1))
done
# BASE_URL = root for health checks against /api. URL = the page Brave
# opens, pointing at the SPA shell at /app rather than the legacy index.
BASE_URL="http://127.0.0.1:${PORT}"
URL="${BASE_URL}/app"
if [[ "$PORT" != "$START_PORT" ]]; then
    printf '[mrblunder-app] port %s busy, using %s instead\n' "$START_PORT" "$PORT"
fi

# Per-launch state directory (PIDs, logs, isolated Brave profile).
RUN_DIR="${XDG_RUNTIME_DIR:-/tmp}/mrblunder-app"
mkdir -p "$RUN_DIR"
UVICORN_LOG="$RUN_DIR/uvicorn.log"
UVICORN_PID_FILE="$RUN_DIR/uvicorn.pid"
BRAVE_PROFILE="$RUN_DIR/brave-profile"

log() { printf '[mrblunder-app] %s\n' "$*"; }

cleanup() {
    log "shutting down..."
    if [[ -f "$UVICORN_PID_FILE" ]]; then
        local pid
        pid="$(cat "$UVICORN_PID_FILE" 2>/dev/null || true)"
        if [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null; then
            kill -TERM "$pid" 2>/dev/null || true
            # Give uvicorn ~2s to shut down cleanly before SIGKILL.
            for _ in 1 2 3 4; do
                kill -0 "$pid" 2>/dev/null || break
                sleep 0.5
            done
            kill -KILL "$pid" 2>/dev/null || true
        fi
        rm -f "$UVICORN_PID_FILE"
    fi
    ./scripts/dev/redis-stop.sh >/dev/null 2>&1 || true
    ./scripts/dev/pg-stop.sh >/dev/null 2>&1 || true
    log "bye."
}
trap cleanup EXIT INT TERM

log "starting services in $PROJECT_ROOT"
./scripts/dev/pg-start.sh
./scripts/dev/redis-start.sh

log "applying alembic migrations (idempotent)"
.venv/bin/alembic upgrade head

log "starting uvicorn on $URL"
.venv/bin/uvicorn mrblunder.main:app \
    --reload \
    --app-dir src \
    --reload-dir src \
    --host 127.0.0.1 \
    --port "$PORT" \
    >>"$UVICORN_LOG" 2>&1 &
echo $! > "$UVICORN_PID_FILE"

# Wait for the port to actually accept connections (up to ~20s).
log "waiting for $URL..."
for i in $(seq 1 40); do
    if curl --silent --output /dev/null --max-time 1 "$BASE_URL/api/games"; then
        log "server up after ~$((i * 500))ms"
        break
    fi
    sleep 0.5
    if [[ $i -eq 40 ]]; then
        log "ERROR: uvicorn never opened $URL — see $UVICORN_LOG"
        tail -40 "$UVICORN_LOG" >&2 || true
        exit 1
    fi
done

# Open Brave in dedicated --app mode with an isolated user-data-dir so
# (a) we don't attach to a running Brave instance and (b) the process
# we launch is the one we can `wait` on.
log "opening Brave window"
BRAVE_BIN="${MRBLUNDER_BROWSER:-$(command -v brave || command -v chromium || command -v google-chrome || true)}"
if [[ -z "${BRAVE_BIN:-}" ]]; then
    log "ERROR: no Brave/Chromium/Chrome on PATH; set MRBLUNDER_BROWSER"
    exit 1
fi

# Always wipe any prior HTTP cache so frontend edits land immediately.
# We keep the rest of the profile (window size/position) — only Cache/
# subdirectories are torn down.
find "$BRAVE_PROFILE" -type d \( -name 'Cache' -o -name 'Code Cache' -o -name 'GPUCache' \) \
    -exec rm -rf {} + 2>/dev/null || true

"$BRAVE_BIN" \
    --app="$URL" \
    --user-data-dir="$BRAVE_PROFILE" \
    --no-first-run \
    --no-default-browser-check \
    --disable-features=Translate \
    --disable-cache \
    --disable-application-cache \
    --disk-cache-size=1 \
    --media-cache-size=1 &
BRAVE_PID=$!

# When the Brave window closes, fall through to cleanup via the trap.
wait "$BRAVE_PID" || true
log "Brave window closed"
