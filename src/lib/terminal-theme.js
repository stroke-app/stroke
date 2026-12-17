/**
 * xterm.js colours from the app theme, so the terminal sits on the same surface
 * as the SQL editor and its ANSI palette is the theme's own: red is
 * `--destructive`, and green, yellow, blue and magenta are the colours the
 * editor gives strings, numbers, names and keywords. psql's prompt, the error
 * highlighter (terminal-highlight.js) and every client's own colours all draw
 * from these, so they change with the theme like the rest of the app.
 *
 * xterm needs concrete colours and the tokens are oklch, so each one is
 * resolved on a probe element and rasterized to sRGB.
 */

/** @type {CanvasRenderingContext2D | null} */
let ctx = null

/**
 * Resolve a CSS colour expression (a token, `var()`, `color-mix()`) to its
 * computed colour string in `host`, or null when it is unset or invalid.
 *
 * Uses two fresh elements inside wrappers with distinct sentinel colours rather
 * than mutating a single probe's `style.color` between synchronous
 * `getComputedStyle` reads:
 *   1. macOS WKWebView returns a STALE computed colour when `style.color` is
 *      reassigned to another `var(--...)` on the same element (see canvas-table.js).
 *   2. Comparing against the host's inherited colour failed for `var(--foreground)`
 *      because the host itself inherits `var(--foreground)`.
 * With two distinct wrapper sentinels, every valid expression (including
 * `var(--foreground)` and even a sentinel colour itself) produces identical
 * computed colours on both probes, while an unset/invalid token falls back to
 * inheritance and produces two different strings.
 *
 * @param {string} expr
 * @param {HTMLElement} host where the probe goes, so scoped tokens apply
 * @returns {string | null}
 */
function resolveColorString(expr, host) {
  const parent = host?.isConnected ? host : document.body
  if (!parent) return null

  /** @param {HTMLElement} target @param {string} sentinel */
  const readOn = (target, sentinel) => {
    const wrap = document.createElement('span')
    wrap.setAttribute('aria-hidden', 'true')
    wrap.style.cssText = `position:absolute;top:0;left:0;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none;color:${sentinel}`
    const probe = document.createElement('span')
    probe.style.color = expr
    wrap.appendChild(probe)
    target.appendChild(wrap)
    const color = getComputedStyle(probe).color
    wrap.remove()
    return color
  }

  let a = readOn(parent, 'rgb(1, 2, 3)')
  let b = readOn(parent, 'rgb(4, 5, 6)')
  if (!a && parent !== document.body && document.body) {
    a = readOn(document.body, 'rgb(1, 2, 3)')
    b = readOn(document.body, 'rgb(4, 5, 6)')
  }
  if (!a || a !== b) return null
  return a
}

/** @param {number} c linear sRGB component */
function linearToSrgbByte(c) {
  const clamped = Math.max(0, Math.min(1, c))
  const v = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * (clamped ** (1 / 2.4)) - 0.055
  return Math.round(Math.max(0, Math.min(1, v)) * 255)
}

/** @param {string | undefined} raw */
function parseAlpha(raw) {
  if (!raw) return 1
  const s = raw.trim()
  if (s === 'none') return 0
  const n = parseFloat(s)
  if (!Number.isFinite(n)) return 1
  return Math.max(0, Math.min(1, s.endsWith('%') ? n / 100 : n))
}

/**
 * Pure-JS fallback parser for resolved CSS colours (`rgb()`, `rgba()`, `#hex`,
 * `color(srgb ...)`, `oklab()`, `oklch()`) in case Canvas2D is unavailable or
 * declines to parse a CSS Color 4 string.
 * @param {string} color
 * @returns {{ rgb: [number, number, number], alpha: number } | null}
 */
export function parseCssColor(color) {
  const s = color.trim()
  if (!s) return null

  const hexMatch = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(s)
  if (hexMatch) {
    const h = hexMatch[1]
    if (h.length === 3 || h.length === 4) {
      const r = parseInt(h[0] + h[0], 16)
      const g = parseInt(h[1] + h[1], 16)
      const b = parseInt(h[2] + h[2], 16)
      const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1
      return { rgb: [r, g, b], alpha: a }
    }
    const r = parseInt(h.slice(0, 2), 16)
    const g = parseInt(h.slice(2, 4), 16)
    const b = parseInt(h.slice(4, 6), 16)
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1
    return { rgb: [r, g, b], alpha: a }
  }

  const rgbMatch = /^rgba?\(\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i.exec(s)
  if (rgbMatch) {
    const ch = (/** @type {string} */ raw) => {
      const n = parseFloat(raw)
      const v = raw.endsWith('%') ? (n / 100) * 255 : n
      return Math.round(Math.max(0, Math.min(255, v)))
    }
    return { rgb: [ch(rgbMatch[1]), ch(rgbMatch[2]), ch(rgbMatch[3])], alpha: parseAlpha(rgbMatch[4]) }
  }

  const srgbMatch = /^color\(\s*srgb\s+([^\s/]+)\s+([^\s/]+)\s+([^\s/]+)(?:\s*\/\s*([^\s)]+))?\s*\)$/i.exec(s)
  if (srgbMatch) {
    const ch = (/** @type {string} */ raw) => {
      if (raw === 'none') return 0
      const n = parseFloat(raw)
      if (!Number.isFinite(n)) return 0
      const v = raw.endsWith('%') ? n / 100 : n
      return Math.round(Math.max(0, Math.min(1, v)) * 255)
    }
    return { rgb: [ch(srgbMatch[1]), ch(srgbMatch[2]), ch(srgbMatch[3])], alpha: parseAlpha(srgbMatch[4]) }
  }

  const okMatch = /^(oklch|oklab)\(\s*([^\s/]+)\s+([^\s/]+)\s+([^\s/]+)(?:\s*\/\s*([^\s)]+))?\s*\)$/i.exec(s)
  if (okMatch) {
    const fn = okMatch[1].toLowerCase()
    const num = (/** @type {string} */ raw, pctScale = 1) => {
      if (raw === 'none') return 0
      const n = parseFloat(raw)
      if (!Number.isFinite(n)) return 0
      return raw.endsWith('%') ? (n / 100) * pctScale : n
    }
    const L = num(okMatch[2], 1)
    let a = 0
    let b = 0
    if (fn === 'oklch') {
      const C = num(okMatch[3], 0.4)
      const hRaw = okMatch[4].toLowerCase()
      let hRad = 0
      if (hRaw !== 'none') {
        const hVal = parseFloat(hRaw)
        if (Number.isFinite(hVal)) {
          if (hRaw.endsWith('rad')) hRad = hVal
          else if (hRaw.endsWith('grad')) hRad = (hVal * Math.PI) / 200
          else if (hRaw.endsWith('turn')) hRad = hVal * Math.PI * 2
          else hRad = (hVal * Math.PI) / 180
        }
      }
      a = C * Math.cos(hRad)
      b = C * Math.sin(hRad)
    } else {
      a = num(okMatch[3], 0.4)
      b = num(okMatch[4], 0.4)
    }
    const l_ = L + 0.3963377774 * a + 0.2158037573 * b
    const m_ = L - 0.1055613458 * a - 0.0638541728 * b
    const s_ = L - 0.0894841775 * a - 1.2914855480 * b
    const l = l_ * l_ * l_
    const m = m_ * m_ * m_
    const s3 = s_ * s_ * s_
    const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s3
    const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s3
    const lb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s3
    return {
      rgb: [linearToSrgbByte(lr), linearToSrgbByte(lg), linearToSrgbByte(lb)],
      alpha: parseAlpha(okMatch[5]),
    }
  }

  return null
}

/**
 * A CSS colour expression (a token, `var()`, `color-mix()`) as
 * `{ rgb: [r, g, b], alpha }`, or null when it does not resolve here.
 * @param {string} expr
 * @param {HTMLElement} host where the probe goes, so scoped tokens apply
 * @returns {{ rgb: [number, number, number], alpha: number } | null}
 */
function colorOf(expr, host) {
  const color = resolveColorString(expr, host)
  if (!color) return null
  if (!ctx && typeof document !== 'undefined') {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    ctx = canvas.getContext('2d', { willReadFrequently: true })
  }
  if (ctx) {
    // Sentinel reset: an unparseable colour string leaves `fillStyle` untouched,
    // so never let a failed parse silently reuse the previous call's colour.
    ctx.fillStyle = '#010203'
    ctx.fillStyle = color
    let accepted = ctx.fillStyle !== '#010203'
    if (!accepted) {
      ctx.fillStyle = '#040506'
      ctx.fillStyle = color
      accepted = ctx.fillStyle !== '#040506'
    }
    if (accepted) {
      ctx.clearRect(0, 0, 1, 1)
      // Rasterised over opaque black is wrong for a translucent token (the Glass
      // themes' panel is a few percent white): read its alpha separately.
      ctx.fillRect(0, 0, 1, 1)
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
      return { rgb: [r, g, b], alpha: a / 255 }
    }
  }
  return parseCssColor(color)
}

/**
 * Whether the terminal's surface lets the window show through - the Glass
 * themes. xterm then has to be built with `allowTransparency` and draw a clear
 * background, or it paints a solid black box over the glass.
 * @param {HTMLElement} host
 */
export function terminalIsTranslucent(host) {
  const panel = colorOf('var(--panel, var(--background))', host)
  return !!panel && panel.alpha < 0.98
}

/** @param {[number, number, number]} rgb @param {number} [alpha] 0..1 */
function hex([r, g, b], alpha) {
  const h = (/** @type {number} */ n) => n.toString(16).padStart(2, '0')
  return `#${h(r)}${h(g)}${h(b)}${alpha === undefined ? '' : h(Math.round(alpha * 255))}`
}

/** Relative luminance, 0 (black) to 1 (white). */
function luminance(/** @type {[number, number, number]} */ [r, g, b]) {
  const lin = (/** @type {number} */ c) => {
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

/**
 * @param {HTMLElement} host the terminal's container
 * @returns {import('@xterm/xterm').ITheme}
 */
export function terminalTheme(host) {
  const docDark = typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
  // The SQL editor's surface, so the two read as one family.
  const panel = colorOf('var(--panel, var(--background))', host)
  const clear = !!panel && panel.alpha < 0.98
  let bg = panel?.rgb ?? (docDark ? [10, 10, 10] : [250, 250, 250])
  // A see-through panel's own rgb is meaningless as a surface; judge dark or
  // light from the popover colour (and stand it in for cursorAccent, the one
  // place a concrete background is needed).
  if (clear) bg = colorOf('var(--popover)', host)?.rgb ?? bg
  const dark = luminance(bg) < 0.25
  /** @param {string} expr @param {[number, number, number]} fallback */
  const rgb = (expr, fallback) => colorOf(expr, host)?.rgb ?? fallback
  const fg = rgb('var(--foreground)', dark ? [229, 229, 229] : [26, 26, 26])
  const muted = rgb('var(--muted-foreground)', dark ? [160, 160, 160] : [100, 100, 100])
  const surface = rgb('var(--muted)', dark ? [38, 38, 38] : [235, 235, 235])
  const accent = rgb('var(--primary)', fg)

  const redRgb = rgb('var(--destructive)', [229, 72, 77])
  const greenRgb = rgb('var(--json-string)', [74, 180, 110])
  const yellowRgb = rgb('var(--json-number)', [214, 160, 60])
  const blueRgb = rgb('var(--json-key)', [90, 150, 230])
  const magentaRgb = rgb('var(--json-boolean)', [180, 110, 220])
  // No token is cyan; halfway between the success green and the info blue is.
  const cyanRgb = rgb('color-mix(in oklch, var(--success), var(--info))', [70, 180, 190])
  const [red, green, yellow, blue, magenta, cyan] = [redRgb, greenRgb, yellowRgb, blueRgb, magentaRgb, cyanRgb].map((c) => hex(c))
  // Bright is its own shade, as in every terminal: toward white on a dark
  // theme, toward black on a light one. It was the same colour as normal, so
  // bold-as-bright output (ls, git, psql's \x headers) lost its emphasis.
  /** @param {[number, number, number]} c */
  const bright = (c) => hex(/** @type {[number, number, number]} */ (c.map((v) => Math.round(dark ? v + (255 - v) * 0.3 : v * 0.75))))

  return {
    background: clear ? '#00000000' : hex(bg),
    foreground: hex(fg),
    cursor: hex(fg),
    cursorAccent: hex(bg),
    selectionBackground: hex(accent, dark ? 0.32 : 0.22),
    selectionInactiveBackground: hex(muted, 0.2),
    scrollbarSliderBackground: hex(muted, 0.18),
    scrollbarSliderHoverBackground: hex(muted, 0.32),
    scrollbarSliderActiveBackground: hex(muted, 0.45),
    // ANSI black and white are the ends of the theme's own range: on a dark
    // theme black is a raised surface and white the text; on a light one the
    // other way round, so "white" text stays readable on the light canvas.
    black: dark ? hex(surface) : hex(fg),
    white: dark ? hex(fg) : hex(muted),
    brightBlack: hex(muted),
    brightWhite: hex(fg),
    red, green, yellow, blue, magenta, cyan,
    brightRed: bright(redRgb),
    brightGreen: bright(greenRgb),
    brightYellow: bright(yellowRgb),
    brightBlue: bright(blueRgb),
    brightMagenta: bright(magentaRgb),
    brightCyan: bright(cyanRgb),
  }
}

/**
 * The editor's font as xterm wants it: the family stack and a pixel size.
 * @param {HTMLElement} host styled with the editor's font-family and font-size
 */
export function terminalFont(host) {
  const style = getComputedStyle(host)
  return { fontFamily: style.fontFamily, fontSize: Math.round(parseFloat(style.fontSize)) || 13 }
}
