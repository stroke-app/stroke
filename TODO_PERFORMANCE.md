# Stroke performance checklist

Initial audit of `e8afa0fa`, continued on `overnight-fixes` from `41d53004`. Start with selection, then trace a fast scroll into unloaded rows. Those tests separate a main-thread stall from time spent waiting for a database. Treat 100× as a stretch goal for individual operations. Report end-to-end latency separately.

## Evidence and limits

| Isolated operation | Input | Median time | What it tells us |
| --- | --- | ---: | --- |
| Select All | 10,000 rows | 0.51 ms | Small pages are cheap |
| Select All | 100,000 rows | 4.91 ms | Already over half a 120 Hz frame |
| Select All | 1,000,000 rows | 58.45 ms | Blocking work before rendering or copying |
| Tree sticky positions | 20,000 rows | 0.060 ms | Low absolute cost here |
| Tree sticky positions | 100,000 rows | 0.299 ms | Cost grows with branch size |

Node 25.0.0, local Linux host. Timed the original `allRowIndexSet` from `52abef10` with a length-only input, nine runs with GC before each. The million-row case increased JS heap usage by about 37.5 MiB during the call, including temporary allocations. For [stickyTops](src/lib/sidebar-tree.js#L327), used rows with depth min(index, 4), four pinned ancestors, 28 px rows and 200 offsets per batch. Discarded one warmup batch and took the median of nine batch averages.

These are CPU microbenchmarks. The local `npm run perf` report contained no samples. Frame drops, database latency, startup and build times below still need measurements in the target environment.

## Selection and fill measurements

On Node 22.23.2, compared the original DataTable functions from `52abef10` with the new helpers. The timing covers JavaScript selection and edit preparation only. It excludes WebView paint, database writes and IPC.

| Operation | Before | After |
| --- | ---: | ---: |
| Select one million rows | 55.76 ms | under 0.01 ms |
| Stage 1,000 changes | 19.90 ms | 0.22 ms |
| Stage 5,000 changes | 684.79 ms | 0.86 ms |

Medians after one warmup, with garbage collection before each sample. Selection used nine samples and batches of 10,000 for the compact representation. Fill used five samples and batches of ten for the new helper. Each row held its index in one column, the new value was −1 and the initial edit map was empty. Compared the complete maps for equality. The final 5,000-row run was about 799× faster. Smaller fills show a smaller ratio because the previous path copied a growing map per changed cell.

Frontend verification passed with 2,135 unit tests, 20 DOM tests, a production build and zero Svelte errors. The existing _fonts warning remains. The DOM environment lacks a canvas implementation, so desktop paint latency still needs a separate trace.

## Scroll and pointer measurements

Compared with `cbe02036` on Node 22.23.2. The [mounted grid test](src/lib/components/grid-scroll.dom.test.js) drives real scroll events and animation frames with a mocked 800 × 600 canvas, 1,000 rows and two columns. Scrolling from 12 to 24 CSS pixels dropped from 48 to 4 text draws, plus two image copies. This counts operations only. WebKit raster time and frame rate remain unmeasured.

For 1,000 pairs of cell and resize hit tests near the right edge, the median dropped from 2.73 to 0.72 ms at 100 columns and from 211.48 to 0.13 ms at 10,000 columns. Each column was 100 px wide, with the first pinned, a 48 px gutter, scrollLeft set to 1,000 px before the sum of column widths and x cycling through 100–899. Used nine batches after two warmups and checked matching sums of column indices. These timings exclude canvas and event dispatch. The [geometry tests](src/lib/canvas-table.test.js) compare the new lookup to a linear scan and bound the reads for 10,000 columns.

This pass verified 2,141 unit tests, 23 DOM tests, a production build and zero Svelte errors. The existing `_fonts` warning remains. The share dialog test timed out during a concurrent build and passed with the same timeout when run separately.

## Overnight fixes

- [x] Isolate [requests by view](src/lib/window-requests.js). Abandoning a view cancels queued retries and eviction timers. A late completion can no longer clear the new view’s busy flag, affect its latency estimate or issue a follow-up read using its table name.
- [x] Stop the gap reader after an empty or failed response at an unchanged viewport. Recheck when the viewport moves or a read fills rows.
- [x] Enforce retry delays for both scrolling and background loading. Prioritize visible windows within the existing concurrency limit. Keep seekable read-ahead waiting for anchors.
- [x] Remove disabled row-fade tracking, the unused tree scroll timer, the duplicate JSON copy helper, obsolete sidebar storage helpers and the unreferenced test-data handler.
- [x] Verify with [six scheduler tests](src/lib/window-requests.test.js) and a local before/after simulation of StudioShell with deferred database responses. Rejecting an old screenful after switching tabs caused one extra read before and zero after. The new window stayed busy. Both empty and rejected gap reads previously triggered a second immediate request. Each stopped after one in the fixed version.
- [x] Run frontend checks on Node 22.23.2. All 2,120 unit tests and 20 DOM tests passed. Production build passed. Svelte reported zero errors and one existing warning about the nonreactive _fonts cache. Node 25.0.0 failed to load the Shiki suite because localStorage.getItem was unavailable.
- [ ] Profile the production build in isolation. The first run took 20.67 s alongside tests and type checking. Vite reported 17.9 s across 880 Svelte transforms and 11.8 s for a worker transform. These timings overlap. Compare CPU profiles before changing the build configuration.

## P0 · Establish the baseline

- [ ] Run `VITE_STROKE_PERF=1 npm run tauri` for diagnosis. Repeat on a local release build with both `VITE_STROKE_BENCH=1` and `VITE_STROKE_PERF=1` set at build time. Use synthetic data. Record commit, OS, WebView, refresh rate, scale, database, network and warm/cold cache state. See [probe loading](src/main.js#L31).
- [ ] Repeat each interaction five times. Capture 15 seconds each of wheel, trackpad, diagonal pan, scrollbar jump to 90%, reversal and held arrow keys. Use a resident page, a million-row windowed table, wide JSON, pinned columns, expanded rows and split panes. Repeat on local SQLite and remote Postgres with recorded RTT.
- [ ] Extend the [frame probe](src/lib/perf-probe.js) with counts of full draws, reused pixel bands, cells painted, redraw reasons, long tasks and input-to-next-visible-update latency. Record time to first real row separately from first placeholder. Aggregate per run to avoid logging inside paint loops.
- [ ] Save matched IPC runs with `npm run perf -- --save` and compare with `npm run perf -- --check`. Keep p95, failures and request counts alongside the report. The [report](scripts/perf-report.mjs#L23) gates on median regressions, excludes failed calls and cannot diagnose a missed frame. The [frontend trace](src/lib/perf.js#L31) omits calls under 30 ms.
- [ ] Proposed acceptance targets for resident data are under 1% frame gaps above 1.5× the display interval, p95 input response within two frames and zero main-thread tasks over 50 ms during scrolling. Frame budgets are 16.7 ms at 60 Hz and 8.3 ms at 120 Hz. Track worst stalls too. Establish separate remote first-row targets from the baseline.

## P0 · Remove work that scales with every row

- [x] **Select All and deselection.** [Compact ranges](src/lib/row-selection.js) capture the current extent. Shift-select, toggling exceptions, tab snapshots and deletion remapping operate on ranges. Appending rows leaves the selection unchanged. [Tests](src/lib/row-selection.test.js) compare 500 edits against an explicit Set.
- [x] **Bulk fill.** [Stage a batch](src/lib/column-fill.js) with one copy of the pending map, preserve original values and keep the last 50 undo records. Check loaded rows and per-row editing rules before immediate document writes. [Tests](src/lib/column-fill.test.js) cover mixed values and interrupted edits.
- [x] **Windowed exports.** [Read selected ranges](src/lib/table-export-rows.js) with the page offset and original ordering. Reuse resident selections. Stop on a source change during a fetch or an incomplete selected batch. [Tests](src/lib/table-export-rows.test.js) include tab switches, sparse rows, nonzero page offsets and deselection.
- [ ] **Remaining selection work.** Copy, fill and staged deletes now reject unloaded rows. Add clipboard size estimates and cancellation before building large strings. Stream export output to disk to bound peak memory. Verify tab restoration, filters, staged edits, clipboard and confirmed deletes in the desktop WebView. Check sharing for omitted unloaded rows.
- [ ] **Shared tables.** [shareRowIndex](src/lib/components/StudioShell.svelte#L975) walks the logical length of a sparse result whenever the index rebuilds with peers present. Count rebuilds during peer movement. Index resident rows on arrival and drop keys on eviction or edit. Include partial screenfuls. Test peer cursors after jumps and reloads. Work should scale with resident rows.

## P0 · Keep scrolling responsive while data arrives

- [x] Compute scroll movement from the last painted position. Cover reversal, coalesced scroll events, diagonal movement and full repaint when the scratch canvas is unavailable.
- [x] Cache pinned columns with geometry and binary search for the first visible column. Reuse the result across the header, body and grid separators.
- [ ] **Loading rows.** Measure clipped repaint of changed rows while loading. Keep missing spans accurate during jumps, reduced motion, failed fetches and slow links.
- [x] **Offscreen arrivals.** Keep data notifications for record views and editors. Skip canvas invalidation for distant table reads and evictions. Include the preceding row for formatters. The mounted grid test verifies that only a visible notification forces a full frame.
- [ ] Extend visible-range notifications to stored SQL result windows and profile streaming growth.
- [ ] **Deep jumps on a real connection.** Validate [queue priority](src/lib/components/StudioShell.svelte#L7887) and [gap filling](src/lib/components/StudioShell.svelte#L7990) with slow prefetch followed by a distant jump. Record time blocked at the concurrency cap. Verify no starvation or stale rows after tab switches.
- [ ] **Duplicate reads.** [fetchWindow](src/lib/components/StudioShell.svelte#L7783) may fetch a small screenful by OFFSET and then the entire overlapping window. Measure bytes, rows scanned and time to first and last visible row. Compare anchor-based reads or fetching only the remainder when order is stable. Keep the fast initial screenful and fallback for unsupported keys. Test duplicates, nulls and reverse order.

## P1 · Frame pacing and interaction feel

- [ ] **Impact frame.** Show focus, selection, pressed state or a pending indicator on the first available frame. Time click → feedback → real data separately. Keep confirmed save and connection success tied to the backend response.
- [ ] **Coyote time.** [The scroll loop](src/lib/components/DataTable.svelte#L5310) parks hover and keeps sampling for 200 ms after input, then requests a full repaint. Compare shorter idle windows and scroll-end detection with a fallback. Recompute hover from the current pointer after movement. Keep clicks, editing and keyboard focus immediate. Check that the final clean repaint still removes artifacts.
- [x] Pause the loading shimmer while scrolling. The final clean repaint resumes it if placeholders remain. Input and database work continue.
- [ ] Measure shimmer during resizing and compare native frame gaps with animation disabled.
- [ ] **Redraw correctness.** Count synchronous paints on [canvas binding and layout](src/lib/components/DataTable.svelte#L8536) versus queued paints on mount, zoom, tab switches and dock resize. Coalesce proven duplicates. Compare final pixels with a forced full paint at fractional scale, diagonal movement and pinned boundaries. Reject blank or stale frames.
- [ ] **Sidebar.** Cache [subtree ends](src/lib/sidebar-tree.js#L314) per flattened tree if traces justify it. Compare the [objects list](src/lib/components/SidebarObjects.svelte#L190) deferred scroll update with the [tree](src/lib/components/SidebarTree.svelte#L921) synchronous offset. Verify sticky rows, filtering, zoom, trackpad momentum and restored positions.

## P1 · Connections, startup and results

- [ ] Time [startup hydration](src/main.js#L116), first mount, secret readiness, DNS, TCP, TLS, authentication, pool acquisition, [catalog and tab restoration](src/lib/components/StudioShell.svelte#L9047) and first usable table independently. Test fresh launch, ten restored tabs, cold and warm pools, direct and SSH connections. Defer only work proven to block the active view. Preserve background secret loading and first-connection pool startup.
- [x] Share one [connection check](src/lib/connection-health.js) across wake, online, manual and heartbeat triggers. Ignore stale timers and replies after switching connections or replacing the pool. [Fake timer tests](src/lib/connection-health.test.js) cover delayed success, rejection, hidden startup and recovery cadence.
- [ ] Verify rapid hide/show and network recovery against a remote database. Check backend routing during an in-flight reconnect and measure recovery when the driver stalls.
- [ ] Compare sorted and unsorted [result windows](src-tauri/src/db/result_store.rs#L169). Sorted reads call read_at per row while holding read locks. Measure read count, lock wait and writer throughput. Snapshot the required offsets safely, coalesce nearby reads within a byte limit and restore display order. Verify identical results during streaming, sort changes and cancellation.
- [ ] Test [byte-based window sizing](src/lib/row-window.js#L20) with tiny initial rows followed by large values. Record response bytes, decode time, peak memory and eviction after repeated jumps. Adapt to actual payloads if estimates drift. Check memory settles after closing tabs.

## P2 · Compile time and dead code

- [ ] Time Vite startup, Svelte edit-to-refresh, `npm run build`, `cargo check --locked` and `cargo build --locked --timings` in the appropriate project directories. Use a separate empty Cargo target directory for cold runs. Reuse it for no-op and one-file edits. Report dependency compilation, application code generation and linking separately.
- [ ] Compare [full LTO and one codegen unit](src-tauri/Cargo.toml#L136) with thin LTO and more units in a local comparison profile. For development, test reduced debug info separately. Keep optimized crypto, SQLx and serialization dependencies unless connection and grid benchmarks remain healthy. Record build time, binary size, startup and query latency before changing defaults.
- [ ] Inspect `cargo tree --duplicates` in src-tauri and Vite chunk sizes. Prioritize duplicate dependencies on the measured critical path. Check lazy imports, workers, Tauri commands and platform-specific builds before removal. Preserve [watch exclusions](vite.config.js#L72) and optimized lazy dependencies.
- [ ] Smoke-test JSON copy, saved sidebar expansion, tree scrolling and skeleton rendering in the desktop app after cleanup.
- [ ] Run `npm test`, `npm run check`, `npm run build` and relevant Rust tests from src-tauri. Attach before/after measurements, reproduction steps and correctness checks to each change. Treat cleanup as maintenance unless timings show a gain.
