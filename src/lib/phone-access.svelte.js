/**
 * Phone access (Stroke Pair) while Stroke runs: the relay host, its state for
 * the panel, and the switch in settings. StudioShell hands over the parts
 * only it has (saved connections, the switch flow) through `setPhoneHostDeps`.
 */
import { pairPairing, pairRegister, pairUnregister } from '$lib/api.js'
import { loadSettings, updateSettings } from '$lib/stores/settings.js'
import { STUDIO_ORIGIN } from '$lib/studio-share.js'
import { account } from '$lib/stores/account.js'

/** @typedef {Omit<import('$lib/phone-host.js').PhoneHostDeps, 'hostName'>} ShellDeps */

export const phoneAccess = $state({
  on: false,
  /** @type {'connecting' | 'online' | 'offline'} */
  status: 'offline',
  link: '',
  hostName: '',
  hostId: '',
  /** Saved on the account, so phones signed in to it list this computer. */
  onAccount: false,
  error: '',
})

/** @type {ShellDeps | null} */
let deps = null
/** @type {{ stop: () => void } | null} */
let host = null
// Start and stop apply in the order they were asked: each bumps the
// generation, and a start that finishes after a newer request stands down.
let generation = 0

// A local stroke-web for testing the relay; unset in every release build.
const origin = () => import.meta.env.VITE_STUDIO_ORIGIN || STUDIO_ORIGIN

/** StudioShell, once mounted. Starts the host if it was on last time. @param {ShellDeps} d */
export function setPhoneHostDeps(d) {
  deps = d
  if (loadSettings().phoneAccess) void startPhoneAccess()
}

/** @param {{ reset?: boolean }} [o] */
export async function startPhoneAccess({ reset = false } = {}) {
  if (!deps) return
  const gen = ++generation
  // Optimistic: the switch reads on at once; a failure puts it back.
  phoneAccess.on = true
  phoneAccess.status = 'connecting'
  phoneAccess.error = ''
  if (!loadSettings().phoneAccess) updateSettings({ phoneAccess: true })
  try {
    host?.stop()
    host = null
    const info = await pairPairing(reset)
    const { startPhoneHost } = await import('$lib/phone-host.js')
    if (gen !== generation) return
    const started = await startPhoneHost({
      ...deps,
      hostName: info.name,
      pairing: info,
      origin: origin(),
      onStatus: (s) => { if (gen === generation) phoneAccess.status = s },
    })
    if (gen !== generation) { started.stop(); return }
    host = started
    phoneAccess.link = started.link
    phoneAccess.hostName = info.name
    phoneAccess.hostId = info.hostId
    void registerOnAccount()
  } catch (e) {
    if (gen !== generation) return
    phoneAccess.on = false
    phoneAccess.status = 'offline'
    phoneAccess.error = e instanceof Error ? e.message : String(e)
    updateSettings({ phoneAccess: false })
  }
}

let registering = 0
/**
 * Save the host on the account. Quietly a no-op when signed out or sync is
 * locked. The server side is a PUT by host id, so retrying is safe: a
 * network failure retries with backoff, three times.
 */
export async function registerOnAccount() {
  const run = ++registering
  for (let attempt = 0; attempt < 4; attempt++) {
    if (run !== registering || !phoneAccess.on) return
    try {
      phoneAccess.onAccount = await pairRegister()
      return
    } catch {
      phoneAccess.onAccount = false
      await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt * (0.5 + Math.random())))
    }
  }
}

export function stopPhoneAccess() {
  generation++
  host?.stop()
  host = null
  phoneAccess.on = false
  phoneAccess.status = 'offline'
  if (loadSettings().phoneAccess) updateSettings({ phoneAccess: false })
}

/** New room and key: every paired phone loses access, and the old entry leaves the account. */
export async function resetPhonePairing() {
  const old = phoneAccess.hostId
  if (old) await pairUnregister(old).catch(() => {})
  phoneAccess.onAccount = false
  await startPhoneAccess({ reset: true })
}

// Signing in (or unlocking sync, which refreshes the account) lists this
// computer on the account without a trip to the panel.
let wasSignedIn = false
account.subscribe((a) => {
  const now = !!a?.signed_in
  if (now && !wasSignedIn && phoneAccess.on) void registerOnAccount()
  wasSignedIn = now
})

// Graceful shutdown: close the relay socket on quit or reload, so phones
// see this computer go offline at once rather than after a timeout. The
// setting stays on, so it comes back with the next launch.
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    generation++
    host?.stop()
    host = null
  })
}
