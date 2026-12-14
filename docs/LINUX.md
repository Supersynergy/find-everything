# Find Everything on Linux

## AppImage: one file, nothing to install

`FindEverything-<version>-x86_64.AppImage` (Intel/AMD) or `-aarch64.AppImage` (ARM) is the window app with `fe`, `fd`, `ripgrep` and `fzf` inside. Your own installed tools are used first.

```sh
chmod +x FindEverything-*.AppImage
./FindEverything-*.AppImage
```

- Needs glibc 2.35 or newer (Ubuntu 22.04, Debian 12, Fedora 36 or newer) and the graphics and base libraries of a normal desktop installation: libGL, libEGL, libGLESv2, fontconfig, HarfBuzz, FriBidi, libgpg-error, libcom_err.
- Mounting uses FUSE (`fusermount3`). Without it, start with `--appimage-extract-and-run`.
- Alpine and other musl systems: use the command line package below.
- To update, replace the file. Indexes and settings stay where they are.
- On Wayland, bind your desktop shortcut to the AppImage path followed by `--toggle`.

## Flatpak

`FindEverything-<version>-x86_64.flatpak` or `-aarch64.flatpak` is the window app with `fe`, `fd`, `ripgrep` and `fzf` inside, running in a Flatpak sandbox.

```sh
flatpak install --user ./FindEverything-*.flatpak      # fetches the GNOME 50 runtime from Flathub
flatpak run com.supersynergy.findeverything
```

- Needs Flatpak and the Flathub remote (`flatpak remote-add --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo`).
- To update, install the newer file. Indexes stay in `~/.cache/findeverything` (shared with other installs of Find Everything), app settings in `~/.var/app/com.supersynergy.findeverything`.
- On Wayland, bind your desktop shortcut to `flatpak run com.supersynergy.findeverything --toggle`.
- Permissions: the app reads all your files (`--filesystem=host`), lists your installed applications (`host-os:ro`), and starts the terminal and "Open With" programs on your system through `flatpak-spawn` (`org.freedesktop.Flatpak`). That is what a file search needs, so the sandbox protects little here. Use the AppImage or the packages if you want to avoid that.
- Not on Flathub. Flathub builds from source and reviews these permissions; this bundle is made from the same binaries as the packages.

## Packages

Two packages:

- **`find-everything`** — the `fe` command line tool, local HTTP API and MCP server.
- **`find-everything-app`** — the window app with the same layout and functions as on macOS. It needs the first package.

## Install

Download from the [releases page](https://github.com/Supersynergy/find-everything/releases). `x86_64`/`amd64` is Intel/AMD, `aarch64`/`arm64` is ARM.

| System | Window app | Command line only |
|---|---|---|
| Debian 12+, Ubuntu 22.04+ | `sudo apt install ./find-everything_*.deb ./find-everything-app_*.deb` | `sudo apt install ./find-everything_*.deb` |
| Fedora | `sudo dnf install ./find-everything-[0-9]*.rpm ./find-everything-app-*.rpm` | `sudo dnf install ./find-everything-[0-9]*.rpm` |
| Alpine | – | `sudo apk add --allow-untrusted ./find-everything_*.apk` |
| Arch (x86_64) | – | `sudo pacman -U ./find-everything-*.pkg.tar.zst` |
| Other | – | unpack the `tar.gz`, copy `fe` into your `PATH`, install `fd`, `ripgrep`, `fzf` |

The packages are not signed with a repository key. Check the download first:

```sh
sha256sum -c SHA256SUMS-linux.txt --ignore-missing
```

## Window app

Start **Find Everything** from your application menu or run `find-everything`.

- Keys are as on macOS with `Ctrl` instead of `⌘` and `Alt` instead of `⌥`. `Ctrl+/` shows them all.
- **Alt+Space** shows and hides the window on X11. Wayland does not let apps grab keys: add a desktop shortcut that runs `find-everything --toggle`.
- Closing the window keeps the app running; `Ctrl+Q` quits.
- The tray icon needs a desktop with tray support (GNOME needs the AppIndicator extension).

## Colors

**Settings → Appearance** has six muted color themes (Sage, Carbon, Walnut, Olive, Merlot, Bronze) and the choice of quick filters. Under *Customize colors and corners* you set your own accent, background tint, corner radius and gradient outlines, or pick one of the earlier themes (Aurora, Ocean, Sunset, Forest, Graphite, Classic).

## Live updates

Switch on **Settings → Indexes → Keep indexes up to date**, or run `fe watch`. The app package contains the inotify helper.

- Folders changed while updates were off are re-read when they start again.
- Large trees need more inotify watches, for example `sudo sysctl fs.inotify.max_user_watches=1048576`. Watching `/` is not practical; use `fe index --index all` instead.

## Command line

```sh
fe index --path ~/Documents --name docs   # build once
fe search invoice --index docs            # search
fe                                        # interactive picker
```

Indexes live in `~/.cache/findeverything`, saved folders in `~/.config/find-everything`, favorites and app settings in `~/.local/share/find-everything`.

## Optional tools

| Feature | Needs |
|---|---|
| Text inside PDFs | `poppler-utils` |
| OCR for scans and images | `tesseract-ocr` (plus language packs) and `poppler-utils` |
| Text inside `.rtf` / `.doc` | `unrtf` / `antiword` (`.docx` and `.odt` need nothing) |
| Audio and video properties | `ffmpeg` (`ffmpeg-free` on Fedora) |
| Sound search | `nodejs`, `npm` or Bun, `ffmpeg`, then **Settings → Audio → Set up local sound model** |

## Differences from macOS

- No privacy-settings shortcut: Linux file permissions apply directly.
- **Share…** attaches the file to a new e-mail; there is no system share sheet.
- Results show file-type badges instead of the desktop's own file icons.
- File actions use the freedesktop standards (`xdg-open`, XDG Trash, `.desktop` apps).

## Build the packages

On macOS with Docker (OrbStack), Bun and [nFPM](https://nfpm.goreleaser.com/):

```sh
bun install --frozen-lockfile
bun run package-linux              # CLI packages
bun linux-app/scripts/build.ts     # window app
bash scripts/check-linux-app.sh    # install it in a container and drive the window
bash scripts/check-appimage.sh     # build the AppImage and start it on several distributions
bun linux-app/scripts/flatpak.ts   # Flatpak bundle (after build.ts)
bash scripts/check-flatpak.sh      # install the Flatpak in a container and search in its window
```
