import { describe, it, expect, afterEach } from 'vitest'
import { parseCssColor, terminalIsTranslucent, terminalTheme } from './terminal-theme.js'

/**
 * Minimal DOM stub that faithfully reproduces macOS WKWebView's stale-recompute
 * bug: calling `getComputedStyle(el).color` a second time on the SAME element
 * after mutating `el.style.color` returns the first read's cached value instead
 * of recomputing.
 *
 * @param {Record<string, string>} tokens CSS custom property values (`--panel`, etc.)
 * @param {{ dark?: boolean }} [opts]
 */
function installMockDom(tokens, opts = {}) {
  const prevDoc = globalThis.document
  const prevGcs = globalThis.getComputedStyle

  const makeStyle = (/** @type {any} */ node) => {
    /** @type {Record<string, string>} */
    const props = {}
    return new Proxy(props, {
      set(target, key, value) {
        if (key === 'cssText') {
          for (const part of String(value).split(';')) {
            const idx = part.indexOf(':')
            if (idx < 0) continue
            const k = part.slice(0, idx).trim()
            const v = part.slice(idx + 1).trim()
            if (k) target[k] = v
          }
          return true
        }
        target[String(key)] = String(value)
        return true
      },
      get(target, key) {
        return target[String(key)] ?? ''
      },
    })
  }

  /** @param {string} tag */
  const createElement = (tag) => {
    const node = {
      tagName: tag.toUpperCase(),
      isConnected: false,
      parentNode: null,
      children: /** @type {any[]} */ ([]),
      style: /** @type {any} */ (null),
      _cachedColor: /** @type {string | null} */ (null),
      setAttribute() {},
      appendChild(/** @type {any} */ child) {
        child.parentNode = this
        child.isConnected = this.isConnected
        for (const grand of child.children) grand.isConnected = this.isConnected
        this.children.push(child)
        return child
      },
      remove() {
        if (this.parentNode) {
          const i = this.parentNode.children.indexOf(this)
          if (i >= 0) this.parentNode.children.splice(i, 1)
        }
        this.parentNode = null
        this.isConnected = false
      },
      getContext() {
        // Force fallback to parseCssColor (deterministic without a real canvas).
        return null
      },
    }
    node.style = makeStyle(node)
    return node
  }

  /** @param {string} expr */
  const resolveExpr = (expr) => {
    const trimmed = expr.trim()
    if (!trimmed) return null
    const varMatch = /^var\(\s*(--[a-z0-9-]+)(?:\s*,\s*(.+))?\s*\)$/i.exec(trimmed)
    if (varMatch) {
      const val = tokens[varMatch[1]]
      if (val !== undefined) return val
      if (varMatch[2]) return resolveExpr(varMatch[2])
      return null
    }
    if (trimmed.startsWith('color-mix(')) {
      if (tokens['--success'] && tokens['--info']) return 'oklch(0.715 0.14 200)'
      return null
    }
    return trimmed
  }

  const body = createElement('body')
  body.isConnected = true
  body.style.color = tokens['--foreground'] ?? 'rgb(0, 0, 0)'

  const host = createElement('div')
  body.appendChild(host)

  globalThis.document = /** @type {any} */ ({
    documentElement: {
      classList: {
        contains: (/** @type {string} */ cls) => cls === 'dark' && !!opts.dark,
      },
    },
    body,
    createElement,
  })

  globalThis.getComputedStyle = /** @type {any} */ ((/** @type {any} */ el) => ({
    get color() {
      // Simulate macOS WKWebView: once read on an element, subsequent reads on
      // the same element return the stale cached value.
      if (el._cachedColor !== null) return el._cachedColor
      let cur = el
      let resolved = ''
      while (cur) {
        if (cur.style.color) {
          const r = resolveExpr(cur.style.color)
          if (r) {
            resolved = r
            break
          }
        }
        cur = cur.parentNode
      }
      el._cachedColor = resolved
      return resolved
    },
  }))

  return {
    host,
    restore() {
      globalThis.document = prevDoc
      globalThis.getComputedStyle = prevGcs
    },
  }
}

describe('parseCssColor', () => {
  it('converts obsidian oklch tokens to exact sRGB bytes', () => {
    expect(parseCssColor('oklch(0.163 0.006 265)')).toEqual({ rgb: [13, 14, 17], alpha: 1 })
    expect(parseCssColor('oklch(0.945 0.008 265)')).toEqual({ rgb: [234, 237, 242], alpha: 1 })
  })

  it('preserves alpha on translucent oklch and rgba values', () => {
    const glass = parseCssColor('oklch(0.15 0.004 264 / 0.02)')
    expect(glass?.alpha).toBeCloseTo(0.02, 4)
    expect(parseCssColor('rgba(20, 30, 40, 0.5)')).toEqual({ rgb: [20, 30, 40], alpha: 0.5 })
    expect(parseCssColor('color(srgb 0.5 0.25 1 / 50%)')).toEqual({ rgb: [128, 64, 255], alpha: 0.5 })
  })
})

describe('terminalTheme', () => {
  /** @type {(() => void) | null} */
  let cleanup = null
  afterEach(() => {
    cleanup?.()
    cleanup = null
  })

  it('resolves dark obsidian panel and foreground even under WKWebView stale-probe semantics', () => {
    const env = installMockDom(
      {
        '--panel': 'oklch(0.163 0.006 265)',
        '--foreground': 'oklch(0.945 0.008 265)',
        '--muted-foreground': 'oklch(0.730 0.012 265)',
        '--muted': 'oklch(0.236 0.008 265)',
        '--primary': 'oklch(0.745 0.118 195)',
        '--destructive': 'oklch(0.65 0.20 25)',
        '--success': 'oklch(0.72 0.15 150)',
        '--info': 'oklch(0.71 0.13 240)',
      },
      { dark: true },
    )
    cleanup = env.restore

    const theme = terminalTheme(env.host)
    // Dark obsidian panel (#0d0e11), NEVER the light #eaedf2 foreground!
    expect(theme.background).toBe('#0d0e11')
    // var(--foreground) resolves to the real theme token (#eaedf2), not the #e5e5e5 fallback.
    expect(theme.foreground).toBe('#eaedf2')
    expect(terminalIsTranslucent(env.host)).toBe(false)
  })

  it('handles translucent Glass themes without leaking alpha into later opaque checks', () => {
    const glass = installMockDom(
      {
        '--panel': 'oklch(0.150 0.004 264 / 0.02)',
        '--popover': 'oklch(0.18 0.006 265)',
        '--foreground': 'oklch(0.945 0.008 265)',
      },
      { dark: true },
    )
    cleanup = glass.restore

    expect(terminalIsTranslucent(glass.host)).toBe(true)
    const glassTheme = terminalTheme(glass.host)
    expect(glassTheme.background).toBe('#00000000')
    expect(glassTheme.foreground).toBe('#eaedf2')
    glass.restore()

    // Now unset --panel must NOT inherit the previous translucent alpha.
    const missing = installMockDom({}, { dark: true })
    cleanup = missing.restore
    expect(terminalIsTranslucent(missing.host)).toBe(false)
    expect(terminalTheme(missing.host).background).toBe('#0a0a0a')
  })

  it('resolves light themes with dark text on light panel', () => {
    const env = installMockDom(
      {
        '--panel': 'oklch(0.986 0.002 264)',
        '--foreground': 'oklch(0.16 0.010 264)',
      },
      { dark: false },
    )
    cleanup = env.restore

    const theme = terminalTheme(env.host)
    expect(theme.background).toBe('#fafafc')
    expect(theme.foreground).toBe('#0b0d12')
  })
})
