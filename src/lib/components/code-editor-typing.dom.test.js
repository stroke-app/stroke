import { describe, it, expect, afterEach } from 'vitest'
import { mount, unmount, flushSync, tick } from 'svelte'
import { StateEffect, Transaction } from '@codemirror/state'
import { completionStatus, currentCompletions } from '@codemirror/autocomplete'
import CodeEditor from './CodeEditor.svelte'

// The console flickered while typing (#462): the suggestion list closed by
// itself, and the gutter and caret jumped. These drive a real editor the way
// typing does and check that nothing reconfigures and the list holds still.

/** @type {any} */
let editor = null
afterEach(() => {
  if (editor) unmount(editor)
  editor = null
  document.body.innerHTML = ''
})

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// jsdom has no layout: give ranges an empty box so CodeMirror's measure runs.
const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON() {} }
if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => /** @type {any} */ ([])
if (!Range.prototype.getBoundingClientRect) Range.prototype.getBoundingClientRect = () => /** @type {any} */ (rect)

/** Mount a SQL console editor; returns its view and every transaction it sees. */
function setup(props) {
  const target = document.createElement('div')
  document.body.appendChild(target)
  // Copy descriptors, not values: a spread would read a getter prop once.
  const all = Object.defineProperties({ lang: 'sql', value: '' }, Object.getOwnPropertyDescriptors(props))
  editor = mount(CodeEditor, { target, props: all })
  flushSync()
  const view = editor.getView()
  /** @type {import('@codemirror/state').Transaction[]} */
  const seen = []
  const dispatch = view.dispatch.bind(view)
  view.dispatch = (...args) => {
    const tr = args.length === 1 && args[0] instanceof Transaction ? args[0] : view.state.update(...args)
    seen.push(tr)
    return dispatch(tr)
  }
  return { view, seen }
}

/** Type `text` one key at a time, as the keyboard does. */
async function type(view, text) {
  for (const ch of text) {
    const at = view.state.selection.main.head
    view.dispatch({ changes: { from: at, insert: ch }, selection: { anchor: at + 1 }, userEvent: 'input.type' })
    flushSync()
    await tick()
    await wait(5)
  }
}

describe('console editor while typing', () => {
  it('opens the column list once the columns load and keeps it open', async () => {
    let calls = 0
    let hints = { tables: ['t'], columnsByTable: {} }
    hints.loadColumns = async () => {
      calls++
      await wait(60)
      hints = { ...hints, columnsByTable: { t: [{ name: 'alpha', type: 'int4' }, { name: 'beta', type: 'text' }] } }
    }
    // A getter: the app hands the editor a new hints object once columns land.
    const { view, seen } = setup({ dialect: 'postgres', get sqlHints() { return hints } })
    await type(view, 'SELECT * FROM t WHERE t.')
    await wait(250)
    flushSync()
    expect(calls).toBe(1)
    expect(completionStatus(view.state)).toBe('active')
    expect(currentCompletions(view.state).map((c) => c.label)).toEqual(expect.arrayContaining(['alpha', 'beta']))
    // No key pressed: the list stays.
    await wait(400)
    flushSync()
    expect(completionStatus(view.state)).toBe('active')
    // Typing reconfigured nothing (a reconfigure reinstalls fields and
    // closes the list).
    const reconfigured = seen.filter((tr) => tr.effects.some((e) => e.is(StateEffect.reconfigure) || e.is(StateEffect.appendConfig)) || tr.reconfigured)
    expect(reconfigured.length).toBe(0)
  })

  it('offers no SQL on a MongoDB console and keeps mongosh suggestions open', async () => {
    const hints = { tables: ['customers', 'orders'], columnsByTable: {} }
    const { view, seen } = setup({ dialect: 'mongodb', sqlHints: hints })
    await type(view, 's')
    await wait(250)
    const labels = currentCompletions(view.state).map((c) => c.label)
    expect(labels).not.toContain('SELECT')
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '' } })
    await type(view, 'db.cus')
    await wait(250)
    flushSync()
    expect(completionStatus(view.state)).toBe('active')
    expect(currentCompletions(view.state).map((c) => c.label)).toContain('customers')
    await wait(400)
    expect(completionStatus(view.state)).toBe('active')
    expect(seen.filter((tr) => tr.reconfigured).length).toBe(0)
  })
})
