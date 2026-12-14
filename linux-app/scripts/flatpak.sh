#!/bin/bash
# Runs inside the Flatpak image (privileged: flatpak-builder needs a sandbox). /in = packaging, /payload = files for /app, /out = result.
set -euo pipefail
version="${1:?version}"; arch="$(uname -m)"
rm -rf /work; mkdir -p /work; cp -a /in/. /work/; cp -a /payload /work/payload
sed -i "s/@VERSION@/$version/" /work/com.supersynergy.findeverything.metainfo.xml
cd /work
appstreamcli validate --no-net --pedantic com.supersynergy.findeverything.metainfo.xml || true
if [ "${FE_FLATPAK_MANUAL:-}" = 1 ]; then
  # Emulated CPU (e.g. x86_64 on an ARM Mac) cannot set up bubblewrap's syscall filter, so assemble the same app
  # without running anything in a sandbox: the module only copies files.
  runtime=$(sed -n 's/^runtime-version: //p' com.supersynergy.findeverything.yml | tr -d "'")
  flatpak build-init build com.supersynergy.findeverything org.gnome.Sdk org.gnome.Platform "$runtime"
  cp -a payload/. build/files/
  install -Dm644 icon.png build/files/share/icons/hicolor/512x512/apps/com.supersynergy.findeverything.png
  install -Dm644 com.supersynergy.findeverything.desktop build/files/share/applications/com.supersynergy.findeverything.desktop
  install -Dm644 com.supersynergy.findeverything.metainfo.xml build/files/share/metainfo/com.supersynergy.findeverything.metainfo.xml
  mapfile -t finish < <(awk '/^finish-args:/{on=1;next} /^[a-z]/{on=0} on && /^  - --/{sub(/^  - /,""); print}' com.supersynergy.findeverything.yml)
  flatpak build-finish build --command=find-everything "${finish[@]}"
  flatpak build-export repo build
else
  flatpak-builder --disable-rofiles-fuse --disable-cache --force-clean --repo=repo build com.supersynergy.findeverything.yml
fi
flatpak build-bundle repo "/out/FindEverything-$version-$arch.flatpak" com.supersynergy.findeverything --runtime-repo=https://dl.flathub.org/repo/flathub.flatpakrepo
test -s "/out/FindEverything-$version-$arch.flatpak"
