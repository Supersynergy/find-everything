#!/bin/bash
# Proof for: the Linux window app has the same UI and functions as the macOS app.
set -euo pipefail
cd "$(dirname "$0")/.."
bun linux-app/scripts/build.ts      # builds and packages the app for Linux (in Docker)
case "$(uname -m)" in arm64|aarch64) arch=arm64;; x86_64) arch=amd64;; *) exit 2;; esac
export FE_DOCKER_CONTEXT="${FE_DOCKER_CONTEXT:-orbstack}"
bash linux-app/test/check-watcher-roots.sh "release-artifacts/linux-app/bin-$arch/fe-events" "$arch"
bun linux-app/test/run.ts           # installs the package in a clean container and drives the real window
bun linux-app/test/parity.ts        # every macOS menu/action/setting label is tested or listed as impossible
