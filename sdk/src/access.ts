/** Who gets in: the app's own check, or a password with a signed cookie. */

const COOKIE = 'stroke_studio'
const WEEK = 7 * 24 * 3600

const enc = new TextEncoder()
const b64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')

export interface Gate {
  ok(req: Request): Promise<boolean>
  /** The cookie to set, or null when the password is wrong. Ten wrong ones a minute, for everyone together. */
  login(given: unknown, secure: boolean): Promise<string | null | 'slow'>
  logout(secure: boolean): Promise<string>
}

export function passwordGate(password: string): Gate {
  // The key comes from the password, so every instance of the app accepts the
  // same cookie, and changing the password signs everyone out.
  const key = crypto.subtle.importKey('raw', enc.encode(`stroke-studio:${password}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sign = async (text: string) => b64(await crypto.subtle.sign('HMAC', await key, enc.encode(text)))
  /** Compares two strings in the same time wherever they differ. */
  const same = async (a: string, b: string) => (await sign(`c:${a}`)) === (await sign(`c:${b}`))

  // Its own name for each password, so two studios on one host don't sign each other out.
  const name = sign('name').then((s) => `${COOKIE}_${s.slice(0, 6)}`)
  const cookie = async (value: string, age: number, secure: boolean) => `${await name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? '; Secure' : ''}`

  let fails: number[] = []
  return {
    async ok(req: Request) {
      const m = new RegExp(`(?:^|;\\s*)${await name}=(\\d+)\\.([\\w-]+)`).exec(req.headers.get('cookie') ?? '')
      return !!m && Number(m[1]) > Date.now() / 1000 && (await same(m[2]!, await sign(m[1]!)))
    },
    async login(given: unknown, secure: boolean): Promise<string | null | 'slow'> {
      const now = Date.now()
      fails = fails.filter((t) => now - t < 60_000)
      if (fails.length >= 10) return 'slow'
      // Counted before it is checked: guesses that come together would all find the count still low.
      fails.push(now)
      if (typeof given !== 'string' || !(await same(given, password))) return null
      fails.splice(fails.indexOf(now), 1)
      const until = String(Math.floor(now / 1000) + WEEK)
      return cookie(`${until}.${await sign(until)}`, WEEK, secure)
    },
    logout: (secure: boolean) => cookie('', 0, secure),
  }
}

/**
 * Whether a call comes from the studio's own page. Another site open in the
 * same browser can send a request here with the cookies attached; it can't
 * claim to be this origin.
 */
export function sameSite(req: Request, host: string): boolean {
  const site = req.headers.get('sec-fetch-site')
  if (site) return site === 'same-origin'
  const origin = req.headers.get('origin')
  // Not a browser: curl and tests send neither.
  if (!origin) return true
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/**
 * A name or address for this machine or its own network. With no sign-in at
 * all this is what stops a web page whose name was pointed at 127.0.0.1 (DNS
 * rebinding) from being taken for the studio, and a server with a public
 * address from showing it to everyone.
 */
export function isLocalHost(host: string): boolean {
  const name = host.replace(/:\d+$/, '').toLowerCase()
  if (name === 'localhost' || name.endsWith('.localhost') || /^\[(::1|f[cd][0-9a-f:]*|fe80:[^\]]*)\]$/.test(name)) return true
  const ip = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(name)
  if (!ip) return false
  const [a, b] = [Number(ip[1]), Number(ip[2])]
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b < 32) || (a === 169 && b === 254) || name === '0.0.0.0'
}
