/** From two colours to all of them, and from a look somebody typed to one that is safe to wear. */
import type { Look, Paint, ThemeName } from '../src/look.ts'

type Pair = [background: string, accent: string]
export const THEMES: Record<ThemeName, { label: string; light: Pair; dark: Pair }> = {
  stroke: { label: 'Stroke', light: ['#fcfcfc', '#1b4ed8'], dark: ['#0c0c0d', '#346bf1'] },
  black: { label: 'Black', light: ['#ffffff', '#18181b'], dark: ['#000000', '#ededed'] },
  graphite: { label: 'Graphite', light: ['#f1f2f4', '#46536b'], dark: ['#1b1c1f', '#8fa3c7'] },
  paper: { label: 'Paper', light: ['#fbf8f1', '#96542a'], dark: ['#1a1713', '#dba56a'] },
  midnight: { label: 'Midnight', light: ['#f5f7fd', '#3f56c9'], dark: ['#0d1220', '#7f9cff'] },
  grove: { label: 'Grove', light: ['#f6faf7', '#1f7148'], dark: ['#0d1410', '#4cc38a'] },
  ember: { label: 'Ember', light: ['#fdf8f5', '#b93f12'], dark: ['#15100d', '#f0814a'] },
  iris: { label: 'Iris', light: ['#faf8fe', '#6a3fcb'], dark: ['#110f18', '#a184f5'] },
  rose: { label: 'Rose', light: ['#fdf7f9', '#b32a5f'], dark: ['#160f12', '#f27aa5'] },
}

type Rgb = number[]
const WHITE = [255, 255, 255]
const BLACK = [0, 0, 0]
const rgb = (h: string): Rgb => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16))
const hex = (c: Rgb, alpha = 1): string => `#${[...c, ...(alpha < 1 ? [alpha * 255] : [])].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`
const mix = (a: Rgb, b: Rgb, t: number): Rgb => a.map((v, i) => v + (b[i]! - v) * t)
const light = (c: Rgb): number => {
  const [r, g, b] = c.map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}
/** Contrast as WCAG counts it. */
const ratio = (a: Rgb, b: Rgb): number => (Math.max(light(a), light(b)) + 0.05) / (Math.min(light(a), light(b)) + 0.05)
export const contrastOf = (a: string, b: string): number => ratio(rgb(a), rgb(b))

/** Every colour of one mode. Text is moved away from what it stands on until it can be read, whatever was picked. */
export function shades([background, accent]: Pair, contrast = 50): Record<string, string> {
  const bg = rgb(background)
  const own = rgb(accent)
  // Where black and white read equally well.
  const dark = light(bg) < 0.179
  const far = dark ? WHITE : BLACK
  const up = (t: number) => mix(bg, far, t)
  // On a colour halfway, panels and hover go away from the text, or nothing could be read on them.
  const tone = ratio(bg, far) < 9 ? (dark ? BLACK : WHITE) : far
  const strong = 2 ** ((contrast - 50) / 25)
  const more = (contrast - 50) / 250
  const over = (alpha: number, c = far) => hex(c, Math.min(0.6, alpha))
  // What the sheet lies on: a little darker, or lighter where there is no darker.
  const side = dark && light(bg) > 0.0008 ? mix(bg, BLACK, 0.4) : mix(bg, tone, dark ? 0.05 : 0.035)
  const card = mix(bg, dark ? tone : WHITE, dark ? 0.022 : 0.75)
  const pop = mix(bg, dark ? tone : WHITE, dark ? 0.05 : 0.9)
  // The hardest place for text: under the pointer, on the panel nearest to the text's own colour.
  const worst = [bg, side, pop].map((c) => (tone === far ? mix(c, far, dark ? 0.09 : 0.065) : c)).reduce((a, b) => (ratio(a, far) < ratio(b, far) ? a : b))
  const read = (c: Rgb, least = 4.6, on = worst) => {
    for (let t = 0; t < 1; t += 0.03) if (ratio(mix(c, far, t), on) >= least) return hex(mix(c, far, t))
    return hex(far)
  }
  const ink = (d: string, l: string) => read(rgb(dark ? d : l))
  return {
    bg: background, 'side-bg': hex(side), card: hex(card), pop: hex(pop),
    fill: over(dark ? 0.05 : 0.035, tone), fill2: over(dark ? 0.09 : 0.065, tone),
    line: over((dark ? 0.085 : 0.095) * strong), grid: over((dark ? 0.05 : 0.055) * strong),
    text: read(up(dark ? 0.93 : 0.86), 7), dim: read(up((dark ? 0.64 : 0.63) + more)), faint: read(up((dark ? 0.48 : 0.52) + more), 4.6, tone !== far ? worst : dark ? pop : side),
    accent, on: hex(ratio(WHITE, own) >= 4.4 || ratio(WHITE, own) > ratio(BLACK, own) ? WHITE : [10, 10, 10]), ring: read(own, 3), link: read(own), pick: hex(own, dark ? 0.2 : 0.11),
    bad: ink('#ff8a85', '#c0272d'), 'bad-fill': dark ? '#ff6b6421' : '#c0272d14', 'good-fill': dark ? '#46c06a21' : '#1a7f3a17', 'edit-fill': dark ? '#e2a93a2b' : '#b2740024', shade: dark ? '#000000a6' : '#1d1d2824',
    k: ink('#c4a1f5', '#8b3fd6'), s: ink('#a5d98a', '#23752b'), n: ink('#f0a272', '#b8410c'), f: ink('#8cb4ff', '#1d5fd1'),
  }
}

export const pairOf = (l: Look, mode: 'light' | 'dark'): Pair => {
  const [b, a] = THEMES[l.theme ?? 'stroke'][mode]
  return [l[mode]?.background ?? b, l[mode]?.accent ?? a]
}
/** Both modes at once, so the system can change its mind without a script. */
export function colours(l: Look): [string, string][] {
  const day = shades(pairOf(l, 'light'), l.contrast)
  const night = shades(pairOf(l, 'dark'), l.contrast)
  return Object.keys(day).map((k) => [`--${k}`, `light-dark(${day[k]}, ${night[k]})`])
}

const HEX = /^#[\da-f]{6}$/i
/** What can be used of `v`, which may come from a text somebody pasted or an older version. The rest is dropped. */
export function clean(v: unknown): Look {
  if (typeof v === 'string') v = v === 'light' || v === 'dark' ? { mode: v } : { theme: v }
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const out: Record<string, unknown> = {}
  const one = (k: string, of: string[]) => { if (of.includes(o[k] as string)) out[k] = o[k] }
  const size = (k: string, a: number, b: number) => { if (typeof o[k] === 'number' && o[k] >= a && o[k] <= b) out[k] = o[k] }
  one('mode', ['light', 'dark'])
  one('theme', Object.keys(THEMES))
  for (const m of ['light', 'dark']) {
    const p = o[m] as Paint | undefined
    if (p && typeof p === 'object') out[m] = Object.fromEntries((['background', 'accent'] as const).filter((k) => HEX.test(p[k] ?? '')).map((k) => [k, p[k]]))
  }
  size('contrast', 0, 100)
  size('size', 11, 18)
  size('radius', 0, 14)
  one('density', ['compact', 'normal', 'roomy'])
  one('lines', ['all', 'rows', 'none'])
  one('sidebar', ['left', 'right'])
  for (const k of ['stripes', 'types', 'counts']) if (typeof o[k] === 'boolean') out[k] = o[k]
  for (const k of ['font', 'mono', 'css']) if (typeof o[k] === 'string' && o[k]) out[k] = o[k].slice(0, k === 'css' ? 20_000 : 80)
  return out as Look
}
/** CSS that could fetch something, plainly or written with escapes. */
export const reaches = (css: string): boolean => /\\|url\(|src\(|image-set\(|image\(|@import/i.test(css)
