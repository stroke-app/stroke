import { get } from 'svelte/store'
import { describe, expect, it, vi } from 'vitest'
import es from './locales/es.js'
import { locale, localeReady, setLocale, t, tx } from './i18n.js'

describe('i18n', () => {
  it('loads a language when it is chosen and redraws with it', async () => {
    await localeReady
    const key = Object.keys(es).find((k) => !es[k].includes('{')) ?? ''
    setLocale('es')
    expect(get(locale)).toBe('es')
    await vi.waitFor(() => expect(get(t)(key)).toBe(es[key]))
    expect(get(tx)('no.such.key', 'Fallback')).toBe('Fallback')
    expect(get(t)('no.such.key')).toBe('no.such.key')
    setLocale('en')
    expect(get(t)(key)).not.toBe(es[key])
  })
})
