# Find Everything 0.3.51 · Apple Silicon build

Login opens Find Everything through Launch Services instead of launching a second app process. New settings default to live watching off. With live watching off, the app-owned search service exits after 60 seconds without requests. The regular CLI service still defaults to 300 seconds.

Periodic journal runs do not start a search reader. Shutdown gets more time inside the same maximum window; repeated failures still surface as errors.

The app now matches file and folder names rather than their parent paths by default. The **Names / Names + contents** toggle (⌘⇧I) replaces the duplicate toolbar filter. It remembers the selected mode, keeps the query and sort, and returns focus to the search field. Use the remaining filter in the table header for paths and file types.

With contents enabled, a settled query combines name matches with a bounded set of hits from already indexed document text, using Spotlight when a local content cache is unavailable. It does not start a scan or prepare a content cache. The existing explicit `content:` query still searches only the prepared document cache.

Small, settled filename searches now verify recent matches and read current size and modification dates before sorting and paging. A just-created `video.mp4` can appear alongside older matches without rebuilding the index. Discovery is time- and scope-bounded; configured exclusions still apply. Search previews do not trigger discovery, and the standalone CLI's snapshot path stays unchanged.

Typed relevance gives matching macOS applications priority over similarly named files. Explicit date, size, path, name and file-type ordering still applies.

Scheduled indexing windows tolerate a slower worker start on a loaded Mac without increasing the overall window length.

The watcher retries localized directory gaps and CloudStorage timeouts while ordinary filesystem changes continue to enter the journal. Inspect recovery with `fe retries --index NAME`. A volume-wide loss of event history still requires explicit reconciliation.

Small media refresh batches check only affected paths and their parent directories. Journal merges group nearby paths in each transaction. Selective filename searches use pending changes while the prepared lookup catches up.

This Apple Silicon build requires macOS 15 or later. It is locally signed and not notarized.
