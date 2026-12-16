// One heartbeat per connection. Manual and wake-up checks take the place of
// the next scheduled check, including the delayed first reading after login.
/** @param {{ping: () => Promise<unknown>, current: () => boolean,
 * hidden: () => boolean, lost: () => boolean, latency: (ms: number | null) => void,
 * failed: () => void}} options */
export function connectionHealth({ ping, current, hidden, lost, latency, failed }) {
  let stopped = false
  let generation = 0
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer, stale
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
    pending = Promise.resolve().then(() => active() ? ping() : undefined).then(
      () => { if (active()) latency(Math.round(performance.now() - start)) },
      () => { if (active()) failed() },
    ).finally(() => {
      if (!active()) return
      clearTimeout(stale)
      pending = undefined
      schedule()
    })
    return pending
  }

  function reset() {
    generation++
    clearTimeout(timer)
    clearTimeout(stale)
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
