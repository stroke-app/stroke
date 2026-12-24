/** Answers as the page, a script and an agent expect them. */
import { StudioError } from './error.ts'
import type { ErrorBody } from './protocol.ts'

/** The largest body that is read. */
export const MAX_BODY: number = 4 << 20
export const PLAIN: Record<string, string> = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
const JSON_TYPE = { ...PLAIN, 'content-type': 'application/json; charset=utf-8' }

export const reply = (body: unknown, status = 200, headers?: Record<string, string>): Response => new Response(JSON.stringify(body), { status, headers: { ...JSON_TYPE, ...headers } })
export const say = (text: string, status: number, headers?: Record<string, string>): Response => new Response(`${text}\n`, { status, headers: { ...PLAIN, ...headers } })

/**
 * An answer to a call. A long one goes compressed (a schema of 2,000 tables is
 * 2.7 MB, or 42 KB), but not on this machine, where that only costs time, and
 * not under Next.js, which does it itself.
 */
export function pack(text: string, request: Request, host: string, headers: Record<string, string> = JSON_TYPE): Response {
  if (text.length < 4096 || /^(localhost|127\.|\[::1\])/.test(host) || 'nextUrl' in request || !/\bgzip\b/.test(request.headers.get('accept-encoding') ?? '') || typeof CompressionStream === 'undefined')
    return new Response(text, { headers })
  // Cloudflare would compress it a second time without `encodeBody`.
  return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip')), { headers: { ...headers, 'content-encoding': 'gzip', vary: 'accept-encoding' }, encodeBody: 'manual' } as ResponseInit)
}

/** What the database said, without the stack or anything about the connection. */
export function failure(err: unknown): Response {
  const e = err as any
  const message = e?.message || e?.code || String(err)
  const status = err instanceof StudioError ? err.status : 400
  return reply({
    error: String(message),
    ...(typeof e?.code === 'string' ? { code: e.code } : {}),
    ...(Number(e?.position) > 0 ? { position: Number(e.position) } : {}),
    ...(typeof e?.hint === 'string' ? { hint: e.hint } : {}),
    ...(typeof e?.detail === 'string' ? { detail: e.detail } : {}),
  } satisfies ErrorBody, status)
}
