/**
 * Cloudflare OAuth token management for Stroke.
 *
 * Auth is backed by the Rust cloudflare module which:
 *  1. Runs a local HTTP callback server
 *  2. Opens the Cloudflare OAuth consent page in the system browser
 *  3. Exchanges the returned code+PKCE for access + refresh tokens
 *  4. Stores them in the app keychain (ai-keys.json)
 *
 * The access token expires in ~10 minutes. `cfGetValidToken()` transparently
 * refreshes it using the stored refresh token.
 */

import { invoke } from '@tauri-apps/api/core'

async function inv(cmd, args = {}) {
  try {
    return await invoke(cmd, args)
  } catch (e) {
    throw new Error(String(e))
  }
}

/**
 * Start the OAuth 2.0 + PKCE flow.
 * Opens the system browser → waits for callback → exchanges code → stores tokens.
 * @returns {Promise<{connected: boolean, email?: string}>}
 */
export async function cfStartOAuth() {
  return inv('cloudflare_start_oauth')
}

/**
 * Check current OAuth status without triggering a flow.
 * @returns {Promise<{connected: boolean, email?: string}>}
 */
export async function cfOAuthStatus() {
  return inv('cloudflare_oauth_status')
}

/**
 * Get a valid access token, silently refreshing if the stored one is expired.
 * @returns {Promise<string>}
 */
export async function cfGetValidToken() {
  return inv('cloudflare_get_valid_token')
}

/**
 * Revoke stored tokens and disconnect from Cloudflare.
 * @returns {Promise<void>}
 */
export async function cfLogout() {
  return inv('cloudflare_logout')
}

const rejected = /Cloudflare authentication failed \(401\)/i

/** Only an explicit rejection or missing session should discard cached lists. */
export function cfSessionEnded(error) {
  return rejected.test(String(error)) ||
    /not signed in|not connected to Cloudflare|session expired|invalid_grant/i.test(String(error))
}

/** Retry an OAuth picker read once. Never replay writes or manual API tokens.
 * @template T
 * @param {string} token
 * @param {(token: string) => Promise<T>} read
 * @returns {Promise<T>}
 */
export async function cfRead(token, read) {
  try {
    return await read(token)
  } catch (error) {
    if (!rejected.test(String(error))) throw error
    const fresh = await inv('cloudflare_get_valid_token', { rejectedToken: token })
    return read(fresh)
  }
}
