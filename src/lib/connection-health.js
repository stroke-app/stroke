// One heartbeat per connection. Manual and wake-up checks take the place of
// the next scheduled check, including the delayed first reading after login.
/** @param {{ping: () => Promise<unknown>, current: () => boolean,
 * hidden: () => boolean, lost: () => boolean, latency: (ms: number | null) => void,
 * failed: () => void, timeoutMs?: number}} options */
export function connectionHealth({ ping, current, hidden, lost, latency, failed, timeoutMs = 10_000 }) {
  let stopped = false
  let generation = 0
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer, stale, expire
  /** @type {Promise<void> | undefined} */
  let pending

  function schedule(delay = lost() ? 6000 : 30000) {
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (stopped || !current()) return
      if (hidden()) schedule()
      else void check()
    }, delay)
  }

  function check() {
    if (stopped || !current() || pending) return pending
    clearTimeout(timer)
    const id = generation
    const active = () => !stopped && generation === id && current()
    const start = performance.now()
    stale = setTimeout(() => { if (active()) latency(null) }, 3000)
    expire = timeoutMs > 0
      ? setTimeout(() => {
        if (!active()) return
        // Bound a wedged driver/probe: invalidate its generation so a late
        // reply is ignored, free `pending` for future checks, and trigger
        // recovery on the normal retry cadence.
        generation++
        clearTimeout(stale)
        clearTimeout(expire)
        pending = undefined
        failed()
        schedule()
      }, timeoutMs)
      : undefined
    pending = Promise.resolve().then(() => active() ? ping() : undefined).then(
      (result) => {
        if (!active()) return
        // Only a verified round trip proves the connection is healthy or
        // recovered. A skipped (busy pool) or unsupported (stateless HTTP)
        // check must not report fake latency or clear a lost-connection state.
        if (result === 'skipped' || result === 'unsupported') return
        latency(Math.round(performance.now() - start))
      },
      () => { if (active()) failed() },
    ).finally(() => {
      if (!active()) return
      clearTimeout(stale)
      clearTimeout(expire)
      pending = undefined
      schedule()
    })
    return pending
  }

  function reset() {
    generation++
    clearTimeout(timer)
    clearTimeout(stale)
    clearTimeout(expire)
    pending = undefined
    if (!stopped) schedule(2500)
  }

  schedule(2500)
  return {
    check, reset,
    retrySoon() { if (!stopped && !pending) schedule(6000) },
    dispose() { stopped = true; reset() },
  }
}
