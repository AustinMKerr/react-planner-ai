#!/usr/bin/env bash
# Realistic photo of an exported model, with Blender's Cycles. See photo.py --help.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VENV="$ROOT/.cache/blender"
if ! "$VENV/bin/python" -c 'import bpy' 2>/dev/null; then
  echo "Installing Blender (about 1 GB, once per machine)..." >&2
  python3 -m venv "$VENV"
  "$VENV/bin/pip" install -q --disable-pip-version-check bpy==5.3.1 >&2
fi
exec "$VENV/bin/python" "$ROOT/scripts/photo.py" "$@"
