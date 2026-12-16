import { afterEach, describe, expect, it, vi } from 'vitest'
import { WindowRequests } from './window-requests.js'

describe('window requests', () => {
  afterEach(() => vi.useRealTimers())

  it('starts a deep jump ahead of an old retry while another read is running', () => {
    const view = new WindowRequests()
    view.fetching.add(1)
    expect(view.next([2, 900, 901], new Set(), 900, 900, () => false)).toBe(1)
    expect(view.next([2, 900, 901], new Set(), 900, 900, null)).toBe(1)
  })

  it('waits for seekable read-ahead, including an anchor for the queue head', () => {
    const view = new WindowRequests()
    view.fetching.add(10)
    expect(view.next([11, 12], new Set(), 10, 10, () => false)).toBe(-1)
    expect(view.next([11, 12], new Set(), 10, 10, w => w === 11)).toBe(0)
    view.fetching.clear()
    expect(view.next([11, 12], new Set(), 10, 10, () => false)).toBe(0)
  })

  it('removes completed or duplicate work so background loading can resume', () => {
    const view = new WindowRequests()
    view.fetching.add(2)
    const queue = [1, 2]
    expect(view.next(queue, new Set([1]), 1, 2, null)).toBe(-1)
    expect(queue).toEqual([])
  })

  it('blocks both prefetch and visible reads until the single retry fires', () => {
    vi.useFakeTimers()
    const view = new WindowRequests()
    const ready = vi.fn()
    view.retry(3, 2, ready)
    view.retry(3, 2, ready)
    vi.advanceTimersByTime(599)
    expect(view.busy(3)).toBe(true)
    expect(view.next([3], new Set(), 3, 3, null)).toBe(-1)
    expect(ready).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(ready).toHaveBeenCalledOnce()
    expect(view.busy(3)).toBe(false)
  })

  it('cancels retries when leaving a view', () => {
    vi.useFakeTimers()
    const old = new WindowRequests()
    const ready = vi.fn()
    old.retry(1, 1, ready)
    old.dispose()
    vi.runAllTimers()
    expect(ready).not.toHaveBeenCalled()
  })

  it('stops empty gap reads and rechecks progress or a changed viewport', () => {
    const view = new WindowRequests()
    view.gap = true
    expect(view.finishGap(0, false)).toBe(false)
    expect(view.gap).toBe(false)
    expect(view.finishGap(1, false)).toBe(true)
    expect(view.finishGap(0, true)).toBe(true)
  })
})
