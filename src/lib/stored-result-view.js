/**
 * The window's side of a console result kept in the backend's result store
 * (result_store.rs): a sparse `rows` array as long as the result that holds
 * only the windows near the viewport, so a 5M-row result costs the window a
 * few thousand rows instead of all of them. It follows table browsing's window
 * rules (row-window.js): windows sized by bytes, the viewport fetched first, a
 * little read-ahead in the direction of travel, far windows evicted.
 *
 * Unlike table browsing the result can still be growing: `grow` is called as
 * rows land in the store, and a window that was only partly readable when it
 * was fetched is fetched again once it fills.
 *
 * No Svelte here. The owner keeps `rows` in a raw (non-proxied) state, assigns
 * it when `onrows` reports a new array (the length changed), and bumps the
 * grid's `dataVersion` on `onchange` (rows spliced in place).
 */
import { resultWindow, resultDrop } from '$lib/api.js'
import { measureRowBytes, pickWindowRows, windowRows } from '$lib/row-window.js'

const MAX_INFLIGHT = 2
const PREFETCH = 2
/** Rows kept on each side of the viewport: well past a flick, and a 5M-row
 *  result still costs the window a few tens of thousands of rows at most. */
const KEEP_ROWS = 20_000

export class StoredResultView {
  /**
   * @param {{
   *   id: string,
   *   onrows: (rows: any[]) => void,
   *   onchange: () => void,
   *   onstatus?: (status: { slow: boolean, failed: boolean }) => void,
   * }} opts
   */
  constructor({ id, onrows, onchange, onstatus }) {
    this.id = id
    this.onrows = onrows
    this.onchange = onchange
    this.onstatus = onstatus ?? (() => {})
    /** @type {any[]} */
    this.rows = []
    this.count = 0
    this.windowRows = 1000
    /** Resident row count per window, including the current tail. @type {Map<number, number>} */
    this.loaded = new Map()
    /** @type {Set<number>} */
    this.failures = new Set()
    /** Failed speculative reads wait for real demand. @type {Set<number>} */
    this.failedPrefetch = new Set()
    /** @type {Set<number>} */
    this.fetching = new Set()
    /** @type {number[]} */
    this.queue = []
    this.seq = 0
    this.failed = false
    this.lastRange = /** @type {[number, number]} */ ([0, 0])
    this.dir = 1
    this.disposed = false
  }

  /**
   * The first message of the run: its rows paint at once, and their size sets
   * the window size for the rest.
   * @param {any[][]} firstRows @param {number} count
   */
  begin(firstRows, count) {
    // Also a restart: a retried query streams into the same stored result again.
    this.seq++
    this.loaded.clear()
    this.failures.clear()
    this.failedPrefetch.clear()
    this.publishFailure(false)
    this.fetching.clear()
    this.queue = []
    this.windowRows = pickWindowRows(measureRowBytes(firstRows, 4))
    this.count = count
    this.rows = windowRows(count)
    for (let i = 0; i < firstRows.length && i < count; i++) this.rows[i] = firstRows[i]
    for (let start = 0; start < Math.min(count, firstRows.length); start += this.windowRows) {
      this.loaded.set(start / this.windowRows, Math.min(this.windowRows, firstRows.length - start, count - start))
    }
    this.onrows(this.rows)
  }

  /** More rows are readable in the store. @param {number} count */
  grow(count) {
    if (this.disposed || count <= this.count) return
    // A new array: the grid reads `rows.length` reactively and the identity is
    // what tells it. Only resident rows are copied, never the whole length.
    // In-flight fetches write into whatever `this.rows` is when they land, so
    // only what is resident needs carrying: whole windows, and the old tail.
    const next = windowRows(count)
    for (const [w, size] of this.loaded) {
      const start = w * this.windowRows
      for (let i = start; i < start + size; i++) next[i] = this.rows[i]
    }
    this.rows = next
    this.count = count
    this.onrows(this.rows)
    // The rows on screen may have been past the old end.
    this.visible(this.lastRange[0], this.lastRange[1])
  }

  /** @param {number} w */
  complete(w) {
    return (this.loaded.get(w) ?? 0) >= Math.min(this.windowRows, this.count - w * this.windowRows)
  }

  /** @param {boolean} failed */
  publishFailure(failed) {
    if (this.failed === failed) return
    this.failed = failed
    this.onstatus({ slow: false, failed })
  }

  /**
   * The grid's visible row range: fetch what is on screen, then ahead in the
   * direction of travel; evict what is far away.
   * @param {number} start @param {number} end
   */
  visible(start, end) {
    if (this.disposed || this.count === 0) return
    const [prevStart] = this.lastRange
    if (start !== prevStart) this.dir = start > prevStart ? 1 : -1
    this.lastRange = [start, end]
    const n = this.windowRows
    const firstW = Math.floor(start / n)
    const lastW = Math.floor(Math.max(start, end) / n)
    /** @type {number[]} */
    const want = []
    for (let w = firstW; w <= lastW; w++) want.push(w)
    for (let i = 1; i <= PREFETCH; i++) want.push(this.dir >= 0 ? lastW + i : firstW - i)
    // Ignore failed prefetches until they come on screen. Leaving the
    // viewport allows a fresh attempt on return without retrying every tick.
    for (const w of this.failures) {
      if (w >= firstW && w <= lastW) continue
      this.failures.delete(w)
      this.failedPrefetch.add(w)
    }
    for (const w of this.failedPrefetch) {
      if ((w >= firstW && w <= lastW) || !want.includes(w)) this.failedPrefetch.delete(w)
    }
    this.publishFailure(this.failures.size > 0)
    this.queue = want.filter(w => w >= 0 && w * n < this.count && !this.complete(w)
      && !this.fetching.has(w) && !this.failures.has(w) && !this.failedPrefetch.has(w))
    this.pump()
    this.evict(firstW, lastW)
  }

  pump() {
    while (!this.disposed && this.fetching.size < MAX_INFLIGHT && this.queue.length) {
      const w = /** @type {number} */ (this.queue.shift())
      if (!this.complete(w) && !this.fetching.has(w)) void this.fetch(w)
    }
  }

  /** @param {number} w */
  async fetch(w) {
    const seq = this.seq
    const start = w * this.windowRows
    const count = Math.min(this.windowRows, this.count - start)
    if (count <= 0) return
    this.fetching.add(w)
    try {
      const rows = await resultWindow(this.id, start, count)
      if (this.disposed || seq !== this.seq) return
      if (rows.length !== count) throw new Error('Incomplete result window')
      for (let i = 0; i < count; i++) this.rows[start + i] = rows[i]
      this.loaded.set(w, count)
      const [first, last] = this.lastRange
      // Include the previous row used by relative cell formatters.
      if (start <= last && start + count > first - 1) this.onchange()
    } catch {
      if (this.disposed || seq !== this.seq) return
      const [first, last] = this.lastRange
      if (start <= last && start + count > first) {
        this.failures.add(w)
        this.publishFailure(true)
      } else this.failedPrefetch.add(w)
    } finally {
      if (!this.disposed && seq === this.seq) {
        this.fetching.delete(w)
        // grow() skipped this busy tail. Re-evaluate demand once for the
        // newest extent, even if the user hasn't scrolled since.
        if (count < this.windowRows && start + count < this.count) this.visible(this.lastRange[0], this.lastRange[1])
        else this.pump()
      }
    }
  }

  /** @param {number} firstW @param {number} lastW */
  evict(firstW, lastW) {
    const keep = Math.max(2, Math.ceil(KEEP_ROWS / this.windowRows))
    for (const w of this.loaded.keys()) {
      if (w >= firstW - keep && w <= lastW + keep) continue
      const start = w * this.windowRows
      const end = Math.min(start + this.windowRows, this.rows.length)
      for (let i = start; i < end; i++) delete this.rows[i]
      this.loaded.delete(w)
    }
  }

  /** "Retry" in the grid's loading pill. */
  retry() {
    this.failures.clear()
    this.publishFailure(false)
    this.visible(this.lastRange[0], this.lastRange[1])
  }

  /**
   * The store's order changed (a sort): every resident row is now in the wrong
   * place, so they all go and the viewport is fetched again.
   */
  reorder() {
    this.seq++
    this.loaded.clear()
    this.failures.clear()
    this.failedPrefetch.clear()
    this.publishFailure(false)
    this.fetching.clear()
    this.queue = []
    this.rows = windowRows(this.count)
    this.onrows(this.rows)
    this.visible(this.lastRange[0], this.lastRange[1])
  }

  /**
   * Every row, window by window, for export and copy.
   * Rejects if the view is re-sorted, re-run, disposed, cancelled, or returns
   * fewer rows than requested so an export can never silently mix two sort
   * orders or truncate the result.
   * @param {(n: number) => void} [onprogress]
   * @param {{ signal?: AbortSignal }} [opts]
   */
  async readAll(onprogress, opts) {
    const signal = opts?.signal
    if (signal?.aborted) throw new Error('Read cancelled')
    if (this.disposed) throw new Error('Result is no longer available')
    const seq = this.seq
    const total = this.count
    /** @type {any[][]} */
    const out = []
    const step = Math.max(this.windowRows, 20_000)
    for (let start = 0; start < total; start += step) {
      if (signal?.aborted) throw new Error('Read cancelled')
      if (this.disposed || this.seq !== seq) throw new Error('Result changed while reading')
      const want = Math.min(step, total - start)
      const rows = await resultWindow(this.id, start, want)
      if (signal?.aborted) throw new Error('Read cancelled')
      if (this.disposed || this.seq !== seq) throw new Error('Result changed while reading')
      if (!Array.isArray(rows) || rows.length !== want) throw new Error('Incomplete result read')
      for (const r of rows) out.push(r)
      onprogress?.(out.length)
    }
    return out
  }

  /** The tab ran again or closed: forget the rows here and in the store. */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.seq++
    this.rows = []
    this.loaded.clear()
    this.failures.clear()
    this.failedPrefetch.clear()
    this.queue = []
    resultDrop(this.id)
  }
}
