# Find Everything 0.3.59 · Linux

First Linux packages of the `fe` command line tool, local HTTP API and MCP server.

**macOS users:** this release contains no new app. Stay on [v0.3.58](https://github.com/Supersynergy/find-everything/releases/tag/v0.3.58).

| System | File |
|---|---|
| Debian, Ubuntu | `find-everything_0.3.59-1_amd64.deb` / `_arm64.deb` |
| Fedora | `find-everything-0.3.59-1.x86_64.rpm` / `.aarch64.rpm` |
| Alpine | `find-everything_0.3.59-r1_x86_64.apk` / `_aarch64.apk` |
| Arch (x86_64) | `find-everything-0.3.59-1-x86_64.pkg.tar.zst` |
| Other | `find-everything-0.3.59-linux-<arch>[-musl].tar.gz` |

Install and usage: [docs/LINUX.md](https://github.com/Supersynergy/find-everything/blob/v0.3.59/docs/LINUX.md).

## Fixed

- Debian/Ubuntu: `fd` is found as `fdfind`, so ignore files are respected.
- The `all` scope no longer drops every folder named `dev`, `run`, `sys` or `boot`.
- The compiled CLI no longer loads `.env` or `bunfig.toml` from the folder you run it in.

## Limits

- No window app and no live updates on Linux; refresh with `fe index`.
- No `.doc`/`.rtf` text, sound search or meaning search.
- Packages are not signed with a repository key. Verify with `SHA256SUMS-linux.txt`.
- Tested in containers on an Apple Silicon Mac (ARM64 native, x86_64 emulated), not on physical x86_64 hardware or a desktop session.
