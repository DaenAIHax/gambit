#!/usr/bin/env bash
# Fetch the Stockfish binary for the host OS into resources/stockfish/<os>/.
#
# Run before `pyinstaller scripts/pyinstaller/mrblunder.spec`.
# Idempotent — skips download if the binary is already present.
#
# We pin to Stockfish 17 (the latest stable as of writing). Upgrade by
# bumping SF_VERSION and the per-OS asset URL. The binary is GPL-3 like
# Stockfish itself; we bundle it under that license's terms.
set -euo pipefail

SF_VERSION="17"
OUT_DIR="resources/stockfish"
mkdir -p "$OUT_DIR/linux" "$OUT_DIR/macos" "$OUT_DIR/windows"

case "$(uname -s)" in
    Linux*)
        TARGET="$OUT_DIR/linux/stockfish"
        URL="https://github.com/official-stockfish/Stockfish/releases/download/sf_${SF_VERSION}/stockfish-ubuntu-x86-64-avx2.tar"
        ARCHIVE="sf.tar"
        EXTRACT="stockfish/stockfish-ubuntu-x86-64-avx2"
        ;;
    Darwin*)
        TARGET="$OUT_DIR/macos/stockfish"
        # The macOS release is a notarized binary for x86_64-apple +
        # ARM (universal). Pinned to the artifact name as of SF 17.
        URL="https://github.com/official-stockfish/Stockfish/releases/download/sf_${SF_VERSION}/stockfish-macos-m1-apple-silicon.tar"
        ARCHIVE="sf.tar"
        EXTRACT="stockfish/stockfish-macos-m1-apple-silicon"
        ;;
    MINGW*|MSYS*|CYGWIN*)
        TARGET="$OUT_DIR/windows/stockfish.exe"
        URL="https://github.com/official-stockfish/Stockfish/releases/download/sf_${SF_VERSION}/stockfish-windows-x86-64-avx2.zip"
        ARCHIVE="sf.zip"
        EXTRACT="stockfish/stockfish-windows-x86-64-avx2.exe"
        ;;
    *)
        echo "unsupported host OS: $(uname -s)" >&2
        exit 1
        ;;
esac

if [[ -x "$TARGET" || -f "$TARGET" ]]; then
    echo "[fetch-stockfish] already present: $TARGET"
    exit 0
fi

tmpdir=$(mktemp -d)
trap "rm -rf $tmpdir" EXIT

echo "[fetch-stockfish] downloading $URL"
curl --fail --location --output "$tmpdir/$ARCHIVE" "$URL"

cd "$tmpdir"
if [[ "$ARCHIVE" == "sf.tar" ]]; then
    tar -xf "$ARCHIVE"
elif [[ "$ARCHIVE" == "sf.zip" ]]; then
    unzip -q "$ARCHIVE"
fi

cd - >/dev/null
cp "$tmpdir/$EXTRACT" "$TARGET"
chmod +x "$TARGET"

echo "[fetch-stockfish] installed $TARGET"
