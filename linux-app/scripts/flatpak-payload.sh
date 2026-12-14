#!/bin/bash
# Runs inside the AppImage builder image (Ubuntu 22.04): collects what goes into /app. /in = built app, /fe = fe binary, /root = repo files, /out = payload.
set -euo pipefail
d=/out; rm -rf "$d"/*; arch="$(uname -m)"
mkdir -p "$d/bin" "$d/lib/find-everything" "$d/share/find-everything/runtime" "$d/share/doc/find-everything"
install -m755 /in/find-everything "$d/bin/find-everything"
install -m755 /in/fe-events "$d/lib/find-everything/fe-events"
install -m755 /fe/fe "$d/bin/fe"
install -m755 /usr/bin/fdfind "$d/bin/fd"
for tool in rg fzf xclip zip; do install -m755 "/usr/bin/$tool" "$d/bin/$tool"; done
# The tray library is loaded at run time; xclip needs libXmu/libXt and zip libbz2, which the GNOME runtime lacks.
for lib in libayatana-appindicator3.so.1 libayatana-indicator3.so.7 libayatana-ido3-0.4.so.0 libdbusmenu-gtk3.so.4 libdbusmenu-glib.so.4 libXmu.so.6 libXt.so.6 libbz2.so.1.0; do
  cp -L "/usr/lib/$arch-linux-gnu/$lib" "$d/lib/"
done
for f in worker.mjs package.json bun.lock setup.sh; do install -Dm644 "/root/runtime/$f" "$d/share/find-everything/runtime/$f"; done
install -Dm644 /root/LICENSE "$d/share/doc/find-everything/copyright"
install -Dm644 /root/THIRD-PARTY-NOTICES.md "$d/share/doc/find-everything/THIRD-PARTY-NOTICES.md"
for p in fd-find ripgrep fzf xclip zip libxmu6 libayatana-appindicator3-1 libdbusmenu-gtk3-4; do install -Dm644 "/usr/share/doc/$p/copyright" "$d/share/doc/find-everything/copyright-$p" 2>/dev/null || true; done
