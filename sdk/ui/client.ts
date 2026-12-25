/**
 * The studio's page as a function, for a site that wants it inside a page of
 * its own and brings the connection.
 *
 * ```ts
 * import { mountStudio, http } from 'stroke-studio/client'
 *
 * const close = mountStudio(document.querySelector('#studio'), { transport: http('/studio/') })
 * ```
 *
 * @module
 */
import { h, render } from 'preact'
import type { Look, ThemeName } from '../src/look.ts'
import type { ApiError, Transport } from './api.ts'
import { App } from './app.tsx'
import type { Live } from './live.ts'
import { clean } from './look.ts'
import { measure, start } from './state.ts'
import css from './style.css'
import { wear, worn } from './theme.ts'
import { touch } from './touch.ts'

export { ApiError, http, type Transport } from './api.ts'
export type { CellRef, Cursor, Live, Peer, SharedText } from './live.ts'
export type { Look, Paint, ThemeName } from '../src/look.ts'
export type * from '../src/protocol.ts'

export interface ClientOptions {
  /** Sends one call and gives the answer. `http('/studio/')` for a studio on the same site. */
  transport: Transport
  /** The name its settings are kept under in the browser. */
  store?: string
  /** Tells one database from another, so each keeps its own tabs, drafts and history. */
  session?: string
  /** `'light'`, `'dark'`, the name of a theme, or a whole look. What the person changes in Settings comes first. */
  theme?: 'light' | 'dark' | ThemeName | Look
  /** `false` takes the settings for the look away, so it is yours alone. */
  customize?: boolean
  /** A way out, in the menu and when nothing answers. */
  leave?: { label: string; run: () => void }
  /** More for the menu, such as a link to an app. */
  links?: { label: string; href: string }[]
  /** What to say when it can't open. The database's own words otherwise. */
  trouble?: (error: ApiError) => { title: string; text: string }
  /** A table to show first: `schema.table` or a name. */
  open?: string
  /** Where the logo goes. */
  home?: string
  /** Keep the open table in the address as `?table=`. */
  address?: boolean
  /** Other people in the same studio. */
  live?: Live
}

let faces: Promise<void> | null = null
/** The studio's own typefaces, from bytes and not from an address, so a site's policy on where fonts come from doesn't matter. */
const typefaces = async () => {
  const { sans, mono } = await import('../src/fonts.ts')
  await Promise.all([['Adwaita Sans', sans], ['Adwaita Mono', mono]].map(async ([name, b64]) => {
    const f = new FontFace(name!, Uint8Array.from(atob(b64!), (c) => c.charCodeAt(0)), { weight: '400 700' })
    document.fonts.add(await f.load())
  }))
  worn.value++
}

/** Puts a studio in `el`, which decides its size. Gives back a function that takes it out. One at a time per page. */
export const mountStudio = (el: HTMLElement, o: ClientOptions): (() => void) => mount(el, o)
/** Puts the reference in `el` instead: the pages that explain the database. Works with a studio's transport and with that of `createReference`. */
export const mountReference = (el: HTMLElement, o: ClientOptions): (() => void) => mount(el, o, true)

function mount(el: HTMLElement, o: ClientOptions, reference = false): () => void {
  if (!document.getElementById('stroke-studio-css')) {
    const s = document.createElement('style')
    s.id = 'stroke-studio-css'
    s.textContent = css
    document.head.append(s)
  }
  const store = o.store ?? 'stroke-studio'
  el.classList.add('sk')
  start(o.transport, { store, place: `${store}:${o.session ?? ''}`, live: o.live, leave: o.leave, links: o.links, trouble: o.trouble, open: o.open, home: o.home, address: o.address, look: clean(o.theme), fixed: o.customize === false, reference, code: () => import('./code.ts') })
  const stops = [measure(el), touch(el), wear(el)]
  render(h(App, {}), el)
  // Not on a site that sets its own.
  const its = getComputedStyle(el)
  if (!its.getPropertyValue('--sk-font') || !its.getPropertyValue('--sk-mono')) (faces ??= typefaces()).catch(() => { faces = null })
  return () => {
    for (const stop of stops) stop()
    render(null, el)
    el.classList.remove('sk')
  }
}
