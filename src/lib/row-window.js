/**
 * Sizing rules for windowed row browsing.
 *
 * A "window" is one chunk of a large result set. What decides the chunk size is
 * BYTES, not rows: a window response crosses the Tauri bridge and is decoded in a
 * single task, so 5k narrow rows (~0.6MB) is nothing while 5k rows of a table with
 * an embedding column (~17KB each) is ~90MB and freezes the app for seconds.
 *
 * So a large load fetches a small probe first, measures its rows, and sizes
 * everything from that. Pure functions here; the stateful part (which windows are
 * resident, what's in flight) lives in StudioShell.
 */

/**
 * Rows in the first, measuring fetch of a large load. It is also the first
 * paint, so it is sized to a few screens rather than to the measurement: at
 * 200 rows a table of 6.5 KB rows sent 1.3 MB before anything showed, 3.2 s
 * at 10 Mbit. 100 rows still measures a row's weight well (row-window samples
 * three of them) and covers about three screens of a tall window.
 */
export const WINDOW_PROBE = 100
/**
 * Target payload for one window request.
 *
 * 600 KB, down from 2 MB. A window is what a scroll waits on whenever the rows
 * in view are not the screenful fetched first, and 2 MB was 3-4 s on a 5 Mbit
 * home link: an 800-byte-a-row audit table sat on skeletons for 4.8 s at rows
 * 54-83. 600 KB is under a second there and still a few thousand narrow rows,
 * so a local or fast link pays a handful more round trips and nothing else.
 */
export const WINDOW_TARGET_BYTES = 600_000
export const WINDOW_ROWS_MIN = 100
export const WINDOW_ROWS_MAX = 10_000
/** Used when the payload can't be measured at all. */
export const WINDOW_ROWS_DEFAULT = 5_000
/**
 * Window any view longer than this…
 *
 * Deliberately low. The alternative to windowing is ONE request for the whole
 * view, and that is what makes a table feel stuck: a 156k-row table on "All rows"
 * against a remote database is a single response that takes tens of seconds, with
 * the tab spinning honestly the whole time. Windowed, the same table paints its
 * first rows immediately and streams the rest as you scroll. Below this bar a
 * single request is quick enough that the extra round-trips aren't worth it.
 */
export const WINDOW_THRESHOLD = 25_000
/**
 * …or heavier than this, however few rows it has.
 *
 * 1.5 MB, down from 8 MB. Under the bar a view is the probe and then ONE
 * request for the rest, and nothing past the first 200 rows shows until it
 * lands: a 4,000-row table of 1.5 KB rows was a single 6 MB response, ten
 * seconds at 5 Mbit. Over it, the view streams in windows (and, when small,
 * fills in the background - see fillRemainingWindows in StudioShell).
 */
export const WINDOW_HEAVY_BYTES = 1_500_000
/** Rows kept resident on each side of the viewport. */
export const WINDOW_KEEP_ROWS = 80_000

/**
 * Average serialized bytes per row, from three sampled rows by default.
 * Sampled rather than summed: stringifying a whole page of embedding rows to
 * measure it would cost exactly what the measurement exists to avoid.
 * @param {any[]} sample @param {number} [samples]
 * @returns {number} bytes per row, or 0 when nothing could be measured
 */
export function measureRowBytes(sample, samples = 3) {
  if (!Array.isArray(sample) || sample.length === 0) return 0
  const encoder = new TextEncoder()
  let bytes = 0
  let n = 0
  const step = Math.max(1, Math.floor(sample.length / samples))
  for (let i = 0; i < sample.length && n < samples; i += step) {
    try {
      bytes += encoder.encode(JSON.stringify(sample[i])).byteLength
      n += 1
    } catch {
      // Unstringifiable cell (cyclic / BigInt) - skip this sample row.
    }
  }
  return n && bytes ? bytes / n : 0
}

/**
 * Rows per window for rows of `bytesPerRow`.
 * @param {number} bytesPerRow
 */
export function pickWindowRows(bytesPerRow) {
  if (!bytesPerRow || bytesPerRow <= 0) return WINDOW_ROWS_DEFAULT
  const rows = Math.round(WINDOW_TARGET_BYTES / bytesPerRow)
  return Math.max(WINDOW_ROWS_MIN, Math.min(WINDOW_ROWS_MAX, rows))
}

/** Prioritise missing rows over padding. The end is inclusive and the
 * upper bound is exclusive. Even an oversized row must make progress.
 * @param {number} first @param {number} last @param {number} lower
 * @param {number} upper @param {number} before @param {number} after
 * @param {number} bytesPerRow */
export function viewportRead(first, last, lower, upper, before, after, bytesPerRow) {
  const cap = bytesPerRow > 0 ? Math.max(1, Math.min(400, Math.floor(160_000 / bytesPerRow))) : 400
  const visible = Math.min(last + 1, upper) - first
  const start = Math.max(lower, first - Math.min(before, Math.max(0, cap - visible)))
  const count = Math.min(cap, Math.min(upper, last + 1 + after) - start)
  return { start, count }
}

/** Fill only empty slots so a late preview cannot replace a newer value.
 * @param {any[]} rows @param {number} start @param {any[]} fetched */
export function fillMissingRows(rows, start, fetched) {
  let filled = 0
  for (let i = 0; i < fetched.length; i++) {
    if (rows[start + i] !== undefined) continue
    rows[start + i] = fetched[i]
    filled++
  }
  return filled
}

/** A short read can mean a stale count or an incomplete seek. Signal the
 * existing fallback/retry path before marking any window resident.
 * @param {any[]} fetched @param {number} limit */
export function requireFullWindow(fetched, limit) {
  if (fetched.length !== limit) throw new Error('Incomplete table window')
  return fetched
}

/**
 * Whether a view of `rowCount` rows should be windowed rather than loaded whole.
 * Long OR heavy: 100k narrow rows are fine to hold, 10k embedding rows are not.
 * @param {{ rowCount: number, bytesPerRow: number, countKnown?: boolean }} view
 */
export function shouldWindow({ rowCount, bytesPerRow, countKnown = true }) {
  // Without an exact length a sparse array would be sized from a guess, leaving
  // skeleton rows past the end of the table forever.
  if (!countKnown || rowCount <= 0) return false
  if (rowCount > WINDOW_THRESHOLD) return true
  return rowCount * (bytesPerRow || 0) > WINDOW_HEAVY_BYTES
}

/**
 * Window indices completely filled by the first `rowsHave` rows. A window only
 * counts as loaded when every one of its slots is present - marking a partly
 * filled one would leave a band of rows permanently blank.
 * @param {number} rowsHave @param {number} rowsPerWindow
 */
export function windowsFullyCovered(rowsHave, rowsPerWindow) {
  /** @type {number[]} */
  const out = []
  if (!rowsPerWindow || rowsPerWindow <= 0) return out
  const full = Math.floor(rowsHave / rowsPerWindow)
  for (let w = 0; w < full; w++) out.push(w)
  return out
}

/** Target serialized size on each side. Keep at least the prefetch depth.
 * @param {number} rowsPerWindow @param {number} [bytesPerRow] @param {number} [prefetch] */
export function windowKeepCount(rowsPerWindow, bytesPerRow = 0, prefetch = 3) {
  const size = Math.max(1, rowsPerWindow)
  const byRows = Math.round(WINDOW_KEEP_ROWS / size)
  const byBytes = bytesPerRow > 0 ? Math.floor(32 * 1024 * 1024 / (size * bytesPerRow)) : Infinity
  return Math.max(prefetch, Math.min(byRows, byBytes))
}

/**
 * The key a windowed view can *seek* by instead of paging with OFFSET, or null.
 *
 * `LIMIT n OFFSET 995000` makes Postgres walk 995k index entries before it can
 * return a row: measured at 345ms on a 1M-row table, where the same page by key
 * (`WHERE id > $last ORDER BY id LIMIT n`) takes 1.5ms. Every window slices one
 * total order (see stableWindowOrder), so the last row of the window before it
 * is exactly the anchor that page needs - a window next to one already resident
 * costs an index seek instead of a scan of everything before it.
 *
 * The conditions are narrow because being wrong here means missing rows, not
 * slow ones:
 * - one ordering column, and it is the whole primary key. The backend's keyset
 *   predicate carries no tiebreaker, so a non-unique key would skip every row
 *   sharing the anchor's value; a PK is also NOT NULL, which that predicate
 *   likewise can't order around.
 * - a cast the backend will accept. It rejects anything outside
 *   `[A-Za-z0-9_ ]` (a length like `varchar(20)`) and
 *   answers with the offset page instead, so taking the seek path there would
 *   have read-ahead waiting on anchors that buy nothing.
 * - Postgres. Other engines ignore the cursor entirely.
 *
 * @param {{
 *   order: { sorts: Array<{ column: string, direction: string }> } | null,
 *   columns: Array<{ name: string, dataType?: string, data_type?: string }>,
 *   primaryKey: string[],
 *   dialect: string,
 * }} view
 * @returns {{ column: string, sqlType: string, desc: boolean, index: number } | null}
 */
const KEYSET_DIALECTS = new Set(['postgres', 'sqlite', 'mysql', 'mariadb'])

export function seekKeyFor({ order, columns, primaryKey, dialect }) {
  if (!KEYSET_DIALECTS.has(dialect)) return null
  if (!order || !Array.isArray(order.sorts) || order.sorts.length !== 1) return null
  const key = order.sorts[0]
  if (!Array.isArray(primaryKey) || primaryKey.length !== 1 || primaryKey[0] !== key.column) return null
  const index = (columns ?? []).findIndex((c) => c?.name === key.column)
  if (index < 0) return null
  const sqlType = columns[index]?.dataType ?? columns[index]?.data_type ?? ''
  // Postgres binds cursor strings with `::$sqlType`, so reject unsafe/parameterized
  // type strings. SQLite and MySQL bind natively without an explicit cast.
  if (dialect === 'postgres' && (!sqlType || !/^[A-Za-z0-9_ ]+$/.test(sqlType))) return null
  return { column: key.column, sqlType, desc: key.direction === 'desc', index }
}

/**
 * Find an O(log N) keyset anchor for window `w` from EITHER adjacent resident
 * window: `w - 1` (forward seek, `after: true`) or `w + 1` (backward seek,
 * `after: false`). Returns null only when neither neighbor is resident.
 *
 * @param {any[]} rows
 * @param {number} w
 * @param {number} windowRows
 * @param {{ column: string, sqlType: string, desc: boolean, index: number } | null} seek
 * @returns {{ value: unknown, after: boolean } | null}
 */
export function adjacentWindowAnchor(rows, w, windowRows, seek) {
  if (!seek || windowRows <= 0) return null
  if (w > 0) {
    const prev = rows[w * windowRows - 1]
    const v = prev ? prev[seek.index] : undefined
    if (v !== undefined && v !== null) return { value: v, after: true }
  }
  const next = rows[(w + 1) * windowRows]
  const vNext = next ? next[seek.index] : undefined
  if (vNext !== undefined && vNext !== null) return { value: vNext, after: false }
  return null
}

/**
 * A deterministic ORDER BY for a windowed view.
 *
 * This is not a nicety - it is what makes a windowed view *correct*. Every window
 * is its own `LIMIT/OFFSET` query, and SQL guarantees nothing about the order of
 * rows between two queries that don't ask for one: Postgres ships with
 * `synchronize_seqscans = on`, so a second scan of the same table can legitimately
 * begin at a different page. Assembled from unordered windows, one view can show
 * the same row twice, miss others, and change what sits at a given row number
 * between fetches. Ordering by the primary key gives every window one total order
 * to slice, so row N is row N.
 *
 * A user sort is kept as the leading key with the PK appended as a tiebreaker -
 * ordering by a non-unique column alone has ties whose order is equally arbitrary.
 *
 * @param {{ column?: string, direction?: string } | null} sort
 * @param {Array<{ column?: string, direction?: string }>} more
 * @param {string[]} primaryKey
 * @returns {{ sortColumn: string, sortDirection: string, sorts: Array<{ column: string, direction: string }> } | null}
 *   null when no stable order exists (no primary key) - the caller must then not
 *   window, and load the result in a single query instead.
 */
export function stableWindowOrder(sort, more, primaryKey) {
  if (!Array.isArray(primaryKey) || primaryKey.length === 0) return null
  /** @type {Array<{ column: string, direction: string }>} */
  const keys = []
  const dir = (/** @type {string | undefined} */ d) => (d === 'desc' ? 'desc' : 'asc')
  if (sort?.column) keys.push({ column: sort.column, direction: dir(sort.direction) })
  for (const s of more ?? []) {
    if (s?.column) keys.push({ column: s.column, direction: dir(s.direction) })
  }
  const seen = new Set(keys.map((k) => k.column))
  for (const col of primaryKey) {
    if (!seen.has(col)) keys.push({ column: col, direction: 'asc' })
  }
  // `sorts` is always sent (even for one key) so the multi-key path builds the
  // full ORDER BY; `sortColumn` covers engines that only read the single key.
  return { sortColumn: keys[0].column, sortDirection: keys[0].direction, sorts: keys }
}

/** Bytes one background mirror page may carry: what a scroll waits behind. */
export const MIRROR_PAGE_BYTES = 256_000
/** Rows in a window at which its on-screen rows are worth asking for first. */
export const SCREENFUL_FIRST_BYTES = 256_000

/**
 * Rows per mirror page for rows of this size. The copy shares the link with
 * the grid: a page already in flight when you scroll is in the way of the
 * rows you scrolled to. At 5,000 rows a page of HTML and JSON was ~4 MB, and
 * two in flight held a scroll on a 5 Mbit link for over 10 s.
 * @param {number} bytesPerRow
 */
export function pickMirrorPage(bytesPerRow) {
  if (!bytesPerRow || bytesPerRow <= 0) return 2_000
  return Math.max(200, Math.min(5_000, Math.round(MIRROR_PAGE_BYTES / bytesPerRow)))
}

/**
 * Keep native array indexing, holes and length for the grid. Growing via a
 * distant index lets engines use sparse storage instead of reserving every
 * slot up front. Remove the sentinel so iteration skips the unloaded tail.
 * @param {number} count
 * @returns {any[][]}
 */
export function windowRows(count) {
  if (count < 100_000 || !Number.isInteger(count) || count > 0xffffffff) return new Array(count)
  const rows = []
  rows[count - 1] = undefined
  delete rows[count - 1]
  return rows
}

/**
 * Apply only the records that were written. A window can be evicted while
 * saving. Leave holes alone so the next read supplies the committed row.
 * @param {any[][]} rows
 * @param {{name:string}[]} columns
 * @param {Map<number, Record<string, unknown>>} changes
 */
export function patchChangedRows(rows, columns, changes) {
  for (const [i, values] of changes) {
    const row = rows[i]
    if (!row) continue
    rows[i] = columns.map((c, j) => Object.hasOwn(values, c.name) ? values[c.name] : row[j])
  }
}

/** Array index keys enumerate in display order, including partial previews.
 * @param {any[][]} rows
 * @param {{has: (index: number) => boolean} | null} [selection]
 */
export function residentRows(rows, selection = null) {
  const result = []
  for (const key of Object.keys(rows)) {
    const i = Number(key)
    if (rows[i] && (!selection || selection.has(i))) result.push(rows[i])
  }
  return result
}

/**
 * Reconcile a sparse windowed row array after concurrent deletes shrink the
 * table below the previously counted length. Preserves every resident row
 * below `newCount`, drops tail windows at/past the new end, and returns a new
 * sparse array of length `newCount` so the grid updates its height without
 * resetting scroll position.
 * @param {any[][]} rows
 * @param {Set<number>} loaded
 * @param {number} newCount
 * @param {number} rowsPerWindow
 * @returns {any[][]}
 */
export function shrinkWindowRows(rows, loaded, newCount, rowsPerWindow) {
  const clamped = Math.max(0, Math.floor(newCount))
  const next = windowRows(clamped)
  for (const key of Object.keys(rows)) {
    const i = Number(key)
    if (i < clamped && rows[i] !== undefined) next[i] = rows[i]
  }
  const maxWindows = rowsPerWindow > 0 ? Math.ceil(clamped / rowsPerWindow) : 0
  for (const w of [...loaded]) {
    if (w >= maxWindows) loaded.delete(w)
  }
  return next
}
