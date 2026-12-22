/** Small text rules more than one view needs. */
import type { Cell, Column } from '../src/protocol.ts'

/** A type as people write it, not as the catalog spells it. */
export const tidy = (t: string): string =>
  t.replace('timestamp with time zone', 'timestamptz').replace('timestamp without time zone', 'timestamp').replace('time without time zone', 'time').replace('character varying', 'varchar').replace(/^character\b/, 'char').replace('double precision', 'float8').replace(/^(enum|set)\(.*/i, '$1').toLowerCase()
export const isBool = (c?: Column): boolean => /^bool|^tinyint\(1\)/i.test(c?.type ?? '')
export const isText = (c?: Column): boolean => /char|text|clob|json|xml|^$/i.test(c?.type ?? '')
export const truthy = (v: Cell | undefined): boolean => v === true || v === 1 || v === '1' || v === 'true' || v === 't'

/** JSON on several lines, unless it isn't JSON or reading it would change it. */
export function pretty(s: string, type = ''): string {
  if (!/json/i.test(type) || s.length > 200_000 || /\d{16}/.test(s)) return s
  try {
    return JSON.stringify(JSON.parse(s), null, 2)
  } catch {
    return s
  }
}

/** How well `q` fits `s`: 0 is not at all. The start of a word beats the middle, and letters in order still count. */
export function score(s: string, q: string): number {
  if (!q) return 1
  s = s.toLowerCase()
  q = q.toLowerCase()
  const i = s.indexOf(q)
  if (i === 0) return 1000 - s.length
  if (i > 0) return (/[\W_]/.test(s[i - 1]!) ? 700 : 400) - s.length
  let at = -1
  for (const c of q) if (c !== ' ' && (at = s.indexOf(c, at + 1)) < 0) return 0
  return Math.max(1, 100 - s.length)
}
