/** One table: its rows, filters, edits and structure. */
import { batch, effect, signal, useSignal, useSignalEffect } from '@preact/signals'
import type { JSX } from 'preact'
import { useEffect, useId, useLayoutEffect, useMemo, useRef } from 'preact/hooks'
import type { Cell, Column, Filter, FilterOp } from '../src/protocol.ts'
import { copy, copyText, download, FORMATS, tableRef, writer, type Format } from './export.ts'
import { Grid, show, type GridColumn, type Mark, type Pos, type Range } from './grid.ts'
import type { CellRef } from './live.ts'
import { asJson, jsonText, Tree, type Json } from './json.tsx'
import { Btn, Choose, Dialog, Ghosts, hold, Icon, keys, menuUnder, openMenu, plural, type MenuEntry, type MenuItem } from './parts.tsx'
import { Peek, type Peeked } from './peek.tsx'
import { LOST, Rows } from './rows.ts'
import { api, activeId, complain, host, info, openTable, set, showRow, slim, inspector, paging, rowWide, toast, touched, write, read, type Tab } from './state.ts'
import { loadFile, pickFile } from './import.tsx'
import { Structure } from './structure.tsx'
import { isBool, isText, pretty, tidy, truthy } from './text.ts'
import { openValue } from './value.ts'

const OPS: { op: FilterOp; label: string; sign: string }[] = [
  { op: 'contains', label: 'contains', sign: 'contains' },
  { op: 'eq', label: 'is', sign: '=' },
  { op: 'neq', label: 'is not', sign: '≠' },
  { op: 'gt', label: 'is greater than', sign: '>' },
  { op: 'gte', label: 'is at least', sign: '≥' },
  { op: 'lt', label: 'is less than', sign: '<' },
  { op: 'lte', label: 'is at most', sign: '≤' },
  { op: 'startsWith', label: 'starts with', sign: 'starts' },
  { op: 'endsWith', label: 'ends with', sign: 'ends' },
  { op: 'notContains', label: "doesn't contain", sign: 'lacks' },
  { op: 'in', label: 'is one of', sign: 'in' },
  { op: 'null', label: 'is NULL', sign: 'is NULL' },
  { op: 'notNull', label: "isn't NULL", sign: "isn't NULL" },
]

export function TableTab({ tab }: { tab: Extract<Tab, { kind: 'table' }> }): JSX.Element {
  const m = useMemo(() => new Rows(tab.id, tab.schema, tab.name, tab.view), [tab.id])
  const view = useSignal<'rows' | 'json' | 'structure'>('rows')
  const peek = useSignal<Peeked | null>(null)
  const pinned = useSignal<Set<number>>(new Set())
  const at = useSignal<Pos | null>(null)
  const review = useSignal<string[] | null>(null)
  const pop = useSignal<{ x: number; y: number; i: number } | null>(null)
  const sqlWhere = useSignal(false)
  const hidden = useSignal<Set<number>>(new Set())
  const holder = useRef<HTMLDivElement>(null)
  const grid = useRef<Grid | null>(null)
  const can = m.editable
  const live = host.live
  /** Text can be looked for: by the server, or with a condition where it speaks SQL. */
  const looks = api.has('filters') || (api.has('where') && !/mongo|redis|elastic|dynamo|cassandra/.test(info.value?.engine ?? ''))

  const reload = (keep = false) => {
    if (!keepEdits()) return false
    void m.reload(keep)
    return true
  }
  /** To the page that starts after `from` rows. Edits belong to the rows on this one. */
  const turn = (from: number) => {
    if (!keepEdits()) return
    void m.reload(false, Math.max(0, from))
    grid.current!.root.focus({ preventScroll: true })
  }
  const refuse = () => toast('Read-only', { detail: m.why, icon: 'lock' })
  const paged = useRef(paging.value)
  useSignalEffect(() => {
    const n = paging.value
    if (paged.current === n) return
    paged.current = n
    // With edits, only when their rows are on the new page too. The next page turned to has the new size.
    void m.reload(m.changes.peek() > 0, n ? Math.floor(m.from.peek() / n) * n : 0)
  })

  useEffect(() => {
    const g = new Grid(holder.current!, {
      more: () => void m.more(),
      move: (p) => { at.value = p; if (p && peek.peek()) look(peek.peek()!.kind, p); live?.publish({ cell: ref(p) }) },
      sort: (c, add) => {
        const column = m.names[c]!
        const was = m.sort.value.find((s) => s.column === column)
        const next = !was ? { column, dir: 'asc' as const } : was.dir === 'asc' ? { column, dir: 'desc' as const } : null
        if (!keepEdits()) return
        // Shift adds a second column to sort by.
        m.sort.value = add ? [...m.sort.value.filter((s) => s.column !== column), ...(next ? [next] : [])] : next ? [next] : []
        void m.reload()
      },
      edit: (p, box, key) => void edit(p, box, key),
      clear: (g) => {
        if (!m.editable) return void refuse()
        const cells: [number, number, Cell][] = []
        each(g, (r, c) => {
          const col = column(c)
          if (col) cells.push([r, c, col.nullable ? null : ''])
        })
        m.put(cells)
      },
      paste: (p, rows) => {
        if (!m.editable) return void refuse()
        const cells: [number, number, Cell][] = []
        const one = rows.length === 1 && rows[0]!.length === 1
        // One value fills the selection; a block goes in from its corner.
        const g = grid.current!.range!
        if (one) each(g, (r, c) => cells.push([r, c, value(c, rows[0]![0]!)]))
        else rows.forEach((row, i) => row.forEach((v, j) => {
          const c = grid.current!.order[p.c + j]
          if (c !== undefined && p.r + i < m.count_()) cells.push([p.r + i, c, value(c, v)])
        }))
        m.put(cells)
        if (cells.length > 1) toast(`Pasted ${plural(cells.length, 'cell')}`, { action: { label: 'Undo', run: () => m.undoLast() } })
      },
      follow: (p, open) => (open ? follow(p) : look('rows', p)),
      copy: (p) => void copy(m.whole(p.r, grid.current!.order[p.c]!).then(show)).then(() => toast('Copied'), (e) => complain('Not copied', e)),
      menu: (where, p, header) => openMenu(where, () => (header !== undefined ? headerMenu(header) : cellMenu(p!))),
      key: (e, p) => {
        const mod = e.metaKey || e.ctrlKey
        if (mod && e.key === 'z') { m.undoLast(); return true }
        if (mod && (e.key === 'Backspace' || e.key === 'Delete')) { removeRows(); return true }
        if (mod && e.key === 'c' && copyCut()) return true
        if (mod && e.key === 'e' && p) { toggle('value', p); return true }
        if (e.altKey && e.code === 'KeyJ' && p) { toggle('row', p); return true }
        if (e.altKey && e.code === 'KeyD' && p) { m.editable ? void duplicate(selected()) : refuse(); return true }
        if (e.key === 'Escape' && peek.value) { peek.value = null; return true }
        if (e.altKey && (e.key === 'PageDown' || e.key === 'PageUp') && paging.value) {
          const to = m.from.value + (e.key === 'PageDown' ? 1 : -1) * paging.value
          if (e.key === 'PageUp' ? to > -paging.value && m.from.value > 0 : !m.done) turn(to)
          return true
        }
        if (e.key === ' ' && p) {
          const c = grid.current!.order[p.c]!
          if (can && isBool(column(c))) m.put([[p.r, c, !truthy(m.cell(p.r, c))]])
          else showRow()
          return true
        }
        return false
      },
      ...(live ? { pointer: (p) => { const c = p && ref(p); live.publish({ pointer: c && p ? { ...c, fx: p.fx, fy: p.fy } : null }) } } : {}),
    }, `Rows of ${tab.name}`)
    grid.current = g
    void m.reload()
    const stop = live?.onChanged((t) => { if (t === `${tab.schema}.${tab.name}` && !m.changes.value) void m.reload(true) })
    return () => { stop?.(); g.destroy() }
  }, [m])

  // Not useSignalEffect, which waits for a frame: a click in between would land on a row that isn't the one on screen.
  useEffect(() => effect(() => {
    m.fresh.value
    const by = new Map(m.columns.map((c) => [c.name, c]))
    const refs = new Set(m.table?.foreignKeys.flatMap((f) => f.columns) ?? [])
    const cols: GridColumn[] = m.names.map((name) => ({ name, type: tidy(by.get(name)?.type ?? ''), key: by.get(name)?.primaryKey, ref: refs.has(name), readonly: by.get(name)?.generated, comment: by.get(name)?.comment }))
    const g = grid.current!
    g.setData(cols, { count: () => m.count_(), cell: (r, c) => m.cell(r, c), state: (r, c) => m.state(r, c), label: (r) => m.label(r), blank: (c) => blank(column(c)) }, m.kept, m.from.peek() > 0)
    const kept = read<string[]>(`${host.place}:hide:${tab.id}`, [])
    if (kept.length) g.setHidden((hidden.value = new Set(kept.map((n) => m.names.indexOf(n)).filter((i) => i >= 0))))
    const stay = read<string[]>(`${host.place}:pin:${tab.id}`, [])
    if (stay.length && !pinned.peek().size) g.setPinned((pinned.value = new Set(stay.map((n) => m.names.indexOf(n)).filter((i) => i >= 0))))
    g.setSort(m.sort.peek())
  }), [m])
  useEffect(() => effect(() => { m.tick.value; grid.current?.refresh() }), [m])
  // Rows changed elsewhere, or could not be read: read them again once this is in front, unless there are edits to keep.
  const seen = useRef(touched.peek())
  useSignalEffect(() => {
    if (activeId.value !== tab.id || (seen.current === touched.value && !m.error.peek())) return
    seen.current = touched.value
    if (!m.changes.peek()) void m.reload(true)
  })
  // The grid is there for the keyboard as soon as its tab is, unless the keyboard is still going along the tabs.
  useSignalEffect(() => {
    if (activeId.value === tab.id && view.value === 'rows') requestAnimationFrame(() => {
      const at = document.activeElement
      if (at === document.body || at?.closest('.view[hidden],.side nav,.tabs:not(:has([data-keys]))')) grid.current?.root.focus({ preventScroll: true })
    })
  })

  /* Other people */
  const rowId = (id: number) => (m.key.length ? JSON.stringify(m.key.map((k) => m.rows[id]?.[m.names.indexOf(k)]).map((v) => (v == null ? null : String(v)))) : `#${id}`)
  const ref = (p: Pos | null): CellRef | null => {
    if (!p) return null
    const id = m.row(p.r)
    return id < 0 ? null : { table: `${tab.schema}.${tab.name}`, row: rowId(id), col: m.names[grid.current!.order[p.c]!]! }
  }
  useEffect(() => {
    if (!live) return
    const draw = () => {
      const g = grid.current
      if (!g || activeId.value !== tab.id) return
      const here = live.peers().filter((p) => p.tab === `${tab.schema}.${tab.name}`)
      const rows = new Map(here.length ? m.rows.slice(0, 5000).map((_, id) => [rowId(id), id + m.added.length]) : [])
      const find = (c: CellRef | null) => {
        const r = c && c.table === `${tab.schema}.${tab.name}` ? rows.get(c.row) : undefined
        const k = c ? g.order.indexOf(m.names.indexOf(c.col)) : -1
        return r === undefined || k < 0 ? null : { r, c: k }
      }
      g.setMarks(here.map((p): Mark => {
        const ptr = find(p.pointer)
        return { id: p.id, name: p.name, color: p.color, cell: find(p.editing ?? p.cell), typing: p.editing?.value ?? null, pointer: ptr && p.pointer ? { ...ptr, fx: p.pointer.fx, fy: p.pointer.fy } : null }
      }))
    }
    return live.watch(draw)
  }, [m])

  const save = () => {
    review.value = null
    void m.save().then((ok) => {
      if (ok) live?.changed(`${tab.schema}.${tab.name}`)
      // From the button, which is gone now. Not from the next cell, if someone is typing there already.
      if (document.activeElement === document.body) grid.current?.root.focus({ preventScroll: true })
    })
  }
  useEffect(() => {
    // Wherever the focus is: Save is about the tab, not about what was clicked last.
    const down = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || activeId.value !== tab.id) return
      if (e.key === 's') {
        e.preventDefault()
        // An open editor hands over what was typed when it loses the focus.
        ;(document.activeElement as HTMLElement)?.blur()
        save()
      } else if (e.key === 'f' && view.value === 'rows') {
        e.preventDefault()
        bar.current?.querySelector('input')?.focus()
      }
    }
    addEventListener('keydown', down)
    return () => removeEventListener('keydown', down)
  }, [m])

  const column = (c: number) => m.columns.find((x) => x.name === m.names[c])
  const each = (g: Range, fn: (r: number, c: number) => void) => {
    for (let r = g.r0; r <= g.r1; r++) for (let c = g.c0; c <= g.c1; c++) fn(r, grid.current!.order[c]!)
  }
  /** Typed text as a value: an empty box is NULL where the column can't hold empty text. */
  const value = (c: number, text: string): Cell => {
    const col = column(c)
    return text === '' && col?.nullable && !isText(col) ? null : text
  }

  async function edit(p: Pos, box: DOMRect, key?: string) {
    const c = grid.current!.order[p.c]!
    const col = column(c)
    if (!m.editable && !(m.rows.length && key === undefined)) return void refuse()
    let v: Cell | undefined
    const now = m.hold(p.r)
    const put = (x: Cell) => { const r = now(); r < 0 ? complain('Not kept', LOST) : m.put([[r, c, x]]) }
    try {
      v = await m.whole(p.r, c)
    } catch (e) {
      return complain('Not opened', e)
    }
    const locked = !m.editable || !!col?.generated
    const options = isBool(col) ? ['true', 'false'] : col?.options
    const g = grid.current!
    if (options && !locked && key === undefined) {
      const o = g.layer.getBoundingClientRect()
      return openMenu({ x: o.left + box.x, y: o.top + box.y + box.height }, () => [
        ...options.map((x) => ({ label: x, checked: isBool(col) ? v != null && String(truthy(v)) === x : v === x, run: () => put(isBool(col) ? x === 'true' : x) })),
        ...(col?.nullable ? ['-' as const, { label: 'NULL', checked: v === null, run: () => put(null) }] : []),
      ], options.length > 8)
    }
    const was = v == null ? '' : pretty(show(v), col?.type)
    m.type(now())
    openValue({
      grid: g, at: box, text: key ?? was, label: `${m.names[c]}, row ${p.r + 1}`, end: g.numeric[c], locked, nullable: !!col?.nullable && v !== null,
      long: key === undefined && (was.includes('\n') || was.length > 60 || /json/i.test(col?.type ?? '')),
      placeholder: v == null ? 'NULL' : '',
      input: (t) => { const r = ref(p); if (r) live?.publish({ editing: { ...r, value: t.slice(0, 200) } }) },
      done: (t, dr, dc) => {
        live?.publish({ editing: null })
        if (t === null) put(null)
        else if (t !== undefined && (t !== was || key !== undefined)) put(value(c, t))
        m.type(null)
        g.root.focus({ preventScroll: true })
        if (dr || dc) g.go({ r: p.r + dr, c: p.c + dc })
      },
      save,
    })
  }

  const selected = () => {
    const g = grid.current?.range
    return g ? Array.from({ length: g.r1 - g.r0 + 1 }, (_, i) => g.r0 + i) : []
  }
  const removeRows = () => {
    if (!m.editable) return void refuse()
    m.remove(selected())
  }

  /** A selection with values cut short is fetched whole before it is copied. True when it took over. */
  function copyCut(): boolean {
    const g = grid.current!.range
    if (!g) return false
    const cut: [number, number][] = []
    each(g, (r, c) => { if (m.state(r, c).includes('c')) cut.push([r, c]) })
    if (!cut.length) return false
    if (cut.length > 100) {
      toast(`${plural(cut.length, 'long value')} copied cut short`, { detail: 'Export gives them whole.' })
      return false
    }
    void copy(Promise.all(cut.map(([r, c]) => m.whole(r, c))).then(() => grid.current!.text()))
      .catch((e) => complain('Not copied', e))
    return true
  }
  async function copyAs(f: Format) {
    const g = grid.current!.range!
    try {
      const cs: number[] = []
      for (let c = g.c0; c <= g.c1; c++) cs.push(grid.current!.order[c]!)
      const ids = selected()
      const w = writer(f, cs.map((c) => m.names[c]!), cs.map((c) => column(c)?.type ?? ''), tableRef(m.schema, m.name))
      await copy((async () => {
        const rows: Cell[][] = []
        for (const r of ids) rows.push(await Promise.all(cs.map(async (c) => (await m.whole(r, c)) ?? null)))
        return w.head + w.rows(rows, true) + w.foot
      })())
      toast(`Copied ${plural(ids.length, 'row')}`)
    } catch (e) {
      complain('Not copied', e)
    }
  }

  const addFilter = (f: Filter) => { if (keepEdits()) { m.filters.value = [...m.filters.value, f]; void m.reload() } }
  /** False when there are edits and the person wants to keep them. */
  const keepEdits = () => {
    if (m.changes.value && !confirm(`Drop ${plural(m.changes.value, 'change')} that isn't saved?`)) return false
    m.discard()
    return true
  }

  /** The row a value points at, as what to look for and where. */
  function target(p: Pos) {
    const name = m.names[grid.current!.order[p.c]!]!
    const fk = m.table?.foreignKeys.find((f) => f.columns.includes(name))
    if (!fk) return
    const filters: Filter[] = fk.refColumns.map((column, i) => ({ column, op: 'eq', value: m.cell(p.r, m.names.indexOf(fk.columns[i]!)) }))
    if (filters.some((f) => f.value == null)) return
    return { schema: fk.refSchema || m.schema, table: fk.refTable, filters }
  }
  function follow(p: Pos) {
    const t = target(p)
    if (t) openTable(t.schema, t.table, { filters: t.filters })
  }
  /** A row as JSON, with a document in it as one. */
  const asRow = (r: number): Json => Object.fromEntries(m.names.map((n, c) => [n, asJson(m.cell(r, c), column(c)?.type)]))
  /** Under the rows: one thing about a cell. While it is open it goes along with the selection. */
  function look(kind: Peeked['kind'], p: Pos) {
    const c = grid.current!.order[p.c]!
    const from = `row ${m.label(p.r)}`
    if (kind === 'row') peek.value = { kind, value: asRow(p.r), from }
    else if (kind === 'value') {
      const put = () => { peek.value = { kind, name: m.names[c]!, type: tidy(column(c)?.type ?? ''), value: m.cell(p.r, c), from } }
      put()
      // A value that came cut short is asked for whole, and shown if it is still the one looked at.
      if (m.state(p.r, c).includes('c')) void m.whole(p.r, c).then(() => { if (peek.value?.kind === 'value' && at.value?.r === p.r && at.value.c === p.c) put() }, () => {})
    } else {
      // On a value that points nowhere, what was shown stays.
      const t = target(p)
      if (t) peek.value = { kind, ...t, from: `for ${from}` }
    }
  }
  const toggle = (kind: 'value' | 'row', p: Pos) => { peek.value?.kind === kind ? (peek.value = null) : look(kind, p) }

  function cellMenu(p: Pos): MenuEntry[] {
    const c = grid.current!.order[p.c]!
    const n = m.names[c]!
    const col = column(c)
    const v = m.cell(p.r, c)
    const rows = selected()
    const id = m.row(p.r)
    const pointers = rows.length === 1 ? m.pointers(id) : []
    const filters = api.has('filters') && id >= 0
    const text = isText(col) && !col?.options && typeof v === 'string'
    const write = m.editable && !col?.generated
    const to = v != null ? target(p) : undefined
    /** One value in every cell of the selection. */
    const fill = (value: (r: number, c: number) => Cell | undefined) => () => {
      const cells: [number, number, Cell][] = []
      each(grid.current!.range!, (r, k) => { const x = value(r, k); if (x !== undefined) cells.push([r, k, x]) })
      m.put(cells)
    }
    const recase = (label: string, f: (s: string) => string): MenuItem => ({ label, run: fill((r, k) => { const x = m.cell(r, k); return typeof x === 'string' && !m.state(r, k).includes('c') ? f(x) : undefined }) })
    const only = (op: FilterOp, label: string): MenuItem => ({ label, run: () => addFilter({ column: n, op, value: m.original(id, c) }) })
    const day = new Date()
    const local = new Date(day.getTime() - day.getTimezoneOffset() * 60_000).toISOString()
    const type = col?.type ?? ''
    const made: MenuItem[] = [
      ...(/uuid|char|text/i.test(type) ? [{ label: 'New UUID', run: fill(() => uuid()) }] : []),
      ...(/time|char|text/i.test(type) ? [{ label: 'Now', run: fill(() => (/zone|tz/i.test(type) ? day.toISOString() : local.slice(0, 19).replace('T', ' '))) }] : []),
      ...(/date|time|char|text/i.test(type) ? [{ label: 'Today', run: fill(() => local.slice(0, 10)) }] : []),
      ...(/int|num|dec|real|double|float/i.test(type) ? [{ label: 'Random number', run: fill(() => Math.floor(Math.random() * 1000)) }, { label: 'Zero', run: fill(() => 0) }] : []),
    ]
    return [
      { label: 'Row details', icon: 'panel-right', hint: 'Space', run: () => showRow(true) },
      { label: 'Expand value', icon: 'panel-bottom', hint: keys('Mod+E'), run: () => look('value', p) },
      { label: 'Row as JSON', icon: 'braces', hint: keys('Alt+J'), run: () => look('row', p) },
      ...(m.editable ? [{ label: 'Edit', icon: 'pencil' as const, hint: '↵', off: !!col?.generated, run: () => grid.current!.startEdit(p) }] : []),
      '-',
      { label: 'Copy', icon: 'copy', hint: keys('Mod+C'), run: () => { if (!copyCut()) copyText(grid.current!.text()) } },
      { label: 'Copy as', icon: 'copy-plus', more: () => FORMATS.map((f) => ({ label: f.label, run: () => void copyAs(f.id) })) },
      ...(filters ? [{ label: 'Filter', icon: 'list-filter' as const, more: () => (v == null ? [{ label: `${n} is NULL`, run: () => addFilter({ column: n, op: 'null' }) }, { label: `${n} isn't NULL`, run: () => addFilter({ column: n, op: 'notNull' }) }]
        : [only('eq', `Only this ${n}`), only('neq', `Not this ${n}`), ...(isBool(col) || col?.options ? [] : text ? [only('contains', 'Contains this')] : ['-' as const, only('gte', 'This or more'), only('lte', 'This or less')]), ...(col?.nullable ? ['-' as const, { label: "Isn't NULL", run: () => addFilter({ column: n, op: 'notNull' }) }] : [])]) }] : []),
      ...(write && text ? [{ label: 'Change text', icon: 'wand-sparkles' as const, more: () => [recase('Upper case', (s) => s.toUpperCase()), recase('Lower case', (s) => s.toLowerCase()), recase('Title Case', (s) => s.toLowerCase().replace(/(^|\s)\S/gu, (x) => x.toUpperCase())), recase('Trim spaces', (s) => s.trim())] }] : []),
      ...(write && made.length ? [{ label: 'Fill in', icon: 'dices' as const, more: () => made }] : []),
      ...(to ? ['-' as const, { label: `Preview ${to.table}`, icon: 'link' as const, run: () => look('rows', p) }, { label: `Open in ${to.table}`, icon: 'external-link' as const, hint: keys('Alt+Enter').replace('Enter', '↵'), run: () => follow(p) }] : []),
      ...(filters && pointers.length ? [...(to ? [] : ['-' as const]), { label: 'Referenced by', icon: 'arrow-up-right' as const, more: () => pointers.map((x) => ({ label: x.name, hint: x.columns.join(', '), run: () => openTable(x.schema, x.name, { filters: x.filters }) })) }] : []),
      '-',
      { label: pinned.value.has(c) ? 'Unpin the column' : 'Pin the column', icon: pinned.value.has(c) ? 'pin-off' : 'pin', run: () => pin(c) },
      ...(m.editable ? [
        { label: 'Set NULL', icon: 'circle-slash' as const, off: !col?.nullable || !!col.generated, run: fill(() => null) },
        '-' as const,
        { label: 'New row', icon: 'plus' as const, run: addRow },
        { label: rows.length > 1 ? `Duplicate ${rows.length} rows` : 'Duplicate row', icon: 'copy-plus' as const, hint: keys('Alt+D'), run: () => void duplicate(rows) },
        { label: m.gone.has(id) ? 'Keep' : rows.length > 1 ? `Delete ${rows.length} rows` : 'Delete row', icon: 'trash-2' as const, bad: true, hint: keys('Mod+Backspace').replace('Backspace', '⌫'), run: removeRows }] : []),
    ]
  }
  const addRow = () => { m.add(); const g = grid.current!; g.root.scrollTop = 0; g.go({ r: 0, c: 0 }); g.root.focus() }
  async function duplicate(rs: number[]) {
    try {
      const copies: Record<string, unknown>[] = []
      for (const r of rs) {
        const out: Record<string, unknown> = {}
        for (let c = 0; c < m.names.length; c++) {
          const col = column(c)
          // The database gives a new key; a copied one would clash.
          if (!col || col.primaryKey || col.generated) continue
          const v = await m.whole(r, c)
          if (v !== undefined) out[col.name] = v
        }
        copies.push(out)
      }
      batch(() => copies.toReversed().forEach((x) => m.add(x)))
      grid.current!.root.scrollTop = 0
      grid.current!.go({ r: 0, c: 0 })
    } catch (e) {
      complain('Not duplicated', e)
    }
  }
  function headerMenu(c: number): MenuEntry[] {
    const column = m.names[c]!
    const sort = (dir: 'asc' | 'desc') => { if (keepEdits()) { m.sort.value = [{ column, dir }]; void m.reload() } }
    return [
      { label: 'Sort up', icon: 'arrow-up', run: () => sort('asc') },
      { label: 'Sort down', icon: 'arrow-down', run: () => sort('desc') },
      '-',
      { label: 'Filter', icon: 'list-filter', off: !api.has('filters'), run: () => newFilter(column) },
      { label: 'Fit to the text', run: () => grid.current!.fit(c) },
      { label: pinned.value.has(c) ? 'Unpin' : 'Pin to the left', icon: pinned.value.has(c) ? 'pin-off' : 'pin', run: () => pin(c) },
      { label: 'Hide', icon: 'eye', run: () => hide(c) },
      '-',
      { label: 'Copy name', icon: 'copy', run: () => copyText(column) },
    ]
  }
  const hide = (c: number) => {
    const next = new Set(hidden.value)
    next.has(c) ? next.delete(c) : next.size < m.names.length - 1 && next.add(c)
    hidden.value = next
    // By name: a column added later must not hide another one.
    write(`${host.place}:hide:${tab.id}`, [...next].map((i) => m.names[i]))
    grid.current!.setHidden(next)
  }

  const pin = (c: number) => {
    const next = new Set(pinned.value)
    next.has(c) ? next.delete(c) : next.add(c)
    pinned.value = next
    write(`${host.place}:pin:${tab.id}`, [...next].map((i) => m.names[i]))
    grid.current!.setPinned(next)
  }

  const draft = useMemo(() => signal<Filter>({ column: '', op: 'eq', value: '' }), [])
  const bar = useRef<HTMLDivElement>(null)
  function newFilter(name: string, other = false) {
    const col = m.columns.find((c) => c.name === name)
    const b0 = bar.current!.getBoundingClientRect()
    const options = isBool(col) ? ['true', 'false'] : col?.options
    if (options && !other) {
      return openMenu({ x: b0.left, y: b0.bottom + 6 }, () => [
        { title: `${name} is` },
        ...options.map((value) => ({ label: value, run: () => addFilter({ column: name, op: 'eq', value }) })),
        ...(col?.nullable ? [{ label: 'NULL', run: () => addFilter({ column: name, op: 'null' }) }] : []),
        '-', { label: 'Compare another way', icon: 'list-filter', run: () => newFilter(name, true) },
      ], options.length > 8)
    }
    draft.value = { column: name, op: isText(col) && !col?.options ? 'contains' : 'eq', value: '' }
    pop.value = { x: b0.left, y: b0.bottom + 6, i: -1 }
  }
  const applyFilter = (f: Filter, i: number) => {
    if (!keepEdits()) return
    m.filters.value = i < 0 ? [...m.filters.value, f] : m.filters.value.with(i, f)
    pop.value = null
    void m.reload()
    grid.current!.root.focus({ preventScroll: true })
  }
  const dropFilter = (i: number) => { if (keepEdits()) { m.filters.value = m.filters.value.toSpliced(i, 1); void m.reload() } }

  async function exportAll(f: Format) {
    const names = m.names.length ? m.names : m.columns.map((c) => c.name)
    const w = writer(f, names, names.map((n) => m.columns.find((c) => c.name === n)?.type ?? ''), tableRef(m.schema, m.name))
    const parts = [w.head]
    let n = 0
    try {
      for await (const rows of m.all()) {
        parts.push(w.rows(rows, !n))
        n += rows.length
      }
      parts.push(w.foot)
      download(`${m.name}.${w.ext}`, parts, w.type)
      toast(`Exported ${plural(n, 'row')}`)
    } catch (e) {
      complain('Not exported', e)
    }
  }

  const timer = useRef(0)
  const fieldId = useId()
  const onSearch = (v: string) => {
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      if (!keepEdits()) return
      if (sqlWhere.value) m.where.value = v
      else m.search.value = v
      void m.reload()
    }, sqlWhere.value ? 0 : 220)
  }
  /** Text to look for, or a condition. Only one of them, so nothing narrows the rows out of sight. */
  const flip = () => {
    const had = m.where.value || m.search.value
    if (had && !keepEdits()) return
    clearTimeout(timer.current)
    m.where.value = m.search.value = ''
    sqlWhere.value = !sqlWhere.value
    if (had) void m.reload()
    requestAnimationFrame(() => bar.current?.querySelector('input')?.focus())
  }
  const total = m.total.value
  const loaded = m.rows.length
  const columnList = (): MenuEntry[] => m.names.map((name, c) => ({ label: name, checked: !hidden.value.has(c), stay: true, run: () => hide(c) }))
  const outAndIn = (): MenuEntry[] => [
    { title: total ? `All ${total.about ? 'about ' : ''}${plural(total.n, 'row')}${m.filters.value.length || m.search.value || m.where.value ? ' that match' : ''}` : 'All rows' },
    ...FORMATS.map((f) => ({ label: f.label, run: () => void exportAll(f.id) })),
    ...(can && api.has('save') ? [{ title: 'Into this table' }, { label: 'Import CSV or JSON', icon: 'upload' as const, run: () => pickFile(m.schema, m.name) }] : []),
  ]
  const n = m.changes.value
  const p = at.value
  m.tick.value
  m.fresh.value

  return (
    <div class="tab">
      <div class="tools">
        <div class="seg" role="tablist" aria-label="View">
          {([['rows', 'Table'], ['json', 'JSON'], ['structure', 'Structure']] as const).map(([v, l]) => <button key={v} type="button" role="tab" aria-selected={view.value === v} onClick={() => (view.value = v)}>{l}</button>)}
        </div>
        {view.value !== 'structure' && <>
          <div class="find-rows" ref={bar}>
            {(api.has('filters') || api.has('where')) && <label class={`field${sqlWhere.value ? ' mono' : ''}`} for={fieldId}>
              {api.has('where') && looks
                ? <button type="button" class="kind" title={sqlWhere.value ? 'Search as text' : 'Write a condition in SQL'} onClick={flip}>{sqlWhere.value ? 'WHERE' : <Icon name="search" />}</button>
                : <Icon name="search" />}
              <input id={fieldId} autocomplete="off" key={String(sqlWhere.value)} spellcheck={false} defaultValue={sqlWhere.value ? m.where.peek() : m.search.peek()}
                placeholder={sqlWhere.value ? "status = 'paid' and total > 100" : looks ? 'Search rows' : 'Condition'} aria-label={sqlWhere.value ? 'Condition in SQL' : 'Search rows'}
                onInput={(e) => { if (!sqlWhere.value && looks) onSearch(e.currentTarget.value) }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') { if (!looks) sqlWhere.value = true; onSearch(e.currentTarget.value) }
                  if (e.key === 'ArrowDown' || e.key === 'Escape') { e.preventDefault(); grid.current?.root.focus(); if (!grid.current?.focus) grid.current?.go({ r: 0, c: 0 }) }
                }} />
            </label>}
            {api.has('filters') && <>
              {m.filters.value.map((f, i) => (
                <span class="chip" key={i}>
                  <button type="button" onClick={(e) => { draft.value = { ...f, value: Array.isArray(f.value) ? f.value.join(', ') : String(f.value ?? '') }; const b = e.currentTarget.getBoundingClientRect(); pop.value = { x: b.left, y: b.bottom + 6, i } }}>
                    <b>{f.column}</b> {OPS.find((o) => o.op === f.op)?.sign} {f.op !== 'null' && f.op !== 'notNull' && <span>{String(f.value)}</span>}
                  </button>
                  <Btn icon="x" label="Remove the filter" onClick={() => dropFilter(i)} />
                </span>
              ))}
              <Btn icon="list-filter" class="line" label="Add a filter" onClick={(e) => menuUnder(e, () => m.columns.map((c) => ({ label: c.name, hint: tidy(c.type), run: () => newFilter(c.name) })), true)}>{m.filters.value.length ? '' : 'Filter'}</Btn>
            </>}
          </div>
          <span class="gap" />
          {can && <Btn icon="plus" class="line" label="Add a row" onClick={() => { view.value = 'rows'; addRow() }}>Row</Btn>}
          {slim.value ? <Btn icon="ellipsis" label="More" onClick={(e) => menuUnder(e, () => [
            ...(view.value === 'rows' ? [{ label: 'Columns', icon: 'columns-3' as const, more: columnList }] : []),
            { label: 'Export and import', icon: 'download', more: outAndIn },
            { label: 'Reload', icon: 'refresh-cw', run: () => reload(true) },
          ])} /> : <>
            {view.value === 'rows' && <Btn icon="columns-3" label="Columns" on={hidden.value.size > 0} onClick={(e) => menuUnder(e, columnList, m.names.length > 10)} />}
            <Btn icon="download" label="Export and import" onClick={(e) => menuUnder(e, outAndIn)} />
            <Btn icon="refresh-cw" label="Reload" class={m.loading.value ? 'spin' : ''} onClick={() => reload(true)} />
          </>}
          {view.value === 'rows' && <Btn icon="panel-right" label="Row details" combo="Space" on={inspector.value} onClick={() => showRow()} />}
        </>}
      </div>
      <div class="split" hidden={view.value !== 'rows'}>
        <div class="pane">
          <div class="stage"><div class="holder" ref={holder} onDragOver={(e) => { if (can) e.preventDefault() }} onDrop={(e) => { const f = e.dataTransfer?.files[0]; if (!can || !f) return; e.preventDefault(); void loadFile(f, m.schema, m.name) }} />
          {m.error.value ? <div class="note bad"><Icon name="triangle-alert" /><pre>{m.error.value}</pre><Btn onClick={() => void m.reload(true)}>Try again</Btn></div>
            : m.loading.value && !m.count_() ? <Ghosts columns={(m.table?.columns ?? []).map((c) => ({ name: c.name, type: tidy(c.type) }))} />
            : !m.count_() && <div class="note"><p>{m.filters.value.length || m.search.value || m.where.value ? 'Nothing matches.' : 'No rows yet.'}</p>{m.filters.value.length > 0 && <Btn onClick={() => { m.filters.value = []; void m.reload() }}>Clear the filters</Btn>}</div>}
          {n > 0 && <div class="savebar" role="status">
            <span><b>{n}</b> {n === 1 ? 'change' : 'changes'}</span>
            {api.has('save') && <Btn onClick={() => void api.save(m.pending(), true).then((r) => (review.value = r.sql ?? []), (e) => complain('Not possible', e))}>Review SQL</Btn>}
            <Btn onClick={() => m.discard()}>Discard</Btn>
            <Btn class="main" disabled={m.saving.value} onClick={save}>{m.saving.value ? 'Saving' : 'Save'} <kbd>{keys('Mod+S')}</kbd></Btn>
          </div>}</div>
          {peek.value && <Peek of={peek.value} close={() => { peek.value = null; grid.current!.root.focus({ preventScroll: true }) }} />}
        </div>
        {inspector.value && <Inspector m={m} r={p ? p.r : loaded || m.added.length ? 0 : -1} json={asRow} go={(by) => grid.current!.go({ r: (p?.r ?? 0) + by, c: p?.c ?? 0 })} />}
      </div>
      {view.value === 'json' && <JsonRows m={m} row={asRow} />}
      {view.value === 'structure' && <Structure schema={tab.schema} name={tab.name} />}
      {view.value !== 'structure' && <footer>
        <Pager m={m} turn={turn} />
        <span class="gap" />
        {view.value === 'rows' && <Selection grid={grid.current} p={p} />}
        {m.why && <button type="button" class="ro" aria-label="Read-only" title={m.why} onClick={refuse}><Icon name="lock" /><span class="wide">Read-only</span></button>}
      </footer>}
      {pop.value && <FilterPop at={pop.value} draft={draft} columns={m.columns} close={() => (pop.value = null)} apply={(f) => applyFilter(f, pop.value!.i)} />}
      {review.value && <Dialog title="Review SQL" class="review" close={() => (review.value = null)}>
        <h2>{plural(review.value.length, 'statement')}, in one transaction</h2>
        <pre>{review.value.join(';\n\n')};</pre>
        <div class="row"><Btn onClick={() => copyText(`${review.value!.join(';\n')};`, 'Copied')} icon="copy">Copy</Btn><span class="gap" /><Btn onClick={() => (review.value = null)}>Close</Btn>
          <Btn class="main" onClick={save}>Save</Btn></div>
      </Dialog>}
    </div>
  )
}

const uuid = (): string => crypto.randomUUID?.() ?? '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0]! & (15 >> (Number(c) / 4)))).toString(16))

/** The rows of this page as JSON, edits included. */
function JsonRows({ m, row }: { m: Rows; row: (r: number) => Json }) {
  m.tick.value
  m.fresh.value
  const n = m.count_()
  return <div class="rows-json">{n ? <Tree v={Array.from({ length: n }, (_, r) => r).filter((r) => !m.gone.has(m.row(r))).map(row)} bar /> : <div class="note"><p>{m.loading.value ? '' : 'No rows.'}</p></div>}</div>
}

/** What a new row gets in a column nobody filled in. */
const blank = (c?: Column) => (!c ? '' : c.generated ? 'computed' : c.default !== null || (c.primaryKey && /^integer$/i.test(c.type) && info.value?.engine === 'sqlite') ? 'default' : c.nullable ? 'NULL' : 'required')

const SIZES = [['50', 50], ['100', 100], ['250', 250], ['500', 500], ['1,000', 1000], ['All, as I scroll', 0]] as const
/** Which rows these are, and the way to the others. The buttons come first, so they stay under the pointer whatever the numbers are. */
function Pager({ m, turn }: { m: Rows; turn: (from: number) => void }) {
  const size = paging.value
  const from = m.from.value
  const n = m.rows.length
  const total = m.total.value
  const last = !!total && !total.about && from + n >= total.n
  const of = total && <> of {total.about && api.has('count') ? <button type="button" class="link" title="Count exactly" onClick={() => void m.countAll()}>about {total.n.toLocaleString()}</button> : total.n.toLocaleString()}</>
  return <>
    {size > 0 && <span class="pages" role="group" aria-label="Pages">
      <Btn icon="chevrons-left" class="wide" label="First page" disabled={!from} onClick={() => turn(0)} />
      <Btn icon="chevron-left" label="Previous page" combo="Alt+PageUp" onPointerEnter={() => m.peek(from - size)} disabled={!from} onClick={() => turn(from - size)} />
      <Btn icon="chevron-right" label="Next page" combo="Alt+PageDown" onPointerEnter={() => !last && n >= size && m.peek(from + size)} disabled={last || n < size} onClick={() => turn(from + size)} />
      <Btn icon="chevrons-right" class="wide" label="Last page" disabled={last || !total || total.about} onClick={() => turn(Math.floor((total!.n - 1) / size) * size)} />
    </span>}
    <Choose label="Rows per page" now={size} of={SIZES} set={(page) => set({ page })}>{size ? <>{size.toLocaleString()}<span class="wide"> per page</span></> : 'All'}</Choose>
    <span class="num at">{size && n ? `${(from + 1).toLocaleString()}-${(from + n).toLocaleString()}` : m.loading.value && !n ? '' : n.toLocaleString()}{of}</span>
  </>
}

/** What is selected: how many cells, and their sum when they are numbers. */
function Selection({ grid, p }: { grid: Grid | null; p: Pos | null }) {
  const g = p && grid?.range
  if (!g || (g.r0 === g.r1 && g.c0 === g.c1)) return null
  const cells = (g.r1 - g.r0 + 1) * (g.c1 - g.c0 + 1)
  let sum = 0
  let numbers = 0
  if (cells <= 100_000) {
    for (const line of grid!.values(g)) if (typeof line === 'number' || (typeof line === 'string' && line !== '' && /^-?\d+(\.\d+)?$/.test(line))) { sum += Number(line); numbers++ }
  }
  return <span class="num wide">{plural(cells, 'cell')}{numbers > 1 && <> · sum {(+sum.toFixed(6)).toLocaleString()} · average {(+(sum / numbers).toFixed(4)).toLocaleString()}</>}</span>
}

function FilterPop({ at, draft, columns, close, apply }: { at: { x: number; y: number; i: number }; draft: { value: Filter }; columns: Column[]; close: () => void; apply: (f: Filter) => void }) {
  const f = draft.value
  const col = columns.find((c) => c.name === f.column)
  const options = isBool(col) ? ['true', 'false'] : col?.options
  const none = f.op === 'null' || f.op === 'notNull'
  const input = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => { input.current?.focus() }, [])
  const text = isText(col)
  const ops = OPS.filter((o) => text || !/contains|With/i.test(o.op) || o.op === 'contains')
  return (
    <div class="veil" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <form class="menu filter" style={{ left: `${Math.max(8, Math.min(at.x, innerWidth - 320))}px`, top: `${at.y}px` }} onSubmit={(e) => { e.preventDefault(); apply(none ? { column: f.column, op: f.op } : f) }} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); close() } }}>
        <div class="row"><b class="mono">{f.column}</b>
          <select aria-label="How to compare" value={f.op} onChange={(e) => { draft.value = { ...f, op: e.currentTarget.value as FilterOp }; input.current?.focus() }}>{ops.map((o) => <option key={o.op} value={o.op}>{o.label}</option>)}</select></div>
        {!none && <input ref={input} autocomplete="off" class="box mono" aria-label="Value" list={options ? 'sk-options' : undefined} value={String(f.value ?? '')} placeholder={f.op === 'in' ? 'one, two, three' : col?.type ? tidy(col.type) : 'value'} onInput={(e) => (draft.value = { ...f, value: e.currentTarget.value })} />}
        {options && <datalist id="sk-options">{options.map((o) => <option key={o} value={o} />)}</datalist>}
        <div class="row"><span class="gap" /><Btn onClick={close}>Cancel</Btn><button type="submit" class="b main">Apply</button></div>
      </form>
    </div>
  )
}

/** One row, field by field, and the rows elsewhere that point at it. */
/** Least, usual and most width of the row panel. */
const ROW = [240, 300, 720] as const
function Inspector({ m, r, go, json }: { m: Rows; r: number; go: (by: number) => void; json: (r: number) => Json }) {
  const fit = (w: number) => Math.round(Math.max(ROW[0], Math.min(ROW[2], w)))
  // While it is held only the panel is sized. What it came to is kept when it is let go.
  const size = (e: PointerEvent) => {
    if (e.button) return
    e.preventDefault()
    const pane = (e.currentTarget as Element).closest<HTMLElement>('.inspect')!
    const free = hold(pane, 'col-resize')
    const [x, from] = [e.clientX, pane.offsetWidth]
    // The rows keep some room beside it.
    const most = pane.parentElement!.clientWidth - 200
    let to = from
    const move = (v: PointerEvent) => { to = Math.min(most, fit(from + x - v.clientX)); if (Math.abs(to - ROW[1]) < 6) to = ROW[1]; pane.style.width = `${to}px` }
    const up = () => { free(); removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); set({ row: fit(to) }) }
    addEventListener('pointermove', move)
    addEventListener('pointerup', up)
    addEventListener('pointercancel', up)
  }
  m.tick.value
  m.fresh.value
  const id = r < 0 || r >= m.count_() ? null : m.row(r)
  return (
    <aside class="inspect" aria-label="Row details" style={{ width: `${rowWide.value}px` }}>
      <div class="size" role="separator" aria-orientation="vertical" aria-label="Width of the row" aria-valuenow={rowWide.value} aria-valuemin={ROW[0]} aria-valuemax={ROW[2]} tabIndex={0} onPointerDown={size} onDblClick={() => set({ row: ROW[1] })}
        onKeyDown={(e) => { const d = e.key === 'ArrowLeft' ? 16 : e.key === 'ArrowRight' ? -16 : 0; if (d) { e.preventDefault(); set({ row: fit(rowWide.value + d) }) } }} />
      <header><b>{id === null ? 'Row' : id < 0 ? 'New row' : `Row ${m.label(r)}`}</b><span class="gap" />
        <Btn icon="arrow-up" label="Row above" disabled={r < 1} onClick={() => go(-1)} /><Btn icon="arrow-down" label="Row below" disabled={r < 0 || r >= m.count_() - 1} onClick={() => go(1)} />
        <Btn icon="copy" label="Copy as JSON" disabled={id === null} onClick={() => copyText(jsonText(json(r)), 'Copied')} /><Btn icon="x" label="Close" onClick={() => showRow(false)} /></header>
      {id === null ? <p class="quiet">Pick a row to see all of it.</p> : <div class="fields">
        {m.names.map((name, c) => <Field key={name} m={m} r={r} c={c} name={name} />)}
        {api.has('filters') && m.pointers(id).length > 0 && <section>
          <h2>Referenced by</h2>
          {m.pointers(id).map((x) => <button key={x.name + x.columns} type="button" class="to" onClick={() => openTable(x.schema, x.name, { filters: x.filters })}><Icon name="table" /><span>{x.name}</span><small>{x.columns.join(', ')}</small><Icon name="arrow-up-right" /></button>)}
        </section>}
      </div>}
    </aside>
  )
}

function Field({ m, r, c, name }: { m: Rows; r: number; c: number; name: string }) {
  const col = m.columns.find((x) => x.name === name)
  const v = m.cell(r, c)
  const st = m.state(r, c)
  const locked = !m.editable || !!col?.generated
  const text = v == null ? '' : pretty(show(v), col?.type)
  const tall = /json|xml|\[\]/i.test(col?.type ?? '')
  const lines = Math.min(12, Math.max(1, text.split('\n').length, Math.ceil(text.length / (tall ? 38 : 24))))
  const box = useRef<HTMLTextAreaElement>(null)
  // Drawn again while someone types in it: what they typed stays.
  const typing = box.current && box.current === document.activeElement
  const now = useRef(() => r)
  return (
    <label class={`f${tall ? ' tall' : ''}${st.includes('e') ? ' edited' : ''}`}>
      <b title={`${name}  ${tidy(col?.type ?? '')}`}>{name}</b>
      <textarea ref={box} class="box mono" autocomplete="off" rows={lines} spellcheck={false} value={typing ? box.current!.value : text} readOnly={locked || st.includes('c')} placeholder={v === undefined ? (col?.default ? `default: ${col.default}` : blank(col)) : v === null ? 'NULL' : ''}
        onFocus={() => { now.current = m.hold(r); m.type(r) }} onBlur={() => m.type(null)} onChange={(e) => { const t = e.currentTarget.value; if (t !== text) m.put([[now.current(), c, t === '' && col?.nullable && !isText(col) ? null : t]]) }} />
      {st.includes('c') ? <button type="button" class="link more" onClick={() => void m.whole(r, c).then(() => m.tick.value++, (e) => complain('Not loaded', e))}>Load all of it</button>
        : !locked && col?.nullable && v !== null && <button type="button" class="link" onClick={() => m.put([[r, c, null]])}>Set NULL</button>}
    </label>
  )
}
