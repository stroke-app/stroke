/** The page the server sends. */
import { render } from 'preact'
import { http } from './api.ts'
import { App } from './app.tsx'
import { start } from './state.ts'
import { wear } from './theme.ts'

const base = new URL('./', document.baseURI)
// Two studios on one site keep apart what is about their database.
// src/page.ts asked for the tables while this script loaded.
start(http(base.href, {}, (window as unknown as { early?: Record<string, Promise<Response>> }).early), { store: 'stroke-studio', place: `stroke-studio:${base.pathname}`, address: true, new: true })
wear(document.documentElement)
render(<App />, document.getElementById('app')!)
