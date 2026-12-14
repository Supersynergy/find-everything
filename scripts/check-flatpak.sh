#!/bin/bash
# Proof for: the Flatpak bundle installs, ships its tools, and the window finds a file inside the sandbox.
#   scripts/check-flatpak.sh [arm64|amd64 ...]   (default: this machine's architecture; FE_SKIP_BUILD=1 reuses the bundle)
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(bun -e "console.log(JSON.parse(require('fs').readFileSync('package.json','utf8')).version)")
archs=("$@"); [ ${#archs[@]} -gt 0 ] || { case "$(uname -m)" in arm64|aarch64) archs=(arm64);; *) archs=(amd64);; esac; }
docker="${FE_DOCKER_CONTEXT:-orbstack}"
bun test linux-app/test/theme.test.ts
[ "${FE_SKIP_BUILD:-}" = 1 ] || bun linux-app/scripts/flatpak.ts "${archs[@]}"
mkdir -p release-artifacts/flatpak-test
for arch in "${archs[@]}"; do
  case "$arch" in arm64) machine=aarch64;; *) machine=x86_64;; esac
  # An emulated CPU cannot run bubblewrap's syscall filter; test the same files with chroot there.
  nobwrap=""; [ "$arch" = "$([ "$(uname -m)" = arm64 ] && echo arm64 || echo amd64)" ] || nobwrap="-e FE_NO_BWRAP=1"
  docker --context "$docker" run --rm --init --privileged --platform "linux/$arch" $nobwrap \
    -v "$PWD/release-artifacts/flatpak:/pkg:ro" -v "$PWD/release-artifacts/flatpak-test:/out" \
    -v "$PWD/linux-app/test/flatpak-smoke.sh:/smoke.sh:ro" "find-everything-flatpak-builder:$arch" \
    bash /smoke.sh "FindEverything-$version-$machine.flatpak" "$version" | tee "release-artifacts/flatpak-test/smoke-$arch.log" | tail -4
  grep -q "FLATPAK-SMOKE-OK" "release-artifacts/flatpak-test/smoke-$arch.log"
done
echo "FLATPAK-CHECK-OK $version ${archs[*]}"
