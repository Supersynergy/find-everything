# Find Everything 0.3.56 · Apple Silicon Release

Made by [SuperSynergy](https://github.com/Supersynergy) · [Repository](https://github.com/Supersynergy/find-everything)

## Highlights in 0.3.56

- Covering `file_ext` SQLite expression index accelerates `type:audio`, `type:video`, `ext:pdf`, `type:image`, `type:doc`, `type:app`, and `type:zip` from 33–42s full-table scans down to 15–195 ms across 18.14M indexed files, eliminating `1000+ results` preview timeouts so every single match is counted and scrollable.
- Expanded `TYPE_MACROS` coverage across audio (`m4b`, `mid`, `midi`, `alac`, `amr`, `weba`, `oga`, `mp2`, `ac3`, `mka`, `wv`, `ape`, `dsf`, `dff`), video (`ogv`, `3gp`, `mts`, `m2ts`, `mpeg`, `mpg`, `vob`, `mxf`), documents (`xls`, `xlsx`, `ppt`, `pptx`, `csv`, `numbers`, `key`, `ods`, `odp`), and images (`heif`, `avif`, `jxl`, `psd`, `raw`, `cr2`, `nef`, `arw`, `dng`).
- Quick-Filter Bar now includes `Apps` (`type:app`), `Archives` (`type:zip`), and `Largest` (`sort:big`) alongside `Newest`, `Today`, `7 Days`, `PDF`, `Docs`, `Images`, `Audio`, `Video`, `Code`, and `>10 MB`.
- Includes all 0.3.55 upgrades: smart incremental catch-up (`fe catch-up auto` / `fe extend`), reversible de-indexing (`fe deindex` + UI), structured Scope Popover with inline `×` removal and bottom `+ Add Folder or Project…`, complete 7-menu macOS menu bar, WAL `query_only` recovery, and Storage Inspector.

## Compatibility & Signing

This Apple Silicon release requires **macOS 15 or later**. It is locally signed and **not notarized** by Apple. Verify `SHA256SUMS.txt` before opening, or build from source with your own signing identity.
