#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:$HOME/.bun/bin:$HOME/.local/bin:$PATH"
if command -v bun >/dev/null; then bun install --frozen-lockfile >&2
elif command -v npm >/dev/null; then npm install --omit=dev --no-audit --no-fund >&2
else echo "Sound search needs Bun or Node with npm" >&2; exit 1; fi
command -v node >/dev/null || { echo "Sound search needs Node (package nodejs)" >&2; exit 1; }
exec node worker.mjs setup
