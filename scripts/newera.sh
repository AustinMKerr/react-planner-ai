#!/usr/bin/env bash
# Runs a pinned, checksum-verified build of 3D New Era AI (Linux x64), fetching it once.
# stdout belongs to MCP, so everything this script says goes to stderr.
set -euo pipefail
VERSION=3.14.0
SHA256=b7fdd14dd2576011789e30d350c59b57225adf1b304faf1a2219886ab83c0008
URL="https://github.com/3dneweraai/3d-new-era-ai/releases/download/v$VERSION/newera-linux-x64.tar.gz"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CACHE="$ROOT/.cache"
DIR="$CACHE/newera-$VERSION"

if [ ! -x "$DIR/newera/newera" ]; then
  mkdir -p "$CACHE"
  TMP="$(mktemp -d "$CACHE/tmp.XXXXXX")"
  trap 'rm -rf "$TMP"' EXIT
  echo "Downloading 3D New Era AI $VERSION..." >&2
  curl -fsSL --retry 3 -o "$TMP/newera.tgz" "$URL"
  echo "$SHA256  $TMP/newera.tgz" | sha256sum -c - >&2
  mkdir "$TMP/new"
  tar xzf "$TMP/newera.tgz" -C "$TMP/new"
  # -T: if a parallel start got here first, fail the rename and use its copy.
  mv -T "$TMP/new" "$DIR" 2>/dev/null || [ -x "$DIR/newera/newera" ]
  rm -rf "$TMP"
  trap - EXIT
fi

export NEWERA_TELEMETRY=0   # upstream sends crash and usage reports by default
cd "$ROOT"
exec "$DIR/newera/newera" "$@"
