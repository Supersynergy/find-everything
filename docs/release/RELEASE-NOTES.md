# Find Everything 0.3.62 · macOS and Linux

Made by **SuperSynergy** · [github.com/Supersynergy/find-everything](https://github.com/Supersynergy/find-everything)

## New

- **A quieter look** on macOS and Linux: a larger search field with the scope picker inside it, and muted default colors. Choose Sage, Carbon, Walnut, Olive, Merlot or Bronze in Settings → Appearance. The earlier themes (Aurora and others) are under *Customize colors and corners*. Settings still on the old default switch to Sage; any other choice stays.
- **Linux Flatpak:** `FindEverything-0.3.62-<arch>.flatpak` brings `fe`, `fd`, `ripgrep` and `fzf` along and runs on the GNOME 50 runtime from Flathub.

## Fixed

- Column headings account for the scrollbar (macOS and Linux).
- Hiding every quick filter also hides the empty bar.
- A search scope whose fast lookup was missing or interrupted (for example by quitting during a rebuild) no longer fails with "Complete search exceeded 10 seconds; run fe prepare". The app finishes preparing it, shows the progress and searches again.
- Linux: the window appears only once it can take keys, so letters typed right after it opens are no longer lost on slow or busy machines.

## Download

| System | File |
|---|---|
| macOS 15+, Apple Silicon | `FindEverything.app.zip` |
| Linux, any common desktop distribution | `FindEverything-0.3.62-x86_64.AppImage` (Intel/AMD) or `-aarch64.AppImage` (ARM) |
| Linux with Flatpak | `FindEverything-0.3.62-x86_64.flatpak` or `-aarch64.flatpak` |
| Debian 12+, Ubuntu 22.04+ | `find-everything_*.deb` and `find-everything-app_*.deb` |
| Fedora | `find-everything-*.rpm` and `find-everything-app-*.rpm` |
| Command line only | `.deb`, `.rpm`, `.apk`, Arch package or `.tar.gz` |

Linux AppImage:

```sh
chmod +x FindEverything-0.3.62-x86_64.AppImage
./FindEverything-0.3.62-x86_64.AppImage
```

If it reports that FUSE is missing, start it with `--appimage-extract-and-run`.

Linux Flatpak:

```sh
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
flatpak install --user ./FindEverything-0.3.62-x86_64.flatpak
flatpak run com.supersynergy.findeverything
```

The Flatpak reads all your files and starts terminal and "Open With" programs on your system, which a file search needs; the sandbox therefore protects little. Details: [docs/LINUX.md](https://github.com/Supersynergy/find-everything/blob/v0.3.62/docs/LINUX.md).

## Limits

- The AppImage needs glibc 2.35 or newer (Ubuntu 22.04, Debian 12, Fedora 36 or newer) and the graphics and base libraries a desktop installation already has (libGL, libEGL, libGLESv2, fontconfig, HarfBuzz, FriBidi, libgpg-error, libcom_err). It does not run on musl systems such as Alpine; use the command line package there.
- Linux was tested in containers on an Apple Silicon Mac (ARM64 native, x86_64 emulated) under a virtual X server, not on physical hardware or a real desktop session, and not on Wayland. The x86_64 Flatpak was started from its installed files without the Flatpak sandbox, because the sandbox does not run under emulation; the ARM64 Flatpak was tested inside the sandbox.
- The Flatpak is not on Flathub and not signed; install it from the file.
- macOS: built for macOS 15+ on Apple Silicon, locally code-signed and **not notarized** by Apple. Verify the download with `shasum -a 256 -c SHA256SUMS.txt`.
- Linux packages are not signed with a repository key. Verify with the `SHA256SUMS-*.txt` files.
