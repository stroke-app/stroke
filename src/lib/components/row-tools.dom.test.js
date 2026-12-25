import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushSync, mount, unmount } from 'svelte'
import { SvelteMap } from 'svelte/reactivity'
import RowDetailPanel from './RowDetailPanel.svelte'
import DataTable from './DataTable.svelte'
import { referencesToRow } from '../foreign-key-nav.js'

let app
beforeEach(() => localStorage.clear())
afterEach(() => {
  if (app) unmount(app)
  app = null
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const columns = [{ name: 'id', dataType: 'int' }, { name: 'name', dataType: 'text' }, { name: 'note', dataType: 'text' }]
const rows = [[1, 'Ana', 'first\nsecond'], [2, 'Ben', null], [null, 'Cleo', '']]
const orders = { fromSchema: 'public', fromTable: 'orders', fromColumns: ['customer_id'], toColumns: ['id'] }
const billed = { ...orders, fromColumns: ['billed_to'] }
const logs = { fromSchema: 'audit', fromTable: 'logs', fromColumns: ['who'], toColumns: ['id'] }

it('lists every key that points at a row', () => {
  const all = referencesToRow([orders, billed, logs, orders], 'public', columns, rows[0])
  expect(all.map((r) => [r.label, r.columns, r.empty])).toEqual([['orders', 'customer_id', false], ['orders', 'billed_to', false], ['audit.logs', 'who', false]])
  expect(referencesToRow([orders], 'public', columns, rows[2])[0].empty).toBe(true)
  expect(referencesToRow([], 'public', columns, rows[0])).toEqual([])
})

function panel(props = {}) {
  app = mount(RowDetailPanel, { target: document.body, props: { columns, rows, primaryKey: ['id'], target: { kind: 'row', rowIdx: 0 }, schema: 'public', referencedBy: [orders], onsave: vi.fn(async () => {}), ...props } })
  flushSync()
  return document.querySelector('aside')
}

it('names the row by its number in the table and opens what points at it', () => {
  const onopenreference = vi.fn()
  const el = panel({ rowNumberOffset: 100, onopenreference })
  expect(el.querySelector('header').textContent).toContain('Row 101')
  const ref = [...el.querySelectorAll('button')].find((b) => b.textContent.includes('customer_id'))
  ref.click()
  expect(onopenreference).toHaveBeenCalledWith(orders, false)
  // Three fields need no search.
  expect(el.querySelector('input[aria-label="Search fields"]')).toBeNull()
})

it('saves only what was typed, and keeps line breaks in the field', async () => {
  const onsave = vi.fn(async () => {})
  const el = panel({ onsave })
  const note = el.querySelector('textarea')
  expect(note.value).toBe('first\nsecond')
  // In and out of a field without typing used to write it back.
  note.focus(); note.blur()
  const name = [...el.querySelectorAll('input')].find((i) => i.value === 'Ana')
  name.focus(); name.blur()
  expect(onsave).not.toHaveBeenCalled()
  name.focus()
  name.value = 'Anna'
  name.dispatchEvent(new Event('input', { bubbles: true }))
  name.blur()
  await vi.waitFor(() => expect(onsave).toHaveBeenCalledWith({ rowIdx: 0, colIdx: 1, value: 'Anna' }))
  // Escape takes the typing back.
  onsave.mockClear()
  name.focus()
  name.value = 'Zoe'
  name.dispatchEvent(new Event('input', { bubbles: true }))
  name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  expect(name.value).toBe('Ana')
  await new Promise((r) => setTimeout(r, 700))
  expect(onsave).not.toHaveBeenCalled()
})

it('keeps pinned columns for each table', () => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(600)
  localStorage.setItem('stroke:colpins:c\x00public\x00users', '["name"]')
  localStorage.setItem('stroke:colpins:c\x00public\x00broken', '{')
  const state = new SvelteMap([['table', 'users'], ['pins', new Set()]])
  app = mount(DataTable, {
    target: document.body,
    props: {
      columns, rows, connectionId: 'c', schema: 'public',
      get tableName() { return state.get('table') },
      get pinnedColumns() { return state.get('pins') },
      set pinnedColumns(v) { state.set('pins', v) },
    },
  })
  flushSync()
  const pins = () => [...state.get('pins')]
  expect(pins()).toEqual(['name'])
  // The next table has none of them, and a broken entry is none either.
  state.set('table', 'orders'); flushSync()
  expect(pins()).toEqual([])
  state.set('table', 'broken'); flushSync()
  expect(pins()).toEqual([])
  state.set('table', 'users'); flushSync()
  expect(pins()).toEqual(['name'])
})
