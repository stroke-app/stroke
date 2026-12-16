import { afterEach, expect, it, vi } from 'vitest'
import { SvelteMap } from 'svelte/reactivity'
import DataTable from './DataTable.svelte'
import { flushSync, mount, unmount } from 'svelte'

// Drive the real scroll handler before each animation frame, as WebKit does.
// jsdom has no rasterizer, so count the canvas operations instead of pixels.
let grid
afterEach(() => {
  if (grid) unmount(grid)
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function renderGrid(scratchAvailable = true) {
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
  grid = mount(DataTable, {
    target: document.body,
    props: {
      columns, rows,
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
  return { scroll, copy, text, frame, el, versions }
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
