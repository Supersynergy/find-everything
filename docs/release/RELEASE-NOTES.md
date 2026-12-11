# Find Everything 0.3.61 · macOS and Linux

Made by **SuperSynergy** · [github.com/Supersynergy/find-everything](https://github.com/Supersynergy/find-everything)

## New

- **Color themes** on macOS and Linux (Settings → Appearance): six presets (Aurora, Ocean, Sunset, Forest, Graphite, Classic), your own accent and gradient color, background tint, corner radius and gradient outlines. Picked colors are darkened or lightened where needed so text stays readable. *Classic* brings back the previous look.
- **Hide quick filters** you do not use (Settings → Appearance → Quick filters).
- **One Linux file for the common desktop distributions:** `FindEverything-0.3.61-<arch>.AppImage` brings `fe`, `fd`, `ripgrep` and `fzf` along. Download, make executable, start. Nothing is installed.

## Fixed

- Column titles stay above their columns when the preview pane is open (macOS and Linux).
- macOS: the settings tab *Appearance* is no longer cut off.
- Linux: settings are no longer cut off on the right, the narrow popup keeps every column and button, column titles no longer shift beside the scrollbar, and the preview shows size and date without waiting for the thumbnail.

## Download

| System | File |
|---|---|
| macOS 15+, Apple Silicon | `FindEverything.app.zip` |
| Linux, any common desktop distribution | `FindEverything-0.3.61-x86_64.AppImage` (Intel/AMD) or `-aarch64.AppImage` (ARM) |
| Debian 12+, Ubuntu 22.04+ | `find-everything_*.deb` and `find-everything-app_*.deb` |
| Fedora | `find-everything-*.rpm` and `find-everything-app-*.rpm` |
| Command line only | `.deb`, `.rpm`, `.apk`, Arch package or `.tar.gz` |

Linux AppImage:

```sh
chmod +x FindEverything-0.3.61-x86_64.AppImage
./FindEverything-0.3.61-x86_64.AppImage
```

If it reports that FUSE is missing, start it with `--appimage-extract-and-run`. Details: [docs/LINUX.md](https://github.com/Supersynergy/find-everything/blob/v0.3.61/docs/LINUX.md).

## Limits

- The AppImage needs glibc 2.35 or newer (Ubuntu 22.04, Debian 12, Fedora 36 or newer) and the graphics and base libraries a desktop installation already has (libGL, libEGL, libGLESv2, fontconfig, HarfBuzz, FriBidi, libgpg-error, libcom_err). It does not run on musl systems such as Alpine; use the command line package there.
- Linux was tested in containers on an Apple Silicon Mac (ARM64 native, x86_64 emulated) under a virtual X server, not on physical hardware or a real desktop session, and not on Wayland.
- macOS: built for macOS 15+ on Apple Silicon, locally code-signed and **not notarized** by Apple. Verify the download with `shasum -a 256 -c SHA256SUMS.txt`.
- Linux packages are not signed with a repository key. Verify with the `SHA256SUMS-*.txt` files.
