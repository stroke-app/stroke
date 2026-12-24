import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { SchemaTable } from '../src/protocol.ts'
import { arrange, high, W, wires, type Place } from '../ui/arrange.ts'

/** `order_items order_id>orders product_id>products +3`: a table, what it points at, and how many more columns it has. */
const table = (text: string): SchemaTable => {
  const [name, ...rest] = text.split(' ')
  const links = rest.filter((x) => x.includes('>')).map((x) => x.split('>') as [string, string])
  const more = Number(rest.find((x) => x.startsWith('+'))?.slice(1) ?? 2)
  const names = ['id', ...links.map(([c]) => c), ...Array.from({ length: more }, (_, i) => `c${i}`)]
  return { schema: 'public', name: name!, kind: 'table', columns: names.map((n) => ({ name: n, type: 'int', nullable: false, primaryKey: n === 'id', default: null })), foreignKeys: links.map(([c, t]) => ({ name: c, columns: [c], refSchema: 'public', refTable: t, refColumns: ['id'] })) }
}
const shop = ['customers +7', 'products +7', 'addresses customer_id>customers +4', 'orders customer_id>customers +5', 'reviews product_id>products customer_id>customers +3', 'order_items order_id>orders product_id>products +3', 'settings', 'events +5'].map(table)

function apart(list: SchemaTable[], place: Place) {
  const boxes = list.map((t) => ({ n: t.name, x: place[t.name]![0], y: place[t.name]![1], h: high(t) })).sort((a, b) => a.x - b.x)
  for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1)) {
    if (b.x >= a.x + W + 16) break
    assert.ok(a.y + a.h + 16 <= b.y || b.y + b.h + 16 <= a.y, `${a.n} and ${b.n} touch`)
  }
}

describe('the diagram', () => {
  it('puts every table in a place of its own, the same one each time', () => {
    const place = arrange(shop)
    assert.deepEqual(Object.keys(place).sort(), shop.map((t) => t.name).sort())
    apart(shop, place)
    assert.deepEqual(arrange(shop), place)
    assert.deepEqual(arrange([]), {})
    // Links in a ring, to itself, twice between the same two, and to a table that isn't here.
    const odd = ['a to>b', 'b to>c', 'c to>a', 'd up>d', 'e one>d two>d', 'f gone>nowhere'].map(table)
    apart(odd, arrange(odd))
    wires(odd, arrange(odd))
  })

  it('draws one line for each column that is pointed at, and none through a table', () => {
    const place = arrange(shop)
    const lines = wires(shop, place)
    assert.equal(lines.length, 3, 'customers, products and orders')
    assert.deepEqual([...lines.find((l) => /customers/.test(l.key))!.tables].sort(), ['addresses', 'customers', 'orders', 'reviews'])
    for (const l of lines) {
      // Along each part of the line, a few pixels at a time.
      let at = [0, 0]
      for (const [, op, args] of l.d.matchAll(/([MLHVQ])([^MLHVQ]*)/g)) {
        const n = args!.trim().split(/[\s,]+/).map(Number)
        const to = op === 'H' ? [n[0]!, at[1]!] : op === 'V' ? [at[0]!, n[0]!] : n.slice(-2)
        if (op !== 'M') for (let s = 0; s <= 1; s += 0.02) {
          const [x, y] = [at[0]! + (to[0]! - at[0]!) * s, at[1]! + (to[1]! - at[1]!) * s]
          const hit = shop.find((t) => x > place[t.name]![0] + 1 && x < place[t.name]![0] + W - 1 && y > place[t.name]![1] + 1 && y < place[t.name]![1] + high(t) - 1)
          assert.equal(hit?.name, undefined, `${l.key} at ${x},${y}`)
        }
        at = to
      }
    }
  })

  it('takes 1,000 tables without a wait', () => {
    const many = Array.from({ length: 1000 }, (_, i) => table(`t${i}${i ? ` up>t${i >> 1}` : ''}`))
    const start = performance.now()
    const place = arrange(many)
    wires(many, place, undefined, true)
    // 60 ms here. Far from it, so a busy machine doesn't fail it.
    assert.ok(performance.now() - start < 2000, `${performance.now() - start} ms`)
    apart(many, place)
  })
})
