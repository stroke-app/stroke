import { describe, it, expect, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const { initials } = await import('./account.js')

describe('initials', () => {
  it('uses name, then email', () => {
    expect(initials({ id: '1', email: 'x@y.z', name: 'Ada Lovelace' })).toBe('AL')
    expect(initials({ id: '1', email: 'nina@y.z', name: null })).toBe('N')
    expect(initials(null)).toBe('?')
  })
})

describe('parseSignInCode', async () => {
  const { parseSignInCode } = await import('./account.js')
  const code = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcde'
  it('accepts the prefixed and the bare code', () => {
    expect(parseSignInCode(code)).toBe(code)
    expect(parseSignInCode(`stroke-code:${code}`)).toBe(code)
    expect(parseSignInCode(`  Stroke-Code: ${code}\n`)).toBe(code)
    expect(parseSignInCode(`"stroke-code:${code}"`)).toBe(code)
  })
  it('rejects anything else', () => {
    for (const bad of ['', 'stroke-code:', 'short', 'has spaces in the middle of it', `https://x/?code=${code}`, 'a'.repeat(257)]) {
      expect(parseSignInCode(bad)).toBeNull()
    }
  })
})
