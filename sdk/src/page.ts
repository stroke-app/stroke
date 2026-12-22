/** Serves the studio page. The files are built from `ui/` and packed, compressed, into `ui.ts`. */
import { css, js, jsName, styleHash } from './ui.ts'

/** The page and its script are the same for everyone, so they are unpacked once. */
const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
let packed: Uint8Array | null = null

/**
 * The page can't know from the server where it is mounted: a framework may cut
 * the prefix off, and so may a proxy. The browser knows, so this sets the base
 * and then loads the script next to it. It asks for the tables at the same
 * time, so they are here when the script is.
 */
const BOOT = `const l=location,b=document.createElement('base');b.href=l.pathname.replace(/\\/*$/,'/');document.head.append(b);const s=document.createElement('script');s.type='module';s.src='${jsName}';document.head.append(s);window.early={};for(const n of['info','schema'])early[n]=fetch(b.href+'api/'+n,{method:'POST',headers:{'content-type':'application/json'},body:'{}'}),early[n].catch(()=>{});try{const t=JSON.parse(localStorage.getItem('stroke-studio')||'{}').theme;if(t)document.documentElement.dataset.theme=t}catch{}`

let policy: Promise<string> | null = null
async function csp() {
  const hash = async (s: string) => `'sha256-${btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))))}'`
  return [
    "default-src 'none'",
    `script-src 'self' ${await hash(BOOT)}`,
    `style-src 'self' '${styleHash}'`,
    "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'self'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join('; ')
}

export async function page(request: Request): Promise<Response> {
  policy ??= csp()
  const html = `<!doctype html><html lang="en" class="sk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="color-scheme" content="dark light"><title>Studio</title><link rel="icon" href="data:,"><style>${css}</style><script>${BOOT}</script></head><body><div id="app"></div></body></html>`
  return new Response(request.method === 'HEAD' ? null : html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache',
      'content-security-policy': await policy,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
      'cross-origin-opener-policy': 'same-origin',
    },
  })
}

/** The script, when that is what `path` asks for. Its name changes with its content, so a browser keeps it for good. */
export function script(request: Request, path: string): Response | null {
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (name !== jsName) return /^studio-\w+\.js$/.test(name) ? new Response('This page is from an older version. Reload it.\n', { status: 404 }) : null
  packed ??= bytes(js)
  const headers: Record<string, string> = { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff', vary: 'accept-encoding' }
  // Next.js (its requests have `nextUrl`) drops content-encoding and compresses by itself, so it gets plain bytes.
  if (!('nextUrl' in request) && /\bgzip\b/.test(request.headers.get('accept-encoding') ?? '')) {
    headers['content-encoding'] = 'gzip'
    // Cloudflare would compress it a second time without `encodeBody`.
    return new Response(packed as BodyInit, { headers, encodeBody: 'manual' } as ResponseInit)
  }
  return new Response(new Blob([packed as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip')), { headers })
}
