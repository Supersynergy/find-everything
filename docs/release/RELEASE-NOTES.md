# Find Everything 0.3.58 · Apple Silicon Release

Made by **SuperSynergy** · [github.com/Supersynergy/find-everything](https://github.com/Supersynergy/find-everything)

## Highlights in 0.3.58

- **Index-Backed Storage Inspector v2 (`⌥⌘S`):** Instant SQLite-powered disk analysis across 18M+ indexed files in ~1–2 seconds with zero full-disk traversal or SSD wear.
  - **KPI Dashboard:** At-a-glance cards for Analyzed Size, Reclaimable Bloat, Verified Duplicates, and APFS Volume Capacity.
  - **TreeSize Pro-Style Folders & Interactive Treemap:** Proportional color bars, `%` share, stale indicators, and instant click-to-drill-down + breadcrumb navigation.
  - **Safe Cleanup & Bloat Radar:** Detects Homebrew, Bun, npm, pnpm, uv, pip, Cargo caches, Xcode `DerivedData`, Playwright browsers, `node_modules`, Rust `target/`, `.venv`, `.dmg`/`.pkg` installers, and large logs — with safety badges (`Safe Cache`, `Rebuildable`, `Review`), official safe clean commands, and reversible macOS **Move to Trash** (never `rm -rf`).
  - **Fast 2-Stage Verified Duplicates (Large & Small):** Finds duplicate files down to `10 KiB` via instant SQLite size grouping + 8 KB head/tail pre-hash + SHA-256 / 3-point sampling, with `KEEP` badges and one-click **Trash Extra Copies (Keep 1)**.
  - **Stale Files (`>30d` / `>90d` / `>180d` / `>365d`) & Categories:** Visual breakdown by category (`AI Models`, `Video`, `Audio`, `Archives`, `Images`, `Docs`, `Code`, `Apps`) with one-click jump into the main search window, plus optional read-only **PUM Package Health** check.
- **Wildcards & Smart Filters:**
  - Full `*` and `?` wildcard support (e.g. `README*.md`, `report*2026*.pdf`, `img_???.png`, `name:test*`) accelerated via SQLite FTS5 + `GLOB`.
  - New `type:model` (GGUF, SafeTensors, ONNX, MLX, CoreML, PyTorch) and `dm:>90d` (older-than-N-days stale filter).
  - Cleaner Quick-Filter Bar: `PDF` consolidated into `Docs` to make room for `Models`, `>100 MB`, `Largest`, and `Stale >90d`, plus **Smart Filter Presets** in the macOS `View` menu.
- **Instant Multi-Select & Refresh Stability:**
  - Direct `< 2 ms` `⇧`-click range selection and `⌘`-click toggle (bypassing `NSTableView` drag delay) with diff-only row reloads and synchronous right-click context menu updates.
  - Fixed false `"Results changed; select a file again"` banner when scrolled past page 0 on `dm:today` minute rollovers.

## Compatibility & Signing Note

- Built for **macOS 15+ on Apple Silicon (`arm64`)**.
- Locally code-signed (`FindEverything.app.zip`) and **not notarized** by Apple. Verify integrity with `shasum -a 256 -c SHA256SUMS.txt`.
