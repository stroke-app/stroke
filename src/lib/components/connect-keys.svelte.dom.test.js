import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushSync, mount, unmount } from 'svelte'
import ConnectHome from './ConnectHome.svelte'
import Onboarding from './Onboarding.svelte'
import { nextStop, onTab, tabStops } from '$lib/tab-stops.js'

/** @type {Record<string, any>[]} */
let mounted = []
beforeEach(() => {
  // jsdom lays nothing out: every element would count as hidden.
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue(/** @type {any} */ ([{}]))
  Element.prototype.scrollIntoView ??= () => {}
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})
afterEach(async () => {
  for (const c of mounted) await unmount(c)
  mounted = []
  vi.restoreAllMocks()
  document.body.replaceChildren()
  localStorage.clear()
})
/** @param {any} component @param {any} props */
function show(component, props) {
  const c = mount(component, { target: document.body, props })
  mounted.push(c)
  flushSync()
  return c
}
/** @param {EventTarget} el @param {string} key @param {KeyboardEventInit} [more] */
function press(el, key, more) {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more })
  el.dispatchEvent(e)
  flushSync()
  return e
}
const lit = () => document.querySelector('[role="option"][aria-selected="true"]')?.textContent?.trim() ?? ''

it('Tab walks the saved connections and leaves the field after the last', () => {
  const row = (/** @type {string} */ name) => ({ conn: { id: name, name, type: 'postgres' }, mark: 'postgres', kind: 'PostgreSQL', detail: '', when: '' })
  show(ConnectHome, { saved: [row('one'), row('two')], engines: [], tab: 'saved' })
  const field = /** @type {HTMLInputElement} */ (document.querySelector('input'))
  field.focus()
  expect(lit()).toContain('one')
  expect(press(field, 'Tab').defaultPrevented).toBe(true)
  expect(lit()).toContain('two')
  // Left for the page, which goes on to the buttons.
  expect(press(field, 'Tab').defaultPrevented).toBe(false)
  press(field, 'Tab', { shiftKey: true })
  expect(lit()).toContain('one')
})

it('Tab goes round the controls of a page and skips what can not be used', () => {
  document.body.innerHTML = '<div id="page"><input><div id="row"></div><button>a</button><button disabled>b</button><button tabindex="-1">c</button><button>d</button></div>'
  const page = /** @type {HTMLElement} */ (document.getElementById('page'))
  const stops = tabStops(page)
  expect(stops.map((el) => el.textContent)).toEqual(['', 'a', 'd'])
  expect(nextStop(stops, stops[2], false)).toBe(stops[0])
  expect(nextStop(stops, stops[0], true)).toBe(stops[2])
  expect(nextStop(stops, document.getElementById('row'), false)).toBe(stops[1])
  expect(nextStop(stops, document.getElementById('row'), true)).toBe(stops[0])
  page.addEventListener('keydown', /** @type {any} */ (onTab))
  stops[0].focus()
  press(stops[0], 'Tab')
  expect(document.activeElement).toBe(stops[1])
})

it('the tour ends on the page of the engine that was picked', () => {
  const onconnect = vi.fn()
  show(Onboarding, { open: true, onconnect })
  const page = /** @type {HTMLElement} */ (document.querySelector('[role="dialog"]'))
  expect(document.activeElement).toBe(page)
  press(page, 'Enter')
  press(page, 'ArrowRight') // Enter would open the browser to sign in
  expect(document.querySelector('h1')?.textContent).toBe('Add your first database')
  expect(lit()).toContain('PostgreSQL')
  press(page, 'Enter')
  expect(onconnect).toHaveBeenCalledWith('postgres')
  expect(localStorage.getItem('stroke:onboarded')).toBe('1')
})
