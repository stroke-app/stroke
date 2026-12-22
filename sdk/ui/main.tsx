/** The page the server sends. */
import { render } from 'preact'
import { http } from './api.ts'
import { App } from './app.tsx'
import { start } from './state.ts'
import { wear } from './theme.ts'

start(http(new URL('./', document.baseURI).href), { store: 'stroke-studio', address: true, new: true })
wear(document.documentElement)
render(<App />, document.getElementById('app')!)
