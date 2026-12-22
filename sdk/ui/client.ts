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
import type { ApiError, Transport } from './api.ts'
import { App } from './app.tsx'
import type { Live } from './live.ts'
import { read, set, start } from './state.ts'
import css from './style.css'
import { wear } from './theme.ts'

export { ApiError, http, type Transport } from './api.ts'
export type { CellRef, Cursor, Live, Peer, SharedText } from './live.ts'
export type * from '../src/protocol.ts'

export interface ClientOptions {
  /** Sends one call and gives the answer. `http('/studio/')` for a studio on the same site. */
  transport: Transport
  /** The name its settings are kept under in the browser. */
  store?: string
  /** Tells one database from another, so each keeps its own tabs, drafts and history. */
  session?: string
  /** `light`, `dark`, `paper`, `graphite` or `midnight`. The person's own pick comes first. */
  theme?: string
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

/** Puts a studio in `el`, which decides its size. Gives back a function that takes it out. One at a time per page. */
export function mountStudio(el: HTMLElement, o: ClientOptions): () => void {
  if (!document.getElementById('stroke-studio-css')) {
    const s = document.createElement('style')
    s.id = 'stroke-studio-css'
    s.textContent = css
    document.head.append(s)
  }
  const store = o.store ?? 'stroke-studio'
  el.classList.add('sk')
  start(o.transport, { store, place: `${store}:${o.session ?? ''}`, live: o.live, leave: o.leave, links: o.links, trouble: o.trouble, open: o.open, home: o.home, address: o.address })
  if (o.theme && !read(store, null)) set({ theme: o.theme })
  const stop = wear(el)
  render(h(App, {}), el)
  return () => {
    stop()
    render(null, el)
    el.classList.remove('sk')
  }
}
