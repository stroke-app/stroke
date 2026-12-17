import { describe, it, expect, afterEach } from 'vitest'
import { mount, unmount, flushSync, tick } from 'svelte'
import { EditorView, BlockType } from '@codemirror/view'
import SqlEditor from './SqlEditor.svelte'

// #462: the gutter drew line 1's number a row lower for a frame while
// typing. The caret mode's lens hangs from a zero-height block widget above
// the statement's first line, and CodeMirror sizes an unmeasured block as one
// line, so the height map (which the gutter follows) put line 1 a line down
// until the next measure. jsdom never measures, so the estimate is all there
// is here: exactly the state the first frame was drawn from.

const rect = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON() {} }
if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => /** @type {any} */ ([])
if (!Range.prototype.getBoundingClientRect) Range.prototype.getBoundingClientRect = () => /** @type {any} */ (rect)

/** @type {any} */
let editor = null
afterEach(() => {
  if (editor) unmount(editor)
  editor = null
  document.body.innerHTML = ''
})

async function setup(dialect, value) {
  const target = document.createElement('div')
  document.body.appendChild(target)
  editor = mount(SqlEditor, { target, props: { dialect, value, onlens: () => {}, schemaHints: { tables: [] } } })
  flushSync()
  await tick()
  const view = /** @type {EditorView} */ (EditorView.findFromDOM(/** @type {HTMLElement} */ (target.querySelector('.cm-editor'))))
  return view
}

describe('SQL editor layout while typing', () => {
  it('keeps line 1 at the top when the caret lens appears above it', async () => {
    const view = await setup('postgres', 'SELECT 1')
    view.dispatch({ selection: { anchor: 8 } })
    flushSync()
    // The floating lens is there (the decoration the gutter accounts for)...
    expect(view.dom.querySelector('.cm-sql-lens-anchor, .cm-sql-lens-float')).not.toBe(null)
    // ...and takes no height, so line 1's text starts at the top. Before, the
    // block was estimated at a line height and the text sat one line down.
    const parts = view.viewportLineBlocks.flatMap((b) => (Array.isArray(b.type) ? b.type : [b]))
    const widget = parts.find((p) => p.type === BlockType.WidgetBefore)
    const text = parts.find((p) => p.type === BlockType.Text)
    expect(widget?.height).toBe(0)
    expect(text?.top).toBe(0)
  })

  it('offers no `;` hint on an engine without SQL', async () => {
    const view = await setup('mongodb', 'db.customers.find()')
    view.dispatch({ selection: { anchor: view.state.doc.length } })
    flushSync()
    expect(view.dom.querySelector('.cm-semi-hint')).toBe(null)
  })

  it('still offers it on SQL', async () => {
    const view = await setup('postgres', 'SELECT 1')
    view.dispatch({ selection: { anchor: 8 } })
    flushSync()
    expect(view.dom.querySelector('.cm-semi-hint')).not.toBe(null)
  })
})
