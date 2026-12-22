// Lightweight, dependency-free i18n. A reactive `locale` store drives a derived
// `t` store used as `$t('key', { vars })` in components; missing keys fall back
// to English, then to the key itself, so partial translation never breaks the UI.
//
// Migrating strings is incremental: wrap a literal in `$t('some.key')` and add
// the key to locales/en.js (plus other locales as they're translated).

import { writable, derived, get } from 'svelte/store'
import en from './locales/en.js'

const STORAGE_KEY = 'stroke:locale'

/** Languages offered in the picker. */
export const LOCALES = /** @type {const} */ ([
  { id: 'en', label: 'English', native: 'English' },
  { id: 'es', label: 'Spanish', native: 'Español' },
  { id: 'fr', label: 'French', native: 'Français' },
  { id: 'de', label: 'German', native: 'Deutsch' },
  { id: 'pt', label: 'Portuguese', native: 'Português' },
  { id: 'ja', label: 'Japanese', native: '日本語' },
])

const LOCALE_IDS = new Set(LOCALES.map((l) => l.id))

function loadLocale() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (saved && LOCALE_IDS.has(saved)) return saved
    const nav = (navigator.language || 'en').slice(0, 2)
    return LOCALE_IDS.has(nav) ? nav : 'en'
  } catch {
    return 'en'
  }
}

/** Current locale id (persisted). */
export const locale = writable(loadLocale())
locale.subscribe((v) => {
  try {
    localStorage.setItem(STORAGE_KEY, v)
    if (typeof document !== 'undefined') document.documentElement.lang = v
  } catch { /* ignore */ }
})

/** @param {(typeof LOCALES)[number]['id']} id */
export function setLocale(id) {
  if (LOCALE_IDS.has(id)) locale.set(id)
}

// ── Dictionaries ──────────────────────────────────────────────────────────────
// Keyed by dotted namespace. English is the source of truth; other locales may
// be partial and fall back to English per key.
// One file per language in ./locales; English is the source of truth and other
// languages fall back to it per key. English is always loaded. Another language
// is loaded when it is chosen, so nobody parses five they don't read.

/** @type {Record<string, () => Promise<{ default: Record<string, string> }>>} */
const LOADERS = {
  es: () => import('./locales/es.js'),
  fr: () => import('./locales/fr.js'),
  de: () => import('./locales/de.js'),
  pt: () => import('./locales/pt.js'),
  ja: () => import('./locales/ja.js'),
}

/** The languages loaded so far. A store, so text redraws when one arrives. */
const dicts = writable(/** @type {Record<string, Record<string, string>>} */ ({ en }))

/** @param {string} id */
async function loadDict(id) {
  if (!LOADERS[id] || get(dicts)[id]) return
  try {
    const { default: dict } = await LOADERS[id]()
    dicts.update((d) => ({ ...d, [id]: dict }))
  } catch (e) {
    console.warn(`[i18n] ${id} did not load, showing English`, e)
  }
}

/** Resolves when the language in use at startup is ready to draw. */
export const localeReady = loadDict(get(locale))
locale.subscribe((id) => void loadDict(id))

/**
 * @param {Record<string, string> | undefined} dict @param {string} key @param {Record<string, unknown>} [vars]
 */
function translate(dict, key, vars) {
  const s = dict?.[key] ?? en[key] ?? key
  return vars ? s.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? `{${k}}`)) : s
}

/**
 * Reactive translator. Usage in a component: `{$t('common.save')}` or
 * `{$t('greeting', { name })}`. Re-runs when the locale changes.
 * @type {import('svelte/store').Readable<(key: string, vars?: Record<string, unknown>) => string>}
 */
export const t = derived([locale, dicts], ([$loc, $dicts]) => (key, vars) => translate($dicts[$loc], key, vars))

/**
 * Translator with a fallback: `$tx('cmd.SQL editor', 'SQL editor')` is the
 * translation when this language has one, and the fallback otherwise (not the
 * key). For text keyed by its own English, like command names.
 * @type {import('svelte/store').Readable<(key: string, fallback: string, vars?: Record<string, unknown>) => string>}
 */
export const tx = derived([locale, dicts], ([$loc, $dicts]) => (key, fallback, vars) => {
  const s = $dicts[$loc]?.[key] ?? en[key] ?? fallback
  return vars ? s.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? `{${k}}`)) : s
})
