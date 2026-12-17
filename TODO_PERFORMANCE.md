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
- [ ] **Shared tables.** [shareRowIndex](src/lib/components/StudioShell.svelte#L978) walks the logical length of a sparse result whenever the index rebuilds with peers present. Count rebuilds during peer movement. Index resident rows on arrival and drop keys on eviction or edit. Include partial screenfuls. Test peer cursors after jumps and reloads. Work should scale with resident rows.

## P0 · Keep scrolling responsive while data arrives

- [x] Compute scroll movement from the last painted position. Cover reversal, coalesced scroll events, diagonal movement and full repaint when the scratch canvas is unavailable.
- [x] Cache pinned columns with geometry and binary search for the first visible column. Reuse the result across the header, body and grid separators.
- [ ] **Loading rows.** Measure clipped repaint of changed rows while loading. Keep missing spans accurate during jumps, reduced motion, failed fetches and slow links.
- [x] **Offscreen arrivals.** Keep data notifications for record views and editors. Skip canvas invalidation for distant table reads and evictions. Include the preceding row for formatters. The mounted grid test verifies that only a visible notification forces a full frame.
- [x] Skip stored SQL canvas notifications for distant prefetches and evictions. Keep the preceding row for relative formatters.
- [ ] **Deep jumps on a real connection.** Validate [queue priority](src/lib/components/StudioShell.svelte#L7894) and [gap filling](src/lib/components/StudioShell.svelte#L8000) with slow prefetch followed by a distant jump. Record time blocked at the concurrency cap. Verify no starvation or stale rows after tab switches.
- [ ] **Duplicate reads.** [fetchWindow](src/lib/components/StudioShell.svelte#L7781) may fetch a small screenful by OFFSET and then the entire overlapping window. Measure bytes, rows scanned and time to first and last visible row. Compare anchor-based reads or fetching only the remainder when order is stable. Keep the fast initial screenful and fallback for unsupported keys. Test duplicates, nulls and reverse order.

## P1 · Frame pacing and interaction feel

- [ ] **Impact frame.** Show focus, selection, pressed state or a pending indicator on the first available frame. Time click → feedback → real data separately. Keep confirmed save and connection success tied to the backend response.
- [ ] **Coyote time.** [The scroll loop](src/lib/components/DataTable.svelte#L5307) parks hover and keeps sampling for 200 ms after input, then requests a full repaint. Compare shorter idle windows and scroll-end detection with a fallback. Recompute hover from the current pointer after movement. Keep clicks, editing and keyboard focus immediate. Check that the final clean repaint still removes artifacts.
- [x] Pause the loading shimmer while scrolling. The final clean repaint resumes it if placeholders remain. Input and database work continue.
- [ ] Measure shimmer during resizing and compare native frame gaps with animation disabled.
- [ ] **Redraw correctness.** Count synchronous paints on [canvas binding and layout](src/lib/components/DataTable.svelte#L8531) versus queued paints on mount, zoom, tab switches and dock resize. Coalesce proven duplicates. Compare final pixels with a forced full paint at fractional scale, diagonal movement and pinned boundaries. Reject blank or stale frames.
- [ ] **Sidebar.** Cache [subtree ends](src/lib/sidebar-tree.js#L314) per flattened tree if traces justify it. Compare the [objects list](src/lib/components/SidebarObjects.svelte#L190) deferred scroll update with the [tree](src/lib/components/SidebarTree.svelte#L921) synchronous offset. Verify sticky rows, filtering, zoom, trackpad momentum and restored positions.

## P1 · Connections, startup and results

- [ ] Time [startup hydration](src/main.js#L116), first mount, secret readiness, DNS, TCP, TLS, authentication, pool acquisition, [catalog and tab restoration](src/lib/components/StudioShell.svelte#L9055) and first usable table independently. Test fresh launch, ten restored tabs, cold and warm pools, direct and SSH connections. Defer only work proven to block the active view. Preserve background secret loading and first-connection pool startup.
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

## Follow-up audit of `f24f05e8` • 17 December 2026

Checked items were addressed in the subsequent scrolling pass. **Reproduced** means a local Node 22.23.2 exercise of the named helper. SQL simulations used the existing StoredResultView with an in-memory resultWindow and controlled promise completion. **Trace** means the source shows the path, but its user-visible impact still needs a desktop or database test. Use synthetic rows and disposable databases for write tests.

### P0 · Protect edits and exported data

- [ ] **Staged writes may follow a different record after refresh — trace.** [Edits store positions](src/lib/components/DataTable.svelte#L2010). [Auto-refresh](src/lib/components/StudioShell.svelte#L2560) can run after the editor closes, and [keepScroll skips the reset](src/lib/components/StudioShell.svelte#L8371). [Apply resolves primary keys from the current rows](src/lib/components/StudioShell.svelte#L10809). Stage an edit and a delete, insert a record ahead of both from another session, then refresh. Inspect the proposed keys before executing. Require the original keys or an explicit conflict, including after eviction and reload.
- [ ] **Late cell reads and writes can patch the wrong view — trace.** [Load](src/lib/components/StudioShell.svelte#L11005), [Save](src/lib/components/StudioShell.svelte#L11035) and [bulk Apply](src/lib/components/StudioShell.svelte#L10823) await work and then use shared rows or active tab state. Delay a response, switch to an identically shaped table, sort, or scroll until the source row is evicted. Verify the response only updates its original tab, generation and primary key. A missing local row after a committed write must never produce a misleading [nothing applied message](src/lib/components/DataTable.svelte#L2272).
- [ ] **SQL exports can mix two sort orders — reproduced.** [readAll](src/lib/stored-result-view.js#L232) reads successive offsets without checking the generation. With IDs 0–39,999, reversing order and calling reorder after the first 20,000 returned 40,000 rows with only 20,000 unique IDs. Require one consistent snapshot or an explicit cancellation. Test sort, rerun, disposal and short reads. Include the [initial read inside export error handling](src/lib/components/SqlConsole.svelte#L766).
- [ ] **JSON and text views can misrepresent unloaded records — reproduced.** [View projection](src/lib/components/StudioShell.svelte#L3320) passes sparse data to [JSON](src/lib/components/TableJsonView.svelte#L67) and [text copy/download](src/lib/components/TableTextView.svelte#L232). With four slots and only IDs 1 and 4 loaded, formatting produced two nulls in JSON and two blank CSV lines. Assigning explicit undefined as [eviction does](src/lib/components/StudioShell.svelte#L7938) made rowToRecord throw. Test hidden columns too. Label partial previews, and verify full downloads against the ordered source, preserving genuine database nulls.

### P0 · Missing SQL rows and repeated requests

Original reproductions used 1,000-row windows for the first three cases. [Regression tests](src/lib/stored-result-view.test.js) use deferred reads and track calls by offset.

- [x] **Growth during a read.** [Recheck demand](src/lib/stored-result-view.js#L189) after a busy tail grows. Two increases from 550 to 800 to 990 now produce reads of 550 and 990 rows without further scrolling.
- [x] **Final partial window.** [Track resident row counts](src/lib/stored-result-view.js#L102). Twenty sequential viewport positions over 555 rows previously produced twenty reads. The unchanged extent now takes one.
- [x] **Sorting during reads.** [Scope cleanup to the current generation](src/lib/stored-result-view.js#L186). Finishing the obsolete offset zero no longer triggers a third read of zero.
- [x] **Visible failures.** [Track failures by window](src/lib/stored-result-view.js#L181). A successful prefetch no longer clears a failed visible read. Short reads offer retry, and failed speculative reads wait for demand.

### P1 · Frames, memory and connection latency

- [ ] **One staged update copies a multi-million-slot array — measured proxy.** [Updates-only Apply](src/lib/components/StudioShell.svelte#L10833) maps the complete sparse array. With 10,000 resident rows and one replacement, a simplified map took 0.67, 4.82 and 22.36 ms at 100k, 1M and 5M slots. The 5M case added about 38.15 MiB of JS heap during the call. Medians of seven runs after warmup, GC before each, excluding IPC and paint. Measure the real Apply path and require work proportional to changed rows while preserving display caches and tab snapshots.
- [x] **Loading spinners.** [Visible cells request a row repaint](src/lib/components/DataTable.svelte#L7666). Scrolling pauses animation. The mounted grid test checks that an unresolved offscreen cell stops requesting paints after scrolling settles.
- [ ] **Image requests may outlive the viewport — trace.** [Reused frames retain wanted URLs](src/lib/components/DataTable.svelte#L6579), [queue filtering](src/lib/components/DataTable.svelte#L4161) relies on that set and [cache eviction](src/lib/components/DataTable.svelte#L4078) protects it. Flick through unique thumbnails with slow decodes and reverse. Measure queue depth, stale starts, cache size and redraws from old completions. Preserve visible thumbnails and bound work during continuous motion.
- [ ] **Live mode may transfer the same page twice — trace.** [Polling](src/lib/components/StudioShell.svelte#L1395) fetches up to 25,000 rows every three seconds and stringifies both pages when lengths match. A difference schedules [another load 350 ms later](src/lib/components/StudioShell.svelte#L1430). Compare unchanged and changed wide MySQL pages. Count bytes, stringify time and reads. Switch tabs during the delay and verify the new tab never receives the old refresh.
- [ ] **Background refresh can overlap live polling — trace.** [Auto-refresh](src/lib/components/StudioShell.svelte#L2560) lacks the visibility guard used by live polling. Enable both, minimize for five intervals and restore. Measure hidden queries and simultaneous loads. Define which background work is intentional, then require one refresh per due view on resume.
- [ ] **Skipped health checks can report recovery — trace.** [Busy PostgreSQL/MySQL pools](src-tauri/src/db/connection.rs#L1018) and [several other engines](src-tauri/src/db/query.rs#L5817) return success without a round trip. [The monitor](src/lib/connection-health.js#L31) records latency and [the shell](src/lib/components/StudioShell.svelte#L2793) can clear a lost state. Simulate a stalled checked-out connection. Distinguish skipped, unsupported and verified checks. Require evidence of a successful database operation before showing recovery.
- [ ] **A stalled probe can block every later check — trace.** [The three-second timer](src/lib/connection-health.js#L29) clears the reading but leaves pending set until settlement. The [empty-pool fallback](src-tauri/src/db/connection.rs#L1027) also bypasses the explicit five-second sweep timeout. Hold a probe unresolved across wake, manual click and retry. Verify bounded recovery, cancellation or expiry, and rejection of late results without creating overlapping probes.
- [ ] **Spatial results can repeatedly reread an expanding stream — trace.** [The map effect](src/lib/components/SqlConsole.svelte#L645) keys full reads by array identity up to 50,000 rows. [Stream growth](src/lib/components/StudioShell.svelte#L8929) can replace the array every 500 ms. Cleanup ignores obsolete results while their reads may continue. Stream 45,000 shapes over 15 seconds, close the map halfway and measure total rows transferred, concurrent reads and retained memory. Require bounded incremental work and no new batches after closure.


## Scrolling pass after `463738e9`

- [x] **Stop an endless wheel animation.** Filtering or resizing during a gesture could leave an unreachable target for over 500 simulated frames. [Clamp the target and position](src/lib/smooth-scroll.js#L139) on both axes. The [wheel tests](src/lib/smooth-scroll.test.js) verify the loop stops at the new boundary.
- [x] **Reverse immediately.** After a 1,000 px wheel input, reversing by 100 px still moved the next simulated frame from 1,220 to 1,259. Discard queued travel on the reversing axis and preserve the other axis.
- [x] **Reuse static placeholders during vertical motion.** A single missing row previously prevented any pixel reuse. The [mounted grid tests](src/lib/components/grid-scroll.dom.test.js) verify both copies occur and a visible data arrival forces a full paint. Track the loading span across copied rows.
- [x] **Bound placeholder work on wide tables.** [Resolve visible columns once per frame](src/lib/canvas-table.js#L388). The 10,000-column test checks at most six indexed slot reads after locating the first column, plus two pinned columns, for a 400 px viewport. The old path scanned 10,000 slots per missing row.

Frontend verification passed on Node 22.23.2 with 2,152 unit tests, 25 DOM tests, a production build and zero Svelte errors. The existing _fonts warning remains. The canvas tests count drawing operations. Native frame times and remote database latency still need measurement.

### Table scrolling and retry fixes

The request counts below come from running the table loader against simulated database replies. Payload estimates use serialized row sizes. Desktop frame time, heap use and connection throughput still need measurement.

- [x] **P0 · Detect incomplete windows.** [Validate the response](src/lib/components/StudioShell.svelte#L7816) before marking rows loaded. Returning 5 of 100 rows previously left 95 silent holes. Preserve the OFFSET prefix, retry a short seek by OFFSET and expose Retry after backoff. Verified that a successful manual retry fills row 100 and clears the failure.
- [x] **P0 · Stop scrolling from restarting failed reads.** [Block exhausted windows](src/lib/window-requests.js#L15) until explicit retry or a fresh view. Ten small scrolls during persistent failure previously produced 14 full reads. The same simulation now stops at four, including three automatic retries. Retry targets visible failures only.
- [x] **P1 · Give visible rows priority over padding.** [Initial and gap previews](src/lib/row-window.js#L99) share a 160 KB estimate and a 400-row limit. With rows 50–80 visible in a 100-row window at 17 KB each, the first request changed from 70 rows starting at 30 to 9 starting at 50. Use UTF-8 byte samples for table and SQL windows. Skip redraw notifications when a preview fills no holes.
- [x] **P1 · Reduce wide-row retention.** [Eviction](src/lib/components/StudioShell.svelte#L7926) targets 32 MiB of serialized rows per side after scrolling settles, with room for at least four prefetched windows. At 17 KB per row and 100 rows per window, that changes 800 windows per side to 19. Skip whole-table background filling when the cache cannot hold the result. Protect staged edits, deletes, the editor and the inspector.

Verification on Node 22.23.2 passed 2,159 unit tests, 26 DOM tests and the production build. Svelte reported zero errors and the existing _fonts warning. A simulated eviction checked all 10,000 slots including protected windows.

### Remaining investigations

- [ ] **P0 · Reconcile counts after concurrent deletes.** A short read now exposes Retry, but a permanently smaller table can still require a refresh. Delete the last 95 of 100 rows after counting. Verify a recount preserves scroll position and staged keys before shrinking the view.
- [ ] **P1 · Sustained scrolling postpones eviction.** Each range change restarts the [300 ms timer](src/lib/components/StudioShell.svelte#L7983). Scroll continuously for 60 seconds and compare peak resident windows with the settled count. Include incomplete previews left behind by failed reads, which never enter the loaded set.
- [ ] **P1 · Large values exceed full-read targets.** The [100-row minimum](src/lib/row-window.js#L88) and [200-row mirror minimum](src/lib/row-window.js#L258) allow 1.7 MB and 3.4 MB at 17 KB per row. Measure bridge decode time and competing traffic while jumping through a mirrored table. Compare smaller batches with round-trip cost.
- [ ] **P1 · Old retry timers requeue distant windows.** [Backoff completion](src/lib/components/StudioShell.svelte#L7839) puts old demand back at the head of the queue. Fail a window, jump far away within 300 ms and count obsolete reads competing with nearby prefetch.
- [ ] **P1 · Separate mirror, preview and full-read latency.** [The slow-mode sample](src/lib/components/StudioShell.svelte#L7805) includes a mirror miss and preview before the main request. Delay each stage independently and check when concurrency drops to one.
- [ ] **P1 · Trackpad input can change scrolling modes mid-gesture.** [Classification](src/lib/smooth-scroll.js#L41) treats large integer single-axis deltas as mouse ticks. [Shift pan](src/lib/components/DataTable.svelte#L8398) also precedes the trackpad check. Replay small, large and fractional deltas within one gesture. Measure input-to-paint delay and check momentum when Shift changes.
- [ ] **P1 · Resize handles rebuild after scrolling.** [The handle list](src/lib/components/DataTable.svelte#L4479) scans every column when the 200 ms grace period expires. Profile repeated stops at column 9,900 with sticky columns and verify the last resize target stays reachable.
- [ ] **P1 · Virtual columns still scale with total width.** [Expression and relationship cells](src/lib/components/DataTable.svelte#L7261) traverse both layouts per painted row even before they enter view. Compare 0, 100 and 1,000 virtual columns. Track layout entries visited per frame, including diagonal scroll and pinned boundaries.
- [ ] **P1 · Stream growth still allocates by total row count.** [grow](src/lib/stored-result-view.js#L85) creates a fresh array on each increase, including background tabs. Profile heap, long tasks and cache resets during two concurrent multi-million-row streams. Verify foreground scrolling remains responsive as the background result grows.

## Large grid and input follow-up

Run `node --expose-gc scripts/bench-grid-windows.mjs` to compare the prior loops with the current helpers. Node 22.23.5 on Linux, medians of nine samples after three warmups. The script measures JavaScript only. Database latency, IPC, WebKit rendering and end-to-end interaction times remain unmeasured.

| Operation | Before | After |
| --- | ---: | ---: |
| Allocate a five-million-row view and seed 100 rows | 26.60 ms | 0.0132 ms |
| Patch one edit in that view with 10,000 rows loaded | 36.33 ms | 0.00068 ms |
| Locate resize handles at the right edge of 10,000 columns | 0.042 ms | 0.00019 ms |

- [x] Large tables and stored SQL results use sparse arrays. Growth copies the loaded part of each window. Eviction removes index keys.
- [x] Updates-only Apply patches changed records. Shared cursors and alternate views enumerate loaded records, including partial previews. JSON, text and chart previews identify incomplete results.
- [x] Throttle eviction during sustained scrolling and discard distant retries. Keep native precision scrolling through accelerated wheel ticks.
- [x] Limit resize and virtual-column work to the viewport and pinned columns.
- [ ] Profile two simultaneous streams in the desktop app. Measure sparse indexing and allocation on each WebView engine, including time to first frame.
- [ ] Measure long scrolling sessions with failed preview reads, staged edits and active collaborators. Verify trackpad momentum and Shift pan on hardware.

## Stored SQL results and map follow-up

- [x] Read consecutive file ranges together in either sort direction. Read a shuffled window in one operation when it covers a contiguous block of at most 1 MiB. Leave gaps unread. Write forward runs directly into the JSON response.
- [x] Sample sparse results by loaded row index after the first 20 slots. Preserve the original grid row for each map feature. Wait for streaming and sorting to finish before requesting a complete map, and skip that request when all rows are already present.
- [ ] Measure sorts where the requested records are scattered across a much larger file. They can still require a positioned read per row. Measure lock contention and end-to-end p95 latency in a native build.

An isolated Linux release harness ran the result store against the version at `25cd801d`. Median of 31 warm reads of 10,000 rows, each containing an integer and a short UTF-8 string. Sorting itself and IPC were outside the measurement.

| File order relative to display | Before | After |
| --- | ---: | ---: |
| Ascending consecutive | 5.14 ms | 0.087 ms |
| Descending consecutive | 5.17 ms | 0.198 ms |
| Shuffled within one block | 5.26 ms | 0.124 ms |

In Node 22, detecting a spatial column across two loaded rows in a five-million-slot result took 299 ms before and 0.005 ms after (median of seven runs). This extreme sparse case measures detection only. The regression test limits property reads and checks that a shape in the last slot still points at the correct grid record.
