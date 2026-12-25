import { StudioError } from '../error.ts'
import { failure, MAX_BODY } from '../respond.ts'
import { made, type Given } from './shared.ts'

export type NodeHandler = (req: any, res: any, next?: (error?: unknown) => void) => Promise<void>

/**
 * For Node's `(req, res)`: Express, Connect, NestJS, Koa and `node:http`. The
 * request goes to `auth`, with the session the app put on it.
 *
 * ```ts
 * import { studio } from 'stroke-studio/node'
 *
 * createServer(studio({ db, password })).listen(3000)
 * ```
 */
export function studio(options?: Given): NodeHandler {
  const { handler } = made(options)
  return async (req, res, next) => {
    try {
      await send(res, await handler(await toRequest(req, res), req))
    } catch (error) {
      if (error instanceof StudioError && !res.headersSent) await send(res, failure(error))
      else if (next) next(error)
      else if (res.headersSent) res.destroy()
      else res.writeHead(500).end()
    }
  }
}

/** The same, under the name it had first. */
export const toNodeHandler: typeof studio = studio

/** Express cuts the route off `url`, and keeps the whole in `originalUrl`. */
export async function toRequest(req: any, res: any, parsed: unknown = req.body): Promise<Request> {
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers as Record<string, string | string[] | undefined>)) {
    // `:authority` and friends, from HTTP/2.
    if (v === undefined || k.startsWith(':')) continue
    for (const x of Array.isArray(v) ? v : [v]) headers.append(k, x)
  }
  const host = req.headers.host ?? req.headers[':authority'] ?? 'localhost'
  if (!headers.has('host')) headers.set('host', host)
  let body: string | undefined
  if (req.method === 'POST') {
    // express.json() and others read the stream before this; then the result is all there is.
    if (parsed !== undefined && (req.readableEnded || req.complete || typeof parsed === 'string' || Object.keys(parsed as object).length)) body = typeof parsed === 'string' ? parsed : JSON.stringify(parsed)
    else {
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const c of req) {
        if ((size += c.length) > MAX_BODY) throw new StudioError('That is too large to send at once.', 413)
        chunks.push(c)
      }
      body = new TextDecoder().decode(await new Blob(chunks as BlobPart[]).arrayBuffer())
    }
  }
  const gone = new AbortController()
  res.on('close', () => res.writableEnded || gone.abort())
  return new Request(new URL(req.originalUrl || req.url || '/', `${req.socket?.encrypted ? 'https' : 'http'}://${host}`), { method: req.method, headers, body, signal: gone.signal })
}

export async function send(res: any, r: Response): Promise<void> {
  res.statusCode = r.status
  r.headers.forEach((v, k) => res.setHeader(k, v))
  res.end(new Uint8Array(await r.arrayBuffer()))
}
