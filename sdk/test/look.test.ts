import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { clean, contrastOf, reaches, shades, THEMES } from '../ui/look.ts'

/** A colour with alpha, as it looks on another. */
const over = (top: string, under: string) => {
  const a = parseInt(top.slice(7), 16) / 255
  return `#${[1, 3, 5].map((i) => Math.round(parseInt(top.slice(i, i + 2), 16) * a + parseInt(under.slice(i, i + 2), 16) * (1 - a)).toString(16).padStart(2, '0')).join('')}`
}
function readable(pair: [string, string], contrast?: number) {
  const s = shades(pair, contrast) as Record<string, string>
  const all = [s.bg!, s['side-bg']!, s.card!, s.pop!]
  for (const on of [...all, ...all.map((c) => over(s.fill2!, c))]) for (const k of ['text', 'dim', 'link', 'bad', 'k', 's', 'n', 'f']) assert.ok(contrastOf(s[k]!, on) >= 4.4, `${k} on ${on} for ${pair}`)
  for (const on of all) assert.ok(contrastOf(s.faint!, on) >= 4.4, `faint on ${on} for ${pair}`)
  assert.ok(contrastOf(s.on!, s.accent!) >= 4.4, `a button for ${pair}`)
}

describe('look', () => {
  it('can be read in every theme, at every contrast', () => {
    for (const t of Object.values(THEMES)) for (const c of [0, 25, 50, 75, 100]) { readable(t.light, c); readable(t.dark, c) }
  })
  it('can be read in whatever two colours somebody picks', () => {
    const of = ['00', '40', '80', 'b0', 'ff']
    const grid = of.flatMap((r) => of.flatMap((g) => of.map((b) => `#${r}${g}${b}`)))
    for (const [i, bg] of grid.entries()) for (const a of [grid[(i * 7) % 125]!, '#346bf1', '#777777']) readable([bg, a])
  })
  it('takes what it knows from a text, and drops the rest', () => {
    assert.deepEqual(clean('dark'), { mode: 'dark' })
    assert.deepEqual(clean('grove'), { theme: 'grove' })
    assert.deepEqual(clean('nope'), {})
    for (const x of [null, undefined, 3, [], 'x']) assert.deepEqual(clean(x), {})
    assert.deepEqual(clean({ theme: '__proto__', mode: 'blue', size: 900, radius: '8', contrast: NaN, stripes: 'yes', light: { background: 'red;}', accent: '#ABCDEF' }, dark: 'x', font: 'Inter', evil: 1 }), { light: { accent: '#ABCDEF' }, font: 'Inter' })
  })
  it('knows CSS that could fetch something', () => {
    for (const x of ['a{background:url(//x)}', 'a{background:URL("x")}', '@import "x";', 'a{background:image-set("x" 1x)}', 'a{background:\\75rl(x)}']) assert.ok(reaches(x), x)
    assert.ok(!reaches('.gh b { font-weight: 700 } --row: 34px;'))
  })
  it('is described in the README, theme by theme', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
    for (const t of Object.keys(THEMES)) assert.ok(readme.includes(`\`${t}\``), t)
  })
})
