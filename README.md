<p align="center">
  <img src="./docs/release/images/hero.png" alt="Find Everything native macOS UI showing instant PDF search across 18.1M indexed files, quick-filter chips, and the structured Scope Popover with one-click refresh and folder removal." width="960">
</p>

<h1 align="center">Find Everything</h1>

<p align="center">
  <strong>Find any file across 18M+ local paths in milliseconds. No Spotlight required.</strong>
</p>

<p align="center">
  <a href="https://github.com/Supersynergy">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Supersynergy/Supersynergy/main/assets/supersynergy-logo-dark.png">
      <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/Supersynergy/Supersynergy/main/assets/supersynergy-logo.png">
      <img src="https://raw.githubusercontent.com/Supersynergy/Supersynergy/main/assets/supersynergy-logo.png" alt="Made by SuperSynergy" height="44">
    </picture>
  </a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/macOS_15%2B-Apple_Silicon-000000?style=flat-square&logo=apple" alt="macOS 15+ Apple Silicon">
  <img src="https://img.shields.io/badge/Speed-Sub--50ms_SQLite_FTS5-059669?style=flat-square" alt="Sub-50ms Search">
  <img src="https://img.shields.io/badge/Scale-18M%2B_Files_Tested-2563EB?style=flat-square" alt="18M+ Files">
  <img src="https://img.shields.io/badge/Interfaces-App_%7C_CLI_%7C_MCP_%7C_Raycast-6D28D9?style=flat-square" alt="App CLI MCP Raycast">
  <img src="https://img.shields.io/badge/License-MIT-374151?style=flat-square" alt="MIT License">
</p>

<p align="center">
  <a href="#why-find-everything">Features</a> ·
  <a href="#query-cheat-sheet">Query Cheat Sheet</a> ·
  <a href="#smart-indexing--de-indexing">Smart Catch-Up & De-Index</a> ·
  <a href="#quick-start--build">Quick Start</a> ·
  <a href="#local-data--privacy">Privacy</a> ·
  <a href="https://github.com/Supersynergy/find-everything/releases">Releases</a> ·
  <a href="https://github.com/Supersynergy">SuperSynergy Profile</a>
</p>

---

<a id="why-find-everything"></a>

## Why Find Everything?

macOS Spotlight slows down, skips developer folders, or gets turned off on big drives. **Find Everything** gives you a native SwiftUI/AppKit desktop app, JSON CLI, and MCP server backed by a fast local SQLite FTS5 index designed for **tens of millions of files** with minimal SSD wear.

| Capability | What You Get |
| --- | --- |
| **Instant 18M+ File Search** | Sub-50 ms SQLite trigram lookups, multi-word FTS5 intersection, zero-fsync count caching, and off-main-thread `stat()` with cached `UTType` icons. |
| **Smart Incremental Updates** | Update an 18M-file index in seconds with `fe catch-up auto` or refresh a single folder via `fe extend <folder>`. No full rebuilds required. |
| **Reversible De-Indexing** | Right-click any result (`De-index This Folder`), click `×` in the Scope Popover, or run `fe deindex <path>`. Original files on disk are never touched. |
| **Structured Scope Popover** | Switch between `All (/)`, `Home`, `Downloads`, `Documents`, `Applications`, and your own project folders with live counts, 1-click refresh (`↻`), inline `×` removal, and `+ Add Folder or Project…`. |
| **Quick-Filter Bar & Resizable Columns** | 1-click chips (`Newest`, `Today`, `7 Days`, `PDF`, `Docs`, `Images`, `Audio`, `Video`, `Code`, `>10 MB`), drag-resizable `Name` / `Path` columns, `⌥`-click folder drill-down, and clickable path breadcrumbs. |
| **Full Native macOS Menu Bar** | Complete 7-menu bar (`Find Everything`, `File`, `Edit`, `View`, `Index`, `Window`, `Help`), Quick Look (`Space`), `⌘K` command palette, window or floating popup mode (`⌘⇧W`). |
| **Built-In Storage Inspector** | On-demand folder tree, treemap, largest items, extension breakdown, duplicate grouping, and SSH-aware `fe remote` commands ([Storage docs](docs/STORAGE.md)). |
| **Document Text, OCR & Media** | Opt-in local PDF/Office/OCR text search (`content:"quarterly revenue"`), audio/media metadata (`audio: duration:<1s`), and optional Instantfind meaning search ([Instantfind docs](docs/INSTANTFIND.md)). |

<p align="center">
  <img src="./docs/release/images/feature-map.svg" alt="Query examples across filename filters, cached file properties, rule-based phrases, document text, media metadata, and integrations." width="880">
</p>

---

<a id="query-cheat-sheet"></a>

## Query Cheat Sheet

Combine any tokens in one line. No cloud account or AI model required.

| Goal | Example Query |
| --- | --- |
| Filename only, PDF, excluding drafts | `name:invoice ext:pdf !draft` |
| Newest modified files first | `sort:new` |
| Files changed today or in last 7 days | `dm:today` · `dm:7d` |
| Large files over 10 MB | `size:>10m` · `size:1m..10m` |
| Restrict to a folder | `in:downloads ext:pdf;md` |
| Filter by file category | `type:doc` · `type:image` · `type:audio` · `type:video` · `type:code` |
| Rule-based German/English phrase | `(PDFs größer als 10 MB)` · `(Dateien aus den letzten 7 Tagen)` |
| Search inside indexed document text | `content:"quarterly revenue" ext:pdf` |
| Short audio clips by metadata | `audio: duration:<1s` |
| Favorites only | `favorites:true` |

---

<a id="smart-indexing--de-indexing"></a>

## Smart Indexing & Reversible De-Indexing

Keep huge indexes fresh without ever re-scanning your entire drive:

```sh
# 1. Smart catch-up: automatically bridges the gap since your newest indexed file
fe catch-up auto --index all --json

# 2. Smart extend: scan & update only specific folder(s) directly in SQLite (milliseconds)
fe extend "$HOME/Downloads" "$HOME/Projects/app" --index all --json

# 3. Reversible de-indexing: removes from index & future scans (original files stay untouched)
fe deindex "$HOME/noisy-cache" --index all --json
fe deindex list --index all --json
fe deindex restore "$HOME/noisy-cache" --index all --json

# 4. Free cache disk space for an entire scope (never deletes user files)
fe deindex scope --index work --json
```

In the native app, all four workflows are built directly into:
- **Right-click menu:** `De-index This Folder` · `Search in This Folder`
- **Scope Popover (`All (/) ⌄`):** `↻` Smart Refresh · `×` Remove custom folder · `+ Add Folder or Project…` · `+ Extend current…`
- **Settings → Indexes (`⌘,`):** `Smart catch-up` · `Extend with folder…` · `De-index folder…` · `Excluded folders` with 1-click `Restore`

---

<a id="quick-start--build"></a>

## Quick Start & Build from Source

**Prerequisites:** macOS 15+ (Apple Silicon), Xcode Command Line Tools (`swift`), [Bun](https://bun.sh), and optional helpers (`brew install fd ripgrep fzf`).

```sh
git clone https://github.com/Supersynergy/find-everything.git
cd find-everything
bun install --frozen-lockfile
bun run check
bash scripts/check-keyboard.sh

# Build, sign with your local identity, and install app + CLI (with automatic rollback backup):
bash install.sh --local
```

### Everyday CLI & MCP

```sh
fe index --path "$HOME/Documents" --name work
fe search 'name:invoice ext:pdf !draft' --index work --json
fe space "$HOME/Downloads" --json
fe mcp   # Local Model Context Protocol server for AI coding agents
```

<details>
<summary><strong>Keyboard shortcuts, signing notes & deeper docs</strong></summary>

- **Shortcuts:** `⌘F` Search · `Space` Quick Look · `↵` Open · `⌘↵` Open folder · `⌘O` Reveal in Finder · `⌘D` Preview pane · `⌘K` Command palette · `⌘1–⌘5` Switch scope · `⌥`-click row to filter by folder · `⌘,` Settings.
- **Signing:** Release builds are locally signed (not Apple-notarized). Build from source with your own signing identity via `FE_SIGN_IDENTITY=... bash scripts/sign-app.sh 'app/Find Everything.app'`.
- **Deep dives:** [Full feature guide](docs/FEATURES.md) · [Storage & SSH remote](docs/STORAGE.md) · [Instantfind meaning search](docs/INSTANTFIND.md) · [Benchmarks](docs/BENCHMARKS-2026-11-12.md) · [Release notes](docs/release/RELEASE-NOTES.md).

</details>

---

<a id="local-data--privacy"></a>

## Local Data & Privacy

No cloud accounts, no telemetry, no hidden background full scans. Everything stays on your Mac:

| Location | Purpose |
| --- | --- |
| `~/.cache/findeverything` | Derived SQLite indexes, count caches, optional local document text, socket metadata |
| `~/.config/find-everything` | Saved scope profiles, per-scope `exclusions.json`, signing-identity pin |
| `~/Library/Application Support/FindEverything` | Favorites, warm startup view, and automatic pre-update app rollback backups |
| `com.supersynergy.findeverything` defaults | Appearance, column width, quick-filter, and scope preferences |

> De-indexing a folder or removing a scope only deletes Find Everything's index entries/cache files. Your original files on disk are never modified or deleted.

---

<p align="center">
  <strong>Made by <a href="https://github.com/Supersynergy">SuperSynergy</a></strong> ·
  <a href="https://github.com/Supersynergy">GitHub Profile</a> ·
  <a href="https://github.com/Supersynergy/find-everything/issues">Report an Issue</a> ·
  <a href="LICENSE">MIT License</a> ·
  <a href="THIRD-PARTY-NOTICES.md">Third-Party Notices</a>
</p>
