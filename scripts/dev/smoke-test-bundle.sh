#!/usr/bin/env bash
# Smoke-test the Linux desktop bundle.
#
# Usage:
#   scripts/dev/smoke-test-bundle.sh /path/to/MrBlunder-linux.tar.gz
#
# What it does:
#   1. Extracts the tarball into a temp dir.
#   2. Boots the bundled binary under xvfb-run (so pywebview's Qt window
#      can initialise on a headless host without errors).
#   3. Tails the launcher log until uvicorn announces its port.
#   4. Hits 8 endpoints to confirm the server is alive and the bundled
#      resources resolved correctly.
#   5. Kills the process and prints a PASS/FAIL summary.
#
# Requires: tar, curl, jq, xvfb-run (apt: xvfb), grep, awk, kill.

set -u
# Don't `set -e` — we want every probe to run even if an earlier one fails,
# so the summary reflects the full picture.

readonly TARBALL="${1:?usage: $0 <MrBlunder-linux.tar.gz>}"
readonly WORK=$(mktemp -d -t mrblunder-smoke-XXXX)
readonly LOG="$WORK/launcher.log"

cleanup() {
    if [[ -n "${BUNDLE_PID:-}" ]] && kill -0 "$BUNDLE_PID" 2>/dev/null; then
        # Negative PID = kill the whole process group (xvfb-run + child)
        kill -TERM -- "-$BUNDLE_PID" 2>/dev/null || kill -TERM "$BUNDLE_PID" 2>/dev/null
        sleep 1
        kill -KILL -- "-$BUNDLE_PID" 2>/dev/null || true
    fi
    rm -rf "$WORK"
}
trap cleanup EXIT

# --- Tools sanity -----------------------------------------------------------
for tool in tar curl jq xvfb-run grep awk; do
    if ! command -v "$tool" >/dev/null 2>&1; then
        echo "MISSING TOOL: $tool — install it and re-run" >&2
        exit 2
    fi
done

# --- Extract ---------------------------------------------------------------
echo "[1/4] extracting $TARBALL into $WORK"
tar -xzf "$TARBALL" -C "$WORK"
BINARY="$WORK/MrBlunder/MrBlunder"
if [[ ! -x "$BINARY" ]]; then
    echo "FAIL: $BINARY not found or not executable" >&2
    ls -la "$WORK/MrBlunder/" >&2
    exit 1
fi

# --- Boot ------------------------------------------------------------------
echo "[2/4] launching bundle under xvfb-run"
# setsid + new process group so we can kill the whole tree on cleanup
setsid xvfb-run -a "$BINARY" >"$LOG" 2>&1 &
BUNDLE_PID=$!

# --- Wait for port ---------------------------------------------------------
echo "[3/4] waiting for uvicorn port (max 30s)"
PORT=""
for i in $(seq 1 30); do
    sleep 1
    if grep -qE "starting uvicorn on 127\.0\.0\.1:[0-9]+" "$LOG" 2>/dev/null; then
        PORT=$(grep -oE "127\.0\.0\.1:[0-9]+" "$LOG" | head -1 | awk -F: '{print $2}')
        break
    fi
done
if [[ -z "$PORT" ]]; then
    echo "FAIL: no uvicorn port announced after 30s" >&2
    echo "--- launcher log ---" >&2
    cat "$LOG" >&2
    exit 1
fi
echo "    port = $PORT"

# Give the app one more beat to finish lifespan startup
sleep 2

# --- Probes ----------------------------------------------------------------
echo "[4/4] running probes against http://127.0.0.1:$PORT"

PASS=0
FAIL=0
declare -a RESULTS

probe() {
    # probe <name> <expect-substring> <curl-args...>
    local name="$1"; shift
    local expect="$1"; shift
    local body
    body=$(curl -s --max-time 8 "$@" 2>/dev/null || true)
    if [[ -n "$expect" ]] && ! echo "$body" | grep -qF "$expect"; then
        RESULTS+=("FAIL  $name  (expected '$expect' in body)")
        FAIL=$((FAIL + 1))
        return
    fi
    RESULTS+=("PASS  $name")
    PASS=$((PASS + 1))
}

probe_status() {
    # probe_status <name> <expected-code> <curl-args...>
    local name="$1"; shift
    local expect="$1"; shift
    local code
    code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 8 "$@" 2>/dev/null || echo "000")
    if [[ "$code" != "$expect" ]]; then
        RESULTS+=("FAIL  $name  (got HTTP $code, expected $expect)")
        FAIL=$((FAIL + 1))
        return
    fi
    RESULTS+=("PASS  $name")
    PASS=$((PASS + 1))
}

probe_header() {
    # probe_header <name> <expected-substring-in-header>
    local name="$1"; shift
    local expect="$1"; shift
    local headers
    headers=$(curl -sI --max-time 8 "$@" 2>/dev/null || true)
    if ! echo "$headers" | grep -qF "$expect"; then
        RESULTS+=("FAIL  $name  (header missing '$expect')")
        FAIL=$((FAIL + 1))
        return
    fi
    RESULTS+=("PASS  $name")
    PASS=$((PASS + 1))
}

BASE="http://127.0.0.1:$PORT"

probe        "GET /app loads shell HTML"          "Mr Blunder"             "$BASE/app"
probe_header "CSP header pins importmap hash"     "sha256-Le0JoBu"         "$BASE/app"
probe        "GET /api/analysis/engines lists SF" '"stockfish":true'       "$BASE/api/analysis/engines"
probe_status "GET /api/games?limit=1 returns 200" "200"                    "$BASE/api/games?limit=1"
probe_status "GET /api/catalog/engines returns 200" "200"                  "$BASE/api/catalog/engines"
probe_status "GET /api/profile returns 200"       "200"                    "$BASE/api/profile"
probe        "POST /api/explore/analyze returns eval" '"multipv"'          \
    -X POST -H "Content-Type: application/json" \
    -d '{"fen":"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1","depth":12,"multipv":1}' \
    "$BASE/api/explore/analyze"
probe        "Frontend explore.js served"         "EngineStack"            "$BASE/static/shell/views/explore.js"

# --- Report ----------------------------------------------------------------
echo
echo "=================================================================="
printf "  %s\n" "${RESULTS[@]}"
echo "=================================================================="
echo "  PASS: $PASS    FAIL: $FAIL"
echo

if [[ $FAIL -gt 0 ]]; then
    echo "--- last 40 lines of launcher.log ---"
    tail -40 "$LOG"
    exit 1
fi
echo "Bundle smoke test passed."
exit 0
