#!/bin/bash
# Runs inside the Flatpak image (privileged): installs the bundle and uses it like a person would.
#   flatpak-smoke.sh <bundle in /pkg> <version>
# FE_NO_BWRAP=1 (emulated CPU: bubblewrap cannot set up its syscall filter there): the app's files and the GNOME runtime are
# put into one folder and started with chroot instead. Same files and libraries, but no sandbox is tested.
set -euo pipefail
bundle=/pkg/$1; version=$2
export DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
# ---- as root: what a desktop already has, then the bundle alone
apt-get update -qq >/dev/null; apt-get install -y -qq --no-install-recommends openbox xdg-dbus-proxy >/dev/null
for tool in fe fd rg fzf; do ! command -v "$tool" >/dev/null || { echo "FAIL: host already has $tool, nothing proven"; exit 1; }; done
mkdir -p /run/dbus; dbus-daemon --system --fork
flatpak install --system -y --noninteractive --bundle "$bundle" >/tmp/install.log 2>&1 || { cat /tmp/install.log; echo "FAIL: install"; exit 1; }
useradd -m t; mkdir -p /run/user/1000 /out; chown t /run/user/1000 /out; chmod 700 /run/user/1000
if [ "${FE_NO_BWRAP:-}" = 1 ]; then
  rt=$(flatpak info --show-location org.gnome.Platform//50)/files; ap=$(flatpak info --show-location com.supersynergy.findeverything)/files
  mkdir -p /sbx/usr /sbx/app /sbx/proc /sbx/dev /sbx/tmp /sbx/home/t /sbx/run/user/1000 /sbx/etc
  cp -al "$rt/." /sbx/usr/; cp -a "$rt/etc/." /sbx/etc/ 2>/dev/null || true; cp -a "$ap/." /sbx/app/
  for d in bin lib lib64 sbin; do [ -e /sbx/usr/$d ] && ln -sfn usr/$d /sbx/$d; done
  mount --bind /proc /sbx/proc; mount --bind /dev /sbx/dev; mount --bind /home/t /sbx/home/t
  chmod 1777 /sbx/tmp; mkdir -p /tmp/.X11-unix /sbx/tmp/.X11-unix; mount --bind /tmp/.X11-unix /sbx/tmp/.X11-unix; mount --bind /run/user/1000 /sbx/run/user/1000
fi
cat > /tmp/user.sh <<'U'
set -euo pipefail
app=com.supersynergy.findeverything; version=$1; H=/home/t
export LANG=C.UTF-8 XDG_SESSION_TYPE=x11 NO_AT_BRIDGE=1 XDG_RUNTIME_DIR=/run/user/1000
fail() { echo "FAIL: $*"; echo "--- app log"; grep -v '^$' /tmp/app.log 2>/dev/null | tail -15 | cut -c1-200; exit 1; }
as_t() { if [ "$(id -u)" = 0 ]; then runuser -u t -- "$@"; else "$@"; fi; }
# flatpak run talks to both buses and filters the app's session bus access through xdg-dbus-proxy.
as_t dbus-daemon --session --address=unix:path=/run/user/1000/bus --fork >/dev/null
export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus
fp() {
  local c=$1; shift
  if [ "${FE_NO_BWRAP:-}" = 1 ]; then
    chroot --userspec="$(id -u t):$(id -g t)" /sbx env HOME=$H PATH=/app/bin:/usr/bin LD_LIBRARY_PATH=/app/lib XDG_DATA_DIRS=/app/share:/usr/share FLATPAK_ID=$app XDG_DATA_HOME=$H/.var/app/$app/data XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR \
      DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS DISPLAY=${DISPLAY:-} FE_EVENTS_HELPER=/app/lib/find-everything/fe-events XDG_SESSION_TYPE=x11 "$c" "$@"
  else flatpak run --command="$c" $app "$@"; fi
}
[ "$(fp fe --version | awk '{print $NF}')" = "$version" ] || fail "fe version is not $version"
for t in fd rg fzf; do fp $t --version >/dev/null || fail "$t does not run in the sandbox"; done
fp zip -v >/dev/null || fail "zip does not run"; fp xclip -version >/dev/null 2>&1 || fail "xclip does not run"
missing=$(fp sh -c 'ldd /app/bin/* /app/lib/find-everything/fe-events 2>/dev/null | grep "not found" || true')
[ -z "$missing" ] || fail "missing libraries: $missing"
fp sh -c 'ls /app/lib/libayatana-appindicator3.so.1 /app/share/find-everything/runtime/worker.mjs' >/dev/null || fail "tray library or runtime files missing"
mkdir -p $H/Documents; echo needle > $H/Documents/needle-report.txt; echo other > $H/Documents/aaa-other.txt; chown -R t $H 2>/dev/null || true
fp fe index --index documents >/dev/null 2>&1 || fail "fe cannot index inside the sandbox"
fp fe search needle --index documents 2>/dev/null | grep -qx "$H/Documents/needle-report.txt" || fail "fe cannot search inside the sandbox"
mkdir -p $H/.var/app/$app/data/find-everything
echo '{"scope":"documents","autoUpdate":false,"display":{"autoCatchUpMinutes":0}}' > $H/.var/app/$app/data/find-everything/ui-settings.json; chown -R t $H 2>/dev/null || true
export DISPLAY=:99
Xvfb :99 -screen 0 1280x800x24 >/tmp/x.log 2>&1 &
sleep 2
openbox >/tmp/wm.log 2>&1 &
if [ "${FE_NO_BWRAP:-}" = 1 ]; then fp find-everything >/tmp/app.log 2>&1 & else flatpak run $app >/tmp/app.log 2>&1 & fi
window=
# --onlyvisible: the window is mapped only once the UI can take keys. Typing starts right away, like a
# person pressing the shortcut and typing at once; on a slow machine no letter may get lost.
for i in $(seq 1 240); do window=$(xdotool search --onlyvisible --name '^Find Everything$' 2>/dev/null | tail -1 || true); [ -n "$window" ] && break; sleep 0.5; done
[ -n "$window" ] || fail "no window"
xdotool type --delay 80 needle
clip() { fp xclip -o -selection clipboard 2>/dev/null || true; }
# Results arrive at the machine's speed, so copy until the hit is there; the query is typed once.
copied=
for i in $(seq 1 40); do xdotool key Down ctrl+c; sleep 1; copied=$(clip); [ "$copied" = "$H/Documents/needle-report.txt" ] && break; done
import -window root /out/flatpak-$(uname -m).png 2>/dev/null || true
[ "$copied" = "$H/Documents/needle-report.txt" ] || fail "search in the window did not find the file (clipboard: $copied)"
xdotool key ctrl+l ctrl+c; sleep 1
typed=$(clip)
[ "$typed" = needle ] || fail "letters typed right after the window appeared were lost (search field: $typed)"
# The sandbox has its own process list, so look for the service socket in the shared home.
[ -S $H/.cache/findeverything/run/search.sock ] || fail "the app did not start its bundled search service"
echo "FLATPAK-SMOKE-OK $(uname -m) $version${FE_NO_BWRAP:+ (chroot, no sandbox)}"
U
export FE_NO_BWRAP="${FE_NO_BWRAP:-}"
if [ "$FE_NO_BWRAP" = 1 ]; then bash /tmp/user.sh "$version"; else runuser -u t -- bash /tmp/user.sh "$version"; fi
