/** What a table is made of: columns, indexes, and the links both ways. */
import { useSignal } from '@preact/signals'
import type { JSX } from 'preact'
import { useEffect } from 'preact/hooks'
import type { Structure as S } from '../src/protocol.ts'
import { ident, tableRef } from './export.ts'
import { Btn, Icon, plural } from './parts.tsx'
import { api, find, openTable, tables, toast } from './state.ts'
import { tidy } from './text.ts'

export function Structure({ schema, name }: { schema: string; name: string }): JSX.Element {
  const s = useSignal<S | null>(null)
  const error = useSignal('')
  const t = find(schema, name)
  useEffect(() => {
    let here = true
    api.structure(schema, name).then((r) => here && (s.value = r), (e) => here && (error.value = e.message))
    return () => { here = false }
  }, [schema, name])
  // The columns are here already with the table list; only indexes are waited for.
  const columns = s.value?.columns ?? t?.columns ?? []
  const fks = s.value?.foreignKeys ?? t?.foreignKeys ?? []
  const into = tables.value.flatMap((x) => x.foreignKeys.filter((f) => f.refTable === name && (f.refSchema || x.schema) === schema).map((f) => ({ x, f })))

  const ddl = () => {
    const lines = columns.map((c) => `  ${ident(c.name)} ${c.type}${c.nullable ? '' : ' NOT NULL'}${c.default && !c.generated ? ` DEFAULT ${c.default}` : ''}`)
    const key = columns.filter((c) => c.primaryKey).map((c) => ident(c.name))
    if (key.length) lines.push(`  PRIMARY KEY (${key.join(', ')})`)
    for (const f of fks) lines.push(`  FOREIGN KEY (${f.columns.map(ident).join(', ')}) REFERENCES ${tableRef(f.refSchema || schema, f.refTable)} (${f.refColumns.map(ident).join(', ')})`)
    return `CREATE TABLE ${tableRef(schema, name)} (\n${lines.join(',\n')}\n);`
  }
  return (
    <div class="structure" tabIndex={0} aria-label={`Structure of ${name}`}>
      {error.value && <div class="note bad"><Icon name="triangle-alert" /><pre>{error.value}</pre></div>}
      <section>
        <header><h2>{plural(columns.length, 'column')}</h2><span class="gap" />
          <Btn icon="copy" onClick={() => void navigator.clipboard.writeText(ddl()).then(() => toast('Copied', { detail: 'An outline from the columns and keys. Checks and options are not in it.' }))}>Copy as SQL</Btn></header>
        <table>
          <thead><tr><th>Name</th><th>Type</th><th>Null</th><th>Default</th><th>Points at</th></tr></thead>
          <tbody>{columns.map((c) => {
            const f = fks.find((x) => x.columns.includes(c.name))
            return <tr key={c.name}>
              <td class="mono">{c.primaryKey && <span title="Primary key"><Icon name="key-round" class="pk" /></span>}{c.name}</td>
              <td class="mono dim">{tidy(c.type)}{c.options && <small title={c.options.join(', ')}>{c.options.slice(0, 6).join(', ')}{c.options.length > 6 && ` and ${c.options.length - 6} more`}</small>}</td>
              <td class="dim">{c.nullable ? 'yes' : ''}</td>
              <td class="mono dim">{c.generated ? 'computed' : c.default}</td>
              <td>{f && <button type="button" class="link" onClick={() => openTable(f.refSchema || schema, f.refTable)}>{f.refTable}.{f.refColumns[f.columns.indexOf(c.name)]}</button>}</td>
            </tr>
          })}</tbody>
        </table>
      </section>
      {(s.value?.indexes.length ?? 0) > 0 && <section>
        <header><h2>{plural(s.value!.indexes.length, 'index').replace('indexs', 'indexes')}</h2></header>
        <table>
          <thead><tr><th>Name</th><th>Columns</th><th>Kind</th></tr></thead>
          <tbody>{s.value!.indexes.map((i) => <tr key={i.name}><td class="mono">{i.name}</td><td class="mono dim">{i.columns.join(', ')}</td><td class="dim">{i.primary ? 'primary key' : i.unique ? 'unique' : ''}</td></tr>)}</tbody>
        </table>
      </section>}
      {into.length > 0 && <section>
        <header><h2>Tables that point here</h2></header>
        <table>
          <thead><tr><th>Table</th><th>Columns</th><th>To</th></tr></thead>
          <tbody>{into.map(({ x, f }) => <tr key={`${x.schema}.${x.name}.${f.name}.${f.columns}`}><td><button type="button" class="link" onClick={() => openTable(x.schema, x.name)}>{x.name}</button></td><td class="mono dim">{f.columns.join(', ')}</td><td class="mono dim">{f.refColumns.join(', ')}</td></tr>)}</tbody>
        </table>
      </section>}
    </div>
  )
}
