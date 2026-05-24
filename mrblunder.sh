#!/usr/bin/env bash
# Launch Mr Blunder + open it in your browser.
#
# What this does:
#   1) Boots the Docker compose stack (app + Postgres + Redis) in the
#      background. Builds the image on first run (~2 min).
#   2) Waits until the FastAPI server is actually serving requests
#      (depends_on alone isn't enough — Postgres takes a few seconds
#      to accept connections after the container is up).
#   3) Opens http://localhost:8000 in your default browser.
#
# Usage:
#   ./mrblunder.sh             # start
#   ./mrblunder.sh stop        # tear down (data persists)
#   ./mrblunder.sh reset       # tear down + wipe DB volume

set -euo pipefail

PORT="${MRBLUNDER_PORT:-8000}"
URL="http://localhost:${PORT}"

cmd="${1:-up}"

if [ "$cmd" = "stop" ]; then
    docker compose down
    exit 0
fi
if [ "$cmd" = "reset" ]; then
    echo "About to delete all Mr Blunder data (DB + engine pack). Continue? [y/N]"
    read -r ans
    if [ "$ans" = "y" ] || [ "$ans" = "Y" ]; then
        docker compose down -v
    fi
    exit 0
fi

# Sanity: docker available?
if ! command -v docker >/dev/null 2>&1; then
    echo "Error: docker is not installed."
    echo "Install Docker Desktop (mac/win) or docker.io + docker-compose-plugin (linux), then retry."
    exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
    echo "Error: 'docker compose' (v2) is not available."
    echo "On Linux, install docker-compose-plugin. On macOS/Windows, update Docker Desktop."
    exit 1
fi

echo "Booting Mr Blunder on ${URL}…"
docker compose up -d --build

# Wait for the server to actually answer. Cap at 90 s — past that
# something is wrong with the build or the migrations and we'd rather
# the user see logs than a frozen terminal.
echo -n "Waiting for the server to come up"
for i in $(seq 1 90); do
    if curl -s -o /dev/null -w "%{http_code}" "${URL}/api/coach/status" 2>/dev/null | grep -q "200"; then
        echo " ✓"
        break
    fi
    echo -n "."
    sleep 1
done

# Open in the default browser. Best-effort: macOS uses `open`, most
# Linux desktops have `xdg-open`, Windows under WSL has `cmd.exe /c start`.
echo "Opening ${URL} in your browser…"
if command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$URL" >/dev/null 2>&1 || true
elif command -v open >/dev/null 2>&1; then
    open "$URL" >/dev/null 2>&1 || true
elif command -v cmd.exe >/dev/null 2>&1; then
    cmd.exe /c start "$URL" >/dev/null 2>&1 || true
else
    echo "(couldn't auto-open the browser; visit ${URL} manually)"
fi

echo ""
echo "Mr Blunder is running."
echo "  URL:        ${URL}"
echo "  Stop:       ./mrblunder.sh stop"
echo "  Reset all:  ./mrblunder.sh reset"
echo "  Logs:       docker compose logs -f app"
