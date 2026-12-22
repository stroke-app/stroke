/** Colours: with the system, or one the person picked. */
import { effect } from '@preact/signals'
import type { MenuEntry } from './parts.tsx'
import { set, settings } from './state.ts'

export const THEMES: { id: string; label: string }[] = [
  { id: '', label: 'Same as the system' },
  { id: 'light', label: 'Light' },
  { id: 'paper', label: 'Paper' },
  { id: 'dark', label: 'Dark' },
  { id: 'graphite', label: 'Graphite' },
  { id: 'midnight', label: 'Midnight' },
]
export const themeMenu = (): MenuEntry[] => THEMES.map((t) => ({ label: t.label, checked: settings.value.theme === t.id, stay: true, run: () => set({ theme: t.id }) }))
/** Keeps the theme on `root`. Colours change at once: a fade over a whole page smears. */
export const wear = (root: HTMLElement): (() => void) =>
  effect(() => {
    const t = settings.value.theme
    if (t) root.dataset.theme = t
    else delete root.dataset.theme
  })
