import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'

const css = readFileSync(new URL('../app.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

describe('reduced motion', () => {
  // On `*`, a duration without a property animates every property of every
  // element, and each change is painted a frame late.
  it('turns transitions off instead of making them short', () => {
    const rules = [...css.matchAll(/([^{}]*:is\(\*[^{}]*)\{([^{}]*)\}/g)]
    expect(rules.length).toBeGreaterThanOrEqual(3)
    for (const [, selector, body] of rules) {
      expect(body, selector.trim()).not.toMatch(/transition-duration/)
      expect(body, selector.trim()).toMatch(/transition:\s*none !important/)
    }
  })

  // The ring on "Creating <database>" had a keyframe of its own, which reduced
  // motion stopped: for a minute or two the app looked stuck.
  it('keeps the ring of a provider wait and the bar of a loading toast moving', () => {
    const panel = readFileSync(new URL('./components/ProviderAuthPanel.svelte', import.meta.url), 'utf8')
    expect(panel).toMatch(/<svg class="animate-spin /)
    expect(panel).not.toMatch(/@keyframes/)
    expect([...css.matchAll(/\.toast-indeterminate\) \{[^}]*infinite !important/g)]).toHaveLength(2)
    expect([...css.matchAll(/\.animate-spin \{[^}]*infinite !important/g)]).toHaveLength(2)
  })
})
