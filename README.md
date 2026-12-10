<p align="center">
  <img src="./docs/release/images/hero.png" alt="Find Everything 0.3.58 native macOS UI showing instant PDF search across 18.1M indexed files, quick-filter chips, and the structured Scope Popover with one-click refresh and folder removal." width="960">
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
  <a href="https://github.com/Supersynergy/find-everything/releases/tag/v0.3.58"><img src="https://img.shields.io/badge/Release-v0.3.58_Apple_Silicon-2563EB?style=flat-square&logo=apple" alt="Release v0.3.58"></a>
  <img src="https://img.shields.io/badge/Speed-Sub--50ms_SQLite_FTS5-059669?style=flat-square" alt="Sub-50ms Search">
  <img src="https://img.shields.io/badge/Scale-18M%2B_Files_Tested-111827?style=flat-square" alt="18M+ Files">
  <img src="https://img.shields.io/badge/Interfaces-App_%7C_CLI_%7C_MCP_%7C_Raycast-6D28D9?style=flat-square" alt="App CLI MCP Raycast">
  <img src="https://img.shields.io/badge/License-MIT-374151?style=flat-square" alt="MIT License">
</p>

<p align="center">
  <a href="https://github.com/Supersynergy/find-everything/releases/tag/v0.3.58"><strong>Download v0.3.58</strong></a> ·
  <a href="#linux">Linux</a> ·
  <a href="#why-find-everything">Features</a> ·
  <a href="#how-it-compares">Comparison</a> ·
  <a href="#query-cheat-sheet">Query Cheat Sheet</a> ·
  <a href="#smart-indexing--de-indexing">Catch-Up & De-Index</a> ·
  <a href="#quick-start--build">Quick Start</a> ·
  <a href="#local-data--privacy">Privacy</a>
</p>

---

<a id="whats-new"></a>

## What's New in 0.3.58

- **Smart Catch-Up & Folder Extend:** Bridge multi-day gaps in seconds (`fe catch-up auto`) or refresh a single folder (`fe extend <dir>`) directly inside SQLite without rebuilding an 18M-file index.
- **Reversible De-Indexing:** Remove noisy folders from search and future scans via right-click (`De-index This Folder`), `×` in the Scope Popover, or `fe deindex`. Restore in 1 click; original files on disk are never touched.
- **Scope Popover & Quick-Filter Bar:** Per-scope counts, 1-click refresh (`↻`), inline `×` removal, bottom `+ Add Folder or Project…`, plus 1-click filter chips (`Newest`, `Today`, `7 Days`, `Apps`, `PDF`, `Docs`, `Images`, `Audio`, `Video`, `Code`, `Archives`, `>10 MB`, `Largest`).
- **Complete Native macOS Menu Bar & Zero-Wear Speed:** Full 7-menu bar, drag-resizable `Name` / `Path` columns, first-mouse click fixes, zero-fsync count caching, and WAL `query_only` recovery.

---

<a id="why-find-everything"></a>

## Features at a Glance

| Capability | What You Get |
| --- | --- |
| **Instant 18M+ File Search** | Sub-50 ms SQLite FTS5 trigram lookups, multi-word intersection, zero-fsync count cache, and off-main-thread `stat()` with cached `UTType` icons. |
| **Smart Incremental Updates** | `fe catch-up auto` and `fe extend <folder>` merge recent changes directly into SQLite in milliseconds to seconds instead of full rescans. |
| **Reversible De-Indexing** | Right-click `De-index This Folder`, Scope Popover `×`, or `fe deindex` with per-scope `exclusions.json` and 1-click `Restore`. |
| **Power-User macOS UI** | Full 7-menu bar, Quick Look (`Space`), `⌘K` palette, `⌥`-click folder drill-down, clickable breadcrumbs, window or popup mode (`⌘⇧W`). |
| **Built-In Storage Inspector** | On-demand folder tree, treemap, largest items, extension breakdown, duplicate grouping, and SSH-aware `fe remote` ([Storage docs](docs/STORAGE.md)). |
| **Document Text, OCR & Media** | Opt-in local PDF/Office/OCR text search (`content:"quarterly revenue"`), media metadata (`audio: duration:<1s`), and optional Instantfind meaning search ([Instantfind](docs/INSTANTFIND.md)). |
| **CLI, JSON API & MCP Server** | Same query language for terminal scripts, Raycast, and AI coding agents via `fe mcp` over local stdio or Unix sockets. |
| **Low SSD Wear & Explicit Control** | On first app launch, `All (/)` is scheduled once; later full rebuilds remain explicit. Warm 30-minute search service with ~0% idle CPU. |

<a id="how-it-compares"></a>

## How It Compares

| Feature | Find Everything 0.3.58 | macOS Spotlight | `fd` / `ripgrep` CLI |
| --- | --- | --- | --- |
| **18M+ local files speed** | Sub-50 ms (SQLite FTS5) | Often slow or incomplete | Seconds per full walk |
| **Works with Spotlight off** | Yes (zero Spotlight dependency) | No | Yes |
| **Smart incremental catch-up** | Yes (`fe catch-up auto` / `fe extend`) | Opaque background daemon | Full walk every time |
| **Reversible folder de-indexing** | Yes (UI `×` / right-click / CLI) | System Settings list only | Manual `--exclude` flags |
| **Native UI + Quick Look + Storage** | Yes (SwiftUI/AppKit + Treemap) | Basic UI, no Storage Inspector | Terminal only |
| **Scriptable JSON CLI & MCP** | Yes (`fe search --json`, `fe mcp`) | Limited `mdfind` | CLI only, no MCP |

<p align="center">
  <img src="./docs/release/images/feature-map.svg" alt="Query examples across filename filters, cached file properties, rule-based phrases, document text, media metadata, and integrations." width="880">
</p>

---

<a id="query-cheat-sheet"></a>

## Query Cheat Sheet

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

---

<a id="linux"></a>

## Linux (CLI, local API, MCP)

[Release v0.3.59](https://github.com/Supersynergy/find-everything/releases/tag/v0.3.59) ships `.deb`, `.rpm`, `.apk`, Arch and `.tar.gz` packages of the `fe` command line tool for x86_64 and ARM64. The window app and live updates are macOS only. Install, usage and limits: [docs/LINUX.md](docs/LINUX.md).

---

<a id="quick-start--build"></a>

## Quick Start & Build from Source

**Release download:** Get `FindEverything.app.zip` and `SHA256SUMS.txt` from [Release v0.3.58](https://github.com/Supersynergy/find-everything/releases/tag/v0.3.58) (macOS 15+ Apple Silicon, locally signed, not notarized). Verify checksums with `shasum -a 256 -c SHA256SUMS.txt`.

**Or build & install from source** (requires macOS 15+, Xcode Command Line Tools, [Bun](https://bun.sh), and optional `brew install fd ripgrep fzf`):

```sh
git clone https://github.com/Supersynergy/find-everything.git
cd find-everything
bun install --frozen-lockfile
bun run check
bash scripts/check-keyboard.sh

# Build, sign with your local identity, and install app + CLI (with automatic rollback backup):
bash install.sh --local
```

```sh
# Everyday CLI & MCP usage:
fe index --path "$HOME/Documents" --name work
fe search 'name:invoice ext:pdf !draft' --index work --json
fe space "$HOME/Downloads" --json
fe mcp
```

<details>
<summary><strong>Keyboard shortcuts & deeper documentation</strong></summary>

- **Shortcuts:** `⌘F` Search · `Space` Quick Look · `↵` Open · `⌘↵` Open folder · `⌘O` Reveal in Finder · `⌘D` Preview pane · `⌘K` Command palette · `⌘1–⌘5` Switch scope · `⌥`-click row to filter by folder · `⌘,` Settings.
- **Docs:** [Full feature guide](docs/FEATURES.md) · [Storage & SSH remote](docs/STORAGE.md) · [Instantfind meaning search](docs/INSTANTFIND.md) · [Benchmarks](docs/BENCHMARKS-2026-11-12.md) · [Release notes](docs/release/RELEASE-NOTES.md).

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
  <a href="https://github.com/Supersynergy/find-everything/releases/tag/v0.3.58">v0.3.58 Release</a> ·
  <a href="https://github.com/Supersynergy/find-everything/issues">Report an Issue</a> ·
  <a href="LICENSE">MIT License</a> ·
  <a href="THIRD-PARTY-NOTICES.md">Third-Party Notices</a>
</p>
