/**
 * The rows of a table or a query. Written against the DOM and not as
 * components: scrolling moves a small set of row elements around and writes
 * only the text that changed, so 10 rows and 100,000 rows scroll the same.
 * Rows and columns off screen don't exist.
 */
import { effect } from '@preact/signals'
import type { Cell, Sort } from '../src/protocol.ts'
import type { CellRef } from './live.ts'
import { ICONS } from './icons.ts'
import { hold, isMac } from './parts.tsx'
import { worn } from './theme.ts'

export interface GridColumn {
  name: string
  type: string
  key?: boolean
  /** Points at another table. */
  ref?: boolean
  readonly?: boolean
  comment?: string
}
export interface Pos { r: number; c: number }
export interface Range { r0: number; r1: number; c0: number; c1: number }
/** Someone else, placed on this grid. */
export interface Mark { id: number; name: string; color: string; cell: Pos | null; pointer: (Pos & { fx: number; fy: number }) | null; typing: string | null }

export interface GridSource {
  /** Rows there are now; more may come after `more()`. */
  count(): number
  cell(r: number, c: number): Cell | undefined
  /** `e` edited, `n` new, `x` to be deleted, `cut` only the start of it is here. */
  state?(r: number, c: number): string
  label?(r: number): string
  /** What to show in a new row where nothing was typed. */
  blank?(c: number): string
}
export interface GridEvents {
  /** The end is near. */
  more?(): void
  move?(p: Pos | null, range: Range | null): void
  sort?(column: number, add: boolean): void
  /** Start editing. `key` is what was typed to start it. */
  edit?(p: Pos, box: DOMRect, key?: string): void
  clear?(range: Range): void
  paste?(at: Pos, cells: string[][]): void
  /** To what a cell points at: shown under the rows, or opened. */
  follow?(p: Pos, open: boolean): void
  /** The button on the cell under the pointer. */
  copy?(p: Pos): void
  menu?(at: { x: number; y: number }, p: Pos | null, header?: number): void
  key?(e: KeyboardEvent, p: Pos | null): boolean | void
  pointer?(p: (Pos & { fx: number; fy: number }) | null): void
}

const HEAD = 30
/** The least room for row numbers. */
const GUTTER = 52
/** Rows and columns kept past each edge, so a fast scroll shows text and not gaps. */
const EXTRA_ROWS = 8

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent?: Element) => {
  const e = document.createElement(tag)
  e.className = cls
  parent?.append(e)
  return e
}

/** Writes in the text that is there. To take it out and put another in costs the browser several times as much. */
const put = (e: Element, text: string) => {
  const t = e.firstChild as Text | null
  if (!t) e.append(text)
  else if (t.data !== text) t.data = text
}

export const show = (v: Cell | undefined): string => (v === null || v === undefined ? 'NULL' : typeof v === 'string' ? v : String(v))
const isNumber = (v: Cell | undefined) => typeof v === 'number' || (typeof v === 'string' && v.length < 40 && /^-?\d+(\.\d+)?$/.test(v))

interface Row {
  root: HTMLDivElement
  num: HTMLDivElement
  cells: HTMLDivElement[]
  /** Cells of columns that stay at the left. They live with the row's number. */
  pins: HTMLDivElement[]
  /** Where each cell is and how wide, so that only what changed is written. */
  x: number[]
  w: number[]
  at: number
}

export class Grid {
  root: HTMLDivElement
  private head: HTMLDivElement
  private body: HTMLDivElement
  private rows: Row[] = []
  private frame = 0
  private focusBox: HTMLDivElement
  private rangeBox: HTMLDivElement
  private refBtn: HTMLButtonElement
  private lit?: HTMLElement
  private marks: HTMLDivElement
  /** The row numbers. One element that stays at the left edge, and not one for each row: the browser places each of those again in every frame. */
  private side: HTMLDivElement
  private observer: ResizeObserver
  private height = 0
  /** How high a row is, and how wide a letter: both change with the look. */
  private row = 0
  private letter = 0
  private pen = document.createElement('canvas').getContext('2d')!
  private gutter = GUTTER
  /** Columns somebody gave a width. */
  private sized = new Set<number>()
  private unlook: () => void
  private place = [0, 0] as [number, number]
  private width = 0

  columns: GridColumn[] = []
  /** Column numbers in the order shown. */
  order: number[] = []
  widths: number[] = []
  private left: number[] = []
  /** Columns of numbers, which stand at the right. */
  numeric: boolean[] = []
  private sorts: Sort[] = []
  /** How many of `order` stay at the left while the rest scrolls, and where they end. */
  private pins = 0
  private pinned = new Set<number>()
  private hidden = new Set<number>()
  private edge = GUTTER
  private copyBtn: HTMLButtonElement
  private over: Pos | null = null
  private src: GridSource = { count: () => 0, cell: () => null }
  private on: GridEvents
  focus: Pos | null = null
  private anchor: Pos | null = null
  private c0 = 0
  private c1 = -1
  private dirty = true

  constructor(host: HTMLElement, on: GridEvents, label: string) {
    this.on = on
    this.root = el('div', 'grid', host)
    this.root.tabIndex = 0
    this.root.setAttribute('role', 'grid')
    this.root.setAttribute('aria-label', label)
    this.root.setAttribute('aria-multiselectable', 'true')
    this.head = el('div', 'gh', this.root)
    this.head.setAttribute('role', 'row')
    this.body = el('div', 'gb', this.root)
    this.rangeBox = el('div', 'gr', this.body)
    this.focusBox = el('div', 'gf', this.body)
    this.refBtn = el('button', 'gl', this.body)
    this.refBtn.type = 'button'
    this.refBtn.tabIndex = -1
    this.refBtn.title = `Show the row this points at. ${isMac ? '⌘' : 'Ctrl+'}click opens it.`
    this.refBtn.setAttribute('aria-label', 'Show the row this points at')
    this.refBtn.innerHTML = `<svg viewBox="0 0 24 24"><path d="${ICONS['external-link']}"/></svg>`
    this.copyBtn = el('button', 'gl cp', this.body)
    this.copyBtn.type = 'button'
    this.copyBtn.tabIndex = -1
    this.copyBtn.hidden = true
    this.copyBtn.title = 'Copy'
    this.copyBtn.setAttribute('aria-label', 'Copy this value')
    this.copyBtn.innerHTML = `<svg viewBox="0 0 24 24"><path d="${ICONS.copy}"/></svg>`
    this.marks = el('div', 'gm', this.body)
    this.side = el('div', 'gs', this.body)
    this.side.setAttribute('aria-hidden', 'true')
    // Links show themselves while the key that opens them is held.
    const held = (e: MouseEvent | KeyboardEvent) => this.root.classList.toggle('mod', isMac ? e.metaKey : e.ctrlKey)
    this.root.addEventListener('pointermove', (e) => {
      held(e)
      if (!on.copy || e.buttons || e.pointerType !== 'mouse') return
      const p = (e.target as Element).closest('.gh,.gn,.edit') ? null : this.at(e)
      if (p?.r !== this.over?.r || p?.c !== this.over?.c) { this.over = p; this.drawCopy() }
    })
    this.root.addEventListener('pointerleave', () => { this.root.classList.remove('mod'); this.over = null; this.drawCopy() })
    this.root.addEventListener('keydown', held)
    this.root.addEventListener('keyup', held)
    this.root.addEventListener('scroll', () => {
      if (this.over) { this.over = null; this.drawCopy() }
      if (this.root.clientHeight) this.place = [this.root.scrollTop, this.root.scrollLeft]
      this.queue()
    }, { passive: true })
    this.root.addEventListener('mousedown', this.down)
    this.root.addEventListener('dblclick', this.dbl)
    this.root.addEventListener('contextmenu', this.context)
    this.root.addEventListener('keydown', this.key)
    // On the document: with nothing selected as text, a browser may send these to the body.
    document.addEventListener('copy', this.copyEvent)
    document.addEventListener('paste', this.pasteEvent)
    if (on.pointer) {
      let last = 0
      this.root.addEventListener('mousemove', (e) => {
        if (e.timeStamp - last < 40) return
        last = e.timeStamp
        const p = this.at(e)
        if (!p) return
        const b = this.box(p)
        const o = this.body.getBoundingClientRect()
        on.pointer!({ ...p, fx: (e.clientX - o.left - b.x) / b.w, fy: (e.clientY - o.top - b.y) / this.row })
      })
      this.root.addEventListener('mouseleave', () => on.pointer!(null))
    }
    this.observer = new ResizeObserver(() => {
      // Hidden behind another tab, and back: the browser may have scrolled it to the top.
      if (!this.height && this.root.clientHeight) this.root.scrollTo(this.place[1], this.place[0])
      this.height = this.root.clientHeight
      this.width = this.root.clientWidth
      this.now()
    })
    this.observer.observe(this.root)
    this.unlook = effect(() => {
      worn.value
      const { pen } = this
      const style = getComputedStyle(this.root)
      pen.font = `${style.fontSize} ${style.fontFamily}`
      const letter = pen.measureText('0'.repeat(20)).width / 20 || 7.2
      const row = Math.max(16, Math.round(parseFloat(style.getPropertyValue('--row'))) || 30)
      if (row === this.row && letter === this.letter) return
      const top = this.root.scrollTop / (this.row || row)
      this.row = row
      const was = this.letter
      this.letter = letter
      if (was) {
        // Columns keep the width somebody gave them, at the new size.
        this.widths = this.widths.map((w) => Math.round((w * letter) / was))
        this.layout()
        this.refresh()
        this.root.scrollTop = top * row
        this.now()
      }
    })
  }

  destroy(): void {
    this.observer.disconnect()
    this.unlook()
    document.removeEventListener('copy', this.copyEvent)
    document.removeEventListener('paste', this.pasteEvent)
    cancelAnimationFrame(this.frame)
    this.root.remove()
  }

  /** Other columns, or another query: measure again and start at the top. With `grow`, columns only get wider, for the next page of the same rows. */
  setData(columns: GridColumn[], src: GridSource, keepPlace = false, grow = false): void {
    const same = columns.length === this.columns.length && columns.every((c, i) => c.name === this.columns[i]!.name)
    const measured = this.src.count() > 0
    const waited = !this.columns.length && src.count() > 0
    this.columns = columns
    this.src = src
    if (!same) { this.hidden.clear(); this.pinned.clear(); this.arrange(); this.sized.clear() }
    if (!same || grow || (!measured && src.count())) this.measure(same && grow)
    if (!keepPlace) {
      this.root.scrollTop = 0
      if (!same) this.root.scrollLeft = 0
      this.focus = this.anchor = null
    }
    this.refresh()
    if (waited && this.early.length) this.late()
  }

  setSort(s: Sort[]): void {
    this.sorts = s
    this.dirty = true
    this.queue()
  }

  setHidden(hidden: Set<number>): void {
    this.hidden = hidden
    this.arrange()
    this.focus = this.anchor = null
    this.layout()
    this.refresh()
  }
  /** Columns that stay at the left. */
  setPinned(pinned: Set<number>): void {
    this.pinned = pinned
    this.root.classList.toggle('pins', pinned.size > 0)
    const at = this.focus && { r: this.focus.r, c: this.order[this.focus.c]! }
    this.arrange()
    this.layout()
    this.focus = this.anchor = at && { r: at.r, c: Math.max(0, this.order.indexOf(at.c)) }
    for (const row of this.rows) for (const c of row.pins.splice(0)) c.remove()
    this.refresh()
  }
  private arrange() {
    const all = this.columns.map((_, i) => i).filter((i) => !this.hidden.has(i))
    this.order = [...all.filter((i) => this.pinned.has(i)), ...all.filter((i) => !this.pinned.has(i))]
    this.pins = all.filter((i) => this.pinned.has(i)).length
  }

  /** Rows were added or changed: draw what is on screen again. Now and not in the next frame, or a click in between would land on a row that isn't the one on screen. */
  refresh(): void {
    this.dirty = true
    const n = this.src.count()
    if (this.focus && this.focus.r >= n) this.focus = this.anchor = null
    this.body.style.height = `${n * this.row}px`
    // Wider for long row numbers.
    const gutter = Math.max(GUTTER, Math.ceil((n ? this.name(n - 1).length : 0) * this.letter + 14))
    if (gutter !== this.gutter) {
      this.gutter = gutter
      this.root.style.setProperty('--gutter', `${gutter}px`)
      this.layout()
    }
    this.root.setAttribute('aria-rowcount', String(n))
    this.root.setAttribute('aria-colcount', String(this.order.length))
    this.now()
  }

  private name = (r: number) => this.src.label?.(r) ?? String(r + 1)

  private queue() {
    this.frame ||= requestAnimationFrame(() => this.now())
  }

  private now() {
    cancelAnimationFrame(this.frame)
    this.frame = 0
    this.draw()
  }

  /** How wide a text is. Digits are all as wide as a zero here, which a canvas doesn't know. */
  private wide(text: string): number {
    return this.pen.measureText(text.replace(/\d/g, '0')).width
  }

  private measure(grow = false) {
    const rows = Math.min(50, this.src.count())
    const [widths, numeric] = grow ? [this.widths, this.numeric] : [[], []]
    this.numeric = []
    this.widths = this.columns.map((c, i) => {
      let most = 0
      let numbers = rows > 0
      let any = false
      for (let r = 0; r < rows; r++) {
        const v = this.src.cell(r, i)
        if (v === null || v === undefined) continue
        any = true
        most = Math.max(most, this.wide(show(v).slice(0, 60)))
        if (numbers && !isNumber(v)) numbers = false
      }
      this.numeric[i] = grow && !any ? !!numeric[i] : numbers && any && !/char|text|uuid/.test(c.type)
      if (this.sized.has(i) && widths[i]) return widths[i]
      const head = this.wide(c.name) * 1.04 + Math.min(110, this.wide(c.type)) + (c.key ? 16 : 0) + 42
      return Math.ceil(Math.max(widths[i] ?? 76, Math.min(50 * this.letter, Math.max(head, most * 1.02 + 24))))
    })
    this.layout()
  }

  private layout() {
    let x = this.gutter
    this.left = this.order.map((c) => {
      const l = x
      x += this.widths[c]!
      return l
    })
    this.left.push(x)
    this.edge = this.left[this.pins]!
    this.body.style.width = this.head.style.width = `${x}px`
    this.dirty = true
  }

  private draw() {
    // Not measured yet, or behind another tab. The observer draws it as soon as it has a size.
    if (!this.height) return
    const { scrollTop, scrollLeft } = this.root
    const n = this.src.count()
    const cols = this.order.length
    // Columns on screen, by their left edges.
    let c0 = this.pins
    while (c0 < cols - 1 && this.left[c0 + 1]! < scrollLeft + this.edge) c0++
    let c1 = c0
    while (c1 < cols - 1 && this.left[c1 + 1]! < scrollLeft + this.width) c1++
    if (c0 !== this.c0 || c1 !== this.c1 || this.dirty) {
      this.c0 = c0
      this.c1 = c1
      this.dirty = true
      this.drawHead()
    }
    const r0 = Math.max(0, Math.floor(scrollTop / this.row) - EXTRA_ROWS)
    const r1 = Math.min(n - 1, Math.ceil((scrollTop + this.height) / this.row) + EXTRA_ROWS)
    const want = Math.ceil(this.height / this.row) + EXTRA_ROWS * 2 + 2
    while (this.rows.length < want) {
      const root = el('div', 'gw', this.body)
      root.setAttribute('role', 'row')
      const num = el('div', 'gn', this.side)
      root.hidden = num.hidden = true
      this.rows.push({ root, num, cells: [], pins: [], x: [], w: [], at: -1 })
    }
    // A row keeps its element while it is on screen: row 7 is always slot 7.
    for (let r = r0; r <= r1; r++) {
      const slot = this.rows[r % this.rows.length]!
      if (slot.at !== r || this.dirty) this.drawRow(slot, r)
    }
    for (const s of this.rows) {
      if (s.at >= 0 && (s.at < r0 || s.at > r1)) {
        s.root.hidden = s.num.hidden = true
        s.at = -1
      }
    }
    this.dirty = false
    this.drawFocus()
    if (this.on.more && (n - r1) * this.row < this.height * 3) queueMicrotask(this.on.more)
  }

  private drawHead() {
    const h = this.head
    h.textContent = ''
    const corner = el('div', 'gn', h)
    corner.title = 'Select all'
    // Those that stay are in the corner, which stays too.
    for (const i of [...Array(this.pins).keys(), ...Array.from({ length: Math.max(0, Math.min(this.c1, this.order.length - 1) - this.c0 + 1) }, (_, n) => this.c0 + n)]) {
      const at = this.order[i]!
      const c = this.columns[at]!
      const d = el('div', 'gc', i < this.pins ? corner : h)
      d.setAttribute('role', 'columnheader')
      d.setAttribute('aria-colindex', String(i + 1))
      d.style.left = `${this.left[i]}px`
      d.style.width = `${this.widths[at]}px`
      d.dataset.h = String(i)
      d.title = `${c.name}${c.type ? `  ${c.type}` : ''}${c.comment ? `\n${c.comment}` : ''}`
      if (c.key) el('i', 'pk', d).innerHTML = '<svg viewBox="0 0 24 24"><path d="M2.6 17.4A2 2 0 0 0 2 18.8V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.2a2 2 0 0 0 1.4-.6l.8-.8a6.5 6.5 0 1 0-4-4z"/></svg>'
      el('b', '', d).textContent = c.name
      if (c.type) el('small', '', d).textContent = c.type
      const s = this.sorts.findIndex((x) => x.column === c.name)
      if (s >= 0) {
        d.setAttribute('aria-sort', this.sorts[s]!.dir === 'asc' ? 'ascending' : 'descending')
        el('em', '', d).textContent = (this.sorts[s]!.dir === 'asc' ? '↑' : '↓') + (this.sorts.length > 1 ? s + 1 : '')
      }
      el('span', 'gz', d).dataset.z = String(i)
    }
  }

  private drawRow(row: Row, r: number) {
    row.at = r
    row.root.hidden = row.num.hidden = false
    row.root.style.transform = row.num.style.transform = `translateY(${r * this.row}px)`
    row.root.setAttribute('aria-rowindex', String(r + 1))
    const name = this.name(r)
    put(row.num, name)
    const state = this.src.state
    let changed = ''
    let i = 0
    const write = (c: HTMLDivElement, at: number) => {
      const v = this.src.cell(r, at)
      const st = state ? state(r, at) : ''
      if (st) changed = st.includes('n') ? 'n' : st.includes('x') ? 'x' : changed
      const text = v === undefined ? (st.includes('n') ? (this.src.blank?.(at) ?? '') : '') : v === null ? 'NULL' : v === '' ? '' : show(v).slice(0, 400).replace(/\s*\n\s*/g, ' ↵ ')
      put(c, text)
      const cls = `gc${v === null || v === undefined ? ' nil' : ''}${this.numeric[at] ? ' num' : ''}${this.columns[at]!.ref && v != null ? ' ref' : ''}${typeof v === 'string' && /^https?:\/\/\S+$/.test(v) ? ' url' : ''}${text === 'required' && v === undefined ? ' need' : ''}${st ? ` s-${st.split('').join(' s-')}` : ''}`
      if (c.className !== cls) c.className = cls
      c.hidden = false
    }
    for (let k = 0; k < this.pins; k++) {
      const at = this.order[k]!
      const c = (row.pins[k] ??= el('div', 'gc', row.num))
      write(c, at)
      c.style.left = `${this.left[k]}px`
      c.style.width = `${this.widths[at]}px`
    }
    for (let k = this.c0; k <= this.c1 && k < this.order.length; k++, i++) {
      const at = this.order[k]!
      let c = row.cells[i]
      if (!c) {
        c = el('div', 'gc', row.root)
        c.setAttribute('role', 'gridcell')
        row.cells.push(c)
      }
      write(c, at)
      const [x, w] = [this.left[k]!, this.widths[at]!]
      if (row.x[i] !== x) c.style.left = `${(row.x[i] = x)}px`
      if (row.w[i] !== w) c.style.width = `${(row.w[i] = w)}px`
    }
    for (; i < row.cells.length; i++) row.cells[i]!.hidden = true
    const cls = `gw${r % 2 ? ' odd' : ''}${changed ? ` r-${changed}` : ''}`
    if (row.root.className !== cls) { row.root.className = cls; row.num.className = `gn${r % 2 ? ' odd' : ''}` }
  }

  private box(p: Pos) {
    return { x: this.left[p.c]! + (p.c < this.pins ? this.root.scrollLeft : 0), y: p.r * this.row, w: this.widths[this.order[p.c]!]!, h: this.row }
  }

  get range(): Range | null {
    if (!this.focus) return null
    const a = this.anchor ?? this.focus
    const b = this.focus
    return { r0: Math.min(a.r, b.r), r1: Math.max(a.r, b.r), c0: Math.min(a.c, b.c), c1: Math.max(a.c, b.c) }
  }

  private drawCopy() {
    const p = this.over
    this.copyBtn.hidden = !p || p.c < this.pins || (!this.refBtn.hidden && p.r === this.focus?.r && p.c === this.focus.c) || this.src.cell(p.r, this.order[p.c]!) == null
    if (this.copyBtn.hidden || !p) return
    const b = this.box(p)
    this.copyBtn.style.transform = `translate(${this.numeric[this.order[p.c]!] ? b.x + 4 : b.x + b.w - 26}px,${b.y + (this.row - 22) / 2}px)`
  }

  private drawFocus() {
    const f = this.focus
    const g = this.range
    this.focusBox.hidden = !f || f.c < this.pins
    this.rangeBox.hidden = !g || (g.r0 === g.r1 && g.c0 === g.c1)
    const ref = f && f.c >= this.pins && this.on.follow && this.columns[this.order[f.c]!]?.ref && this.src.cell(f.r, this.order[f.c]!) != null
    this.refBtn.hidden = !ref
    const many = !!g && !this.rangeBox.hidden
    for (const s of this.rows) {
      const at = !!f && s.at === f.r
      s.root.classList.toggle('at', at && !many)
      s.num.classList.toggle('at', at)
      const within = many && s.at >= g.r0 && s.at <= g.r1
      s.root.classList.toggle('in', within)
      s.num.classList.toggle('in', within)
      s.pins.forEach((c, k) => c.classList.toggle('sel', at && f.c === k || within && k >= g!.c0 && k <= g!.c1))
    }
    const on = f && this.rows.find((s) => s.at === f.r)
    const lit = on ? (f.c < this.pins ? on.pins[f.c] : on.cells[f.c - this.c0]) : undefined
    if (lit !== this.lit) {
      this.lit?.removeAttribute('aria-selected')
      lit?.setAttribute('aria-selected', 'true')
      this.lit = lit
    }
    for (const h of this.head.querySelectorAll<HTMLElement>('[data-h]')) h.classList.toggle('in', !!g && Number(h.dataset.h) >= g.c0 && Number(h.dataset.h) <= g.c1)
    if (!f || !g) return
    const place = (e: HTMLElement, x: number, y: number, w: number, h: number) => {
      e.style.transform = `translate(${x}px,${y}px)`
      e.style.width = `${w}px`
      e.style.height = `${h}px`
    }
    const b = this.box(f)
    place(this.focusBox, b.x, b.y, b.w, b.h)
    if (ref) this.refBtn.style.transform = `translate(${this.numeric[this.order[f.c]!] ? b.x + 4 : b.x + b.w - 26}px,${b.y + (this.row - 22) / 2}px)`
    const x0 = this.left[Math.max(g.c0, this.pins)]!
    if (!this.rangeBox.hidden) place(this.rangeBox, x0, g.r0 * this.row, Math.max(0, this.left[g.c1 + 1]! - x0), (g.r1 - g.r0 + 1) * this.row)
    this.drawCopy()
  }

  /** Moves the focus, and with `extend` the other end of the selection stays. */
  go(p: Pos | null, extend = false, scroll = true): void {
    const n = this.src.count()
    p = p && n && this.order.length ? { r: Math.max(0, Math.min(n - 1, p.r)), c: Math.max(0, Math.min(this.order.length - 1, p.c)) } : null
    this.anchor = p && extend ? (this.anchor ?? this.focus) : p
    this.focus = p
    if (p && scroll) this.reveal(p)
    this.drawFocus()
    this.on.move?.(p, this.range)
  }

  private reveal(p: Pos) {
    const b = this.box(p)
    const { root } = this
    const room = this.height - HEAD
    if (b.y < root.scrollTop) root.scrollTop = b.y
    else if (b.y + this.row > root.scrollTop + room) root.scrollTop = b.y + this.row - room
    if (p.c < this.pins) return
    if (b.x - this.edge < root.scrollLeft) root.scrollLeft = b.x - this.edge
    else if (b.x + b.w > root.scrollLeft + this.width) root.scrollLeft = Math.min(b.x - this.edge, b.x + b.w - this.width)
  }

  selectRows(a: number, b: number): void {
    if (!this.src.count()) return
    this.anchor = { r: a, c: 0 }
    this.focus = { r: b, c: this.order.length - 1 }
    this.drawFocus()
    this.on.move?.(this.focus, this.range)
  }

  private at(e: MouseEvent): Pos | null {
    const b = this.body.getBoundingClientRect()
    const r = Math.floor((e.clientY - b.top) / this.row)
    if (r < 0 || r >= this.src.count() || this.inGutter(e)) return null
    const [c, x] = this.column(e.clientX)
    return x < this.left[this.order.length]! ? { r, c } : null
  }

  /** The column at a place on the screen. Those that stay cover the ones that scroll under them. */
  private column(clientX: number): [number, number] {
    const seen = clientX - this.root.getBoundingClientRect().left
    const x = seen < this.edge ? seen : seen + this.root.scrollLeft
    let c = this.order.length - 1
    while (c > 0 && this.left[c]! > x) c--
    return [c, x]
  }

  /** The cell nearest to a place on the screen. */
  private under(x: number, y: number): Pos {
    const b = this.body.getBoundingClientRect()
    const [c] = this.column(x)
    return { r: Math.max(0, Math.min(this.src.count() - 1, Math.floor((y - b.top) / this.row))), c }
  }

  /** On the row numbers, which stay at the left edge. */
  private inGutter = (e: MouseEvent) => e.clientX - this.root.getBoundingClientRect().left < this.gutter

  private down = (e: MouseEvent) => {
    const t = e.target as HTMLElement
    if (t.dataset.z) return this.resize(e, Number(t.dataset.z))
    const button = t.closest('.gl')
    if (button) {
      e.preventDefault()
      if (e.button) return
      if (button === this.copyBtn) this.over && this.on.copy?.(this.over)
      else if (this.focus) this.on.follow?.(this.focus, isMac ? e.metaKey : e.ctrlKey)
      return
    }
    if (e.button !== 0 || t.closest('.edit')) return
    // Whatever is being typed elsewhere is finished before the row under it changes.
    this.root.focus({ preventScroll: true })
    const h = t.closest<HTMLElement>('[data-h]')
    if (h) return this.on.sort?.(this.order[Number(h.dataset.h)]!, e.shiftKey)
    if (t.closest('.gh')) return this.src.count() ? this.selectRows(0, this.src.count() - 1) : undefined
    const gutter = this.inGutter(e)
    const row = (m: MouseEvent) => Math.max(0, Math.min(this.src.count() - 1, Math.floor((m.clientY - this.body.getBoundingClientRect().top) / this.row)))
    const p = gutter ? null : this.at(e)
    if (!gutter && !p) return this.go(null)
    // With the key for links: to the row it points at, or to the address in it.
    if (p && (e.altKey || (isMac ? e.metaKey : e.ctrlKey))) {
      const v = this.src.cell(p.r, this.order[p.c]!)
      this.go(p)
      if (this.columns[this.order[p.c]!]!.ref && v != null) return this.on.follow?.(p, true)
      if (typeof v === 'string' && /^https?:\/\/\S+$/.test(v)) window.open(v, '_blank', 'noopener,noreferrer')
      return
    }
    const from = gutter ? (e.shiftKey && this.anchor ? this.anchor.r : row(e)) : 0
    if (gutter) this.selectRows(from, row(e))
    else this.go(p, e.shiftKey, true)
    // Hold and drag selects a block, or whole rows from the numbers. Past an edge
    // the rows go by under it, faster the further out the pointer is.
    let m = e
    let frame = 0
    let was = performance.now()
    const step = (now: number) => {
      const b = this.root.getBoundingClientRect()
      const past = (v: number, lo: number, hi: number) => (v < lo ? v - lo : v > hi ? v - hi : 0)
      const dy = past(m.clientY, b.top + HEAD, b.top + this.height)
      const dx = gutter ? 0 : past(m.clientX, b.left + this.gutter, b.left + this.width)
      const t = Math.min(50, now - was) / 1000
      was = now
      if (dy) this.root.scrollTop += Math.sign(dy) * Math.min(2400, 120 + Math.abs(dy) * 14) * t
      if (dx) this.root.scrollLeft += Math.sign(dx) * Math.min(1800, 120 + Math.abs(dx) * 10) * t
      const x = Math.max(b.left + (gutter ? 0 : this.gutter), Math.min(b.left + this.width - 1, m.clientX))
      const y = Math.max(b.top + HEAD, Math.min(b.top + this.height - 1, m.clientY))
      const q = this.under(x, y)
      if (gutter) { if (q.r !== this.focus?.r) this.selectRows(from, q.r) }
      else if (this.focus && (q.r !== this.focus.r || q.c !== this.focus.c)) this.go(q, true, false)
      frame = dx || dy ? requestAnimationFrame(step) : 0
    }
    const move = (n: MouseEvent) => {
      m = n
      if (!frame) { was = performance.now(); frame = requestAnimationFrame(step) }
    }
    const up = () => {
      // The last place it was, when it is let go before the next frame.
      if (frame) { cancelAnimationFrame(frame); step(was); cancelAnimationFrame(frame) }
      removeEventListener('mousemove', move)
      removeEventListener('mouseup', up)
    }
    addEventListener('mousemove', move)
    addEventListener('mouseup', up)
  }

  private dbl = (e: MouseEvent) => {
    const z = (e.target as HTMLElement).dataset.z
    if (z) return this.fit(this.order[Number(z)]!)
    const p = this.at(e)
    if (p && !(e.target as HTMLElement).closest('.edit,.gh')) this.startEdit(p)
  }

  /** As wide as what is loaded needs. */
  fit(c: number): void {
    let most = 0
    for (let r = 0; r < Math.min(2000, this.src.count()); r++) most = Math.max(most, this.wide(show(this.src.cell(r, c)).slice(0, 200)))
    this.sized.add(c)
    this.widths[c] = Math.round(Math.max(60, Math.min(900, Math.max(this.wide(this.columns[c]!.name) * 1.04 + 40, most * 1.02 + 24))))
    this.layout()
    this.queue()
  }

  startEdit(p: Pos, key?: string): void {
    if (!this.on.edit) return
    this.reveal(p)
    this.draw()
    const b = this.box(p)
    this.on.edit(p, new DOMRect(b.x, b.y, b.w, b.h), key)
  }

  private context = (e: MouseEvent) => {
    if (!this.on.menu || (e.target as HTMLElement).closest('.edit')) return
    e.preventDefault()
    const h = (e.target as HTMLElement).closest<HTMLElement>('[data-h]')
    if (h) return this.on.menu({ x: e.clientX, y: e.clientY }, null, this.order[Number(h.dataset.h)]!)
    const p = this.inGutter(e) ? { r: Math.floor((e.clientY - this.body.getBoundingClientRect().top) / this.row), c: 0 } : this.at(e)
    if (!p || p.r >= this.src.count()) return
    const g = this.range
    const inside = g && p.r >= g.r0 && p.r <= g.r1 && p.c >= g.c0 && p.c <= g.c1
    if (!inside) this.inGutter(e) ? this.selectRows(p.r, p.r) : this.go(p)
    this.on.menu({ x: e.clientX, y: e.clientY }, p)
  }

  private resize(e: MouseEvent, i: number) {
    e.preventDefault()
    const c = this.order[i]!
    const x0 = e.clientX
    const w0 = this.widths[c]!
    this.sized.add(c)
    const free = hold(this.root, 'col-resize')
    const move = (m: MouseEvent) => {
      this.widths[c] = Math.max(48, w0 + m.clientX - x0)
      this.layout()
      this.queue()
    }
    const up = () => {
      removeEventListener('mousemove', move)
      removeEventListener('mouseup', up)
      free()
    }
    addEventListener('mousemove', move)
    addEventListener('mouseup', up)
  }

  /** Keys pressed while the rows are on their way. They count once the rows are here, if that is soon. */
  private early: KeyboardEvent[] = []
  private late() {
    const keys = this.early
    this.early = []
    for (const k of keys) if (performance.now() - k.timeStamp < 1500) this.root.dispatchEvent(new KeyboardEvent('keydown', { key: k.key, code: k.code, shiftKey: k.shiftKey, bubbles: true }))
  }

  private key = (e: KeyboardEvent) => {
    if (e.target !== this.root) return
    if (!this.columns.length && /^(Arrow(Up|Down|Left|Right)|Enter|Home|End|Page(Up|Down))$/.test(e.key) && !e.altKey && !e.ctrlKey && !e.metaKey) {
      this.early = [...this.early.slice(-15), e]
      return e.preventDefault()
    }
    const f = this.focus
    if (this.on.key?.(e, f)) return e.preventDefault()
    const mod = e.metaKey || e.ctrlKey
    const n = this.src.count()
    if (mod && e.key === 'a') {
      if (n) this.selectRows(0, n - 1)
      return e.preventDefault()
    }
    const jump = Math.max(1, Math.floor((this.height - HEAD) / this.row) - 1)
    const last = this.order.length - 1
    const steps: Record<string, [number, number] | undefined> = {
      ArrowDown: mod ? [n, 0] : [1, 0], ArrowUp: mod ? [-n, 0] : [-1, 0], ArrowRight: mod ? [0, last] : [0, 1], ArrowLeft: mod ? [0, -last] : [0, -1],
      PageDown: [jump, 0], PageUp: [-jump, 0], Home: mod ? [-n, -last] : [0, -last], End: mod ? [n, last] : [0, last],
    }
    const s = steps[e.key]
    if (s) {
      e.preventDefault()
      return f ? this.go({ r: f.r + s[0], c: f.c + s[1] }, e.shiftKey) : this.go({ r: 0, c: 0 })
    }
    if (!f || mod) return
    if (e.key === 'Tab') {
      // Tab leaves the grid at its ends, so the keyboard is never stuck in it.
      const c = f.c + (e.shiftKey ? -1 : 1)
      const r = f.r + (c > last ? 1 : c < 0 ? -1 : 0)
      if (r < 0 || r >= n) return
      e.preventDefault()
      return this.go({ r, c: c > last ? 0 : c < 0 ? last : c })
    }
    if (e.key === 'Escape') return this.go(this.anchor && (this.anchor.r !== f.r || this.anchor.c !== f.c) ? f : null)
    if (e.key === 'Enter' && e.altKey) return this.on.follow?.(f, true)
    if (e.key === 'Enter' || e.key === 'F2') {
      e.preventDefault()
      return this.startEdit(f)
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault()
      return this.on.clear?.(this.range!)
    }
    // Typing on a cell replaces it, like a spreadsheet.
    if (e.key.length === 1 && !e.altKey) {
      e.preventDefault()
      this.startEdit(f, e.key)
    }
  }

  /** The selection as text, a tab between columns. One cell is just its value. */
  text(): string {
    const g = this.range
    if (!g) return ''
    const one = g.r0 === g.r1 && g.c0 === g.c1
    const out: string[] = []
    for (let r = g.r0; r <= g.r1; r++) {
      const line: string[] = []
      for (let c = g.c0; c <= g.c1; c++) {
        const v = this.src.cell(r, this.order[c]!)
        const s = v === null || v === undefined ? '' : show(v)
        // Quoted the way spreadsheets read it back.
        line.push(!one && /[\t\n"]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s)
      }
      out.push(line.join('\t'))
    }
    return out.join('\n')
  }

  *values(g: Range): Generator<Cell | undefined> {
    for (let r = g.r0; r <= g.r1; r++) for (let c = g.c0; c <= g.c1; c++) yield this.src.cell(r, this.order[c]!)
  }

  private copyEvent = (e: ClipboardEvent) => {
    if (document.activeElement !== this.root || !this.focus) return
    e.clipboardData?.setData('text/plain', this.text())
    e.preventDefault()
  }

  private pasteEvent = (e: ClipboardEvent) => {
    if (document.activeElement !== this.root || !this.focus || !this.on.paste) return
    const text = e.clipboardData?.getData('text/plain')
    if (!text) return
    e.preventDefault()
    const g = this.range!
    this.on.paste({ r: g.r0, c: g.c0 }, parseTsv(text))
  }

  /** Where a row's element sits, for the editor to be put on. */
  get layer(): HTMLDivElement {
    return this.body
  }

  setMarks(list: Mark[]): void {
    this.marks.textContent = ''
    for (const m of list) {
      const flag = (x: number, y: number, cls: string, text: string) => {
        const t = el('span', cls, this.marks)
        t.textContent = text
        t.style.cssText = `transform:translate(${x}px,${y}px);background:${m.color}`
        return t
      }
      if (m.cell && m.cell.c >= 0) {
        const b = this.box(m.cell)
        const d = el('div', 'gp', this.marks)
        d.style.cssText = `transform:translate(${b.x}px,${b.y}px);width:${b.w}px;height:${b.h}px;box-shadow:inset 0 0 0 2px ${m.color}`
        if (m.typing !== null) {
          d.textContent = m.typing
          d.classList.add('typing')
        }
        // One name at a time: the pointer's own tag is enough on the same cell.
        if (m.typing !== null || m.pointer?.r !== m.cell.r || m.pointer.c !== m.cell.c) flag(b.x, m.cell.r ? b.y - 15 : b.y + this.row, 'gt', m.typing !== null ? `${m.name} is typing` : m.name)
      }
      if (m.pointer) {
        const b = this.box(m.pointer)
        flag(b.x + b.w * m.pointer.fx, b.y + this.row * m.pointer.fy, 'gy', m.name)
      }
    }
  }
}

/**
 * Rows from text with `sep` between the values, and quotes round a value that
 * holds one of its own. Nothing at all between two separators is null; `""` is
 * an empty text.
 */
export function parseRows(text: string, sep: string): (string | null)[][] {
  const rows: (string | null)[][] = [[]]
  const s = text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n').replace(/\n$/, '')
  const stop = sep === '\t' ? /[\t\n]/g : new RegExp(`[${sep}\n]`, 'g')
  for (let i = 0; i <= s.length; ) {
    let v: string | null = null
    if (s[i] === '"') {
      v = ''
      let j = i + 1
      for (;;) {
        const q = s.indexOf('"', j)
        v += s.slice(j, q < 0 ? s.length : q)
        j = q < 0 ? s.length : q + 1
        if (s[j] !== '"') break
        v += '"'
        j++
      }
      i = j
    }
    stop.lastIndex = i
    const m = stop.exec(s)
    const end = m ? m.index : s.length
    if (end > i) v = (v ?? '') + s.slice(i, end)
    rows.at(-1)!.push(v)
    if (!m) break
    if (s[end] === '\n') rows.push([])
    i = end + 1
  }
  return rows
}
/** Text copied from a spreadsheet. */
export function parseTsv(text: string): string[][] {
  // A single value may hold quotes and new lines of its own.
  if (!text.includes('\t') && !text.startsWith('"') && !/\n./.test(text)) return [[text.replace(/\r?\n$/, '')]]
  return parseRows(text, '\t').map((r) => r.map((v) => v ?? ''))
}

export type { CellRef }
