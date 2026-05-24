#!/usr/bin/env bash
set -euo pipefail
: "${PGDATA:?run inside nix develop shell}"
: "${PGPORT:?run inside nix develop shell}"

if pg_ctl -D "$PGDATA" status > /dev/null 2>&1; then
    echo "[pg] already running"
else
    pg_ctl -D "$PGDATA" -l "$PGDATA/server.log" -o "-p $PGPORT -k $PGDATA" start
fi

if ! psql -h "$PGDATA" -p "$PGPORT" -U postgres -lqt | cut -d \| -f 1 | grep -qw mrblunder; then
    createdb -h "$PGDATA" -p "$PGPORT" -U postgres mrblunder
    echo "[pg] created database 'mrblunder'"
fi
