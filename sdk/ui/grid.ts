/**
 * The rows of a table or a query. Written against the DOM and not as
 * components: scrolling moves a small set of row elements around and writes
 * only the text that changed, so 10 rows and 100,000 rows scroll the same.
 * Rows and columns off screen don't exist.
 */
import type { Cell, Sort } from '../src/protocol.ts'
import type { CellRef } from './live.ts'

export interface GridColumn {
  name: string
  type: string
  key?: boolean
  /** Points at another table. */
  ref?: boolean
  readonly?: boolean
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
  follow?(p: Pos): void
  menu?(at: { x: number; y: number }, p: Pos | null, header?: number): void
  key?(e: KeyboardEvent, p: Pos | null): boolean | void
  pointer?(p: (Pos & { fx: number; fy: number }) | null): void
}

const ROW = 28
const HEAD = 32
const GUTTER = 52
/** Rows and columns kept past each edge, so a fast scroll shows text and not gaps. */
const EXTRA_ROWS = 8

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent?: Element) => {
  const e = document.createElement(tag)
  e.className = cls
  parent?.append(e)
  return e
}

export const show = (v: Cell | undefined): string => (v === null || v === undefined ? 'NULL' : typeof v === 'string' ? v : String(v))
const isNumber = (v: Cell | undefined) => typeof v === 'number' || (typeof v === 'string' && v.length < 40 && /^-?\d+(\.\d+)?$/.test(v))

interface Row {
  root: HTMLDivElement
  num: HTMLDivElement
  cells: HTMLDivElement[]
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
  private marks: HTMLDivElement
  private observer: ResizeObserver
  private height = 0
  private place = [0, 0] as [number, number]
  private width = 0

  columns: GridColumn[] = []
  /** Column numbers in the order shown. */
  order: number[] = []
  widths: number[] = []
  private left: number[] = []
  private numeric: boolean[] = []
  private sorts: Sort[] = []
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
    this.refBtn.title = 'Open the row this points at (Alt+Enter)'
    this.refBtn.setAttribute('aria-label', 'Open the row this points at')
    this.refBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M7 7h10v10M7 17 17 7"/></svg>'
    this.marks = el('div', 'gm', this.body)
    this.root.addEventListener('scroll', () => {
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
        on.pointer!({ ...p, fx: (e.clientX - o.left - b.x) / b.w, fy: (e.clientY - o.top - b.y) / ROW })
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
  }

  destroy(): void {
    this.observer.disconnect()
    document.removeEventListener('copy', this.copyEvent)
    document.removeEventListener('paste', this.pasteEvent)
    cancelAnimationFrame(this.frame)
    this.root.remove()
  }

  /** Other columns, or another query: measure again and start at the top. */
  setData(columns: GridColumn[], src: GridSource, keepPlace = false): void {
    const same = columns.length === this.columns.length && columns.every((c, i) => c.name === this.columns[i]!.name)
    const measured = this.src.count() > 0
    this.columns = columns
    this.src = src
    if (!same) this.order = columns.map((_, i) => i)
    if (!same || (!measured && src.count())) this.measure()
    if (!keepPlace) {
      this.root.scrollTop = 0
      if (!same) this.root.scrollLeft = 0
      this.focus = this.anchor = null
    }
    this.refresh()
    // Now and not in the next frame: a click in between would land on a row that isn't the one on screen.
    this.now()
  }

  setSort(s: Sort[]): void {
    this.sorts = s
    this.dirty = true
    this.queue()
  }

  setHidden(hidden: Set<number>): void {
    this.order = this.columns.map((_, i) => i).filter((i) => !hidden.has(i))
    this.focus = this.anchor = null
    this.layout()
    this.refresh()
  }

  /** Rows were added or changed: draw what is on screen again. */
  refresh(): void {
    this.dirty = true
    const n = this.src.count()
    if (this.focus && this.focus.r >= n) this.focus = this.anchor = null
    this.body.style.height = `${n * ROW}px`
    this.root.setAttribute('aria-rowcount', String(n))
    this.root.setAttribute('aria-colcount', String(this.order.length))
    this.queue()
  }

  private queue() {
    this.frame ||= requestAnimationFrame(() => this.now())
  }

  private now() {
    cancelAnimationFrame(this.frame)
    this.frame = 0
    this.draw()
  }

  private measure() {
    const rows = Math.min(50, this.src.count())
    this.numeric = []
    this.widths = this.columns.map((c, i) => {
      let chars = 0
      let numbers = rows > 0
      let any = false
      for (let r = 0; r < rows; r++) {
        const v = this.src.cell(r, i)
        if (v === null || v === undefined) continue
        any = true
        chars = Math.max(chars, Math.min(44, show(v).length))
        if (numbers && !isNumber(v)) numbers = false
      }
      this.numeric[i] = numbers && any && !/char|text|uuid/.test(c.type)
      const head = c.name.length * 7.2 + Math.min(12, c.type.length) * 6 + (c.key ? 16 : 0) + 42
      return Math.round(Math.max(76, Math.min(360, Math.max(head, chars * 7.4 + 22))))
    })
    this.layout()
  }

  private layout() {
    let x = GUTTER
    this.left = this.order.map((c) => {
      const l = x
      x += this.widths[c]!
      return l
    })
    this.left.push(x)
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
    let c0 = 0
    while (c0 < cols - 1 && this.left[c0 + 1]! < scrollLeft + GUTTER) c0++
    let c1 = c0
    while (c1 < cols - 1 && this.left[c1 + 1]! < scrollLeft + this.width) c1++
    if (c0 !== this.c0 || c1 !== this.c1 || this.dirty) {
      this.c0 = c0
      this.c1 = c1
      this.dirty = true
      this.drawHead()
    }
    const r0 = Math.max(0, Math.floor(scrollTop / ROW) - EXTRA_ROWS)
    const r1 = Math.min(n - 1, Math.ceil((scrollTop + this.height) / ROW) + EXTRA_ROWS)
    const want = Math.ceil(this.height / ROW) + EXTRA_ROWS * 2 + 2
    while (this.rows.length < want) {
      const root = el('div', 'gw', this.body)
      root.setAttribute('role', 'row')
      root.hidden = true
      this.rows.push({ root, num: el('div', 'gn', root), cells: [], at: -1 })
    }
    // A row keeps its element while it is on screen: row 7 is always slot 7.
    for (let r = r0; r <= r1; r++) {
      const slot = this.rows[r % this.rows.length]!
      if (slot.at !== r || this.dirty) this.drawRow(slot, r)
    }
    for (const s of this.rows) {
      if (s.at >= 0 && (s.at < r0 || s.at > r1)) {
        s.root.hidden = true
        s.at = -1
      }
    }
    this.dirty = false
    this.drawFocus()
    if (this.on.more && (n - r1) * ROW < this.height * 3) this.on.more()
  }

  private drawHead() {
    const h = this.head
    h.textContent = ''
    const corner = el('div', 'gn', h)
    corner.title = 'Select all'
    for (let i = this.c0; i <= this.c1 && i < this.order.length; i++) {
      const at = this.order[i]!
      const c = this.columns[at]!
      const d = el('div', 'gc', h)
      d.setAttribute('role', 'columnheader')
      d.setAttribute('aria-colindex', String(i + 1))
      d.style.left = `${this.left[i]}px`
      d.style.width = `${this.widths[at]}px`
      d.dataset.h = String(i)
      d.title = c.type ? `${c.name}  ${c.type}` : c.name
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
    row.root.hidden = false
    row.root.style.transform = `translateY(${r * ROW}px)`
    row.root.setAttribute('aria-rowindex', String(r + 1))
    row.num.textContent = this.src.label?.(r) ?? String(r + 1)
    const state = this.src.state
    let changed = ''
    let i = 0
    for (let k = this.c0; k <= this.c1 && k < this.order.length; k++, i++) {
      const at = this.order[k]!
      let c = row.cells[i]
      if (!c) {
        c = el('div', 'gc', row.root)
        c.setAttribute('role', 'gridcell')
        row.cells.push(c)
      }
      const v = this.src.cell(r, at)
      const st = state ? state(r, at) : ''
      if (st) changed = st.includes('n') ? 'n' : st.includes('x') ? 'x' : changed
      const text = v === undefined ? (st.includes('n') ? (this.src.blank?.(at) ?? '') : '') : v === null ? 'NULL' : v === '' ? '' : show(v).slice(0, 400).replace(/\s*\n\s*/g, ' ↵ ')
      if (c.textContent !== text) c.textContent = text
      const cls = `gc${v === null || v === undefined ? ' nil' : ''}${this.numeric[at] ? ' num' : ''}${this.columns[at]!.ref && v != null ? ' ref' : ''}${text === 'required' && v === undefined ? ' need' : ''}${st ? ` s-${st.split('').join(' s-')}` : ''}`
      if (c.className !== cls) c.className = cls
      c.hidden = false
      c.style.left = `${this.left[k]}px`
      c.style.width = `${this.widths[at]}px`
    }
    for (; i < row.cells.length; i++) row.cells[i]!.hidden = true
    row.root.className = `gw${r % 2 ? ' odd' : ''}${changed ? ` r-${changed}` : ''}`
  }

  private box(p: Pos) {
    return { x: this.left[p.c]!, y: p.r * ROW, w: this.widths[this.order[p.c]!]!, h: ROW }
  }

  get range(): Range | null {
    if (!this.focus) return null
    const a = this.anchor ?? this.focus
    const b = this.focus
    return { r0: Math.min(a.r, b.r), r1: Math.max(a.r, b.r), c0: Math.min(a.c, b.c), c1: Math.max(a.c, b.c) }
  }

  private drawFocus() {
    const f = this.focus
    const g = this.range
    this.focusBox.hidden = !f
    this.rangeBox.hidden = !g || (g.r0 === g.r1 && g.c0 === g.c1)
    const ref = f && this.on.follow && this.columns[this.order[f.c]!]?.ref && this.src.cell(f.r, this.order[f.c]!) != null
    this.refBtn.hidden = !ref
    if (!f || !g) return
    const place = (e: HTMLElement, x: number, y: number, w: number, h: number) => {
      e.style.transform = `translate(${x}px,${y}px)`
      e.style.width = `${w}px`
      e.style.height = `${h}px`
    }
    const b = this.box(f)
    place(this.focusBox, b.x, b.y, b.w, b.h)
    if (ref) this.refBtn.style.transform = `translate(${b.x + b.w - 24}px,${b.y + 4}px)`
    if (!this.rangeBox.hidden) place(this.rangeBox, this.left[g.c0]!, g.r0 * ROW, this.left[g.c1 + 1]! - this.left[g.c0]!, (g.r1 - g.r0 + 1) * ROW)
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
    else if (b.y + ROW > root.scrollTop + room) root.scrollTop = b.y + ROW - room
    if (b.x - GUTTER < root.scrollLeft) root.scrollLeft = b.x - GUTTER
    else if (b.x + b.w > root.scrollLeft + this.width) root.scrollLeft = Math.min(b.x - GUTTER, b.x + b.w - this.width)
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
    const r = Math.floor((e.clientY - b.top) / ROW)
    const x = e.clientX - b.left
    if (r < 0 || r >= this.src.count() || x < GUTTER) return null
    let c = this.order.length - 1
    while (c > 0 && this.left[c]! > x) c--
    return x < this.left[this.order.length]! ? { r, c } : null
  }

  /** On the row numbers, which stay at the left edge. */
  private inGutter = (e: MouseEvent) => e.clientX - this.root.getBoundingClientRect().left < GUTTER

  private down = (e: MouseEvent) => {
    const t = e.target as HTMLElement
    if (t.dataset.z) return this.resize(e, Number(t.dataset.z))
    if (t.closest('.gl')) {
      e.preventDefault()
      if (this.focus) this.on.follow?.(this.focus)
      return
    }
    if (e.button !== 0 || t.closest('.edit')) return
    // Whatever is being typed elsewhere is finished before the row under it changes.
    this.root.focus({ preventScroll: true })
    const h = t.closest<HTMLElement>('[data-h]')
    if (h) return this.on.sort?.(this.order[Number(h.dataset.h)]!, e.shiftKey)
    if (t.closest('.gh')) return this.src.count() ? this.selectRows(0, this.src.count() - 1) : undefined
    const gutter = this.inGutter(e)
    const row = (m: MouseEvent) => Math.max(0, Math.min(this.src.count() - 1, Math.floor((m.clientY - this.body.getBoundingClientRect().top) / ROW)))
    const p = gutter ? null : this.at(e)
    if (!gutter && !p) return this.go(null)
    if (p && e.altKey && this.on.follow) {
      this.go(p)
      return this.on.follow(p)
    }
    const from = gutter ? (e.shiftKey && this.anchor ? this.anchor.r : row(e)) : 0
    if (gutter) this.selectRows(from, row(e))
    else this.go(p, e.shiftKey, true)
    // Hold and drag selects a block, or whole rows from the numbers.
    const move = (m: MouseEvent) => {
      if (gutter) return this.selectRows(from, row(m))
      const q = this.at(m)
      if (q && (q.r !== this.focus?.r || q.c !== this.focus.c)) this.go(q, true)
    }
    const up = () => {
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
    let chars = 0
    for (let r = 0; r < Math.min(2000, this.src.count()); r++) chars = Math.max(chars, show(this.src.cell(r, c)).length)
    this.widths[c] = Math.round(Math.max(60, Math.min(900, Math.max(this.columns[c]!.name.length * 7.2 + 40, chars * 7.4 + 22))))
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
    const p = this.inGutter(e) ? { r: Math.floor((e.clientY - this.body.getBoundingClientRect().top) / ROW), c: 0 } : this.at(e)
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
    const move = (m: MouseEvent) => {
      this.widths[c] = Math.max(48, w0 + m.clientX - x0)
      this.layout()
      this.queue()
    }
    const up = () => {
      removeEventListener('mousemove', move)
      removeEventListener('mouseup', up)
      document.documentElement.classList.remove('sizing')
    }
    document.documentElement.classList.add('sizing')
    addEventListener('mousemove', move)
    addEventListener('mouseup', up)
  }

  private key = (e: KeyboardEvent) => {
    if (e.target !== this.root) return
    const f = this.focus
    if (this.on.key?.(e, f)) return e.preventDefault()
    const mod = e.metaKey || e.ctrlKey
    const n = this.src.count()
    if (mod && e.key === 'a') {
      if (n) this.selectRows(0, n - 1)
      return e.preventDefault()
    }
    const jump = Math.max(1, Math.floor((this.height - HEAD) / ROW) - 1)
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
    if (e.key === 'Enter' && e.altKey) return this.on.follow?.(f)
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
        if (m.typing !== null || m.pointer?.r !== m.cell.r || m.pointer.c !== m.cell.c) flag(b.x, m.cell.r ? b.y - 15 : b.y + ROW, 'gt', m.typing !== null ? `${m.name} is typing` : m.name)
      }
      if (m.pointer) {
        const b = this.box(m.pointer)
        flag(b.x + b.w * m.pointer.fx, b.y + ROW * m.pointer.fy, 'gy', m.name)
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
