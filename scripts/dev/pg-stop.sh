#!/usr/bin/env bash
set -euo pipefail
: "${PGDATA:?run inside nix develop shell}"
pg_ctl -D "$PGDATA" stop -m fast || true
