#!/bin/bash
# Runs inside the AppImage build image. /app = linux-app, /payload = fe and runtime sources, /out = result.
set -euo pipefail
version="${1:?version}"; arch="$(uname -m)"
rm -rf /build; mkdir -p /build; cp -a /app/src-tauri /app/dist /build/
cd /build/src-tauri; rm -rf target gen
export CARGO_TARGET_DIR=/target APPIMAGE_EXTRACT_AND_RUN=1 NO_STRIP=true
rm -rf /target/release/bundle
cargo tauri build --bundles appimage --config '{"bundle":{"active":true,"targets":["appimage"]}}'
dir="$(find /target/release/bundle/appimage -maxdepth 1 -name '*.AppDir' | head -1)"
[ -n "$dir" ]
# Added after linuxdeploy: rewriting the self-contained fe binary would break it.
install -Dm755 /payload/fe "$dir/usr/bin/fe"
install -Dm755 /target/release/fe-events "$dir/usr/lib/find-everything/fe-events"
install -m755 /usr/bin/fdfind "$dir/usr/bin/fd"
for tool in rg fzf xclip zip; do install -m755 "/usr/bin/$tool" "$dir/usr/bin/$tool"; done
cp -L "/usr/lib/$arch-linux-gnu/libXmu.so.6" "$dir/usr/lib/"
for f in worker.mjs package.json bun.lock setup.sh; do install -Dm644 "/payload/runtime/$f" "$dir/usr/share/find-everything/runtime/$f"; done
install -Dm644 /payload/LICENSE "$dir/usr/share/doc/find-everything/copyright"
install -Dm644 /payload/THIRD-PARTY-NOTICES.md "$dir/usr/share/doc/find-everything/THIRD-PARTY-NOTICES.md"
for p in fd-find ripgrep fzf xclip zip libxmu6; do install -Dm644 "/usr/share/doc/$p/copyright" "$dir/usr/share/doc/$p/copyright"; done
# Pack again with the added files. Under emulation the AppImage marker bytes stop the kernel from starting the tool.
plugin="$(find /root/.cache/tauri -name 'linuxdeploy-plugin-appimage*.AppImage' | head -1)"
cp "$plugin" /tmp/pack.AppImage; chmod 755 /tmp/pack.AppImage
dd if=/dev/zero of=/tmp/pack.AppImage bs=1 count=3 seek=8 conv=notrunc status=none
cd /out
ARCH="$arch" OUTPUT="FindEverything-$version-$arch.AppImage" LDAI_OUTPUT="FindEverything-$version-$arch.AppImage" /tmp/pack.AppImage --appimage-extract-and-run --appdir "$dir"
test -s "/out/FindEverything-$version-$arch.AppImage"
