# Find Everything 0.3.60 · Linux window app

Linux now has a window app with the layout, menus, actions, settings and Storage Inspector of the macOS app, built on the same `fe` core.

**macOS users:** this release contains no new app. Stay on [v0.3.58](https://github.com/Supersynergy/find-everything/releases/tag/v0.3.58).

| System | Window app (install both files) | Command line only |
|---|---|---|
| Debian 12+, Ubuntu 22.04+ | `find-everything_0.3.60-1_<arch>.deb` and `find-everything-app_0.3.60-1_<arch>.deb` | `find-everything_0.3.60-1_<arch>.deb` |
| Fedora | `find-everything-0.3.60-1.<arch>.rpm` and `find-everything-app-0.3.60-1.<arch>.rpm` | `find-everything-0.3.60-1.<arch>.rpm` |
| Alpine | – | `find-everything_0.3.60-r1_<arch>.apk` |
| Arch (x86_64) | – | `find-everything-0.3.60-1-x86_64.pkg.tar.zst` |
| Other | – | `find-everything-0.3.60-linux-<arch>[-musl].tar.gz` |

Install and usage: [docs/LINUX.md](https://github.com/Supersynergy/find-everything/blob/v0.3.60/docs/LINUX.md).

## New

- Window app (`find-everything-app`, `.deb` and `.rpm`, x86_64 and ARM64).
- Live updates (`fe watch`, `fe serve --live`) through an inotify helper. The helper ships in the app package.
- OCR through tesseract and poppler. `.docx`/`.odt` text without converters, `.rtf`/`.doc` through `unrtf`/`antiword`.
- Sound search can be set up from the packaged runtime sources (downloads the model on first setup).
- The cleanup radar looks at the XDG cache and Trash locations.

## Limits

- Tested in containers on an Apple Silicon Mac (ARM64 native, x86_64 emulated), not on physical hardware or a real desktop session.
- The window was driven on Debian under Xvfb. On Fedora only install and uninstall of the packages were checked.
- Alt+Space works on X11. On Wayland, add a desktop shortcut that runs `find-everything --toggle`.
- No privacy-settings shortcut and no system share sheet (Share… opens a new e-mail). Results show file-type badges instead of desktop icons.
- Packages are not signed with a repository key. Verify with `SHA256SUMS-linux.txt` and `SHA256SUMS-app.txt`.
