import { afterEach, expect, it, vi } from 'vitest'
import { SvelteMap } from 'svelte/reactivity'
import { clearPendingChanges, savePendingChanges } from '../stores/pending-table-edits.js'
import DataTable from './DataTable.svelte'
import { flushSync, mount, unmount } from 'svelte'

// Drive the real scroll handler before each animation frame, as WebKit does.
// jsdom has no rasterizer, so count the canvas operations instead of pixels.
let grid
afterEach(() => {
  if (grid) unmount(grid)
  clearPendingChanges('test.protected')
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function renderGrid(scratchAvailable = true, props = {}) {
  const frames = new Map()
  let id = 0
  vi.stubGlobal('requestAnimationFrame', cb => { frames.set(++id, cb); return id })
  vi.stubGlobal('cancelAnimationFrame', key => frames.delete(key))
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(600)
  const text = vi.fn()
  const copy = vi.fn()
  const contexts = new WeakMap()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (_, options) {
    if (!scratchAvailable && options?.alpha === true) return null
    if (!contexts.has(this)) {
      const noop = () => {}
      const context = {
        canvas: this, __fontTracked: true, fillText: text, drawImage: copy,
        measureText: s => ({ width: String(s).length * 7 }),
        createLinearGradient: () => ({ addColorStop: noop }),
      }
      contexts.set(this, new Proxy(context, { get: (target, key) => target[key] ?? noop }))
    }
    return contexts.get(this)
  })
  const rows = Array.from({ length: 1000 }, (_, i) => [i, 'item ' + i])
  const columns = [{ name: 'id', dataType: 'int' }, { name: 'name', dataType: 'text' }]
  const versions = new SvelteMap([['data', 0], ['paint', 0]])
  let stagedWindows = () => new Set()
  grid = mount(DataTable, {
    target: document.body,
    props: {
      columns, rows, ...props,
      get stagedWindows() { return stagedWindows },
      set stagedWindows(fn) { stagedWindows = fn },
      get dataVersion() { return versions.get('data') },
      get paintVersion() { return versions.get('paint') },
    },
  })
  flushSync()
  const el = document.querySelector('[data-canvas-table]')
  function frame() {
    flushSync()
    const callbacks = [...frames.values()]
    frames.clear()
    for (const cb of callbacks) cb(performance.now())
    flushSync()
  }
  frame()
  frame()
  function scroll(top, left = 0) {
    text.mockClear()
    copy.mockClear()
    el.scrollTop = top
    el.scrollLeft = left
    el.dispatchEvent(new Event('scroll'))
    frame()
    return text.mock.calls.length
  }
  return { scroll, copy, text, frame, el, versions, stagedWindows }
}

it('copies the previous painted band on consecutive vertical scroll events', () => {
  const { scroll, copy, el } = renderGrid()
  const full = scroll(12)
  expect(full).toBeGreaterThan(10)
  const strip = scroll(24)
  expect(strip).toBeGreaterThan(0)
  expect(copy).toHaveBeenCalledTimes(2)
  expect(strip).toBeLessThan(full / 2)
  el.scrollTop = 20
  el.dispatchEvent(new Event('scroll'))
  scroll(16)
  // Both events moved the band by eight pixels altogether.
  expect(copy.mock.calls[1][6] - copy.mock.calls[0][2]).toBe(8)
  expect(copy).toHaveBeenCalledTimes(2)
  scroll(32, 10)
  expect(copy).not.toHaveBeenCalled()
})

it('repaints the full frame if a scratch surface is unavailable', () => {
  const { scroll, copy } = renderGrid(false)
  const full = scroll(12)
  expect(full).toBeGreaterThan(10)
  expect(scroll(24)).toBeGreaterThanOrEqual(full / 2)
  expect(copy).not.toHaveBeenCalled()
})

it('skips an offscreen notification and repaints on a visible change during scroll', () => {
  const { scroll, copy, text, frame, versions } = renderGrid()
  const full = scroll(12)
  text.mockClear()
  versions.set('data', 1)
  frame()
  expect(text).not.toHaveBeenCalled()
  versions.set('data', 2)
  versions.set('paint', 2)
  expect(scroll(24)).toBeGreaterThanOrEqual(full / 2)
  expect(copy).not.toHaveBeenCalled()
})

it('reuses loaded rows alongside static placeholders until the missing rows arrive', () => {
  const rows = Array.from({ length: 1000 }, (_, i) => i === 7 ? undefined : [i, 'item ' + i])
  const { scroll, copy, versions, text } = renderGrid(true, { windowed: true, rows })
  const full = scroll(12)
  const strip = scroll(24)
  expect(copy).toHaveBeenCalledTimes(2)
  expect(strip).toBeLessThan(full / 2)
  rows[7] = [7, 'arrived']
  versions.set('paint', 1)
  scroll(36)
  expect(copy).not.toHaveBeenCalled()
  expect(text.mock.calls.some(([value]) => value === 'arrived')).toBe(true)
})

it('only animates a visible loading cell and releases the scroll loop when it leaves', async () => {
  const rows = Array.from({ length: 1000 }, (_, i) => [i, 'item ' + i])
  rows[0][1] = { __strokeOversize: true, bytes: 100000, dataType: 'text' }
  const gate = Promise.withResolvers()
  const load = vi.fn(() => gate.promise)
  const { el, frame, text, scroll, copy } = renderGrid(true, { rows, onfetchcellvalue: load, onloadcellvalue: load })
  const edge = parseFloat(el.querySelector('[aria-label="Resize column name"]').style.left)
  el.querySelector('canvas').dispatchEvent(new MouseEvent('click', {
    bubbles: true, clientX: edge - 40, clientY: 42,
  }))
  expect(load).toHaveBeenCalledWith({ rowIdx: 0, colIdx: 1 })
  frame()
  text.mockClear()
  frame()
  expect(text.mock.calls.length).toBeGreaterThan(0)
  expect(text.mock.calls.length).toBeLessThan(10)
  scroll(300)
  scroll(312)
  expect(copy).toHaveBeenCalledTimes(2)
  text.mockClear()
  frame()
  expect(text).not.toHaveBeenCalled()
  // Let the scroll loop expire and its final full paint run. No further
  // frames should redraw the hidden spinner while the read is unresolved.
  vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 300)
  frame()
  frame()
  text.mockClear()
  frame()
  expect(text).not.toHaveBeenCalled()
  gate.resolve()
  await gate.promise
})

it('keeps the source windows of staged edits and deletes available after scrolling', () => {
  savePendingChanges('test.protected', new Map([
    ['109:1', { rowIdx: 109, colIdx: 1, original: 'item 109', value: 'edited' }],
  ]), new Set([113, 501]))
  const { stagedWindows, scroll } = renderGrid(true, { columnWidthsKey: 'test.protected' })
  scroll(16000)
  expect(stagedWindows(100)).toEqual(new Set([1, 5]))
})
