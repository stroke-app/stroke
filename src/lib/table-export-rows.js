import { inDisplayOrder, rowsAreLoaded } from './row-selection.js'

/**
 * Selection indices are relative to the displayed page. Fetch only the spans
 * containing selected rows, in the same order and with the same page offset.
 * @param {{rows: unknown[][], selected: import('./row-selection.js').RowSelection,
 *   base: number, total: number, bytesPerRow: number,
 *   read: (limit: number, offset: number) => Promise<unknown[][]>,
 *   current: () => boolean}} view
 */
export async function readExportRows({ rows, selected, base, total, bytesPerRow, read, current }) {
  const chunk = bytesPerRow > 0 ? Math.max(1, Math.min(50_000, Math.floor(20_000_000 / bytesPerRow))) : 50_000
  const check = () => {
    if (!current()) throw new Error('The table changed during export. Start the export again.')
  }
  const out = []
  check()
  if (!selected.size) {
    for (let offset = 0; offset < total; offset += chunk) {
      const page = await read(chunk, offset)
      check()
      for (const row of page) out.push(row)
      if (page.length < chunk) break
    }
    return out
  }

  const indices = inDisplayOrder(selected)
  if (rowsAreLoaded(rows, indices)) {
    if (selected.size === rows.length) return rows
    for (const i of indices) out.push(rows[i])
    return out
  }

  /** @type {number[]} */
  const batch = []
  async function flush() {
    check()
    const start = batch[0]
    const length = batch[batch.length - 1] - start + 1
    const page = await read(length, base + start)
    check()
    if (page.length !== length) throw new Error('Selected rows are no longer available. Refresh and try again.')
    for (const i of batch) out.push(page[i - start])
    batch.length = 0
  }
  for (const i of indices) {
    if (i >= rows.length || i < 0) throw new Error('Selection is outside the current page. Select the rows again.')
    if (batch.length && i - batch[0] >= chunk) await flush()
    batch.push(i)
  }
  if (batch.length) await flush()
  return out
}
