# Find Everything 0.3.49 · Apple Silicon build

Small, settled filename searches now verify recent matches and read current size and modification dates before sorting and paging. A just-created `video.mp4` can appear alongside older matches without rebuilding the index. Discovery is time- and scope-bounded; configured exclusions still apply. Search previews do not trigger discovery, and the standalone CLI's snapshot path stays unchanged.

Typed relevance gives matching macOS applications priority over similarly named files. Explicit date, size, path, name and file-type ordering still applies.

Scheduled indexing windows tolerate a slower worker start on a loaded Mac without increasing the overall window length.

The watcher retries localized directory gaps and CloudStorage timeouts while ordinary filesystem changes continue to enter the journal. Inspect recovery with `fe retries --index NAME`. A volume-wide loss of event history still requires explicit reconciliation.

Small media refresh batches check only affected paths and their parent directories. Journal merges group nearby paths in each transaction. Selective filename searches use pending changes while the prepared lookup catches up.

This Apple Silicon build requires macOS 15 or later. It is locally signed and not notarized.
