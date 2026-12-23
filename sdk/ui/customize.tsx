/** Settings: how the studio looks, and the keyboard shortcuts. Every change is on the page as it is made, and kept in this browser. */
import { signal, useSignal, useSignalEffect } from '@preact/signals'
import type { ComponentChildren, JSX } from 'preact'
import type { Look, ThemeName } from '../src/look.ts'
import { copyText } from './export.ts'
import type { IconName } from './icons.ts'
import { clean, pairOf, reaches, shades, THEMES } from './look.ts'
import { Btn, Choose, Dialog, Icon, keys, Menu } from './parts.tsx'
import { dressing, host, set, settings, type Page } from './state.ts'
import { look, restyle } from './theme.ts'

const system = matchMedia('(prefers-color-scheme: dark)')
const night = signal(system.matches)
system.addEventListener('change', () => (night.value = system.matches))
type Mode = 'light' | 'dark'

/** Arrows go along a group of choices, and choose. */
const step = (e: KeyboardEvent, down = 1) => {
  const by = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: down, ArrowUp: -down }[e.key]
  if (!by) return
  e.preventDefault()
  const all = [...(e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role=radio]')]
  const to = all[all.indexOf(e.target as HTMLElement) + by]
  to?.focus()
  to?.click()
}

function Group({ title, note, side, children }: { title: string; note?: string; side?: ComponentChildren; children: ComponentChildren }) {
  return <section><header><h3>{title}</h3>{side}</header>{note && <p>{note}</p>}<div class="group">{children}</div></section>
}
/** What it is, what it does, and at the end the control. */
function Row({ title, note, children }: { title: string; note?: ComponentChildren; children: ComponentChildren }) {
  return <div class="set"><div><b>{title}</b>{note && <p>{note}</p>}</div>{children}</div>
}
function Pick<const T extends string | number>({ title, note, of, now, set: put }: { title: string; note?: string; of: readonly (readonly [string, T])[]; now: T; set: (v: T) => void }) {
  return <Row title={title} note={note}><Choose label={title} of={of} now={now} set={put} /></Row>
}
function Switch({ title, note, on, set: put }: { title: string; note?: string; on: boolean; set: (v: boolean) => void }) {
  return <Row title={title} note={note}><button type="button" class="switch" role="switch" aria-checked={on} aria-label={title} onClick={() => put(!on)} /></Row>
}
function Slide({ title, note, min, max, now, unit = '', set: put }: { title: string; note?: string; min: number; max: number; now: number; unit?: string; set: (v: number) => void }) {
  return <Row title={title} note={note}><output>{now}{unit}</output><input type="range" aria-label={title} min={min} max={max} value={now} style={{ '--at': `${((now - min) / (max - min)) * 100}%` }} onInput={(e) => put(e.currentTarget.valueAsNumber)} /></Row>
}

/** Whether this computer has a typeface: text in it is as wide as in the one behind it when it doesn't. */
function here(name: string): boolean {
  const pen = document.createElement('canvas').getContext('2d')!
  const wide = (f: string) => { pen.font = `40px ${f}`; return pen.measureText('mmmMwWli10@').width }
  return ['monospace', 'serif'].some((f) => wide(`"${name.replace(/["\\]/g, '')}", ${f}`) !== wide(f))
}
const FACES = {
  font: [['Automatic', ''], ['Adwaita Sans', 'Adwaita Sans'], ['The system\'s', 'system-ui'], ['Inter', 'Inter'], ['Geist', 'Geist'], ['Roboto', 'Roboto']],
  mono: [['Adwaita Mono', ''], ['The system\'s', 'ui-monospace'], ['JetBrains Mono', 'JetBrains Mono'], ['Geist Mono', 'Geist Mono'], ['Fira Code', 'Fira Code']],
} as const
function Face({ title, note, k }: { title: string; note: string; k: 'font' | 'mono' }) {
  const now = look.value[k] ?? ''
  const known = FACES[k].filter(([l, v]) => !v || /^(system-ui|ui-monospace)$/.test(v) || v === now || here(l))
  const other = useSignal(!known.some(([, v]) => v === now))
  return <Row title={title} note={now && !/^(system-ui|ui-monospace)$/.test(now) && !here(now) ? <span class="bad">{`This computer has no typeface called ${now}.`}</span> : note}>
    {other.value && <input class="box" autocomplete="off" spellcheck={false} aria-label={`${title}, by name`} placeholder="Name of a typeface" value={now} onInput={(e) => restyle({ [k]: e.currentTarget.value || undefined })} />}
    <Choose label={title} of={[...known, ['Another one', '?']] as const} now={other.value ? '?' : now} set={(v) => { other.value = v === '?'; if (v !== '?') restyle({ [k]: v || undefined }) }} />
  </Row>
}
function Colour({ title, note, now, set: put }: { title: string; note: string; now: string; set: (v: string) => void }) {
  return <Row title={title} note={note}><span class="hue">
    <input type="color" aria-label={title} value={now} onInput={(e) => put(e.currentTarget.value)} />
    <input class="mono" aria-label={`${title}, as #rrggbb`} autocomplete="off" spellcheck={false} maxLength={7} value={now} onInput={(e) => { const v = `#${e.currentTarget.value.replace('#', '')}`; if (/^#[\da-f]{6}$/i.test(v)) put(v.toLowerCase()) }} onBlur={(e) => (e.currentTarget.value = now)} />
  </span></Row>
}

/** The studio, very small. */
function Tiny({ mode, l }: { mode: Mode; l: Look }) {
  const s = shades(pairOf(l, mode), l.contrast)
  const bar = (w: string, c = s.fill2) => <u style={{ width: w, background: c }} />
  return <span class="tiny" style={{ background: s.bg, borderColor: s.line }}>
    <i style={{ background: s['side-bg'], borderColor: s.line }}>{bar('60%', s.faint)}{bar('100%', s.fill)}{bar('100%')}{bar('100%', s.fill)}{bar('100%', s.fill)}</i>
    <span><b style={{ borderColor: s.line }}>{bar('22%')}{bar('14%', s.fill)}<u style={{ width: '13%', marginInlineStart: 'auto', background: s.accent }} /></b>
      {[62, 48, 70, 40].map((w) => <b key={w} style={{ borderColor: s.grid }}>{bar('10%', s.faint)}{bar(`${w * 0.5}%`)}{bar(`${(110 - w) * 0.35}%`)}</b>)}</span>
  </span>
}
/** A theme as a small round sample of its two colours. */
const orb = ([bg, accent]: readonly [string, string]) => ({ background: `radial-gradient(circle at 74% 22%, ${accent}, transparent 64%), radial-gradient(circle at 16% 92%, ${accent}66, transparent 58%), ${bg}` })

function Appearance() {
  const l = look.value
  const mode: Mode = l.mode ?? (night.value ? 'dark' : 'light')
  const [background, accent] = pairOf(l, mode)
  const own = !!(l[mode]?.background || l[mode]?.accent)
  const paint = (p: Look['light']) => restyle({ [mode]: { ...l[mode], ...p } })
  return <>
    <section><header><h3>Color scheme</h3></header>
      <div class="modes" role="radiogroup" aria-label="Color scheme" onKeyDown={(e) => step(e)}>
        {([['System', undefined], ['Light', 'light'], ['Dark', 'dark']] as const).map(([label, v]) => <button key={label} type="button" role="radio" aria-checked={l.mode === v} tabIndex={l.mode === v ? 0 : -1} onClick={() => restyle({ mode: v })}>
          <span class="shot">{v !== 'dark' && <Tiny mode="light" l={l} />}{v !== 'light' && <Tiny mode="dark" l={l} />}</span>{label}</button>)}
      </div>
    </section>
    <section><header><h3>Themes</h3></header>
      <div class="themes" role="radiogroup" aria-label="Theme" onKeyDown={(e) => step(e, 3)}>
        {(Object.keys(THEMES) as ThemeName[]).map((id) => {
          const on = (l.theme ?? 'stroke') === id
          return <button key={id} type="button" role="radio" aria-checked={on && !own} tabIndex={on ? 0 : -1} onClick={() => restyle({ theme: id, light: {}, dark: {} })}>
            <span><i style={orb(THEMES[id].light)} /><i style={orb(THEMES[id].dark)} /></span>{THEMES[id].label}{on && !own && <Icon name="check" />}</button>
        })}
      </div>
    </section>
    <Group title={`Colors in ${mode} mode`}>
      <Colour title="Background" note="Panels, lines and text are worked out from it, and text stays readable." now={background} set={(v) => paint({ background: v })} />
      <Colour title="Accent" note="The main button, the selected cell and links." now={accent} set={(v) => paint({ accent: v })} />
      <Slide title="Contrast" note="How strong lines and quiet text are." min={0} max={100} unit="%" now={l.contrast ?? 50} set={(contrast) => restyle({ contrast })} />
    </Group>
  </>
}

function Type() {
  const l = look.value
  return <>
    <Group title="Typefaces">
      <Face title="Interface" note="Everything but SQL. San Francisco on a Mac, Adwaita Sans elsewhere." k="font" />
      <Face title="SQL and code" note="Every letter is equally wide." k="mono" />
      <Slide title="Text size" note="SQL and code are one pixel smaller." min={11} max={18} unit=" px" now={l.size ?? 13} set={(size) => restyle({ size })} />
    </Group>
    <section><header><h3>Preview</h3></header>
      <div class="group sample"><b>orders</b><p>40,000 rows, changed 2 minutes ago</p><code><i class="k">select</i> id, total <i class="k">from</i> orders <i class="k">where</i> status = <i class="s">'paid'</i>;</code></div>
    </section>
  </>
}

function Layout() {
  const l = look.value
  return <>
    <Group title="Rows">
      <Pick title="Row height" of={[['Compact', 'compact'], ['Normal', 'normal'], ['Roomy', 'roomy']]} now={l.density ?? 'normal'} set={(density) => restyle({ density })} />
      <Pick title="Rows per page" note="Or one long list that loads as you scroll." of={[['50', 50], ['100', 100], ['250', 250], ['500', 500], ['1,000', 1000], ['All, as I scroll', 0]]} now={settings.value.page} set={(page) => set({ page })} />
      <Pick title="Lines between cells" of={[['Rows and columns', 'all'], ['Rows', 'rows'], ['None', 'none']]} now={l.lines ?? 'all'} set={(lines) => restyle({ lines })} />
      <Switch title="Shade every other row" on={!!l.stripes} set={(stripes) => restyle({ stripes })} />
      <Switch title="Column types" note="Next to each name in the header." on={l.types !== false} set={(types) => restyle({ types })} />
    </Group>
    <Group title="Frame">
      <Pick title="Sidebar" of={[['Left', 'left'], ['Right', 'right']]} now={l.sidebar ?? 'left'} set={(sidebar) => restyle({ sidebar })} />
      <Switch title="Row counts in the sidebar" on={l.counts !== false} set={(counts) => restyle({ counts })} />
      <Slide title="Corners" note="0 is square." min={0} max={14} unit=" px" now={l.radius ?? 8} set={(radius) => restyle({ radius })} />
    </Group>
  </>
}

function Advanced() {
  const l = look.value
  const text = useSignal('')
  const wrong = useSignal('')
  // As text, unless it is being typed there.
  useSignalEffect(() => {
    const t = JSON.stringify(look.value, null, 2)
    if (document.activeElement?.id !== 'sk-look') { text.value = t; wrong.value = '' }
  })
  const type = (v: string) => {
    text.value = v
    try {
      wear(JSON.parse(v || '{}'))
      wrong.value = ''
    } catch {
      wrong.value = "Not finished yet: this isn't JSON."
    }
  }
  return <>
    <section><header><h3>Your own CSS</h3></header><p>Applied on top of everything, in this studio only.</p>
      <textarea class="box" aria-label="Your own CSS" spellcheck={false} placeholder={'.gh b { font-weight: 700 }\n--row: 36px;'} value={l.css ?? ''} onInput={(e) => restyle({ css: e.currentTarget.value || undefined })} />
      {reaches(l.css ?? '') && <p class="bad">Not used: CSS here can't load files or contain backslashes.</p>}
    </section>
    <section><header><h3>This look as text</h3><Btn class="line" icon="copy" onClick={() => copyText(JSON.stringify(look.value, null, 2), 'Look copied')}>Copy</Btn></header><p>Paste one here to use it, or give it to <code>createStudio({'{ theme }'})</code>.</p>
      <textarea id="sk-look" class="box" aria-label="This look as text" spellcheck={false} value={text.value} onInput={(e) => type(e.currentTarget.value)} onBlur={() => { if (!wrong.value) text.value = JSON.stringify(look.value, null, 2) }} />
      {wrong.value && <p class="bad">{wrong.value}</p>}
    </section>
  </>
}
/** This look and nothing of the one before. */
const wear = (v: unknown) => restyle({ ...Object.fromEntries(Object.keys(settings.value.look).map((k) => [k, undefined])), ...clean(v) })

const KEYS: [string, [string, string][]][] = [
  ['Anywhere', [['Mod+K', 'Go to anything'], ['/', 'Find a table'], ['Mod+B', 'Show or hide the sidebar'], ['Mod+,', 'Settings'], ['Alt+N', 'New SQL console'], ['Alt+W', 'Close the tab'], ['Alt+1', 'First tab, and so on to 9'], ['Alt+[', 'Tab before, and ] for the next']]],
  ['Rows', [['↵', 'Edit the cell'], ['Space', 'Row details, or flip a true or false'], ['Mod+C', 'Copy the selection'], ['Mod+V', 'Paste into cells'], ['⌫', 'Clear to NULL'], ['Mod+⌫', 'Delete the rows'], ['Mod+Z', 'Undo an edit'], ['Mod+S', 'Save the edits'], ['Alt+↵', 'Open the row it points at'], ['Alt+PageDown', 'Next page, and PageUp for the one before'], ['Mod+F', 'Search rows']]],
  ['SQL', [['Mod+↵', 'Run the statement or the selection'], ['Mod+Shift+↵', 'Run everything'], ['Ctrl+Space', 'Suggest'], ['Mod+/', 'Comment the line']]],
]
const Keys = () => <>{KEYS.map(([t, list]) => <Group key={t} title={t}>{list.map(([k, d]) => <Row key={k} title={d}><kbd>{keys(k)}</kbd></Row>)}</Group>)}</>

const PAGES: [Page, string, IconName, () => JSX.Element][] = [
  ['look', 'Appearance', 'palette', Appearance], ['type', 'Typography', 'type', Type], ['rows', 'Rows and layout', 'rows-3', Layout], ['more', 'CSS and sharing', 'code-xml', Advanced], ['keys', 'Keyboard shortcuts', 'keyboard', Keys],
]
export function Customize(): JSX.Element | null {
  const shown = host.fixed ? PAGES.slice(-1) : PAGES
  const [id, title, , View] = shown.find((p) => p[0] === dressing.value) ?? shown[0]!
  return (
    <Dialog title="Settings" class="dress" close={() => (dressing.value = '')}>
      <nav aria-label="Settings" autofocus tabIndex={-1}>{shown.map(([p, l, icon]) => <button key={p} type="button" aria-current={p === id ? 'page' : undefined} onClick={() => (dressing.value = p)}><Icon name={icon} />{l}</button>)}</nav>
      <div class="body">
        <header class="top"><span>Settings</span><span>/</span><h2>{title}</h2><span class="gap" />
          {id !== 'keys' && <Btn class="line" disabled={!Object.keys(settings.value.look).length} title="Back to how it came" onClick={() => wear({})}>Reset</Btn>}
          <Btn icon="x" label="Close" onClick={() => (dressing.value = '')} /></header>
        <div class="all" key={id} tabIndex={id === 'keys' ? 0 : undefined}><View /></div>
      </div>
      <Menu />
    </Dialog>
  )
}
