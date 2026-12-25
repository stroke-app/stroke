// Writes ui/icons.ts from Lucide's icons (ISC), only the ones the page uses.
// Usage: node scripts/icons.mjs <path to lucide-react>
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
const names = 'code-xml chevrons-up-down type rows-3 braces chevron-left chevron-right chevrons-left chevrons-right sun moon monitor search table eye terminal x plus refresh-cw panel-left panel-right key-round arrow-up-right chevron-down play download trash-2 list-filter check copy palette settings square history bookmark workflow lock log-out columns-3 arrow-up arrow-down triangle-alert keyboard list-tree minus scan pencil upload ellipsis database link book-open panel-bottom pin pin-off wand-sparkles dices circle-slash square-check copy-plus external-link chart-line chart-column chart-area chart-scatter chart-bar unfold-vertical eye-off fold-vertical'.split(' ')
const out = {}
for (const n of names) {
  const { __iconNode: node } = await import(join(resolve(process.argv[2]), 'dist/esm/icons', `${n}.mjs`))
  out[n] = node.map(([tag, a]) => {
    if (tag === 'path') return a.d
    if (tag === 'line') return `M${a.x1} ${a.y1}L${a.x2} ${a.y2}`
    if (tag === 'circle') return `M${a.cx - a.r} ${a.cy}a${a.r} ${a.r} 0 1 0 ${a.r * 2} 0a${a.r} ${a.r} 0 1 0 ${-a.r * 2} 0`
    if (tag === 'ellipse') return `M${a.cx - a.rx} ${a.cy}a${a.rx} ${a.ry} 0 1 0 ${a.rx * 2} 0a${a.rx} ${a.ry} 0 1 0 ${-a.rx * 2} 0`
    if (tag === 'rect') { const r = Number(a.rx ?? 0), x = +a.x, y = +a.y, w = +a.width, h = +a.height; return `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(w - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${-r}v${-(h - 2 * r)}a${r} ${r} 0 0 1 ${r} ${-r}z` }
    if (tag === 'polyline' || tag === 'polygon') return `M${a.points}${tag === 'polygon' ? 'z' : ''}`
    throw new Error(`${n}: ${tag}`)
  // A small m at the start of a path is a place on the canvas; joined after another path it would be an offset.
  }).map((d) => d.replace(/^m\s*(-?[\d.]+)[\s,]*(-?[\d.]+)(?=([\s,-]*[\d.])?)/, (_, x, y, more) => `M${x} ${y}${more ? 'l' : ''}`)).join('')
}
writeFileSync(new URL('../ui/icons.ts', import.meta.url), `/** Paths from Lucide (https://lucide.dev, ISC licence). Written by scripts/icons.mjs. */\nexport const ICONS = {\n${Object.entries(out).map(([k, v]) => `  '${k}': '${v}',`).join('\n')}\n}\nexport type IconName = keyof typeof ICONS\n`)
