import { describe, it, expect } from 'vitest'
import { decodeTableRowsBinary, isBinaryRowWire } from './row-wire.js'

const enc = new TextEncoder()

/** Mirror of Rust `row_wire::encode_table_rows` for round-trip JS tests. */
function buildWire(meta, rows, uniform = true) {
  const metaBytes = enc.encode(JSON.stringify(meta))
  /** @type {number[]} */
  const body = []
  const pushU32 = (n) => {
    body.push(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff)
  }
  const pushI32 = (n) => pushU32(n | 0)
  const pushF64 = (n) => {
    const b = new ArrayBuffer(8)
    new DataView(b).setFloat64(0, n, true)
    body.push(...new Uint8Array(b))
  }
  const colCount = rows[0]?.length ?? meta.columns?.length ?? 0
  pushU32(colCount)
  for (const row of rows) {
    if (!uniform) pushU32(row.length)
    for (const cell of row) {
      if (cell === null || cell === undefined) {
        body.push(0)
      } else if (cell === false) {
        body.push(1)
      } else if (cell === true) {
        body.push(2)
      } else if (typeof cell === 'number') {
        if (Number.isInteger(cell) && cell >= -2147483648 && cell <= 2147483647) {
          body.push(3)
          pushI32(cell)
        } else {
          body.push(4)
          pushF64(cell)
        }
      } else if (typeof cell === 'string') {
        const bytes = enc.encode(cell)
        if (bytes.length <= 255) {
          body.push(5, bytes.length, ...bytes)
        } else {
          body.push(6)
          pushU32(bytes.length)
          body.push(...bytes)
        }
      } else {
        const bytes = enc.encode(JSON.stringify(cell))
        body.push(7)
        pushU32(bytes.length)
        body.push(...bytes)
      }
    }
  }
  const out = new Uint8Array(16 + metaBytes.length + body.length)
  out.set([0x53, 0x54, 0x52, 0x57, 1, uniform ? 1 : 0, 0, 0], 0)
  const dv = new DataView(out.buffer)
  dv.setUint32(8, metaBytes.length, true)
  dv.setUint32(12, rows.length, true)
  out.set(metaBytes, 16)
  out.set(body, 16 + metaBytes.length)
  return out.buffer
}

describe('row-wire binary TableRows decoder', () => {
  it('decodes all scalar, UTF-8, long string, and nested JSON cell types losslessly', () => {
    const longText = 'stroke-🚀-'.repeat(40)
    const meta = {
      columns: [
        { name: 'id', type: 'int4' },
        { name: 'name', type: 'text' },
        { name: 'ok', type: 'bool' },
        { name: 'score', type: 'float8' },
        { name: 'payload', type: 'jsonb' },
      ],
      total: 123456,
      queryMs: 7,
      primaryKey: ['id'],
      foreignKeys: [],
      sql: 'SELECT * FROM events LIMIT 2',
    }
    const rows = [
      [-42, 'hello 🌍', true, 3.14159, { nested: [1, 'two', null] }],
      [null, longText, false, 9007199254740991, ''],
    ]
    const buf = buildWire(meta, rows, true)
    expect(isBinaryRowWire(buf)).toBe(true)
    const decoded = decodeTableRowsBinary(buf)
    expect(decoded.total).toBe(123456)
    expect(decoded.queryMs).toBe(7)
    expect(decoded.primaryKey).toEqual(['id'])
    expect(decoded.columns).toEqual(meta.columns)
    expect(decoded.rows).toEqual(rows)
  })

  it('decodes ragged (non-uniform) rows when FLAG_UNIFORM_COLS is clear', () => {
    const buf = buildWire({ columns: [{ name: 'a', type: 'text' }], total: 2, queryMs: 1, primaryKey: [], foreignKeys: [], sql: '' }, [['x'], ['y', 99]], false)
    const decoded = decodeTableRowsBinary(buf)
    expect(decoded.rows).toEqual([['x'], ['y', 99]])
  })

  it('keeps text exactly, around the length where the decoder changes and past ASCII', () => {
    const row = ['', 'a', 'x'.repeat(15), 'x'.repeat(16), 'x'.repeat(17), 'naïve', 'é', '日本', '\u0000\u007f\u0080', '\ufeffbom', '\ufeff' + 'y'.repeat(300), 'tail😀']
    expect(decodeTableRowsBinary(buildWire({ columns: [], total: 1 }, [row])).rows).toEqual([row])
  })

  it('rejects truncated or corrupted headers', () => {
    expect(() => decodeTableRowsBinary(new Uint8Array(8))).toThrow(/truncated/i)
    expect(() => decodeTableRowsBinary(new Uint8Array(24))).toThrow(/magic/i)
  })
})
