# Find Everything 0.3.55 · Apple Silicon Release

Made by [SuperSynergy](https://github.com/Supersynergy) · [Repository](https://github.com/Supersynergy/find-everything)

## Highlights in 0.3.55

- Smart incremental indexing (`fe catch-up auto` and `fe extend`) bridges multi-day index gaps in seconds or refreshes individual folders directly inside the SQLite lookup without rebuilding an 18M+ index. Root catch-up skips high-churn cache directories and handles broken symlink loops (`ELOOP`) gracefully.
- Reversible de-indexing (`fe deindex` + UI) removes noisy folders from search results and excludes them from future scans via right-click (`De-index This Folder`), the Scope Popover (`×`), `⌘K`, or `Settings → Indexes`, with 1-click `Restore`. Original files on disk are never modified or deleted.
- The structured Scope Popover (`All (/) ⌄`) shows live file counts, 1-click smart refresh (`↻`), inline `×` removal for custom folders, and bottom `+ Add Folder or Project…` / `+ Extend current…` actions.
- A toggleable Quick-Filter Bar (`Newest`, `Today`, `7 Days`, `PDF`, `Docs`, `Images`, `Audio`, `Video`, `Code`, `>10 MB`) with `Reset` sits directly below search, alongside a complete 7-menu native macOS menu bar (`Find Everything`, `File`, `Edit`, `View`, `Index`, `Window`, `Help`), grouped toolbar controls, drag-resizable `Name` / `Path` columns, `⌥`-click folder drill-down, and clickable path breadcrumbs.
- Performance and reliability improvements fix first-mouse clicking from inactive windows, accelerate broad prefix and multi-word filename queries inside SQLite FTS5, eliminate per-query rollback-journal `fsync` writes in the count cache, move row `stat()` off the main thread with extension-cached `UTType` icons, and resolve `SQLITE_CANTOPEN` (`unable to open database file`) when reading WAL-mode `live.sqlite` without an active `-shm`.
- Includes all 0.3.54 capabilities: on-demand Storage Inspector (tree, treemap, largest items, duplicates), SSH-aware `fe remote`, bounded `.gg` workspace indexing, and continuous virtual scrolling across tens of millions of results.

## Compatibility & Signing

This Apple Silicon release requires **macOS 15 or later**. It is locally signed and **not notarized** by Apple. Verify `SHA256SUMS.txt` before opening, or build from source with your own signing identity.
