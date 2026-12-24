/** Who gets in: the app's own check, or a password with a signed cookie. */

const COOKIE = 'stroke_studio'
const WEEK = 7 * 24 * 3600

const enc = new TextEncoder()
const b64 = (b: ArrayBufferLike) => btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')

/** Somebody who signs in with a name and a password. */
export interface Person {
  name: string
  /** At least 8 characters. Changing it signs this person out. */
  password: string
  /** Allow edits, and SQL that writes. What `write` says for the studio when left out. */
  write?: boolean
}

export interface Gate {
  /** Whose cookie came with the request. */
  who(req: Request): Promise<Person | null>
  /** The same from an `Authorization` header, for scripts and agents: `Basic`, or `Bearer` with the password, or `name:password` where people have names. */
  header(req: Request): Promise<Person | null | 'slow'>
  /** The cookie to set, or null when the name or password is wrong. Ten wrong ones a minute for each name. */
  login(given: any, secure: boolean): Promise<string | null | 'slow'>
  logout(secure: boolean): Promise<string>
}

const MINUTE = 60_000
/** Names that can be tried in a minute, right or wrong, so that trying them all fills no memory. */
const NAMES = 500

/** One password for everyone is one person without a name. */
export function passwordGate(people: Person[]): Gate {
  // The key comes from the password, so every instance of the app accepts the
  // same cookie, and changing the password signs its owner out.
  const hmac = async (secret: string, text: string) => b64(await crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', enc.encode(`stroke-studio:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), enc.encode(text)))
  const sign = (p: Person, text: string) => hmac(p.name ? `${p.name}\0${p.password}` : p.password, text)
  /** Compares two strings in the same time wherever they differ. */
  const salt = crypto.randomUUID()
  const same = async (a: string, b: string) => (await hmac(salt, a)) === (await hmac(salt, b))
  const alone = !people[0]!.name
  const find = (name: unknown) => (alone ? people[0] : people.find((p) => p.name === name))

  // Its own name for each password or group of people, so two studios on one
  // host don't sign each other out, and a studio and its reference share one.
  const name = (alone ? sign(people[0]!, 'name') : hmac('', people.map((p) => p.name).sort().join('\n'))).then((s) => `${COOKIE}_${s.slice(0, 6)}`)
  const cookie = async (value: string, age: number, secure: boolean) => `${await name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? '; Secure' : ''}`

  const tries = new Map<string, number[]>()
  const checking = new Map<string, ReturnType<typeof check>>()
  async function check(who: unknown, password: unknown): Promise<Person | null | 'slow'> {
    const now = Date.now()
    for (const [k, v] of tries) if (now - v.at(-1)! >= MINUTE) tries.delete(k)
    // Counted under the name that was given, known or not, so that being slowed down says nothing about who exists.
    const id = alone ? '' : String(who).slice(0, 100)
    const mine = (tries.get(id) ?? []).filter((t) => now - t < MINUTE)
    if (mine.length >= 10 || (!mine.length && tries.size >= NAMES)) return 'slow'
    // Counted before it is checked: guesses that come together would all find the count still low.
    mine.push(now)
    tries.set(id, mine)
    const p = find(who)
    const right = await same(typeof password === 'string' ? password : '', p?.password ?? salt)
    if (!p || !right) return null
    const left = (tries.get(id) ?? []).toSpliced(tries.get(id)?.indexOf(now) ?? 0, 1)
    left.length ? tries.set(id, left) : tries.delete(id)
    return p
  }

  return {
    async who(req) {
      const m = new RegExp(`(?:^|;\\s*)${await name}=((\\d+)\\.([\\w-]*))\\.([\\w-]+)`).exec(req.headers.get('cookie') ?? '')
      if (!m || Number(m[2]) <= Date.now() / 1000) return null
      const p = alone ? people[0]! : people.find((x) => b64(enc.encode(x.name).buffer) === m[3])
      return p && (await same(m[4]!, await sign(p, m[1]!))) ? p : null
    },
    async header(req) {
      const text = req.headers.get('authorization') ?? ''
      const m = /^(Basic|Bearer) +(.+)$/i.exec(text)
      if (!m) return null
      let given = m[2]!
      const basic = /^basic$/i.test(m[1]!)
      if (basic) {
        try {
          given = new TextDecoder().decode(Uint8Array.from(atob(given), (c) => c.charCodeAt(0)))
        } catch {
          return null
        }
      }
      // With one password there is no name in front, and a colon is a part of it.
      const at = basic || !alone ? given.indexOf(':') : -1
      // An agent sends several calls at once, and each try counts until it is checked: the same one is checked once.
      let p = checking.get(text)
      if (!p) {
        checking.set(text, (p = check(given.slice(0, Math.max(at, 0)), given.slice(at + 1))))
        void p.finally(() => checking.delete(text))
      }
      return p
    },
    async login(given, secure) {
      const p = await check(given?.name, given?.password)
      if (!p || p === 'slow') return p
      const text = `${Math.floor(Date.now() / 1000) + WEEK}.${b64(enc.encode(p.name).buffer)}`
      return cookie(`${text}.${await sign(p, text)}`, WEEK, secure)
    },
    logout: (secure) => cookie('', 0, secure),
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
