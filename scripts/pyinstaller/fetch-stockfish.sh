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

# Per-OS sha256 of the official Stockfish 17 release archive. Mandatory
# integrity check: the desktop bundles we ship on GitHub Releases would
# otherwise blindly trust a github.com/CDN response, and a release-
# pipeline takeover (rare but it's happened — see node-ipc, ua-parser)
# would let an attacker swap in a backdoored stockfish binary that gets
# baked into MrBlunder.exe / .dmg / .tar.gz before signing.
#
# To bump SF_VERSION: download the three archives, run `sha256sum` on
# each, and paste the values here. Computed once at audit time, 2026-05-28.
SHA_LINUX="6c9aaaf4c7db0f6934a5f7c29a06172f9d22c1e6db68dfdf22f69ae60341cdde"
SHA_MACOS="f8d61c4ab49205b9774a08e1ee4ed0bc0df1a1de2382f403dd2525e3f0ec77e4"
SHA_WINDOWS="918ef7568b23d5f1a22ec188eefe7a2b19aa2fc81f132bafc60c58669c1b7d12"

case "$(uname -s)" in
    Linux*)
        TARGET="$OUT_DIR/linux/stockfish"
        URL="https://github.com/official-stockfish/Stockfish/releases/download/sf_${SF_VERSION}/stockfish-ubuntu-x86-64-avx2.tar"
        ARCHIVE="sf.tar"
        EXTRACT="stockfish/stockfish-ubuntu-x86-64-avx2"
        EXPECTED_SHA="$SHA_LINUX"
        ;;
    Darwin*)
        TARGET="$OUT_DIR/macos/stockfish"
        # The macOS release is a notarized binary for x86_64-apple +
        # ARM (universal). Pinned to the artifact name as of SF 17.
        URL="https://github.com/official-stockfish/Stockfish/releases/download/sf_${SF_VERSION}/stockfish-macos-m1-apple-silicon.tar"
        ARCHIVE="sf.tar"
        EXTRACT="stockfish/stockfish-macos-m1-apple-silicon"
        EXPECTED_SHA="$SHA_MACOS"
        ;;
    MINGW*|MSYS*|CYGWIN*)
        TARGET="$OUT_DIR/windows/stockfish.exe"
        URL="https://github.com/official-stockfish/Stockfish/releases/download/sf_${SF_VERSION}/stockfish-windows-x86-64-avx2.zip"
        ARCHIVE="sf.zip"
        EXTRACT="stockfish/stockfish-windows-x86-64-avx2.exe"
        EXPECTED_SHA="$SHA_WINDOWS"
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

# sha256 of the archive must match the pinned value above. Use
# `sha256sum` on Linux, `shasum -a 256` on macOS — pick whichever
# exists. Fail loudly on mismatch so a tampered binary never ends up
# in a published release.
if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL_SHA=$(sha256sum "$tmpdir/$ARCHIVE" | awk '{print $1}')
elif command -v shasum >/dev/null 2>&1; then
    ACTUAL_SHA=$(shasum -a 256 "$tmpdir/$ARCHIVE" | awk '{print $1}')
else
    echo "[fetch-stockfish] no sha256 tool found (need sha256sum or shasum)" >&2
    exit 1
fi
if [[ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]]; then
    echo "[fetch-stockfish] SHA256 MISMATCH for $URL" >&2
    echo "  expected: $EXPECTED_SHA" >&2
    echo "  actual:   $ACTUAL_SHA" >&2
    echo "Refusing to bundle a Stockfish binary that doesn't match the pinned hash." >&2
    exit 1
fi
echo "[fetch-stockfish] sha256 verified ($EXPECTED_SHA)"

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
