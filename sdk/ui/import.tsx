/** CSV and JSON files into a table. */
import { signal, useSignal, type Signal } from '@preact/signals'
import type { JSX } from 'preact'
import { useMemo, useRef } from 'preact/hooks'
import type { Cell, Change, Column, Values } from '../src/protocol.ts'
import { parseRows } from './grid.ts'
import { Btn, Dialog, plural } from './parts.tsx'
import { api, complain, find, host, openTable, reloadTables, toast, touched } from './state.ts'
import { isBool, isText, tidy } from './text.ts'

interface Loaded { schema: string; table: string; file: string; names: string[] | null; rows: Cell[][] }
const loaded: Signal<Loaded | null> = signal(null)
/** Rows sent at once, or fewer when they are wide: a shared studio takes 1.5 MB a call, sealed. Each part is one transaction. */
const PART = 1000
const WIDE = 800_000

export function pickFile(schema: string, table: string): void {
  const i = document.createElement('input')
  i.type = 'file'
  i.accept = '.csv,.tsv,.txt,.json,.jsonl,.ndjson'
  i.onchange = () => i.files?.[0] && void loadFile(i.files[0], schema, table)
  i.click()
}

export async function loadFile(f: File, schema: string, table: string): Promise<void> {
  try {
    if (f.size > 100 << 20) throw new Error('That file is over 100 MB. Load it with the database\'s own tool, such as COPY or LOAD DATA.')
    const text = await f.text()
    const got = /^\s*[[{]/.test(text) ? fromJson(text) : fromCsv(text, f.name)
    if (!got.rows.length) throw new Error('There are no rows in that file.')
    loaded.value = { schema, table, file: f.name, ...got }
  } catch (e) {
    complain('Not read', e)
  }
}

function fromCsv(text: string, name: string) {
  const line = text.slice(0, text.indexOf('\n') >>> 0)
  // Whichever separator the first line has most of.
  const sep = /\.tsv$/i.test(name) ? '\t' : [',', ';', '\t', '|'].map((s) => [line.split(s).length, s] as const).sort((a, b) => b[0] - a[0])[0]![1]
  const rows = parseRows(text, sep).filter((r) => r.length > 1 || r[0] !== null)
  return { names: null, rows: rows as Cell[][] }
}
function fromJson(text: string) {
  // A whole number too big for JavaScript stays the text it was.
  const whole = (_: string, v: unknown, at?: { source?: string }) => (typeof v === 'number' && !Number.isSafeInteger(v) && /^-?\d+$/.test(at?.source ?? '') ? at!.source : v)
  let list: unknown
  try {
    list = JSON.parse(text, whole)
  } catch (e) {
    const lines = text.trim().split('\n')
    if (lines.length < 2 || !/^\s*\{.*\}\s*$/.test(lines[0]!)) throw e
    list = lines.map((l) => JSON.parse(l, whole))
  }
  if (!Array.isArray(list)) list = Object.values(list as object).find(Array.isArray) ?? [list]
  const objs = (list as unknown[]).filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x))
  if (objs.length !== (list as unknown[]).length) throw new Error('Expected a list of objects, one for each row.')
  const names = [...new Set(objs.flatMap((o) => Object.keys(o)))]
  return { names, rows: objs.map((o) => names.map((n) => { const v = o[n]; return v === undefined || v === null ? null : typeof v === 'object' ? JSON.stringify(v) : (v as Cell) })) }
}

const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

function convert(v: Cell, c: Column): Cell | undefined {
  if (v === null) return c.primaryKey ? undefined : c.nullable ? null : c.default !== null ? undefined : isText(c) ? '' : null
  if (isBool(c) && typeof v === 'string') {
    if (/^(t|true|yes|y|1)$/i.test(v)) return true
    if (/^(f|false|no|n|0)$/i.test(v)) return false
  }
  return v
}

export function Import(): JSX.Element | null {
  const l = loaded.value
  return l && <Form key={`${l.file}${l.table}`} l={l} />
}

function Form({ l }: { l: Loaded }) {
  const t = find(l.schema, l.table)
  const cols = (t?.columns ?? []).filter((c) => !c.generated)
  const known = new Set(cols.map((c) => plain(c.name)))
  // The first line is names when most of it are columns here.
  const guess = l.names === null && l.rows[0]!.filter((v) => known.has(plain(String(v ?? '')))).length * 2 >= Math.min(l.rows[0]!.length, cols.length)
  const header = useSignal(guess)
  const names = l.names ?? (header.value ? l.rows[0]!.map(String) : l.rows[0]!.map((_, i) => `Column ${i + 1}`))
  const rows = useMemo(() => (header.value ? l.rows.slice(1) : l.rows), [header.value])
  const auto = () => cols.map((c, i) => (l.names || header.value ? names.findIndex((n) => plain(n) === plain(c.name)) : i < names.length ? i : -1))
  const map = useSignal<number[]>(auto())
  const done = useSignal(-1)
  const stop = useRef(false)
  const close = () => { stop.current = true; loaded.value = null }
  const used = map.value.filter((x) => x >= 0).length

  async function go() {
    const at = { schema: l.schema, table: l.table }
    const pairs = cols.map((c, i) => [c, map.value[i]!] as const).filter(([, i]) => i >= 0)
    stop.current = false
    done.value = 0
    let n = 0
    let end = 0
    try {
      while (n < rows.length && !stop.current) {
        const changes: Change[] = []
        for (let size = 0; changes.length < PART && n + changes.length < rows.length; ) {
          const r = rows[n + changes.length]!
          const values: Values = {}
          for (const [c, i] of pairs) {
            const v = convert(r[i] ?? null, c)
            if (v !== undefined) values[c.name] = v
          }
          size += JSON.stringify(values).length + 60
          if (size > WIDE && changes.length) break
          changes.push({ op: 'insert', ...at, values })
        }
        end = n + changes.length
        await api.save(changes)
        done.value = n += changes.length
      }
      toast(n < rows.length ? `Stopped. ${plural(n, 'row')} went in.` : `Imported ${plural(n, 'row')}`)
      loaded.value = null
      openTable(l.schema, l.table)
    } catch (e) {
      complain(n ? `Rows ${(n + 1).toLocaleString()} to ${end.toLocaleString()} did not go in, the ${n.toLocaleString()} before them did` : 'Nothing was imported', e)
      done.value = -1
    }
    if (n) {
      touched.value++
      host.live?.changed(`${l.schema}.${l.table}`)
      void reloadTables()
    }
  }

  return (
    <Dialog title="Import" class="import" close={close}>
      <h2>Import into {l.table}</h2>
      <p>{l.file}, {plural(rows.length, 'row')}</p>
      {l.names === null && <label class="tick"><input type="checkbox" checked={header.value} onChange={(e) => { header.value = e.currentTarget.checked; map.value = auto() }} /> The first line is the names of the columns</label>}
      <div class="maps">
        <table>
          <thead><tr><th>Column</th><th>From the file</th><th>First values</th></tr></thead>
          <tbody>
            {cols.map((c, i) => (
              <tr key={c.name}>
                <td><b>{c.name}</b> <small>{tidy(c.type)}</small></td>
                <td><select aria-label={`From the file, for ${c.name}`} value={map.value[i]} onChange={(e) => { map.value = map.value.with(i, Number(e.currentTarget.value)) }}>
                  <option value={-1}>{c.default !== null || c.primaryKey ? 'Leave to the database' : c.nullable ? 'NULL' : 'Nothing'}</option>
                  {names.map((n, j) => <option key={j} value={j}>{n}</option>)}
                </select></td>
                <td class="mono">{map.value[i]! >= 0 && rows.slice(0, 3).map((r) => (r[map.value[i]!] == null ? 'NULL' : String(r[map.value[i]!]).slice(0, 40))).join(', ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div class="row">
        {done.value >= 0 ? <span class="num" role="status">{done.value.toLocaleString()} of {rows.length.toLocaleString()}</span>
          : rows.length > PART && <small>Goes in up to {PART.toLocaleString()} at a time. If a part fails, the ones before it stay.</small>}
        <span class="gap" />
        <Btn onClick={close}>{done.value >= 0 ? 'Stop' : 'Cancel'}</Btn>
        <Btn class="main" disabled={!used || done.value >= 0} onClick={() => void go()}>Import {plural(rows.length, 'row')}</Btn>
      </div>
    </Dialog>
  )
}
