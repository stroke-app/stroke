/** Puts the look on the page: what the app set with `theme`, and over it what the person changed. */
import { computed, effect, signal, type ReadonlySignal, type Signal } from '@preact/signals'
import type { Look } from '../src/look.ts'
import { colours, reaches } from './look.ts'
import { host, set, settings, write } from './state.ts'

export const look: ReadonlySignal<Look> = computed(() => ({ ...settings.value.look, ...Object.fromEntries(Object.entries(host.look ?? {}).filter(([k]) => !(k in settings.value.look))) }))
/** Changes some of it. `undefined` goes back to what the app set. */
export function restyle(patch: Partial<Look>): void {
  const idle = (k: string, v: unknown) => v === undefined || (typeof v === 'object' && !Object.keys(v!).length && !(k in (host.look ?? {})))
  set({ look: Object.fromEntries(Object.entries({ ...settings.value.look, ...patch }).filter(([k, v]) => !idle(k, v))) })
}

/** Heights of a row in the grid, and of one in the sidebar. The grid reads them from the page, so CSS can set others. */
const DENSITY = { compact: [24, 24], normal: [28, 28], roomy: [36, 32] } as const

/** Goes up once a look is on the page, for what has to measure it. */
export const worn: Signal<number> = signal(0)

/** By name, on this computer. What is typed is only ever a name. */
const face = (name: string, rest: string) => `"${name.replace(/["\\;{}]/g, '')}", ${rest}`

/** Keeps the look on `root`. Colours change at once: a fade over a whole page smears. */
export function wear(root: HTMLElement): () => void {
  const sheet = new CSSStyleSheet()
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
  let put: string[] = []
  const stop = effect(() => {
    const l = look.value
    const [row, item] = DENSITY[l.density ?? 'normal']
    const vars: [string, string | false | undefined][] = [
      ...(l.theme || l.light || l.dark || l.contrast !== undefined ? colours(l) : []),
      ['--row', l.density && `${row}px`], ['--item', l.density && `${item}px`],
      ['--fs', l.size !== undefined && `${l.size}px`], ['--r', l.radius !== undefined && `${l.radius}px`],
      ['--sk-font', l.font && face(l.font, 'system-ui, sans-serif')], ['--sk-mono', l.mono && face(l.mono, 'ui-monospace, monospace')],
    ]
    const now = vars.filter((v): v is [string, string] => !!v[1])
    for (const k of put) if (!now.some(([n]) => n === k)) root.style.removeProperty(k)
    for (const [k, v] of now) root.style.setProperty(k, v)
    put = now.map(([k]) => k)
    root.dataset.look = [l.mode, l.lines, l.sidebar === 'right' && 'right', l.stripes && 'stripes', l.types === false && 'plain', l.counts === false && 'uncounted'].filter(Boolean).join(' ')
    // Nested, so it reaches the studio and nothing else on the page.
    sheet.replaceSync(l.css && !reaches(l.css) ? `.sk {${l.css}}` : '')
    // The next visit starts with these, before the script is here.
    if (host.address && root === document.documentElement) write(`${host.store}:paint`, [root.style.cssText, root.dataset.look])
    worn.value = worn.peek() + 1
  })
  return () => {
    stop()
    for (const k of put) root.style.removeProperty(k)
    delete root.dataset.look
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet)
  }
}
