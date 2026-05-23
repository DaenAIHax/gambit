#!/usr/bin/env bash
# Download Leela Chess Zero networks for use with the lc0 binary.
# Mirrors the layout used for Maia weights: files land in .data/leela/
# under stable aliases (small/medium/big) so the Python wrapper can
# discover them without knowing the upstream filename.
#
# Tiers (selected from https://storage.lczero.org/files/networks-contrib/):
#   small   t1-256x10-distilled-swa-2432500.pb.gz       ~ 37 MB   CPU-friendly
#   medium  t2-768x15x24h-swa-5230000.pb.gz             ~168 MB   GPU recommended
#   big     BT4-1024x15x32h-swa-6147500-policytune-332  ~382 MB   GPU strongly recommended
#
# Usage:
#   ./scripts/leela/fetch-weights.sh                 # download all three
#   ./scripts/leela/fetch-weights.sh small medium    # subset
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DEST="${LEELA_WEIGHTS_DIR:-$REPO_ROOT/.data/leela}"
BASE_URL="https://storage.lczero.org/files/networks-contrib"

declare -A SOURCES=(
  [small]="t1-256x10-distilled-swa-2432500.pb.gz"
  [medium]="t2-768x15x24h-swa-5230000.pb.gz"
  [big]="BT4-1024x15x32h-swa-6147500-policytune-332.pb.gz"
)

TIERS=("${@:-small medium big}")
TIERS=(${TIERS[@]})

mkdir -p "$DEST"

for tier in "${TIERS[@]}"; do
  src="${SOURCES[$tier]:-}"
  if [[ -z "$src" ]]; then
    echo "[leela] unknown tier '$tier' (choose from: ${!SOURCES[*]})" >&2
    exit 1
  fi
  out="$DEST/leela-${tier}.pb.gz"
  if [[ -s "$out" ]]; then
    echo "[leela] $tier already present ($(du -h "$out" | cut -f1)) — skipping"
    continue
  fi
  echo "[leela] downloading $tier: $src"
  curl -fL --retry 3 --progress-bar -o "$out.tmp" "$BASE_URL/$src"
  # Sanity check: must be a valid gzip stream.
  if ! gzip -t "$out.tmp" 2>/dev/null; then
    echo "[leela] downloaded file is not valid gzip — aborting" >&2
    rm -f "$out.tmp"
    exit 1
  fi
  mv "$out.tmp" "$out"
  echo "[leela] saved $out ($(du -h "$out" | cut -f1))"
done

echo
echo "[leela] weights in $DEST:"
ls -lh "$DEST"
