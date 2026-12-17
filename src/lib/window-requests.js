// Each view owns its requests. An old view can finish a read after a tab
// switch, even when the new view is fetching the very same window number.
export class WindowRequests {
  fetching = new Set()
  remote = new Set()
  /** Exhausted windows stay blocked until explicit retry or a new view.
   * @type {Set<number>} */
  failed = new Set()
  screenfuls = 0
  gap = false
  /** @type {Map<number, ReturnType<typeof setTimeout>>} */
  retries = new Map()

  /** @param {number} w */
  busy(w) {
    return this.fetching.has(w) || this.retries.has(w) || this.failed.has(w)
  }

  /** @param {number} first @param {number} last */
  hasFailure(first, last) {
    for (let w = first; w <= last; w++) if (this.failed.has(w)) return true
    return false
  }

  /** Only restart the windows the user is looking at.
   * @param {number} first @param {number} last */
  retryVisible(first, last) {
    const again = []
    for (let w = first; w <= last; w++) if (this.failed.delete(w)) again.push(w)
    return again
  }

  /** Visible windows take priority even over a retry at the front. For
   * background reads, wait for a seek anchor if another read can supply it.
   * @param {number[]} queue @param {Set<number>} loaded
   * @param {number} first @param {number} last
   * @param {((w: number) => boolean) | null} hasAnchor */
  next(queue, loaded, first, last, hasAnchor) {
    let background = -1
    for (let i = 0; i < queue.length; i++) {
      const w = queue[i]
      if (loaded.has(w) || this.busy(w)) {
        queue.splice(i--, 1)
        continue
      }
      if (w >= first && w <= last) return i
      if (background < 0 && (!hasAnchor || !this.fetching.size || hasAnchor(w))) background = i
    }
    return background
  }

  /** @param {number} w @param {number} attempt @param {() => void} ready */
  retry(w, attempt, ready) {
    if (this.retries.has(w)) return
    this.retries.set(w, setTimeout(() => {
      this.retries.delete(w)
      ready()
    }, 300 * 2 ** (attempt - 1)))
  }

  dispose() {
    for (const timer of this.retries.values()) clearTimeout(timer)
    this.retries.clear()
  }

  /** Recheck after progress or a move. An empty or failed read at the same
   * viewport must wait for the full window instead of retrying in a loop.
   * @param {number} filled @param {boolean} moved */
  finishGap(filled, moved) {
    this.gap = false
    return filled > 0 || moved
  }
}
