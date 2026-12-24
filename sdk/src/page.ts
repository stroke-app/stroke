/** Serves the studio page. The files are built from `ui/` and packed, compressed, into `ui.ts` and `fonts.ts`. */
import { css, fontNames, js, jsName, styleHash } from './ui.ts'

/** The page and its script are the same for everyone, so they are unpacked once. */
const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
let packed: Uint8Array | null = null

/**
 * The page can't know from the server where it is mounted: a framework may cut
 * the prefix off, and so may a proxy. The browser knows, so this sets the base
 * and then loads the script next to it. It asks for the tables and the
 * typefaces at the same time, so they are here when the script is, and for
 * the rows that were in front the last time.
 */
const BOOT = `const l=location,b=document.createElement('base');b.href=l.pathname.replace(/\\/*$/,'/');document.head.append(b);const s=document.createElement('script');s.type='module';s.src='${jsName}';document.head.append(s);for(const[n,f]of[['Sans','${fontNames.sans}'],['Mono','${fontNames.mono}']]){const t=new FontFace('Adwaita '+n,'url("'+b.href+f+'")',{weight:'400 700'});document.fonts.add(t);t.load().catch(()=>{})}window.early={};const ask=(n,t)=>{early[n+t]=fetch(b.href+'api/'+n,{method:'POST',headers:{'content-type':'application/json'},body:t});early[n+t].catch(()=>{})};ask('info','{}');ask('schema','{}');try{const r=sessionStorage.getItem('stroke-studio:'+new URL(b.href).pathname+':first');if(r&&r!='null')ask('rows',r);const e=document.documentElement,p=JSON.parse(localStorage.getItem('stroke-studio:paint'));if(p)e.style.cssText=p[0],e.dataset.look=p[1]}catch{}`

let policy: Promise<string> | null = null
async function csp() {
  const hash = async (s: string) => `'sha256-${btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))))}'`
  return [
    "default-src 'none'",
    `script-src 'self' ${await hash(BOOT)}`,
    `style-src 'self' '${styleHash}'`,
    "connect-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "base-uri 'self'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join('; ')
}

/** Stroke's cube for the tab. Its own dark edge keeps it readable on a light tab and a dark one. */
const ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#0b0b0b" d="M12 1l10 5.8v10.4L12 23 2 17.2V6.8z"/><path fill="#fff" d="M3.7 8.1 12 12.9v8.1l-8.3-4.8z"/><path fill="#b0b0b0" d="M20.3 8.1 12 12.9v8.1l8.3-4.8z"/></svg>')}`

/** The page for one look, packed once. */
interface Sheet { html: string; gzip: Uint8Array | null; tag: string }
const sheets = new Map<string, Promise<Sheet>>()
async function sheet(look: string, agents: boolean): Promise<Sheet> {
  const html = `<!doctype html><html lang="en" class="sk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="color-scheme" content="dark light">${look && `<meta name="look" content="${look.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">`}<title>Studio</title><link rel="icon" href="${ICON}"><style>${css}</style><script>${BOOT}</script></head><body><div id="app"></div><noscript>This page needs JavaScript.${agents ? ' The same as text is in llms.txt, under this address.' : ''}</noscript></body></html>`
  const tag = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(html))).slice(0, 9)
  const gzip = typeof CompressionStream === 'undefined' ? null : new Uint8Array(await new Response(new Blob([html]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer())
  return { html, gzip, tag: `W/"${btoa(String.fromCharCode(...tag))}"` }
}

/** `look` is the text of what the page is told about its colours and type, and `last` the end of its address when there is something for agents next to it. */
export async function page(request: Request, look: string, last: string | null): Promise<Response> {
  policy ??= csp()
  const id = `${last === null}${look}`
  if (!sheets.has(id)) sheets.set(id, sheet(look, last !== null))
  const { html, gzip, tag } = await sheets.get(id)!
  const headers: Record<string, string> = {
    'content-type': 'text/html; charset=utf-8',
    // Asked about at each visit, and sent only when it is another one.
    'cache-control': 'no-cache',
    etag: tag,
    vary: 'accept, accept-encoding',
    // Without a slash at the end, the browser takes the last part of the address off.
    ...(last === null ? {} : { link: `<${last && `${last}/`}llms.txt>; rel="describedby"; type="text/markdown"` }),
    'content-security-policy': await policy,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex',
    'cross-origin-opener-policy': 'same-origin',
  }
  if (request.headers.get('if-none-match')?.includes(tag)) return new Response(null, { status: 304, headers })
  // 11 KB in place of 42, which is one trip over the network and not three.
  const small = gzip && packs(request)
  if (small) headers['content-encoding'] = 'gzip'
  return new Response(request.method === 'HEAD' ? null : small ? (gzip as BodyInit) : html, { headers, ...(small ? { encodeBody: 'manual' } : {}) } as ResponseInit)
}
/** Next.js (its requests have `nextUrl`) drops content-encoding and compresses by itself, so it gets plain bytes. */
const packs = (request: Request) => !('nextUrl' in request) && /\bgzip\b/.test(request.headers.get('accept-encoding') ?? '')

const KEEP = { 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' }

/** The script or a typeface, when that is what `path` asks for. Their names change with their content, so a browser keeps them for good. */
export async function asset(request: Request, path: string): Promise<Response | null> {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const face = (['sans', 'mono'] as const).find((k) => fontNames[k] === name)
  if (face) return new Response(bytes((await import('./fonts.ts'))[face]) as BodyInit, { headers: { ...KEEP, 'content-type': 'font/woff2' } })
  if (name !== jsName) return /^studio-\w+\.js$/.test(name) ? new Response('This page is from an older version. Reload it.\n', { status: 404 }) : null
  packed ??= bytes(js)
  const headers: Record<string, string> = { ...KEEP, 'content-type': 'text/javascript; charset=utf-8', vary: 'accept-encoding' }
  if (packs(request)) {
    headers['content-encoding'] = 'gzip'
    // Cloudflare would compress it a second time without `encodeBody`.
    return new Response(packed as BodyInit, { headers, encodeBody: 'manual' } as ResponseInit)
  }
  return new Response(new Blob([packed as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip')), { headers })
}
