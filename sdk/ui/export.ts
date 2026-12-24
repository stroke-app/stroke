/** Rows as text for other programs, and the download. */
import type { Cell } from '../src/protocol.ts'
import { complain, info, toast, type Toast } from './state.ts'

/**
 * Copies text. Safari only allows it while a click or key is being handled, so
 * text that has to be fetched first goes in as a promise. A page on plain http
 * has no clipboard object, and the old command does it there.
 */
export async function copy(text: string | Promise<string>): Promise<void> {
  const c = navigator.clipboard as Clipboard | undefined
  if (c && typeof text !== 'string') {
    try {
      return await c.write([new ClipboardItem({ 'text/plain': text.then((t) => new Blob([t], { type: 'text/plain' })) })])
    } catch (e) {
      // When the text itself failed, that is the reason to show.
      await text
      throw e
    }
  }
  const s = await text
  if (c) return c.writeText(s)
  const was = document.activeElement as HTMLElement | null
  const area = document.createElement('textarea')
  area.value = s
  area.style.cssText = 'position:fixed;top:0;opacity:0'
  document.body.append(area)
  area.select()
  const done = document.execCommand('copy')
  area.remove()
  was?.focus({ preventScroll: true })
  if (!done) throw new Error('The browser said no. It allows it over https.')
}
/** Copies, and says so when `done` is given. */
export const copyText = (text: string, done = '', more?: Partial<Toast>): void => void copy(text).then(() => { if (done) toast(done, more) }, (e) => complain('Not copied', e))

export type Format = 'csv' | 'json' | 'sql' | 'md'
export const FORMATS: { id: Format; label: string }[] = [
  { id: 'csv', label: 'CSV' },
  { id: 'json', label: 'JSON' },
  { id: 'sql', label: 'SQL inserts' },
  { id: 'md', label: 'Markdown table' },
]

export function ident(name: string): string {
  const e = info.value?.engine ?? ''
  const q = info.value?.quote || (/mysql|spanner|bigquery/.test(e) ? '`' : e === 'mssql' ? '[' : '"')
  return q === '[' ? `[${name.replaceAll(']', ']]')}]` : `${q}${name.replaceAll(q, q + q)}${q}`
}
export const tableRef = (schema: string, name: string): string => (schema && !['public', 'main', 'dbo'].includes(schema) && schema !== info.value?.database ? `${ident(schema)}.${ident(name)}` : ident(name))
/** As a person would type it: quotes only round a name that needs them. */
export const typed = (schema: string, name: string): string => {
  const one = (n: string) => (/^[a-z_][a-z0-9_]*$/.test(n) ? n : ident(n))
  return tableRef(schema, '').length > 2 ? `${one(schema)}.${one(name)}` : one(name)
}
export function literal(v: Cell): string {
  if (v === null) return 'NULL'
  if (typeof v === 'number') return String(v)
  const e = info.value?.engine ?? ''
  if (typeof v === 'boolean') return /mssql|oracle|sqlite/.test(e) ? String(Number(v)) : String(v).toUpperCase()
  if (/^\\x[0-9a-f]*$/i.test(v) && e !== 'postgres') return /mssql/.test(e) ? `0x${v.slice(2)}` : `X'${v.slice(2)}'`
  // MySQL reads a backslash as an escape.
  return `'${(e === 'mysql' ? v.replaceAll('\\', '\\\\') : v).replaceAll("'", "''")}'`
}

const csv = (v: Cell) => {
  if (v === null) return ''
  const s = String(v)
  // An empty text and a NULL are different, so the empty one is quoted.
  return s === '' || /[",\n\r]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
}

/** Writes rows in one format, a part at a time: `head`, then `rows` for each part, then `foot`. */
export function writer(f: Format, columns: string[], types: string[], table: string): { head: string; rows(rows: Cell[][], first: boolean): string; foot: string; type: string; ext: string } {
  if (f === 'csv') return { head: `${columns.map(csv).join(',')}\n`, rows: (r) => r.map((x) => `${x.map(csv).join(',')}\n`).join(''), foot: '', type: 'text/csv', ext: 'csv' }
  if (f === 'json') {
    const is = types.map((t) => /^jsonb?$/i.test(t))
    const cell = (v: Cell, i: number) => {
      if (is[i] && typeof v === 'string') {
        // As it is, so big numbers in it aren't rounded on the way.
        try { JSON.parse(v); return v } catch { /* not JSON after all */ }
      }
      return JSON.stringify(v)
    }
    return { head: '[', rows: (r, first) => r.map((x, i) => `${first && !i ? '' : ','}\n  {${x.map((v, j) => `${JSON.stringify(columns[j])}: ${cell(v, j)}`).join(', ')}}`).join(''), foot: '\n]\n', type: 'application/json', ext: 'json' }
  }
  if (f === 'sql') {
    const into = `INSERT INTO ${table} (${columns.map(ident).join(', ')}) VALUES\n`
    return { head: '', rows: (r) => { let out = ''; for (let i = 0; i < r.length; i += 200) out += `${into}${r.slice(i, i + 200).map((x) => `  (${x.map(literal).join(', ')})`).join(',\n')};\n`; return out }, foot: '', type: 'application/sql', ext: 'sql' }
  }
  const md = (v: Cell) => (v === null ? '' : String(v).replaceAll('|', '\\|').replace(/\n/g, '<br>'))
  return { head: `| ${columns.map(md).join(' | ')} |\n| ${columns.map(() => '---').join(' | ')} |\n`, rows: (r) => r.map((x) => `| ${x.map(md).join(' | ')} |\n`).join(''), foot: '', type: 'text/markdown', ext: 'md' }
}

export function download(name: string, parts: string[], type: string): void {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob(parts, { type: `${type};charset=utf-8` }))
  a.download = name.replace(/[^\w.-]+/g, '_')
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000)
}
