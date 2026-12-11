#!/bin/bash
# Proof for: one Linux file that runs without installing anything, on several distributions.
#   scripts/check-appimage.sh [arm64|amd64]     (default: this machine's architecture)
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-$(uname -m)}" in arm64|aarch64) arch=arm64; machine=aarch64 ;; amd64|x86_64) arch=amd64; machine=x86_64 ;; *) exit 2 ;; esac
export FE_DOCKER_CONTEXT="${FE_DOCKER_CONTEXT:-orbstack}"
version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json)
image="FindEverything-$version-$machine.AppImage"
[ "${FE_SKIP_BUILD:-}" = 1 ] || bun linux-app/scripts/appimage.ts "$arch"
out="$PWD/release-artifacts/appimage-test"; mkdir -p "$out"
distros=(debian:trixie-slim ubuntu:22.04 ubuntu:24.04 fedora:latest opensuse/tumbleweed)
[ "$arch" = amd64 ] && distros+=(archlinux:latest)
failed=0
for distro in ${FE_DISTROS:-${distros[@]}}; do
  echo "== $distro $arch"
  docker --context "$FE_DOCKER_CONTEXT" run --rm --init --platform "linux/$arch" \
    --mount "type=bind,source=$PWD/release-artifacts/appimage,target=/pkg,readonly" \
    --mount "type=bind,source=$PWD/linux-app/test/appimage-smoke.sh,target=/smoke.sh,readonly" \
    --mount "type=bind,source=$out,target=/out" "$distro" sh /smoke.sh "$image" || failed=$((failed+1))
done
echo "APPIMAGE-MATRIX failed=$failed arch=$arch"
[ "$failed" = 0 ]
