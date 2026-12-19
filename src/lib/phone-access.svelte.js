/**
 * Phone access (Stroke Pair) while Stroke runs: the relay host, its state for
 * the panel, and the switch in settings. StudioShell hands over the parts
 * only it has (saved connections, the switch flow) through `setPhoneHostDeps`.
 */
import { pairPairing, pairRegister, pairUnregister } from '$lib/api.js'
import { loadSettings, updateSettings } from '$lib/stores/settings.js'
import { STUDIO_ORIGIN } from '$lib/studio-share.js'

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
let starting = false

// A local stroke-web for testing the relay; unset in every release build.
const origin = () => import.meta.env.VITE_STUDIO_ORIGIN || STUDIO_ORIGIN

/** StudioShell, once mounted. Starts the host if it was on last time. @param {ShellDeps} d */
export function setPhoneHostDeps(d) {
  deps = d
  if (loadSettings().phoneAccess) void startPhoneAccess()
}

/** @param {{ reset?: boolean }} [o] */
export async function startPhoneAccess({ reset = false } = {}) {
  if (!deps || starting) return
  starting = true
  phoneAccess.error = ''
  try {
    host?.stop()
    host = null
    const info = await pairPairing(reset)
    const { startPhoneHost } = await import('$lib/phone-host.js')
    const started = await startPhoneHost({
      ...deps,
      hostName: info.name,
      pairing: info,
      origin: origin(),
      onStatus: (s) => (phoneAccess.status = s),
    })
    host = started
    phoneAccess.on = true
    phoneAccess.link = started.link
    phoneAccess.hostName = info.name
    phoneAccess.hostId = info.hostId
    if (!loadSettings().phoneAccess) updateSettings({ phoneAccess: true })
    void registerOnAccount()
  } catch (e) {
    phoneAccess.error = e instanceof Error ? e.message : String(e)
  } finally {
    starting = false
  }
}

/** Save the host on the account. Quietly a no-op when signed out or sync is locked. */
export async function registerOnAccount() {
  try {
    phoneAccess.onAccount = await pairRegister()
  } catch {
    phoneAccess.onAccount = false
  }
}

export function stopPhoneAccess() {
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
