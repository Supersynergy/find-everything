# Find Everything on Linux

Linux gets the `fe` command line tool, the local HTTP API and the MCP server. The native window app is macOS only.

## Install

Download the file for your system from the [releases page](https://github.com/Supersynergy/find-everything/releases/tag/v0.3.59). `x86_64` is Intel/AMD, `aarch64`/`arm64` is ARM.

| System | Command |
|---|---|
| Debian, Ubuntu | `sudo apt install ./find-everything_0.3.59-1_amd64.deb` |
| Fedora | `sudo dnf install ./find-everything-0.3.59-1.x86_64.rpm` |
| Alpine | `sudo apk add --allow-untrusted ./find-everything_0.3.59-r1_x86_64.apk` |
| Arch (x86_64) | `sudo pacman -U ./find-everything-0.3.59-1-x86_64.pkg.tar.zst` |
| Other | unpack the `tar.gz`, copy `fe` into your `PATH`, install `fd`, `ripgrep`, `fzf` |

The packages are not signed with a repository key. Check the download first:

```sh
sha256sum -c SHA256SUMS-linux.txt --ignore-missing
```

## Use

```sh
fe index --path ~/Documents --name docs   # build once
fe search invoice --index docs            # search
fe index --index docs                     # refresh
fe                                        # interactive picker
```

Indexes live in `~/.cache/findeverything`, saved folders in `~/.config/find-everything`, favorites in `~/.local/share/find-everything`.

## Optional tools

| Feature | Needs |
|---|---|
| Text inside PDFs | `poppler-utils` |
| Audio and video properties | `ffmpeg` (`ffmpeg-free` on Fedora) |
| `fe open` / `fe reveal` | `xdg-utils` and a desktop session |

## Not available on Linux

- Live updates (`fe watch`, `fe serve --live`). Refresh with `fe index`, for example from a systemd timer or cron.
- Text inside `.doc` and `.rtf` files.
- Sound search and meaning search: their extra runtimes are not part of the packages.

## Build the packages

On macOS, with Bun and [nFPM](https://nfpm.goreleaser.com/) installed:

```sh
bun install --frozen-lockfile
bun run package-linux    # writes release-artifacts/linux/
```
