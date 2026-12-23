/** What a table is made of, as the reference says it, with what the database calls its indexes. */
import { useSignal } from '@preact/signals'
import type { JSX } from 'preact'
import { useEffect } from 'preact/hooks'
import { pointing } from '../src/markdown.ts'
import type { SchemaTable, Structure as S } from '../src/protocol.ts'
import { copyText } from './export.ts'
import { Btn, Icon, plural } from './parts.tsx'
import { About } from './reference.tsx'
import { ddl } from './samples.ts'
import { api, find, openTable, tables } from './state.ts'

export function Structure({ schema, name }: { schema: string; name: string }): JSX.Element {
  const s = useSignal<S | null>(null)
  const error = useSignal('')
  const known = find(schema, name)
  useEffect(() => {
    let here = true
    api.structure(schema, name).then((r) => here && (s.value = r), (e) => here && (error.value = e.message))
    return () => { here = false }
  }, [schema, name])
  // The columns are here already with the table list, and what the app's `notes` say is only there; indexes are waited for.
  const columns = (s.value?.columns ?? known?.columns ?? []).map((c) => ({ ...c, comment: known?.columns.find((x) => x.name === c.name)?.comment ?? c.comment }))
  const t: SchemaTable = { schema, name, kind: 'table', ...known, columns, foreignKeys: s.value?.foreignKeys ?? known?.foreignKeys ?? [] }
  return (
    <div class="structure book" tabIndex={0} aria-label={`Structure of ${name}`}>
      {error.value && <div class="note bad"><Icon name="triangle-alert" /><pre>{error.value}</pre></div>}
      <section><div class="says">
        <header><h2>{plural(columns.length, 'column')}</h2><span class="gap" />
          <Btn icon="copy" onClick={() => copyText(ddl(t), 'Copied', { detail: 'An outline from the columns and keys. Checks and options are not in it.' })}>Copy as SQL</Btn></header>
        <About t={t} indexes={s.value?.indexes ?? []} into={pointing(tables.value).get(`${schema}.${name}`) ?? []} go={(x) => openTable(x.schema, x.name)} names />
      </div></section>
    </div>
  )
}
