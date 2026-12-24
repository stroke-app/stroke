import { DurableObject } from 'cloudflare:workers'
import { createStudio } from 'stroke-studio'
import { guard } from './guard.ts'

interface Env {
  DB: D1Database
  BUDGET: DurableObjectNamespace<Budget>
  CALLS: RateLimit
}

/** D1 counts the rows an account reads in a day, and anyone can write SQL here. */
const ROWS_A_DAY = 3_000_000

/** Counts the rows read today, for every instance of the Worker. */
export class Budget extends DurableObject<Env> {
  take(rows: number): boolean {
    const day = new Date().toISOString().slice(0, 10)
    const was = this.ctx.storage.kv.get<{ day: string; rows: number }>('today')
    const used = (was?.day === day ? was.rows : 0) + rows
    if (used > ROWS_A_DAY) return false
    this.ctx.storage.kv.put('today', { day, rows: used })
    return true
  }
}

const studio = createStudio({
  db: (env: Env) => guard(env.DB, (rows) => env.BUDGET.getByName('all').take(rows)),
  // Open to everyone, and nobody can write. A studio of your own needs `password`, `users` or a real `auth`.
  auth: () => true,
  name: 'Coffee shop',
  about: 'A made-up coffee shop in Cloudflare D1: who buys, what they buy, and how much is left. Nothing here is real, and nothing can be changed.\n\nThe code is in [examples/studio-d1](https://github.com/stroke-app/stroke/tree/nightly/examples/studio-d1).',
  notes: {
    customers: 'Everyone who has bought something or signed up.',
    'customers.vip': 'Gets the new beans first.',
    orders: 'One for each checkout.',
    'orders.customer_id': 'Who placed it.',
    order_items: 'The products in an order, and how many of each.',
    products: 'What the shop sells.',
    'products.stock': 'How many are left.',
  },
})

export default {
  async fetch(request, env) {
    if (request.method === 'POST') {
      const { success } = await env.CALLS.limit({ key: request.headers.get('cf-connecting-ip') ?? '' })
      if (!success) return Response.json({ error: 'That is a lot of calls for a demo. Wait a minute and try again.' }, { status: 429 })
    }
    return studio.handler(request, env)
  },
} satisfies ExportedHandler<Env>
