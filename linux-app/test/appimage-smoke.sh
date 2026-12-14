#!/bin/sh
# Runs inside a distribution container: only what every Linux desktop already has, then the AppImage alone.
#   appimage-smoke.sh <file in /pkg>
set -eu
img=$1
. /etc/os-release
case "$ID" in
  debian|ubuntu) export DEBIAN_FRONTEND=noninteractive; apt-get update -qq >/dev/null
    apt-get install -y -qq --no-install-recommends xvfb xauth x11-utils openbox dbus-x11 xdotool xdg-utils file libgl1 libegl1 libgles2 libfontconfig1 fonts-dejavu-core libharfbuzz0b libfribidi0 libgpg-error0 libcom-err2 imagemagick >/tmp/pkg.log 2>&1 || { tail -20 /tmp/pkg.log; exit 1; } ;;
  fedora) dnf -q install -y --setopt=install_weak_deps=False xorg-x11-server-Xvfb xorg-x11-xauth xwininfo openbox dbus-daemon dbus-x11 xdotool xdg-utils file mesa-libGL mesa-libEGL libglvnd-gles fontconfig dejavu-sans-fonts harfbuzz fribidi procps-ng util-linux ImageMagick >/tmp/pkg.log 2>&1 || { tail -20 /tmp/pkg.log; exit 1; } ;;
  opensuse*) zypper -q -n install --no-recommends xorg-x11-server-Xvfb xauth xwininfo openbox dbus-1-daemon xdotool xdg-utils file Mesa-libGL1 Mesa-libEGL1 libglvnd fontconfig dejavu-fonts libharfbuzz0 libfribidi0 libcom_err2 libgpg-error0 gawk findutils procps util-linux shadow ImageMagick >/tmp/pkg.log 2>&1 || { tail -20 /tmp/pkg.log; exit 1; } ;;
  arch) sed -i 's/^\[options\]/[options]\nDisableSandbox/' /etc/pacman.conf
    pacman -Syu --noconfirm --noprogressbar xorg-server-xvfb xorg-xauth xorg-xwininfo openbox dbus xdotool xdg-utils file mesa fontconfig ttf-dejavu harfbuzz fribidi procps-ng imagemagick >/tmp/pkg.log 2>&1 || { tail -20 /tmp/pkg.log; exit 1; } ;;
  *) echo "unknown distribution $ID"; exit 1 ;;
esac
if [ "${FE_FUSE:-}" = 1 ]; then
  case "$ID" in
    debian|ubuntu) apt-get install -y -qq --no-install-recommends fuse3 >>/tmp/pkg.log 2>&1 ;;
    fedora) dnf -q install -y fuse3 >>/tmp/pkg.log 2>&1 ;;
    opensuse*) zypper -q -n install --no-recommends fuse3 >>/tmp/pkg.log 2>&1 ;;
    arch) pacman -S --noconfirm --noprogressbar fuse3 >>/tmp/pkg.log 2>&1 ;;
  esac
  chmod 666 /dev/fuse
fi
for tool in fe fd fdfind rg fzf; do ! command -v "$tool" >/dev/null || { echo "FAIL: host already has $tool, nothing proven"; exit 1; }; done
useradd -m t
cp "/pkg/$img" /home/t/FindEverything.AppImage; chown t /home/t/FindEverything.AppImage; chmod 755 /home/t/FindEverything.AppImage
cat > /tmp/user.sh <<'U'
set -eu
fail() { echo "FAIL: $*"; echo "--- app log"; grep -v '^$' /tmp/app.log 2>/dev/null | tail -15 | cut -c1-200; exit 1; }
cd /tmp
export LANG=C.UTF-8 XDG_SESSION_TYPE=x11 NO_AT_BRIDGE=1 DISPLAY=:99
mkdir -p ~/Documents ~/.config ~/.local/share/applications ~/.local/share/find-everything
echo needle > ~/Documents/needle-report.txt; echo other > ~/Documents/aaa-other.txt
~/FindEverything.AppImage --appimage-extract >/dev/null
export B=/tmp/squashfs-root/usr/bin
PATH="$PATH:$B" "$B/fe" index --index documents >/dev/null 2>&1 || fail "bundled core cannot index"
PATH="$PATH:$B" "$B/fe" search needle --index documents 2>/dev/null | grep -qx "$HOME/Documents/needle-report.txt" || fail "bundled core cannot search"
echo '{"scope":"documents","autoUpdate":false,"display":{"autoCatchUpMinutes":0}}' > ~/.local/share/find-everything/ui-settings.json
printf '#!/bin/sh\nenv > /tmp/opened.env\necho "cwd=$(pwd -P)" >> /tmp/opened.env\necho "$1" > /tmp/opened.path\n' > /tmp/record; chmod 755 /tmp/record
printf '[Desktop Entry]\nType=Application\nName=Recorder\nExec=/tmp/record %%f\nMimeType=text/plain;\n' > ~/.local/share/applications/record.desktop
printf '[Default Applications]\ntext/plain=record.desktop\n' > ~/.config/mimeapps.list
Xvfb :99 -screen 0 1280x800x24 >/tmp/x.log 2>&1 &
sleep 2
cat > /tmp/session.sh <<'S'
set -u
openbox >/tmp/wm.log 2>&1 &
if [ "${FE_FUSE:-}" = 1 ]; then "$HOME/FindEverything.AppImage" >/tmp/app.log 2>&1 &
else APPIMAGE_EXTRACT_AND_RUN=1 "$HOME/FindEverything.AppImage" >/tmp/app.log 2>&1 &
fi
app=$!
window=
# --onlyvisible: the window is mapped only once the UI can take keys. Typing starts right away, like a
# person pressing the shortcut and typing at once; on a slow machine no letter may get lost.
for i in $(seq 1 240); do window=$(xdotool search --onlyvisible --name '^Find Everything$' 2>/dev/null | tail -1); [ -n "$window" ] && break; sleep 0.5; done
[ -n "$window" ] || { echo "FAIL: no window"; exit 1; }
kill -0 $app 2>/dev/null || { echo "FAIL: app exited"; exit 1; }
if [ "${FE_FUSE:-}" = 1 ]; then grep -q 'FindEverything.*fuse' /proc/mounts || { echo "FAIL: not running from a FUSE mount"; exit 1; }; fi
xdotool windowactivate --sync "$window" 2>/dev/null || true
xdotool type --delay 80 needle
clip() { LD_LIBRARY_PATH=/tmp/squashfs-root/usr/lib timeout 5 "$B/xclip" -o -selection clipboard 2>/dev/null; }
# Results arrive at the machine's speed (emulated here), so copy until the hit is there; the query is typed once.
copied=
for i in $(seq 1 40); do xdotool key Down ctrl+c; sleep 1; copied=$(clip); [ "$copied" = "$HOME/Documents/needle-report.txt" ] && break; done
import -window root "/tmp/shot.png" 2>/dev/null || true
[ "$copied" = "$HOME/Documents/needle-report.txt" ] || { echo "FAIL: search in the window did not find the file (clipboard: $copied; focus: $(xdotool getwindowfocus getwindowname 2>/dev/null))"; exit 1; }
xdotool key ctrl+l ctrl+c; sleep 1
[ "$(clip)" = needle ] || { echo "FAIL: letters typed right after the window appeared were lost (search field: $(clip))"; exit 1; }
for f in /proc/[0-9]*/cmdline; do tr '\0' ' ' < "$f" 2>/dev/null; echo; done | grep -q '/usr/bin/fe serve ' || { echo "FAIL: the app did not start its bundled search service"; exit 1; }
xdotool key Return; for i in $(seq 1 20); do [ -s /tmp/opened.path ] && break; sleep 1; done
[ "$(cat /tmp/opened.path 2>/dev/null)" = "$HOME/Documents/needle-report.txt" ] || { echo "FAIL: opening the file did not reach the system application"; exit 1; }
leaked=$(grep -E '^(APPDIR|APPIMAGE|GTK_THEME)=|appimage_extracted|\.mount_' /tmp/opened.env | cut -c1-160 | tr '\n' ' ')
[ -z "$leaked" ] || { echo "FAIL: the opened application inherited the AppImage environment: $leaked"; exit 1; }
echo UI-OK
S
dbus-run-session -- sh /tmp/session.sh 2>/tmp/session.err | grep -E '^(FAIL|UI-OK)' > /tmp/result || true
grep -qx UI-OK /tmp/result || fail "$(cat /tmp/result)"
echo "APPIMAGE-PASS"
U
su t -c "FE_FUSE=${FE_FUSE:-0} sh /tmp/user.sh" && ok=1 || ok=0
# A failure keeps its own picture so a later passing run cannot overwrite the evidence.
if [ -d /out ] && [ -f /tmp/shot.png ]; then
  if [ "$ok" = 1 ]; then cp /tmp/shot.png "/out/shot-$ID-$(uname -m).png"
  else cp /tmp/shot.png "/out/fail-$ID-$(uname -m)-$(date +%H%M%S)-$$.png"; cp /tmp/app.log "/out/fail-$ID-$(uname -m)-$(date +%H%M%S)-$$.log" 2>/dev/null || true; fi
fi
[ "$ok" = 1 ] || exit 1
