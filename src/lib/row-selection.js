/** @typedef {Set<number> | RowRanges} RowSelection */

// Half-open intervals in display order. The end is captured at selection time
// so a later page of infinite-scroll rows cannot join an earlier Select All.
export class RowRanges {
  /** @type {number[]} */
  #bounds
  /** @param {number[]} bounds */
  constructor(bounds) {
    this.#bounds = bounds
    this.size = 0
    for (let i = 0; i < bounds.length; i += 2) this.size += bounds[i + 1] - bounds[i]
  }

  /** @param {number} row */
  has(row) {
    let lo = 0, hi = this.#bounds.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (this.#bounds[mid] <= row) lo = mid + 1
      else hi = mid
    }
    return (lo & 1) === 1
  }

  *[Symbol.iterator]() {
    const b = this.#bounds
    for (let i = 0; i < b.length; i += 2) {
      for (let row = b[i]; row < b[i + 1]; row++) yield row
    }
  }

  /** @param {number} start @param {number} end */
  include(start, end) {
    const b = this.#bounds
    let i = 0
    while (i < b.length && b[i + 1] < start) i += 2
    let j = i
    while (j < b.length && b[j] <= end) {
      start = Math.min(start, b[j])
      end = Math.max(end, b[j + 1])
      j += 2
    }
    return new RowRanges(b.slice(0, i).concat(start, end, b.slice(j)))
  }

  /** @param {number} row */
  toggle(row) {
    if (!this.has(row)) return this.include(row, row + 1)
    const b = this.#bounds
    const next = []
    for (let i = 0; i < b.length; i += 2) {
      const start = b[i], end = b[i + 1]
      if (row < start || row >= end) next.push(start, end)
      else {
        if (start < row) next.push(start, row)
        if (row + 1 < end) next.push(row + 1, end)
      }
    }
    return new RowRanges(next)
  }

  /** Shift both ends by the number of deletions before them, merging any
   * ranges that touch after the deletion. @param {number[]} removed */
  afterDeletion(removed) {
    let deleted = 0
    const shift = (/** @type {number} */ index) => {
      while (deleted < removed.length && removed[deleted] < index) deleted++
      return index - deleted
    }
    const next = []
    for (let i = 0; i < this.#bounds.length; i += 2) {
      const start = shift(this.#bounds[i]), end = shift(this.#bounds[i + 1])
      if (start === end) continue
      if (next.at(-1) === start) next[next.length - 1] = end
      else next.push(start, end)
    }
    return new RowRanges(next)
  }
}

/** @param {number} count */
export function selectAllRows(count) {
  return new RowRanges(count ? [0, count] : [])
}

/** Ranges are immutable. Only explicit sets need a copy for another tab.
 * @param {RowSelection} selected */
export function cloneSelection(selected) {
  return selected instanceof RowRanges ? selected : new Set(selected)
}

/** @param {RowSelection} selected @param {number} row */
export function toggleSelection(selected, row) {
  if (selected instanceof RowRanges) return selected.toggle(row)
  const next = new Set(selected)
  if (!next.delete(row)) next.add(row)
  return next
}

/** @param {RowSelection} selected @param {number} first @param {number} last */
export function extendSelection(selected, first, last) {
  if (selected instanceof RowRanges) return selected.include(first, last + 1)
  const bounds = []
  for (const row of sortedIndices(selected)) {
    if (bounds.at(-1) === row) bounds[bounds.length - 1]++
    else bounds.push(row, row + 1)
  }
  return new RowRanges(bounds).include(first, last + 1)
}

/** @param {RowSelection} selected */
export function sortedIndices(selected) {
  if (!(selected instanceof RowRanges)) return [...selected].sort((a, b) => a - b)
  const indices = new Array(selected.size)
  let i = 0
  for (const row of selected) indices[i++] = row
  return indices
}

/** @param {RowSelection} selected */
export function inDisplayOrder(selected) {
  return selected instanceof RowRanges ? selected : sortedIndices(selected)
}

/** @param {unknown[][]} rows @param {Iterable<number>} indices */
export function rowsAreLoaded(rows, indices) {
  for (const i of indices) if (!rows[i]) return false
  return true
}
