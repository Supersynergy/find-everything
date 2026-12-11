#!/bin/bash
# Proof for: the macOS app has the same color themes as Linux, readable and persisted.
# Offscreen rendering only: never captures a screen or launches the actual app.
set -euo pipefail
cd "$(dirname "$0")/.."
build=release-artifacts/theme-mac
mkdir -p "$build/images"
# Same production-source isolation as scripts/release/render-preview.sh: drop only the app startup block.
python3 -I - "$build/model-source.swift" <<'PY'
import sys
from pathlib import Path
source = Path('app/Sources/FindEverything/main.swift').read_text()
startup = '''MainActor.assumeIsolated {
  let app = NSApplication.shared
  let delegate = AppDelegate()
  app.delegate = delegate
  withExtendedLifetime(delegate) { app.run() }
}
'''
if source.count(startup) != 1:
    raise SystemExit('Expected exactly one app startup block')
Path(sys.argv[1]).write_text(source.replace(startup, '', 1))
PY
sources=()
for source in app/Sources/FindEverything/*.swift; do
  if [[ "$source" != app/Sources/FindEverything/main.swift ]]; then sources+=("$source"); fi
done
swiftc -parse-as-library -D FE_NATIVE_TESTS "${sources[@]}" "$build/model-source.swift" tests/native/theme-preview.swift -o "$build/theme-preview"
"$build/theme-preview" "$build/images"
