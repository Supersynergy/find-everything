# Search preview benchmark — 2026-12-15

Bun 1.4.5 on a Mac16,5 (Darwin arm64). Each lookup state used a fresh Unix-socket service. This makes the reader cold, not the OS file cache. Entries are synthetic paths and metadata; the benchmark did not open a personal index. The 900,000 paths occupy 103,059,882 bytes per flat snapshot. The completed lookup occupies 265,367,552 bytes; the 40,000-row stage occupies 17,723,392 bytes. The benchmark lowers the large-scope threshold to 16 MiB to exercise the same fallback branches on this fixture (production default: 256 MiB).

| Lookup state | Distinct previews | First request, baseline → final | Median, baseline → final | p95, baseline → final | Max, baseline → final |
|---|---:|---:|---:|---:|---:|
| Current | 40 | 2,676 → 140 ms | 314 → 38 ms | 614 → 147 ms | 2,676 → 1,227 ms |
| Previous + stage | 40 | 217 → 78 ms | 28 → 14 ms | 56 → 32 ms | 329 → 177 ms |
| Stage only | 5 | 168 → 137 ms | 3,462 → 5 ms | Not estimated | 3,754 → 137 ms |
| No usable lookup | 3 | 6,075 → 38 ms | 6,075 → 5 ms | Not estimated | 7,430 → 38 ms |

The last row measures delivery of the Prepare status, not a page of results. With only a stage, filename hits can appear as partial results; property filters that the stage cannot answer return the status. Inputs include single-character queries, filename/folder/type/date, size-qualified PDFs, broad type sorts and real zero-hit searches. A one-off concurrent `BEGIN EXCLUSIVE` on the fixture raised the baseline above the 10 s client deadline; the bounded candidate returned a retryable status after 572 ms. That probe is not part of the percentiles.

The broad type-sort exemplar used a temporary SQLite B-tree for `ORDER BY`. The bounded rowid range uses the primary key and sorts only the selected window. It can return fewer rows or a different first page than the globally ordered result. The preview does not carry a match count or pagination token. The completed search still orders and counts globally.

Exact follow-up signatures matched for all 16 requests across the four states. A separate broad check matched paths, file properties, coverage, completeness and offsets for six first pages and a second page at offset 1,000. For the current lookup the median exact follow-up was 446 → 291 ms (five inputs). This is not an exact-search speed claim: exact timings depend on CPU and cache state, including the disposable count cache. The no-lookup exact control timed out in the initial final run under shared host load. It still streamed in the isolated repeat (8,753 ms versus 3,149 ms on the baseline) and its result signature matched.

In the current-lookup trace, service and worker CPU fell from 8.54 to 3.87 s combined, and final RSS went from 131 to 138 MiB. In the no-lookup trace, CPU went from 11.51 to 3.07 s and final RSS from 159 to 130 MiB. These are end-of-trace samples, not memory peaks. Flat and lookup file sizes/mtimes were unchanged; exact queries can still write the separate bounded count cache. WAL shared-memory activity, physical writes and idle energy were not measured.

- Baseline CLI SHA-256: `0247b70bfd517aac4c6fc3dd99201e891da1064fbafd37fb4b5ca4bd20470c5c`
- Final CLI SHA-256: `7c6989e3295d533a8eaf0a3e31e5615afff7a3abad63b7cd11556463846ad892`
- Fixture SHA-256: `7f95a556002a0e7d2cd05e88f17a237519b16e5b5751bf6330c6336c6a8d8490`

To reproduce, supply compiled baseline and candidate CLIs and a new, disposable fixture directory to `bun scripts/bench-first.ts fixture BASELINE FIXTURE`. Run the same script in `baseline` and `candidate` mode against that fixture. Preserve the baseline count cache separately before the candidate run for comparable exact-count timings. `bun scripts/bench-broad.ts BASELINE CANDIDATE REPORT FIXTURE` checks exact results and pagination. The raw JSON files include per-request wall and engine times, plan excerpts, file stamps and process CPU/RSS. Results do not establish a latency bound on other hardware, a live personal index or a cold OS cache.
