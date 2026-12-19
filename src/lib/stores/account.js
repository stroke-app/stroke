import { invoke } from '@tauri-apps/api/core'
import { writable, derived, get } from 'svelte/store'

/**
 * Stroke account (sign in with GitHub/Google through stroke.click). The token
 * lives in the OS keychain on the Rust side (src-tauri/src/account.rs); this
 * store only holds what the UI shows. The app needs no account: signing in
 * only enables the stroke.click services that keep data for you (sync,
 * scheduled backups, shared links).
 *
 * @typedef {{ id: string, email: string, name?: string|null, image?: string|null }} AccountUser
 * @typedef {{ plan: string, source: string,
 *   license: { plan: string, expires_at: number, key_hint?: string|null } | null,
 *   trial: { started_at: number, ends_at: number } | null,
 *   issued_at: number, valid_until: number }} Entitlement
 * @typedef {{ device_id: string, name: string, os: string, last_seen_at: number, current: boolean }} AccountDevice
 * @typedef {{ signed_in: boolean, user: AccountUser|null, entitlement: Entitlement|null,
 *   entitlement_fresh: boolean, devices: AccountDevice[], fetched_at: number, offline: boolean,
 *   error: string|null, manage_url: string }} AccountStatus
 * @typedef {{ phase: 'idle'|'waiting'|'error', provider: string|null, error: string|null, url: string|null }} SignInState
 */

export const MANAGE_URL_FALLBACK = 'https://stroke.click/app'
/** Refresh on window focus at most this often. */
const FOCUS_REFRESH_MS = 5 * 60 * 1000

/** @type {import('svelte/store').Writable<AccountStatus|null>} */
export const account = writable(null)

/** @type {import('svelte/store').Writable<SignInState>} */
export const signInState = writable({ phase: 'idle', provider: null, error: null, url: null })

export const isSignedIn = derived(account, ($a) => !!$a?.signed_in)

/** @param {AccountUser|null|undefined} user */
export function initials(user) {
  const src = (user?.name || user?.email || '').trim()
  if (!src) return '?'
  const parts = src.split(/[\s@._-]+/).filter(Boolean)
  const a = parts[0]?.[0] ?? '?'
  const b = user?.name && parts.length > 1 ? parts[parts.length - 1][0] : ''
  return (a + b).toUpperCase()
}

/**
 * Load the account. `network` asks the server first (when signed in); a
 * failure keeps the last known state.
 * @param {{ network?: boolean }} [opts]
 */
export async function refreshAccount({ network = true } = {}) {
  try {
    const status = /** @type {AccountStatus} */ (await invoke('account_status', { refresh: network }))
    account.set(status)
    if (network) scheduleOfflineRetry(status)
    return status
  } catch (e) {
    console.error('[account] status failed:', e)
    return null
  }
}

/** @param {unknown} e */
function signInError(e) {
  const msg = String(e)
  if (msg === 'timeout') return 'Sign-in timed out. Try again.'
  return msg
}

/**
 * Open the browser sign-in and wait for it. Resolves `true` when signed in.
 * @param {'github'|'google'|null} [provider] a hint for the sign-in page
 */
let signInSeq = 0

export async function signIn(provider = null) {
  const seq = ++signInSeq
  signInState.set({ phase: 'waiting', provider, error: null, url: null })
  try {
    const status = /** @type {AccountStatus} */ (await invoke('account_sign_in', { provider }))
    account.set(status)
    signInState.set({ phase: 'idle', provider: null, error: null, url: null })
    return true
  } catch (e) {
    // A newer sign-in replaced this one: leave its state alone.
    if (seq !== signInSeq) return false
    if (String(e) === 'cancelled') {
      signInState.set({ phase: 'idle', provider: null, error: null, url: null })
      return false
    }
    signInState.set({ phase: 'error', provider, error: signInError(e), url: null })
    return false
  }
}

/**
 * The code in `stroke-code:<code>` or a bare code, or null. Mirrors
 * `parse_pasted_code` in account.rs (which is what decides).
 * @param {string} text
 */
export function parseSignInCode(text) {
  let t = String(text ?? '').trim().replace(/^["'`]+|["'`]+$/g, '').trim()
  if (/^stroke-code:/i.test(t)) t = t.slice('stroke-code:'.length).trim()
  return /^[A-Za-z0-9_-]{16,256}$/.test(t) ? t : null
}

/**
 * Finish the sign-in in flight with a code copied from the website (when the
 * redirect back to the app can't reach it). The waiting `signIn()` resolves
 * as signed in too.
 * @param {string} text
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function pasteSignInCode(text) {
  if (!parseSignInCode(text)) return { ok: false, error: "That doesn't look like a Stroke sign-in code." }
  try {
    const status = /** @type {AccountStatus} */ (await invoke('account_paste_code', { text }))
    account.set(status)
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String(e) }
  }
}

export async function cancelSignIn() {
  signInState.set({ phase: 'idle', provider: null, error: null, url: null })
  try { await invoke('account_cancel_sign_in') } catch { /* nothing to cancel */ }
}

export async function signOut() {
  try {
    const status = /** @type {AccountStatus} */ (await invoke('account_sign_out'))
    account.set(status)
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String(e) }
  }
}

export async function openManageAccount() {
  const url = get(account)?.manage_url || MANAGE_URL_FALLBACK
  try {
    const { openUrl } = await import('@tauri-apps/plugin-opener')
    await openUrl(url)
  } catch {
    window.open(url, '_blank', 'noopener,noreferrer')
  }
}

/**
 * Sign in from places with no room for a waiting panel (the account menu):
 * progress and the outcome go to toasts.
 */
export async function signInWithToast() {
  const { toast } = await import('$lib/components/ui/sonner/toast.svelte.js')
  const id = toast.info('Finish signing in in your browser', {
    description: 'Stroke opened stroke.click. Come back here when it says you are signed in.',
    duration: Infinity,
    action: { label: 'Cancel', onClick: () => void cancelSignIn() },
  })
  const ok = await signIn(null)
  toast.dismiss(id)
  if (ok) {
    const email = get(account)?.user?.email
    toast.success('Signed in', { description: email ? `Signed in as ${email}.` : undefined })
  } else {
    const s = get(signInState)
    if (s.phase === 'error') toast.error('Sign-in failed', { description: s.error ?? undefined })
  }
}

let started = false
let lastRefresh = 0

/** While stroke.click can't be reached, re-check on this schedule (then every 15 min). */
const OFFLINE_RETRY_MS = [30_000, 60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000]
let retryTimer = /** @type {ReturnType<typeof setTimeout>|null} */ (null)
let retryStep = 0

/**
 * The app keeps running on the cached plan while the server is unreachable;
 * this notices when it is back (an outage ends without an `online` event) and
 * picks up the server's verdict, including a revoked session.
 * @param {AccountStatus} status
 */
function scheduleOfflineRetry(status) {
  if (retryTimer) clearTimeout(retryTimer)
  retryTimer = null
  if (!status?.signed_in || !status.offline) {
    retryStep = 0
    return
  }
  const ms = OFFLINE_RETRY_MS[Math.min(retryStep++, OFFLINE_RETRY_MS.length - 1)]
  retryTimer = setTimeout(() => {
    retryTimer = null
    if (get(signInState).phase === 'waiting') return scheduleOfflineRetry(status)
    lastRefresh = Date.now()
    void refreshAccount({ network: true })
  }, ms)
}

/**
 * Load the cached account at launch, then refresh it from the server, and again
 * on window focus (at most every FOCUS_REFRESH_MS). Call once.
 */
export async function startAccountSync() {
  if (started) return
  started = true
  await refreshAccount({ network: false })
  lastRefresh = Date.now()
  void refreshAccount({ network: true })

  try {
    // Back online: re-check straight away. Launching offline runs on the
    // signed cache; this is the moment the server can confirm (or revoke) it,
    // and reset the clock guard to real time.
    window.addEventListener('online', () => {
      if (get(signInState).phase === 'waiting') return
      lastRefresh = Date.now()
      void refreshAccount({ network: true })
    })
    // And while the app stays open for days, every few hours.
    setInterval(() => {
      if (!navigator.onLine || get(signInState).phase === 'waiting') return
      lastRefresh = Date.now()
      if (get(account)?.signed_in) void refreshAccount({ network: true })
    }, 6 * 60 * 60 * 1000)
    window.addEventListener('focus', () => {
      if (Date.now() - lastRefresh < FOCUS_REFRESH_MS) return
      if (get(signInState).phase === 'waiting') return
      lastRefresh = Date.now()
      if (get(account)?.signed_in) void refreshAccount({ network: true })
    })
    const { listen } = await import('@tauri-apps/api/event')
    await listen('account-sign-in-url', (e) => {
      const url = /** @type {{ url?: string }} */ (e.payload)?.url ?? null
      signInState.update((s) => (s.phase === 'waiting' ? { ...s, url } : s))
    })
  } catch {
    /* outside Tauri */
  }
}
