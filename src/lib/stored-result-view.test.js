import { beforeEach, expect, it, vi } from 'vitest'
import { resultWindow } from '$lib/api.js'
import { StoredResultView } from './stored-result-view.js'

vi.mock('$lib/api.js', () => ({ resultWindow: vi.fn(), resultDrop: vi.fn() }))

const reads = []
const flush = () => new Promise(resolve => setImmediate(resolve))
beforeEach(() => {
  reads.length = 0
  resultWindow.mockImplementation((_, start, count) => new Promise((resolve, reject) => {
    reads.push({ start, count, finish: (length = count) => resolve(Array.from({ length }, (_, i) => [start + i])), reject })
  }))
})

function setup(count) {
  const view = new StoredResultView({ id: 'result', onrows: vi.fn(), onchange: vi.fn(), onstatus: vi.fn() })
  view.begin([], count)
  view.windowRows = 1000
  view.visible(0, 20)
  return view
}

it('keeps a final partial window resident while scrolling', async () => {
  const view = setup(555)
  reads[0].finish()
  await flush()
  for (let i = 1; i < 20; i++) view.visible(i, i + 20)
  expect(reads).toHaveLength(1)
  view.grow(600)
  expect(reads[1].count).toBe(600)
})

it('catches growth during a read without another scroll event', async () => {
  const view = setup(550)
  view.grow(800)
  view.grow(990)
  reads[0].finish()
  await flush()
  expect(reads.map(r => r.count)).toEqual([550, 990])
  reads[1].finish()
  await flush()
  expect(view.rows[989]).toEqual([989])
  expect(reads).toHaveLength(2)
})

it('keeps a replacement read busy after an obsolete read completes', async () => {
  const view = setup(9000)
  view.reorder()
  reads[0].finish()
  await flush()
  view.visible(0, 20)
  expect(reads.map(r => r.start)).toEqual([0, 1000, 0, 1000])
  expect(view.rows[0]).toBeUndefined()
})

it('keeps visible failures retryable without retrying on every scroll or clearing on prefetch', async () => {
  const view = setup(9000)
  reads[0].reject(new Error('missing'))
  reads[1].finish()
  await flush()
  view.visible(1, 21)
  expect(view.onstatus).toHaveBeenLastCalledWith({ slow: false, failed: true })
  expect(reads.filter(r => r.start === 0)).toHaveLength(1)
  view.retry()
  expect(reads.filter(r => r.start === 0)).toHaveLength(2)
  reads.at(-1).finish()
  await flush()
  expect(view.rows[0]).toEqual([0])
})

it('leaves the grid alone for offscreen read-ahead and eviction', async () => {
  const view = setup(50000)
  reads[1].finish()
  await flush()
  expect(view.onchange).not.toHaveBeenCalled()
  reads[0].finish()
  await flush()
  expect(view.onchange).toHaveBeenCalledTimes(1)
  view.visible(40000, 40020)
  expect(view.rows[0]).toBeUndefined()
  expect(view.onchange).toHaveBeenCalledTimes(1)
})

it('retries failed speculative reads once they enter the viewport', async () => {
  const view = setup(9000)
  reads[1].reject(new Error('busy'))
  await flush()
  view.visible(1, 21)
  expect(view.onstatus).not.toHaveBeenCalled()
  expect(reads.filter(r => r.start === 1000)).toHaveLength(1)
  view.visible(1000, 1020)
  reads[0].finish()
  await flush()
  expect(reads.filter(r => r.start === 1000)).toHaveLength(2)
})

it('keeps a fully supplied tail until more rows arrive', () => {
  const view = setup(555)
  view.begin([[1], [2]], 2)
  view.visible(0, 1)
  expect(reads).toHaveLength(1)
  view.grow(3)
  expect(reads[1].count).toBe(3)
  expect(view.rows[1]).toEqual([2])
})

it('offers a retry for a short read without marking the window complete', async () => {
  const view = setup(555)
  reads[0].finish(5)
  await flush()
  expect(view.failed).toBe(true)
  view.retry()
  reads[1].finish()
  await flush()
  expect(view.failed).toBe(false)
  expect(view.rows[554]).toEqual([554])
})

it('grows sparse results without losing the probe or retaining evicted slots', async () => {
  const view = new StoredResultView({ id: 'q', onrows: vi.fn(), onchange: vi.fn() })
  view.begin([[1], [2]], 2_000_000)
  const prior = view.rows
  view.grow(3_000_000)
  expect(view.rows).not.toBe(prior)
  expect(view.rows.length).toBe(3_000_000)
  expect(view.rows[1]).toEqual([2])
  expect(Object.keys(view.rows)).toEqual(['0', '1'])
  view.visible(2_900_000, 2_900_020)
  expect(Object.keys(view.rows)).toEqual([])
  view.reorder()
  expect(view.rows.length).toBe(3_000_000)
  expect(Object.keys(view.rows)).toEqual([])
})

it('rejects readAll when reordered, rerun, disposed, short-read, or aborted mid-export', async () => {
  const mk = () => {
    const v = new StoredResultView({ id: 'exp', onrows: vi.fn(), onchange: vi.fn() })
    v.begin([], 40_000)
    v.windowRows = 1000
    return v
  }
  // 1. Reorder mid-export rejects instead of mixing two sort orders.
  {
    const v = mk()
    reads.length = 0
    const p = v.readAll()
    await flush()
    expect(reads).toHaveLength(1)
    v.reorder()
    reads[0].finish()
    await expect(p).rejects.toThrow(/changed while reading/i)
  }
  // 2. Rerun (begin) mid-export rejects.
  {
    const v = mk()
    reads.length = 0
    const p = v.readAll()
    await flush()
    v.begin([], 10)
    reads[0].finish()
    await expect(p).rejects.toThrow(/changed while reading/i)
  }
  // 3. Dispose mid-export rejects.
  {
    const v = mk()
    reads.length = 0
    const p = v.readAll()
    await flush()
    v.dispose()
    reads[0].finish()
    await expect(p).rejects.toThrow(/changed while reading/i)
  }
  // 4. Short read rejects instead of silently truncating.
  {
    const v = mk()
    reads.length = 0
    const p = v.readAll()
    await flush()
    reads[0].finish(100)
    await expect(p).rejects.toThrow(/incomplete/i)
  }
  // 5. AbortSignal stops reading after the current chunk without issuing another batch.
  {
    const v = mk()
    reads.length = 0
    const controller = new AbortController()
    const p = v.readAll(undefined, { signal: controller.signal })
    await flush()
    expect(reads).toHaveLength(1)
    controller.abort()
    reads[0].finish()
    await expect(p).rejects.toThrow(/cancelled/i)
    expect(reads).toHaveLength(1)
  }
  // 6. Clean multi-chunk read succeeds when order stays stable.
  {
    const v = mk()
    reads.length = 0
    const progress = []
    const p = v.readAll((n) => progress.push(n))
    await flush()
    reads[0].finish()
    await flush()
    reads[1].finish()
    const all = await p
    expect(all).toHaveLength(40_000)
    expect(progress).toEqual([20_000, 40_000])
  }
})
