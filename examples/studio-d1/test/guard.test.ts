import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { it } from 'node:test'
import { estimate, MOST, type PlanRow } from '../src/guard.ts'

const db = new DatabaseSync(':memory:')
db.exec(readFileSync(new URL('../seed.sql', import.meta.url), 'utf8'))
const rows = (sql: string) => estimate(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as unknown as PlanRow[])

for (const sql of [
  'select * from orders where note is not null',
  'select * from sales_by_day',
  'select name, (select count(*) from orders o where o.customer_id = c.id) from customers c',
  'select c.country, sum(i.quantity * p.price) from customers c join orders o on o.customer_id = c.id join order_items i on i.order_id = o.id join products p on p.id = i.product_id group by 1',
  'with t as (select customer_id, count(*) n from orders group by 1) select avg(n) from t',
  'select count(*) from orders union all select count(*) from customers',
]) it(`allows ${sql}`, () => assert.ok(rows(sql) <= MOST, String(rows(sql))))

for (const sql of [
  'select count(*) from orders a, orders b',
  'select count(*) from orders a join orders b on a.status = b.status',
  'select count(*) from orders a join orders b on a.id > b.id',
  'select (select count(*) from orders b where b.status = a.status) from orders a',
  'select * from (select 1 from orders a, orders b limit 5)',
  'with recursive n(i) as (select 1 union all select i + 1 from n) select count(*) from n',
]) it(`refuses ${sql}`, () => assert.ok(rows(sql) > MOST, String(rows(sql))))

it('knows the largest table', () => {
  for (const t of ['customers', 'products', 'orders', 'order_items']) assert.ok((db.prepare(`select count(*) n from ${t}`).get() as { n: number }).n <= 6_000, t)
})
