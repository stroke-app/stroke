/** What opens on a cell: a box exactly as large as the cell for a short value, and one that unfolds from it for a long one. */
import { copy } from './export.ts'
import { complain } from './state.ts'
import type { Grid } from './grid.ts'

export interface ValueBox {
  grid: Grid
  /** The cell, on the grid's layer. */
  at: DOMRect
  text: string
  label: string
  /** Numbers stay at the right. */
  end?: boolean
  long?: boolean
  locked?: boolean
  placeholder?: string
  /** There is a button for NULL. */
  nullable?: boolean
  input?: (text: string) => void
  /** Closed: with the text to keep, `null` for NULL, or nothing. Then where to go from here. */
  done: (keep: string | null | undefined, rows: number, columns: number) => void
  save?: () => void
}

const make = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag)
  e.className = cls
  e.textContent = text
  return e
}
/** The widest a short value grows while it is typed. */
const WIDE = 480
const CARD = 420
/** Longer than this, a value that can only be read unfolds too. */
const SHORT = 60

export function openValue(o: ValueBox): void {
  const { grid: g, at } = o
  const area = document.createElement('textarea')
  area.autocomplete = 'off'
  area.spellcheck = false
  area.value = o.text
  area.readOnly = !!o.locked
  area.placeholder = o.placeholder ?? ''
  area.setAttribute('aria-label', o.label)
  let open = true
  const card = o.long || o.locked && (o.text.length > SHORT || o.text.includes('\n'))
  const box = card ? make('div', 'edit long') : area
  // A grid holds rows and cells, so for a screen reader the box is in one of each.
  const line = make('div', 'eh')
  const cell = make('div', 'eh')
  line.setAttribute('role', 'row')
  cell.setAttribute('role', 'gridcell')
  line.append(cell)
  cell.append(box)
  const shut = (keep: string | null | undefined, rows = 0, columns = 0) => {
    if (!open) return
    open = false
    line.remove()
    o.done(o.locked ? undefined : keep, rows, columns)
  }
  if (card) {
    const low = make('div', 'low')
    const button = (text: string, cls: string, run: () => void, title = '') => {
      const b = make('button', `b ${cls}`, text)
      b.type = 'button'
      b.title = title
      b.addEventListener('click', run)
      low.append(b)
    }
    button('Copy', 'copy', () => void copy(area.value).then(() => {
      const b = low.firstElementChild!
      b.textContent = 'Copied'
      setTimeout(() => (b.textContent = 'Copy'), 1400)
    }, (e) => complain('Not copied', e)))
    if (!o.locked && o.nullable) button('Set NULL', '', () => shut(null))
    low.append(make('span', 'gap'))
    button(o.locked ? 'Close' : 'Cancel', '', () => shut(undefined), 'Esc')
    if (!o.locked) button('Done', 'main', () => shut(area.value), 'Enter. Shift+Enter starts a new line.')
    box.append(area, low)
    // The text keeps the focus while its buttons are pressed.
    box.addEventListener('mousedown', (e) => { if (e.target !== area) e.preventDefault() })
    const w = Math.min(Math.max(at.width, CARD), g.root.clientWidth - 68)
    box.style.width = `${w}px`
    box.style.left = `${Math.max(g.root.scrollLeft + 60, Math.min(at.x, g.root.scrollLeft + g.root.clientWidth - w - 8))}px`
  } else {
    area.className = `edit${o.end ? ' num' : ''}`
    Object.assign(area.style, { left: `${at.x}px`, top: `${at.y}px`, width: `${at.width}px`, height: `${at.height}px` })
  }
  /** As large as the cell until the text needs more. */
  const fit = () => {
    if (card) {
      area.style.height = '0'
      area.style.height = `${Math.min(Math.max(area.scrollHeight, at.height), 320, g.root.clientHeight - 80)}px`
      box.style.top = `${Math.max(g.root.scrollTop + 4, Math.min(at.y, g.root.scrollTop + g.root.clientHeight - box.offsetHeight - 8))}px`
      return
    }
    area.style.width = `${at.width}px`
    if (area.scrollWidth > area.clientWidth) area.style.width = `${Math.min(WIDE, area.scrollWidth + 2)}px`
  }
  area.addEventListener('keydown', (e) => {
    e.stopPropagation()
    const mod = e.metaKey || e.ctrlKey
    if (e.key === 'Escape') shut(undefined)
    else if (e.key === 'Enter' && !e.shiftKey && !e.altKey) shut(area.value, o.locked || card && !mod ? 0 : 1)
    else if (e.key === 'Tab') shut(area.value, 0, e.shiftKey ? -1 : 1)
    else if (mod && e.key === 's') { shut(area.value); o.save?.() }
    else return
    e.preventDefault()
  })
  area.addEventListener('input', () => { fit(); o.input?.(area.value) })
  box.addEventListener('focusout', (e) => { if (!box.contains((e as FocusEvent).relatedTarget as Node | null)) shut(area.value) })
  g.layer.append(line)
  area.focus({ preventScroll: true })
  fit()
  // At the end, to go on writing. Typing without opening the cell first replaces what is in it.
  // One that can only be read is there to be copied.
  if (o.locked && !card) area.select()
  else area.setSelectionRange(area.value.length, area.value.length)
  if (card) area.scrollTop = 0
}
