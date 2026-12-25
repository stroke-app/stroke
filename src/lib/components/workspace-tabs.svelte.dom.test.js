import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushSync, mount, tick, unmount } from 'svelte'
import { get } from 'svelte/store'
import StatusBar from './StatusBar.svelte'
import { activeWorkspaceId, setActiveWorkspace, workspaces } from '$lib/stores/workspaces.js'

/** @type {Record<string, any> | null} */
let bar = null
beforeEach(() => {
  Element.prototype.scrollIntoView ??= () => {}
  // jsdom has no CSS.escape, which the menu uses to find its current row.
  vi.stubGlobal('CSS', { escape: (/** @type {string} */ s) => s })
  workspaces.set([
    { id: 'default', name: 'Personal', color: 'blue', createdAt: 0 },
    { id: 'w2', name: 'Office', color: 'violet', createdAt: 1 },
    { id: 'w3', name: 'Client', color: 'green', createdAt: 2 },
  ])
  setActiveWorkspace('default')
})
afterEach(async () => {
  if (bar) await unmount(bar)
  bar = null
  document.body.replaceChildren()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
const tabs = () => /** @type {HTMLElement[]} */ ([...document.querySelectorAll('[role="tab"]')])
const rows = () => [...document.querySelectorAll('[data-command-item]')].map((el) => el.textContent?.trim())
const open = () => tabs().find((t) => t.getAttribute('aria-selected') === 'true')?.textContent?.trim()
const settle = async () => { for (let i = 0; i < 4; i++) { await tick(); await new Promise((r) => setTimeout(r, 5)) } flushSync() }

it('switches workspace with Tab from the search field, and with a click', async () => {
  const c = (/** @type {string} */ id, /** @type {string | undefined} */ workspaceId) => ({ id, name: id, type: 'postgres', workspaceId })
  const saved = [c('home-db', undefined), c('office-a', 'w2'), c('office-b', 'w2')]
  bar = mount(StatusBar, { target: document.body, props: /** @type {any} */ ({ connection: saved[0], savedConnections: saved, activeConnectionId: 'home-db', connected: true }) })
  flushSync()
  ;/** @type {HTMLElement} */ (document.querySelector('button[title^="Switch connection"]')).click()
  await settle()
  expect(tabs().map((t) => t.textContent?.trim())).toEqual(['Personal', 'Office', 'Client'])
  expect(rows()).toEqual(['home-db'])

  const field = /** @type {HTMLInputElement} */ (document.querySelector('[data-slot="menu-search"] input'))
  const press = async (/** @type {boolean} */ shiftKey) => {
    const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
    field.dispatchEvent(e)
    await settle()
    expect(e.defaultPrevented).toBe(true)
  }
  await press(false)
  expect(open()).toBe('Office')
  expect(rows()).toEqual(['office-a', 'office-b'])
  await press(true)
  await press(true)
  expect(open()).toBe('Client')
  expect(rows()).toEqual([])
  tabs()[1].click()
  await settle()
  expect(get(activeWorkspaceId)).toBe('w2')
})
