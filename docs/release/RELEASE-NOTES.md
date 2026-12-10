# Find Everything 0.3.57 · Apple Silicon Release

Made by [SuperSynergy](https://github.com/Supersynergy) · [Repository](https://github.com/Supersynergy/find-everything)

## Highlights in 0.3.57

- Fast, low-wear Smart Catch-Up (`fe catch-up auto`) now scans active user and project folders on root `/` scopes in ~1–3 seconds instead of traversing 18M system paths, and performs zero SQLite/disk writes whenever nothing changed.
- Smart Catch-Up runs non-blocking in the background so the results table stays 100% interactive while syncing, paired with configurable periodic background catch-up (`Off`, `15 min`, `30 min`, `60 min`, default `15 min`) in `Settings → Indexes`.
- Complete modern format coverage across all categories: Archives (`zst`, `zstd`, `lz4`, `lzma`, `br`, `cab`, `iso`, `img`, `deb`, `rpm`, `jar`, `apk`, `ipa`, `tbz2`, `txz`), Audio (`wave`, `m4p`, `m4r`, `aifc`, `eac3`, `dts`, `spx`, `tak`, `tta`, `mpc`, `thd`), Video (`f4v`, `3g2`, `prores`, `r3d`, `braw`, `hevc`, `h264`, `h265`, `av1`, `y4m`), Images (`jfif`, `icns`, `psb`, `ai`, `eps`, `cr3`, `exr`, `hdr`, `qoi`), Documents (`markdown`, `mdx`, `mobi`, `azw3`, `djvu`, `org`, `rst`, `adoc`), Code, and Apps.
- Includes all 0.3.56 upgrades: covering `file_ext` index (sub-50 ms exact counts across 18M+ files, no `1000+` timeout), `Apps` / `Archives` / `Largest` quick-filter chips, reversible de-indexing, structured Scope Popover, and complete native macOS menu bar.

## Compatibility & Signing

This Apple Silicon release requires **macOS 15 or later**. It is locally signed and **not notarized** by Apple. Verify `SHA256SUMS.txt` before opening, or build from source with your own signing identity.
