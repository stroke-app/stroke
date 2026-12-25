/** The page the server sends. */
import { render } from 'preact'
import { http } from './api.ts'
import { App } from './app.tsx'
import { clean } from './look.ts'
import { measure, start } from './state.ts'
import { wear, worn } from './theme.ts'
import { touch } from './touch.ts'

/** The name of the editor's file, from build.mjs. */
declare const CODE: string
const base = new URL('./', document.baseURI)
// What `createStudio` was told about the look.
const given = JSON.parse(document.querySelector<HTMLMetaElement>('meta[name=look]')?.content ?? '[]') as [theme?: unknown, fixed?: boolean, reference?: boolean]
// Two studios on one site keep apart what is about their database.
// src/page.ts asked for the tables while this script loaded.
start(http(base.href, {}, (window as unknown as { early?: Record<string, Promise<Response>> }).early), { store: 'stroke-studio', place: `stroke-studio:${base.pathname}`, address: true, new: true, look: clean(given[0]), fixed: given[1], reference: given[2], code: () => import(new URL(CODE, import.meta.url).href) })
measure(document.documentElement)
touch(document.documentElement)
wear(document.documentElement)
// Columns are as wide as their text, so it waits for the typefaces, which were asked for along with this script. Not for long.
const faces = Promise.allSettled([...document.fonts].map((f) => f.load()))
await Promise.race([faces, new Promise((r) => setTimeout(r, 500))])
render(<App />, document.getElementById('app')!)
void faces.then(() => worn.value++)
