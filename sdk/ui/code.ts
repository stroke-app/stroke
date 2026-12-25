/**
 * The SQL editor: CodeMirror, in a file of its own that is loaded when the first console opens.
 * It lives in a shadow root. There its styles are style sheet objects, which a strict content
 * security policy allows, and a site's own CSS doesn't reach it.
 */
import { acceptCompletion, autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, startCompletion, type Completion, type CompletionContext } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { MySQL, PostgreSQL, SQLite, sql } from '@codemirror/lang-sql'
import { bracketMatching, codeFolding, foldGutter, foldKeymap, HighlightStyle, indentUnit, syntaxHighlighting } from '@codemirror/language'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { Annotation, EditorSelection, EditorState, Prec, RangeSetBuilder, StateEffect, StateField, Transaction } from '@codemirror/state'
import { Decoration, drawSelection, dropCursor, EditorView, gutter, GutterMarker, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, placeholder, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'
import type { Cursor, SharedText } from './live.ts'

export interface Suggestion { text: string; note: string; from: number; icon: string; key?: boolean }
export interface CodeOptions {
  text: string
  from: number
  to: number
  dialect: 'postgres' | 'mysql' | 'sqlite'
  hint: string
  mac: boolean
  onText: (text: string) => void
  onMove: (from: number, to: number) => void
  onRun: (all: boolean) => void
  complete: (text: string, at: number, asked: boolean) => Suggestion[]
  /** The statement at a place, which has the mark that runs it. */
  statement: (text: string, at: number) => { from: number; to: number } | undefined
  /** Whether a name is a table, and what a click on it with Cmd or Ctrl does. */
  isTable: (name: string) => boolean
  open: (name: string) => void
  shared?: SharedText
}
/** Text typed over a selection. Left to the browser, it copies the colours of what it replaces as inline styles, which the page's policy refuses with an error each time. */
const overtype = EditorView.domEventHandlers({
  beforeinput(e, view) {
    const { state } = view
    const { from, to, empty } = state.selection.main
    if (e.inputType !== 'insertText' || e.data === null || empty || e.isComposing || state.selection.ranges.length > 1) return false
    const text = e.data
    const insert = () => state.update({ ...state.replaceSelection(text), userEvent: 'input.type', scrollIntoView: true })
    if (!state.facet(EditorView.inputHandler).some((h) => h(view, from, to, text, insert))) view.dispatch(insert())
    e.preventDefault()
    return true
  },
})

export interface CodeHandle {
  text(): string
  selection(): { from: number; to: number }
  set(text: string): void
  focus(): void
  show(at: number): void
  bad(at: number): void
  others(all: Cursor[]): void
  resize(): void
  destroy(): void
}

const REMOTE = Annotation.define<boolean>()
const setBad = StateEffect.define<number>()
const badMark = Decoration.mark({ class: 'bad' })
const bads = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(v, tr) {
    v = v.map(tr.changes)
    for (const e of tr.effects) {
      if (!e.is(setBad)) continue
      if (e.value < 0 || e.value >= tr.state.doc.length) v = Decoration.none
      else {
        const w = tr.state.wordAt(e.value)
        v = Decoration.set(badMark.range(w?.from ?? e.value, w?.to ?? e.value + 1))
      }
    }
    return v
  },
  provide: (f) => EditorView.decorations.from(f),
})

class Caret extends WidgetType {
  who: Cursor
  constructor(who: Cursor) { super(); this.who = who }
  override eq(o: Caret) { return o.who.name === this.who.name && o.who.color === this.who.color }
  toDOM() {
    const e = document.createElement('span')
    e.className = 'caret'
    e.style.color = this.who.color
    const b = document.createElement('b')
    b.textContent = this.who.name
    b.style.background = this.who.color
    e.append(b)
    return e
  }
}
const setOthers = StateEffect.define<Cursor[]>()
const others = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(v, tr) {
    v = v.map(tr.changes)
    for (const e of tr.effects) if (e.is(setOthers)) v = Decoration.set(e.value.map((c) => Decoration.widget({ widget: new Caret(c), side: 1 }).range(Math.min(c.to, tr.state.doc.length))), true)
    return v
  },
  provide: (f) => EditorView.decorations.from(f),
})

const colours = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier], color: 'var(--k)' },
  { tag: [t.string, t.special(t.string)], color: 'var(--s)' },
  { tag: [t.number, t.bool, t.null], color: 'var(--n)' },
  { tag: [t.typeName, t.standard(t.name)], color: 'var(--f)' },
  { tag: t.comment, color: 'var(--faint)' },
  { tag: [t.punctuation, t.operator], color: 'var(--dim)' },
])

const PLAY = 'M6 4.5v15l12.5-7.5z'
const svg = (d: string, cls: string) => {
  const e = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  e.setAttribute('viewBox', '0 0 24 24')
  e.setAttribute('class', cls)
  e.setAttribute('aria-hidden', 'true')
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  p.setAttribute('d', d)
  e.append(p)
  return e
}
class Play extends GutterMarker {
  override toDOM() {
    const b = document.createElement('span')
    b.className = 'play'
    b.title = 'Run this statement'
    b.append(svg(PLAY, 'i'))
    return b
  }
}
const play = new Play()

const theme = EditorView.theme({
  '&': { height: '100%', color: 'var(--text)', background: 'transparent', fontSize: 'var(--sm)' },
  '&.cm-focused': { outline: '0' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '20px', overflow: 'auto', scrollbarWidth: 'thin', scrollbarColor: 'var(--fill2) transparent' },
  '.cm-content': { padding: '10px 0', caretColor: 'var(--text)' },
  '.cm-line': { padding: '0 24px 0 6px' },
  '.cm-gutters': { background: 'var(--bg)', color: 'var(--faint)', border: '0', userSelect: 'none' },
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '34px', padding: '0 4px 0 8px' },
  '.cm-activeLineGutter': { background: 'transparent', color: 'var(--text)' },
  '.cm-activeLine': { background: 'transparent' },
  '&.cm-focused .cm-activeLine': { background: 'var(--fill)' },
  '.cm-runs': { width: '20px' },
  '.play': { display: 'grid', placeItems: 'center', width: '20px', height: '20px', color: 'var(--faint)', cursor: 'pointer' },
  '.play svg': { width: '11px', height: '11px', fill: 'currentColor' },
  '.play:hover': { color: 'var(--ring)' },
  '.cm-foldGutter': { width: '14px' },
  '.cm-foldGutter .cm-gutterElement': { textAlign: 'center', cursor: 'pointer', opacity: '0', transition: 'opacity .12s' },
  '.cm-gutters:hover .cm-foldGutter .cm-gutterElement, .cm-foldGutter .shut': { opacity: '1' },
  '.cm-foldGutter .cm-gutterElement:hover': { color: 'var(--text)' },
  '.cm-foldGutter svg': { width: '11px', height: '20px', fill: 'none', stroke: 'currentColor', strokeWidth: '2.25', strokeLinecap: 'round', strokeLinejoin: 'round' },
  '.cm-foldPlaceholder': { background: 'var(--fill2)', border: '0', color: 'var(--dim)', padding: '0 6px', margin: '0 4px', borderRadius: '4px' },
  '.cm-cursor': { borderLeft: '2px solid var(--ring)', marginLeft: '-1px' },
  '.cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': { background: 'var(--pick)' },
  '.cm-selectionMatch': { background: 'var(--fill2)', borderRadius: '2px' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { background: 'var(--fill2)', color: 'inherit', borderRadius: '2px' },
  '.cm-nonmatchingBracket, &.cm-focused .cm-nonmatchingBracket': { background: 'transparent', color: 'var(--bad)' },
  '.cm-placeholder': { color: 'var(--faint)' },
  '.bad': { textDecoration: 'underline wavy var(--bad)', textUnderlineOffset: '4px' },
  '.go': { color: 'var(--link) !important', textDecoration: 'underline', textUnderlineOffset: '3px', cursor: 'pointer' },
  '.go *': { color: 'inherit !important' },
  '.caret': { position: 'relative', display: 'inline-block', width: '0', height: '1em', borderLeft: '2px solid', marginInline: '-1px', verticalAlign: 'text-bottom', pointerEvents: 'none' },
  '.caret b': { position: 'absolute', bottom: '100%', left: '-2px', padding: '0 4px', borderRadius: '4px 4px 4px 0', color: '#fff', font: '600 10px/14px var(--sans)', whiteSpace: 'nowrap' },
  /* What it suggests. */
  '.cm-tooltip': { background: 'var(--pop)', color: 'var(--text)', border: '0', borderRadius: 'var(--menu-r)', boxShadow: '0 0 0 1px var(--line), 0 18px 44px -14px var(--shade)', overflow: 'hidden', zIndex: '70' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': { fontFamily: 'var(--mono)', fontSize: 'var(--sm)', maxHeight: '236px', minWidth: '230px', maxWidth: '420px', padding: '4px', scrollbarWidth: 'thin' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': { display: 'flex', alignItems: 'center', gap: '8px', height: '26px', padding: '0 9px 0 7px', borderRadius: 'calc(var(--r) - 1px)', color: 'var(--dim)' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': { background: 'var(--fill2)', color: 'var(--text)' },
  '.cm-completionLabel': { flex: '1', overflow: 'hidden', textOverflow: 'ellipsis' },
  '.cm-completionDetail': { margin: '0', paddingLeft: '18px', fontStyle: 'normal', fontFamily: 'var(--sans)', fontSize: '11px', color: 'var(--faint)' },
  '.cm-completionMatchedText': { textDecoration: 'none', fontWeight: '600', color: 'var(--text)' },
  '.kind': { width: '13px', height: '13px', flex: 'none', fill: 'none', stroke: 'var(--faint)', strokeWidth: '1.75', strokeLinecap: 'round', strokeLinejoin: 'round' },
  '.kind.key': { stroke: 'var(--n)' },
  /* Find and replace. */
  '.cm-panels': { background: 'var(--side-bg)', color: 'var(--dim)', border: '0 !important', fontFamily: 'var(--sans)', fontSize: 'var(--sm)' },
  '.cm-panel.cm-search': { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '5px', padding: '7px 34px 7px 10px' },
  '.cm-panel.cm-search br': { flexBasis: '100%', height: '0', content: '""' },
  '.cm-panel.cm-search label': { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: 'var(--xs)', margin: '0' },
  '.cm-panel.cm-search [name=close]': { top: '7px', right: '8px', width: '24px', height: '24px', borderRadius: 'var(--r)', color: 'var(--dim)', fontSize: '16px' },
  '.cm-textfield': { height: '26px', margin: '0', padding: '0 8px', border: '0', borderRadius: 'var(--r)', background: 'var(--fill)', color: 'var(--text)', font: 'var(--sm)/1 var(--mono)', outline: '0' },
  '.cm-textfield:focus': { background: 'var(--fill2)' },
  '.cm-button': { height: '26px', margin: '0', padding: '0 9px', border: '0', borderRadius: 'var(--r)', background: 'var(--fill)', color: 'var(--text)', font: '500 var(--sm)/1 var(--sans)' },
  '.cm-button:hover, .cm-panel.cm-search [name=close]:hover': { background: 'var(--fill2)' },
  '.cm-searchMatch': { background: 'var(--edit-fill)' },
  '.cm-searchMatch-selected': { background: 'var(--pick)' },
})

/** A name under the pointer, as a link while Cmd or Ctrl is held. */
const links = (o: CodeOptions) => {
  const name = (view: EditorView, x: number, y: number) => {
    const at = view.posAtCoords({ x, y })
    const w = at === null ? null : view.state.wordAt(at)
    return w && o.isTable(view.state.sliceDoc(w.from, w.to)) ? w : null
  }
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet = Decoration.none
    at: [number, number] | null = null
    view: EditorView
    constructor(view: EditorView) {
      this.view = view
      addEventListener('keydown', this.key)
      addEventListener('keyup', this.key)
    }
    key = (e: KeyboardEvent) => { if (this.at && /^(Meta|Control)$/.test(e.key)) this.mark(o.mac ? e.metaKey : e.ctrlKey) }
    mark(on: boolean) {
      const w = on && this.at ? name(this.view, ...this.at) : null
      const was = this.decorations
      this.decorations = w ? Decoration.set(Decoration.mark({ class: 'go' }).range(w.from, w.to)) : Decoration.none
      if (was.size || w) this.view.dispatch({})
    }
    update(u: ViewUpdate) { if (u.docChanged) this.decorations = Decoration.none }
    destroy() { removeEventListener('keydown', this.key); removeEventListener('keyup', this.key) }
  }, {
    decorations: (v) => v.decorations,
    eventHandlers: {
      mousemove(e) { this.at = [e.clientX, e.clientY]; const on = o.mac ? e.metaKey : e.ctrlKey; if (on || this.decorations.size) this.mark(on) },
      mouseleave() { this.at = null; if (this.decorations.size) this.mark(false) },
      mousedown(e, view) {
        if (e.button || !(o.mac ? e.metaKey : e.ctrlKey)) return false
        const w = name(view, e.clientX, e.clientY)
        if (!w) return false
        e.preventDefault()
        o.open(view.state.sliceDoc(w.from, w.to))
        return true
      },
    },
  })
}

export function createCode(host: HTMLElement, o: CodeOptions): CodeHandle {
  const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' })
  const run = (all: boolean) => () => { o.onRun(all); return true }
  const source = (c: CompletionContext) => {
    const found = o.complete(c.state.doc.toString(), c.pos, c.explicit)
    if (!found.length) return null
    return { from: found[0]!.from, filter: false, options: found.map((s): Completion & Suggestion => ({ ...s, label: s.text, detail: s.note })), getMatch: (x: Completion) => {
      const typed = c.state.sliceDoc(found[0]!.from, c.pos).toLowerCase()
      const i = typed ? x.label.toLowerCase().indexOf(typed) : -1
      return i < 0 ? [] : [i, i + typed.length]
    } }
  }
  const view = new EditorView({
    parent: root,
    root,
    state: EditorState.create({
      doc: o.text,
      selection: EditorSelection.single(Math.min(o.from, o.text.length), Math.min(o.to, o.text.length)),
      extensions: [
        gutter({
          class: 'cm-runs',
          markers: (v) => {
            const b = new RangeSetBuilder<GutterMarker>()
            const s = o.statement(v.state.doc.toString(), v.state.selection.main.head)
            if (s && v.state.sliceDoc(s.from, s.to).trim()) { const l = v.state.doc.lineAt(s.from); b.add(l.from, l.from, play) }
            return b.finish()
          },
          lineMarkerChange: (u) => u.docChanged || u.selectionSet,
          domEventHandlers: { mousedown: (_, line, e) => { if (!(e.target as Element).closest('.play')) return false; e.preventDefault(); void line; o.onRun(false); return true } },
        }),
        lineNumbers(), highlightActiveLineGutter(), highlightActiveLine(),
        foldGutter({ markerDOM: (open) => { const s = document.createElement('span'); s.className = open ? '' : 'shut'; s.append(svg(open ? 'M6 9l6 6 6-6' : 'M9 6l6 6-6 6', '')); return s } }),
        codeFolding(), history(), drawSelection(), dropCursor(), bracketMatching(), closeBrackets(), overtype, highlightSelectionMatches({ minSelectionLength: 2 }), search({ top: true }),
        EditorState.allowMultipleSelections.of(true), indentUnit.of('  '), EditorState.tabSize.of(2),
        sql({ dialect: o.dialect === 'mysql' ? MySQL : o.dialect === 'sqlite' ? SQLite : PostgreSQL }),
        syntaxHighlighting(colours),
        autocompletion({
          override: [source], icons: false, activateOnTypingDelay: 40, interactionDelay: 0, maxRenderedOptions: 40,
          addToOptions: [{ position: 20, render: (x) => svg((x as Completion & Suggestion).icon, `kind${(x as Completion & Suggestion).key ? ' key' : ''}`) }],
        }),
        Prec.highest(keymap.of([{ key: 'Mod-Enter', run: run(false), shift: run(true) }, ...(o.mac ? [{ key: 'Ctrl-Enter', run: run(false), shift: run(true) }] : []), { key: 'Tab', run: acceptCompletion }, { key: 'Ctrl-Space', run: startCompletion }])),
        keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, indentWithTab]),
        placeholder(o.hint),
        EditorView.contentAttributes.of({ 'aria-label': 'SQL', spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off' }),
        bads, others, links(o), theme,
        EditorView.updateListener.of((u) => {
          if (u.docChanged) {
            if (o.shared && !u.transactions.some((x) => x.annotation(REMOTE))) u.changes.iterChanges((a, b, from, _to, insert) => o.shared!.edit(from, b - a, insert.toString()))
            o.onText(u.state.doc.toString())
          }
          if (u.docChanged || u.selectionSet) { const { from, to } = u.state.selection.main; o.onMove(from, to) }
        }),
      ],
    }),
  })
  const stop = o.shared?.watch((at, remove, insert) => view.dispatch({ changes: { from: at, to: at + remove, insert }, annotations: [REMOTE.of(true), Transaction.addToHistory.of(false)] }))
  return {
    text: () => view.state.doc.toString(),
    selection: () => ({ from: view.state.selection.main.from, to: view.state.selection.main.to }),
    set: (text) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: text.length }, scrollIntoView: true }),
    focus: () => view.focus(),
    show: (at) => { view.focus(); view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: 'center' }) }) },
    bad: (at) => view.dispatch({ effects: setBad.of(at) }),
    others: (all) => view.dispatch({ effects: setOthers.of(all) }),
    resize: () => view.requestMeasure(),
    destroy: () => { stop?.(); view.destroy() },
  }
}
