<script>
  // One-flow provider sign-in: authorize (OAuth) or paste a token, list every
  // database on the account, and hand a ready-to-connect spec to the parent.
  // Generalized from CloudflareLogin.svelte across all provider adapters.
  import { onMount, onDestroy } from 'svelte'
  import Check from '@lucide/svelte/icons/check'
  import Loader2 from '@lucide/svelte/icons/loader-2'
  import LogOut from '@lucide/svelte/icons/log-out'
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle'
  import RefreshCw from '@lucide/svelte/icons/refresh-cw'
  import ArrowRight from '@lucide/svelte/icons/arrow-right'
  import Plus from '@lucide/svelte/icons/plus'
  import ExternalLink from '@lucide/svelte/icons/external-link'
  import DbIcon from './DbIcon.svelte'
  import ProviderCreateDatabase from './ProviderCreateDatabase.svelte'
  import { createSpec, CREATE_ELSEWHERE } from '$lib/provider-create.js'
  import ProviderAuthPanel from './ProviderAuthPanel.svelte'
  import { SUBMIT_PILL } from './connect-pills.js'
  import { Button } from '$lib/components/ui/button/index.js'
  import ConfirmDialog from './ConfirmDialog.svelte'
  import { Input } from '$lib/components/ui/input/index.js'
  import PasswordInput from './PasswordInput.svelte'
  import ChevronDown from '@lucide/svelte/icons/chevron-down'
  import SearchableMenu from './SearchableMenu.svelte'
  import KeyRound from '@lucide/svelte/icons/key-round'
  import Eye from '@lucide/svelte/icons/eye'
  import EyeOff from '@lucide/svelte/icons/eye-off'
  import { cn } from '$lib/utils.js'
  import { engineTint } from '$lib/engine-tint.js'
  import { toast } from '$lib/components/ui/sonner/toast.svelte.js'
  import {
    providerMeta,
    providerStartOAuth,
    providerCancelOAuth,
    providerStoreToken,
    providerOAuthStatus,
    providerLogout,
    providerListDatabases,
    providerBuildConnection,
    providerCreateOptions,
    providerCreateDatabase,
    providerDatabaseStatus,
    providerToSaved,
    AUTH_FAILURE,
  } from '$lib/providers.js'
  import { executeSqlOnConnection } from '$lib/api.js'
  import { readProviderList, writeProviderList, clearProviderLists } from '$lib/provider-list-cache.js'

  let {
    /** Provider id: 'neon' | 'supabase' | 'planetscale' | 'prisma' | 'tidb' | 'turso' */
    provider,
    /**
     * Called with a ready-to-connect spec once the user picks a database.
     * @type {(conn: import('$lib/providers.js').ProviderConnection) => void}
     */
    onselect = () => {},
    ondisconnect = () => {},
    /**
     * Look up the saved connection for a database, by the provider's own
     * reference (`db_ref`), so picking it again connects with no API call and
     * mints nothing new. PlanetScale creates a fresh admin-role branch password
     * on every build_connection call, and Prisma a fresh connection record -
     * going through the picker a dozen times left a dozen live credentials
     * behind in the user's account. `name` is only for entries saved before the
     * reference was recorded.
     * @type {(ref: string, name: string) => any}
     */
    resolveSavedConnection = (/** @type {string} */ _ref, /** @type {string} */ _name) => undefined,
    /**
     * Look up a previously-saved password for a database (host + user), so a
     * needs-password provider (Supabase) doesn't prompt again once it's known.
     * @type {(host: string, user: string) => string | undefined}
     */
    resolvePassword = () => undefined,
  } = $props()

  const meta = $derived(providerMeta(provider))

  /** @type {'idle'|'authorizing'|'fetching'|'selecting'|'building'|'password'|'error'} */
  let phase = $state('idle')
  let errorMsg = $state('')
  let tokenInput = $state('')
  const tokenFields = $derived(meta?.token?.fields ?? [])
  /**
   * Every declared field starts as '' rather than missing: a missing key binds
   * `undefined`, which Svelte rejects for a prop with a fallback (PasswordInput's
   * `value = ''`) and the whole panel crashed on open.
   */
  const emptyTokenValues = () =>
    Object.fromEntries((meta?.token?.fields ?? []).map((/** @type {{ key: string, default?: string }} */ f) => [f.key, f.default ?? '']))
  /** Values of a token provider's own fields (Upstash: email + API key). @type {Record<string, string>} */
  let tokenValues = $state(emptyTokenValues())
  /** Every field filled, or the single legacy field when a provider declares none. */
  const tokenReady = $derived(
    tokenFields.length
      ? tokenFields.every((/** @type {{ key: string }} */ f) => (tokenValues[f.key] ?? '').trim())
      : !!tokenInput.trim(),
  )
  /** Resolved spec awaiting a password (providers that don't expose it, e.g. Supabase). */
  let resolved = $state(/** @type {import('$lib/providers.js').ProviderConnection | null} */ (null))
  let pw = $state('')
  let showPw = $state(false)

  /** @type {import('$lib/providers.js').ProviderDatabase[]} */
  let databases = $state([])
  let selectedRef = $state('')
  /** The list is being fetched again from the refresh button (the picker stays usable). */
  let refreshing = $state(false)
  // Picking is always yours, even with one database on the account: opening it
  // unasked connected to something you may only have wanted to look at.

  // `SearchableMenu` owns the query, the filtering and the keyboard: the input
  // autofocuses on open, Arrow keys move the highlight, Enter selects, Esc closes.
  // This file used to hand-roll all of that around an always-open list, which is
  // why the same picker behaved differently here and in the D1 flow.
  //
  // `value` is the db_ref because that is what selection needs, and cmdk scores a
  // row against its value and keywords rather than its rendered content — so the
  // label goes in `keywords` too, or typing a database's name would filter it out.
  const dbItems = $derived(
    databases.map((d) => ({
      value: d.db_ref,
      label: d.name,
      keywords: d.region ? [d.name, d.region] : [d.name],
      region: d.region,
      kind: d.kind,
    })),
  )
  const selectedDbName = $derived(databases.find((d) => d.db_ref === selectedRef)?.name ?? '')

  /**
   * The provider's credential fields as words for a sentence: "team access
   * token", "account email and API key". Acronyms keep their case.
   */
  function credentialNames() {
    const labels = (meta?.token?.fields ?? []).map((/** @type {{ label: string }} */ f) => (/^[A-Z][a-z]/.test(f.label) ? f.label[0].toLowerCase() + f.label.slice(1) : f.label))
    return labels.length ? labels.join(' and ') : 'credentials'
  }

  /** Turn a raw backend error into a calm title + one-line explanation. */
  function friendlyError(msg) {
    const m = String(msg ?? '')
    const name = meta?.name ?? 'the provider'
    if (/not signed in/i.test(m) && meta?.mode === 'token')
      return { title: `${name} didn't accept those credentials`, detail: `Check the ${credentialNames()}, then enter ${meta?.token?.fields?.length === 1 ? 'it' : 'them'} again.` }
    if (/not signed in/i.test(m))
      return { title: 'Session expired', detail: `Your ${name} sign-in is no longer valid. Sign in again to continue.` }
    if (/timed out/i.test(m))
      return { title: 'Authorization timed out', detail: 'The browser sign-in took too long. Start again when you are ready.' }
    if (/cancel/i.test(m))
      return { title: 'Sign-in cancelled', detail: 'The browser closed before authorizing. Try again to connect.' }
    if (/denied/i.test(m))
      return { title: 'Authorization denied', detail: `${name} declined the request. Try again and approve access.` }
    if (/port .*in use|bind any callback/i.test(m))
      return { title: 'Callback port in use', detail: m }
    if (/non-JSON|proxy|token exchange/i.test(m))
      return { title: 'Sign-in service unavailable', detail: 'Could not reach the sign-in service. Check your network and try again.' }
    return { title: 'Something went wrong', detail: m || 'Please try again.' }
  }
  const shownError = $derived(friendlyError(errorMsg))
  // The backend already cleared an expired or revoked sign-in; retrying the
  // list can only fail again, so the way forward is signing in.
  const sessionExpired = $derived(/not signed in/i.test(errorMsg))

  const cacheKey = $derived(`provider:${provider}`)

  onMount(async () => {
    // Open on the list from last time and refresh it underneath. The backend
    // answers "not signed in" on its own when the session is gone, so the status
    // round-trip is only needed when there is nothing to show yet.
    /** @type {typeof databases | undefined} */
    const cached = readProviderList(cacheKey)
    if (cached?.length) {
      databases = cached
      phase = 'selecting'
      void loadDatabases({ quiet: true })
      return
    }
    try {
      const status = await providerOAuthStatus(provider)
      if (status.connected) {
        phase = 'fetching'
        await loadDatabases()
      }
    } catch { /* stay idle */ }
  })

  // Unmounting mid-authorize (dialog closed, provider switched via {#key}) must
  // free the backend callback port, or the next sign-in attempt hits
  // "Callback port in use" until the 5-minute timeout expires.
  onDestroy(() => {
    if (phase === 'authorizing') void providerCancelOAuth().catch(() => {})
  })

  /**
   * Device-code sign-in (TiDB Cloud): the code the browser page asks you to
   * confirm, pushed by the backend the moment the provider issues it.
   * @type {{ userCode: string, verificationUri: string, verificationUriComplete: string } | null}
   */
  let deviceCode = $state(null)
  let codeCopied = $state(false)
  /** The browser sign-in page, pushed by the backend before it tries to open it. */
  let authUrl = $state('')
  let linkCopied = $state(false)

  async function reopenAuthPage() {
    if (!authUrl) return
    try {
      const { openUrl } = await import('@tauri-apps/plugin-opener')
      await openUrl(authUrl)
    } catch { /* the link can still be copied */ }
  }

  async function copyAuthLink() {
    if (!authUrl) return
    try {
      await navigator.clipboard.writeText(authUrl)
      linkCopied = true
      setTimeout(() => (linkCopied = false), 1500)
    } catch { /* clipboard blocked */ }
  }

  async function copyDeviceCode() {
    if (!deviceCode) return
    try {
      await navigator.clipboard.writeText(deviceCode.userCode)
      codeCopied = true
      setTimeout(() => (codeCopied = false), 1500)
    } catch { /* clipboard blocked: the code is still on screen */ }
  }

  async function reopenDevicePage() {
    if (!deviceCode) return
    try {
      const { openUrl } = await import('@tauri-apps/plugin-opener')
      await openUrl(deviceCode.verificationUriComplete)
    } catch { /* the code and URL are on screen */ }
  }

  async function startAuth() {
    phase = 'authorizing'
    errorMsg = ''
    deviceCode = null
    authUrl = ''
    /** @type {Array<() => void>} */
    const unlisten = []
    try {
      const { listen } = await import('@tauri-apps/api/event')
      unlisten.push(await listen('provider-device-code', (ev) => {
        deviceCode = /** @type {any} */ (ev.payload)
      }))
      unlisten.push(await listen('provider-auth-url', (ev) => {
        authUrl = /** @type {{ url: string }} */ (ev.payload)?.url ?? ''
      }))
    } catch { /* not in Tauri: the flow still works, just without the code */ }
    try {
      await providerStartOAuth(provider)
      phase = 'fetching'
      await loadDatabases()
    } catch (e) {
      // User-cancelled aborts quietly back to the start; anything else is an error.
      if (String(e).includes('cancelled')) {
        phase = 'idle'
        errorMsg = ''
      } else {
        phase = 'error'
        errorMsg = String(e)
      }
    } finally {
      for (const off of unlisten) off()
      deviceCode = null
      authUrl = ''
    }
  }

  /** Abort the in-flight browser auth and return to the start. */
  async function cancelAuth() {
    try { await providerCancelOAuth() } catch { /* ignore */ }
    phase = 'idle'
    errorMsg = ''
  }

  async function saveToken() {
    if (!tokenReady) return
    const credential = tokenFields.length
      ? (meta?.token?.join?.(tokenValues) ?? '')
      : tokenInput.trim()
    phase = 'fetching'
    errorMsg = ''
    try {
      await providerStoreToken(provider, credential)
      await loadDatabases()
      // The secret now lives in the keychain; don't keep a copy in the form.
      tokenValues = emptyTokenValues()
    } catch (e) {
      phase = 'error'
      errorMsg = String(e)
    }
  }

  /**
   * Nothing loads forever.
   *
   * Same guard as CloudflareLogin, for the same reason: the shared provider HTTP
   * client had no timeout, so a stalled Neon/Supabase/PlanetScale/Prisma call
   * left this `await` pending and the panel on its spinner with no error and no
   * way back. The client is bounded now; this backstops the rest of the path.
   * @template T
   * @param {Promise<T>} work
   * @param {number} ms
   * @param {string} what
   * @returns {Promise<T>}
   */
  function withTimeout(work, ms, what) {
    /** @type {ReturnType<typeof setTimeout>} */
    let timer
    return Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out ${what}. Check your connection and try again.`)),
          ms,
        )
      }),
    ]).finally(() => clearTimeout(timer))
  }

  /**
   * `quiet` refreshes a cached list already on screen: no spinner, and a network
   * blip keeps the cached list rather than replacing it with an error card. An
   * ended session still surfaces, since nothing on that list would connect.
   * @param {{ quiet?: boolean }} [opts]
   */
  async function loadDatabases({ quiet = false } = {}) {
    if (!quiet) phase = 'fetching'
    errorMsg = ''
    try {
      databases = await withTimeout(
        providerListDatabases(provider),
        20_000,
        `listing your ${meta?.name ?? provider} databases`,
      )
      writeProviderList(cacheKey, $state.snapshot(databases))
      phase = 'selecting'
    } catch (e) {
      const msg = String(e)
      const ended = /not signed in/i.test(msg)
      if (ended) clearProviderLists(cacheKey)
      if (quiet && !ended) return
      phase = 'error'
      errorMsg = msg
    }
  }

  /**
   * Title for a database that couldn't be resolved into a connection. The
   * backend's message already says what to do (restore it, wait for it), so it
   * rides along as the description.
   * @param {string} msg @param {string} dbName
   */
  function pickFailureTitle(msg, dbName) {
    const db = dbName || 'This database'
    if (/is paused/i.test(msg)) return `${db} is paused`
    if (/no public access/i.test(msg)) return `${db} has no public access`
    if (/still being set up/i.test(msg)) return `${db} isn't ready yet`
    if (/starting up|restoring|restarting|resizing|upgrading|coming.up/i.test(msg)) return `${db} is still starting`
    if (/failed to start/i.test(msg)) return `${db} failed to start`
    if (/timed out|request failed|network|unavailable|dns|connect/i.test(msg))
      return `Couldn't reach ${meta?.name ?? 'the provider'}`
    return `Couldn't connect to ${db}`
  }


  // Providers whose build_connection only reads (no password minted, no user or
  // token created), so it is safe to start on hover and throw away unused. Neon
  // needs three API calls in a row to build one, so a row the pointer rests on
  // is usually ready before the click lands.
  const PREFETCH = new Set(['neon', 'supabase', 'railway', 'upstash'])
  /** Built connections by db_ref, kept briefly so a stale password never lingers.
   *  @type {Map<string, { at: number, work: Promise<import('$lib/providers.js').ProviderConnection> }>} */
  const prefetched = new Map()
  const PREFETCH_TTL_MS = 60_000
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let hoverTimer

  /** @param {string} ref */
  function prefetchBuild(ref) {
    if (!PREFETCH.has(provider) || phase !== 'selecting') return
    const hit = prefetched.get(ref)
    if (hit && Date.now() - hit.at < PREFETCH_TTL_MS) return
    const dbName = databases.find((d) => d.db_ref === ref)?.name ?? ''
    if (resolveSavedConnection(ref, dbName)) return // connects with no API call anyway
    const work = providerBuildConnection(provider, ref)
    work.catch(() => prefetched.delete(ref)) // pick() retries a failed one
    prefetched.set(ref, { at: Date.now(), work })
  }

  /** Rest ~120ms before prefetching, so sweeping the pointer down the list costs nothing. @param {string} ref */
  function hoverRow(ref) {
    clearTimeout(hoverTimer)
    hoverTimer = setTimeout(() => prefetchBuild(ref), 120)
  }

  /** @param {string} ref */
  function buildFor(ref) {
    const hit = prefetched.get(ref)
    prefetched.delete(ref)
    if (hit && Date.now() - hit.at < PREFETCH_TTL_MS) {
      return hit.work.catch(() => providerBuildConnection(provider, ref))
    }
    return providerBuildConnection(provider, ref)
  }

  // ── Create a database ─────────────────────────────────────────────────────
  // Providers whose API lets this sign-in create one get a form in the panel;
  // the rest (CREATE_ELSEWHERE) keep a link to their dashboard, with the reason.
  const spec = $derived(createSpec(provider))
  const elsewhere = $derived(CREATE_ELSEWHERE[provider] ?? null)
  /** The create form is open in place of the picker. */
  let creatingDb = $state(false)

  /**
   * The new database is ready: refresh the list so it shows, then connect to
   * it. A Supabase project connects with the password the form generated.
   * @param {import('$lib/provider-create.js').CreatedDatabase} db
   * @param {{ password: string | null }} extra
   */
  async function onDatabaseCreated(db, { password }) {
    creatingDb = false
    await loadDatabases({ quiet: true })
    if (!databases.some((d) => d.db_ref === db.db_ref)) {
      databases = [...databases, { db_ref: db.db_ref, name: db.name, region: null, kind: null, host: null }]
    }
    if (phase !== 'selecting') return
    toast.success(`Created ${db.name}`)
    await pick(db.db_ref, { password, fresh: true })
  }

  /**
   * The form closed. When the user stopped waiting on a database that is
   * still provisioning, it keeps going on the provider: say so and list it.
   * @param {import('$lib/provider-create.js').CreatedDatabase | null} pendingDb
   */
  function onCreateClosed(pendingDb) {
    creatingDb = false
    if (!pendingDb) return
    toast(`${pendingDb.name} is still being set up`, {
      description: `${meta?.name ?? 'The provider'} keeps going without Stroke. Pick it from the list once it's ready.`,
    })
    void loadDatabases({ quiet: true })
  }

  async function openDashboard() {
    if (!elsewhere) return
    try {
      const { openUrl } = await import('@tauri-apps/plugin-opener')
      await openUrl(elsewhere.url)
    } catch { /* the reason text names the dashboard */ }
  }

  /**
   * @param {string} ref
   * @param {{ password?: string | null, fresh?: boolean }} [opts] a password already known for
   *   this database (one Stroke just generated), so it is not asked for; `fresh`
   *   for one just created, which may take a few seconds more to take connections.
   */
  async function pick(ref, { password = null, fresh = false } = {}) {
    selectedRef = ref
    phase = 'building'
    try {
      // Already saved this database? Connect with that entry as it is: no API
      // call at all. For the providers that mint credentials (PlanetScale,
      // Prisma, TiDB, Turso, Nile) that also avoids leaving another password
      // behind; for Neon and Supabase it skips two or three API round trips.
      // The caller mints fresh credentials if the saved ones were revoked.
      const dbName = databases.find((d) => d.db_ref === ref)?.name ?? ''
      const known = resolveSavedConnection(ref, dbName)
      if (known) {
        phase = 'selecting'
        onselect({ reuse: known, providerRef: ref })
        return
      }
      const conn = { ...(await buildFor(ref)), providerRef: ref }
      if (conn.needs_password) {
        // Reuse a previously-saved password for this exact database (host + user)
        // so we don't ask again. Otherwise ask inline, then connect.
        const known = password || resolvePassword(conn.host, conn.username)
        if (known) {
          if (fresh) await untilAccepting({ ...conn, password: known })
          phase = 'selecting'
          onselect({ ...conn, password: known })
          return
        }
        resolved = conn
        pw = ''
        phase = 'password'
      } else {
        if (fresh) await untilAccepting(conn)
        phase = 'selecting'
        onselect(conn)
      }
    } catch (e) {
      const msg = String(e).replace(/^Error:\s*/, '')
      // An ended sign-in needs the "Sign in again" card; there is nothing to
      // pick until that's fixed.
      if (/not signed in/i.test(msg)) {
        phase = 'error'
        errorMsg = msg
        return
      }
      // One database being down (paused, starting, unreachable) says nothing
      // about the others: keep the picker and report it in a toast, so the next
      // pick is one click away instead of behind "Try again".
      phase = 'selecting'
      selectedRef = ''
      const dbName = databases.find((d) => d.db_ref === ref)?.name ?? ''
      // An adapter can end its message with the console page that fixes the
      // problem (Railway: the service's Networking settings). Offer it as a
      // button rather than a raw URL in the text.
      const link = /(https:\/\/\S+)\s*$/.exec(msg)?.[1]
      const title = pickFailureTitle(msg, dbName)
      // The title already names the problem; don't repeat it as the first line.
      const description = (link ? msg.slice(0, msg.length - link.length).trim() : msg)
        .replace(/^.*?has no public access\.\s*/i, '')
      toast.error(title, {
        description,
        duration: 12000,
        ...(link
          ? {
              action: {
                label: `Open in ${meta?.name ?? 'the console'}`,
                onClick: async () => {
                  try {
                    const { openUrl } = await import('@tauri-apps/plugin-opener')
                    await openUrl(link)
                  } catch { /* the settings page is named in the message */ }
                },
              },
            }
          : {}),
      })
    }
  }

  /**
   * A database the provider just made can report ready a few seconds before it
   * takes connections: Prisma Postgres answers "Failed to connect to upstream
   * database" at first. Try it quietly (about 40s) so the first connect is the
   * one that works. Gives up silently: the real connect then reports why.
   * @param {Record<string, any>} conn
   */
  async function untilAccepting(conn) {
    const saved = providerToSaved({ ...conn }, { provider, saved: [], newId: () => 'probe' })
    const probe = saved.type === 'redis' ? 'PING' : 'SELECT 1'
    warming = true
    try {
      for (let i = 0; i < 16; i++) {
        try {
          await executeSqlOnConnection(/** @type {any} */ (saved), probe)
          return
        } catch (e) {
          // Wrong credentials won't fix themselves; stop and let the connect say so.
          if (AUTH_FAILURE.test(String(e))) return
        }
        await new Promise((r) => setTimeout(r, Math.min(1000 + i * 500, 4000)))
      }
    } finally {
      warming = false
    }
  }
  /** A new database is being waited on: the trigger says "Starting…". */
  let warming = $state(false)

  /** Merge the entered password into the resolved spec and connect. */
  function confirmPassword() {
    if (!resolved || !pw.trim()) return
    onselect({ ...resolved, password: pw })
  }

  /** Sign-out asks first: it can't be undone from here without the browser. */
  let confirmSignOut = $state(false)

  async function handleLogout() {
    await providerLogout(provider)
    clearProviderLists(cacheKey)
    prefetched.clear()
    creatingDb = false
    phase = 'idle'
    databases = []
    selectedRef = ''
    tokenInput = ''
    resolved = null
    pw = ''
    errorMsg = ''
    ondisconnect()
  }
</script>

<div class="flex flex-col gap-3">
  {#if phase === 'idle'}
    {#if meta?.mode === 'token'}
      <!-- Providers with no OAuth for third-party apps: the provider's own
           fields (declared in providers.js), labelled, in one form so Enter
           submits from any of them. -->
      <ProviderAuthPanel
        title="Connect to {meta?.name}"
        subtitle={meta?.token?.help ?? `Paste your ${meta?.name} credentials.`}
        hint="Stored in this machine's keychain"
      >
        {#snippet mark()}<DbIcon id={provider} class={cn('size-5 shrink-0', engineTint(provider))} />{/snippet}
        {#snippet action()}
          {#if meta?.token?.helpUrl}
            <Button
              variant="ghost"
              size="sm"
              class="text-muted-foreground"
              onclick={async () => {
                try {
                  const { openUrl } = await import('@tauri-apps/plugin-opener')
                  await openUrl(meta.token.helpUrl)
                } catch { /* the help text says where to go */ }
              }}
            >
              Get a key
              <ArrowRight class="size-3.5 shrink-0" aria-hidden="true" />
            </Button>
          {/if}
        {/snippet}
      </ProviderAuthPanel>
      <form
        class="flex flex-col gap-3 ps-11"
        onsubmit={(e) => { e.preventDefault(); void saveToken() }}
      >
        {#if tokenFields.length}
          <div class="grid gap-3 sm:grid-cols-2">
            {#each tokenFields as f (f.key)}
              <div class="flex min-w-0 flex-col gap-1.5">
                <label for="tok-{provider}-{f.key}" class="text-ui-2xs font-medium text-muted-foreground">{f.label}</label>
                {#if f.type === 'password'}
                  <PasswordInput
                    id="tok-{provider}-{f.key}"
                    bind:value={tokenValues[f.key]}
                    placeholder={f.placeholder}
                    autocomplete={f.autocomplete}
                    class={cn('h-9', f.mono && 'font-mono text-ui-2xs')}
                  />
                {:else}
                  <Input
                    id="tok-{provider}-{f.key}"
                    type={f.type}
                    bind:value={tokenValues[f.key]}
                    placeholder={f.placeholder}
                    autocomplete={f.autocomplete}
                    spellcheck="false"
                    class={cn('h-9', f.mono && 'font-mono text-ui-2xs')}
                  />
                {/if}
              </div>
            {/each}
          </div>
        {:else}
          <Input
            bind:value={tokenInput}
            placeholder="postgres://…"
            aria-label="{meta?.name} connection string"
            spellcheck="false"
            class="h-9 font-mono text-ui-2xs"
          />
        {/if}
        <div>
          <button type="submit" class={SUBMIT_PILL} disabled={!tokenReady}>
            <KeyRound class="size-3.5 shrink-0" aria-hidden="true" /> Continue
          </button>
        </div>
      </form>
    {:else}
      <ProviderAuthPanel
        title="Sign in with {meta?.name}"
        subtitle="Opens your browser to authorize. Your {meta?.name} password never passes through Stroke."
        hint={meta?.signIn ?? ''}
      >
        {#snippet mark()}<DbIcon id={provider} class={cn('size-5 shrink-0', engineTint(provider))} />{/snippet}
        {#snippet action()}
          <button type="button" class={cn(SUBMIT_PILL, "group")} onclick={startAuth}>
            Sign in
            <ArrowRight class="size-3.5 shrink-0 transition-transform duration-150 ease-out group-hover:translate-x-0.5" />
          </button>
        {/snippet}
      </ProviderAuthPanel>
    {/if}

  {:else if phase === 'authorizing'}
    <ProviderAuthPanel
      tone="busy"
      progress
      title="Waiting for {meta?.name}"
      subtitle={deviceCode
        ? `Confirm this code on the ${meta?.name} page in your browser. This page carries on by itself.`
        : `Approve Stroke in the ${meta?.name} tab in your browser. This page carries on by itself.`}
      timeout={300}
    >
      {#snippet mark()}<DbIcon id={provider} class={cn('size-5 shrink-0', engineTint(provider))} />{/snippet}
      {#snippet action()}
        <Button variant="ghost" size="sm" onclick={cancelAuth}>Cancel</Button>
      {/snippet}
      {#snippet footer()}
        {#if deviceCode}
          <output
            aria-label="Confirmation code"
            class="me-2 rounded-md border border-border/60 bg-background px-2.5 py-1 font-mono text-ui-sm font-semibold tracking-[0.2em] tabular-nums text-foreground select-all"
          >{deviceCode.userCode}</output>
          <Button variant="ghost" size="xs" onclick={copyDeviceCode}>
            {#if codeCopied}<Check class="size-3 shrink-0 text-success" aria-hidden="true" /> Copied{:else}Copy code{/if}
          </Button>
          <Button variant="ghost" size="xs" onclick={reopenDevicePage}>Open the page again</Button>
          <span class="sr-only" role="status">{codeCopied ? 'Code copied' : ''}</span>
        {:else if authUrl}
          <span class="me-1">Browser didn't open?</span>
          <Button variant="ghost" size="xs" onclick={reopenAuthPage}>Open again</Button>
          <Button variant="ghost" size="xs" onclick={copyAuthLink}>
            {#if linkCopied}<Check class="size-3 shrink-0 text-success" aria-hidden="true" /> Copied{:else}Copy link{/if}
          </Button>
          <span class="sr-only" role="status">{linkCopied ? 'Link copied' : ''}</span>
        {:else}
          <Loader2 class="size-3 shrink-0 animate-spin" aria-hidden="true" />
          <span class="ms-1">Opening your browser</span>
        {/if}
      {/snippet}
    </ProviderAuthPanel>

  {:else if phase === 'fetching'}
    <ProviderAuthPanel
      tone="busy"
      progress
      title="Signed in"
      subtitle="Loading your databases…"
      hint={meta?.name ?? ''}
    >
      {#snippet mark()}<Check class="size-5 shrink-0 text-success" />{/snippet}
    </ProviderAuthPanel>

  {:else if phase === 'error'}
    <!-- Retry the step that failed. Dropping back to 'idle' made the user sign
         in through the browser again even when the sign-in was fine and only
         the database list fell over. -->
    <ProviderAuthPanel tone="error" title={shownError.title} subtitle={shownError.detail} hint="Nothing was saved">
      {#snippet mark()}<AlertTriangle class="size-5 shrink-0 text-destructive" />{/snippet}
      {#snippet action()}
        <div class="flex shrink-0 items-center gap-2">
          {#if sessionExpired && meta?.mode === 'token'}
            <Button onclick={() => (phase = 'idle')}>Enter again</Button>
          {:else if sessionExpired}
            <button type="button" class={cn(SUBMIT_PILL, "pe-4")} onclick={startAuth}>Sign in again</button>
          {:else}
            <Button variant="outline" class="group" onclick={() => loadDatabases()}>
              <RefreshCw class="size-3.5 shrink-0" />
              Try again
            </Button>
          {/if}
          <!-- Sign out, not "Start over": going back to idle kept the stored
               session, so a sign-in with the wrong scopes or the wrong org
               could only be replaced, never removed. -->
          <Button variant="ghost" class="text-muted-foreground" onclick={() => (confirmSignOut = true)}>
            <LogOut class="size-3.5 shrink-0" aria-hidden="true" />
            Sign out
          </Button>
        </div>
      {/snippet}
    </ProviderAuthPanel>

  {:else if phase === 'selecting' || phase === 'building' || phase === 'password'}
    <!-- Connected account card matching CloudflareLogin's clean surface hierarchy. -->
    <div class="flex items-center gap-3 rounded-lg border border-border/60 bg-card/45 px-4 py-3">
      <div class="grid size-9 shrink-0 place-items-center rounded-lg border border-border/50 bg-muted/35">
        <DbIcon id={provider} class={cn('size-4.5 shrink-0', engineTint(provider))} />
      </div>
      <div class="min-w-0 flex-1">
        <p class="flex items-center gap-2 text-ui-sm font-medium text-foreground">
          {meta?.name}
          <span class="inline-flex items-center gap-1.5 rounded-full bg-success/10 px-2 py-0.5 text-ui-3xs font-medium text-success"><span class="size-1.5 rounded-full bg-success" aria-hidden="true"></span>Connected</span>
        </p>
        <p class="mt-0.5 truncate text-ui-xs text-muted-foreground">{creatingDb ? 'Create a database' : 'Pick a database to connect'}</p>
      </div>
      <Button variant="ghost" size="sm" class="shrink-0 text-muted-foreground hover:text-foreground" onclick={() => (confirmSignOut = true)}>
        <LogOut class="size-3.5 shrink-0" aria-hidden="true" />
        Sign out
      </Button>
    </div>

    {#if phase === 'password'}
      <!-- Inline password step, providers that don't expose the DB password -->
      <div class="flex flex-col gap-2.5">
        <p class="text-ui-xs text-foreground">
          Database password for <span class="font-medium">{resolved?.name}</span>
        </p>
        <p class="text-ui-2xs leading-relaxed text-muted-foreground">
          {meta?.name} doesn't expose the database password through its API, enter it once.
          Find or reset it in your {meta?.name} dashboard under Database settings.
        </p>
        <div class="relative">
          <!-- svelte-ignore a11y_autofocus -->
          <input
            type={showPw ? 'text' : 'password'}
            bind:value={pw}
            autocomplete="current-password"
            autofocus
            placeholder="Database password"
            class="field-surface h-9 w-full rounded-lg bg-background/60 pl-3 pr-9 text-ui-xs outline-none transition-[border-color] focus:border-ring"
            onkeydown={(e) => { if (e.key === 'Enter') confirmPassword() }}
          />
          <button
            type="button"
            tabindex={-1}
            aria-label={showPw ? 'Hide password' : 'Show password'}
            class="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground transition-colors hover:text-foreground"
            onclick={() => (showPw = !showPw)}
          >
            {#if showPw}<EyeOff class="size-3.5 shrink-0" />{:else}<Eye class="size-3.5 shrink-0" />{/if}
          </button>
        </div>
        <div class="flex gap-2">
          <button
            type="button"
            class="flex-1 rounded-md border border-border px-3 py-2 text-center text-ui-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            onclick={() => { phase = 'selecting'; selectedRef = ''; resolved = null }}
          >
            Back
          </button>
          <Button
            class="flex-[2]" size="lg"
            disabled={!pw.trim() || phase === 'building'}
            onclick={confirmPassword}
>
            {#if phase === 'building'}<Loader2 class="size-3.5 shrink-0 animate-spin" />Connecting…{:else}Connect{/if}
          </Button>
        </div>
      </div>

    {:else if creatingDb && spec}
      <ProviderCreateDatabase
        providerName={meta?.name ?? provider}
        iconId={provider}
        {spec}
        taken={databases.map((d) => d.name)}
        loadOptions={(scope) => providerCreateOptions(provider, scope)}
        create={(req) => providerCreateDatabase(provider, req)}
        checkStatus={(ref) => providerDatabaseStatus(provider, ref)}
        oncreated={(db, extra) => void onDatabaseCreated(db, extra)}
        onclose={onCreateClosed}
      />

    <!-- Database picker: the same searchable dropdown the D1 flow uses. -->
    {:else if databases.length > 0}
      <div class="flex min-w-0 flex-col gap-2 rounded-lg border border-border/60 bg-card/30 p-4">
        <div class="flex h-7 items-center gap-1.5">
          <span id="pc-db-label" class="flex items-center gap-1.5 text-ui-xs font-medium text-foreground/85">
            Database
            <span class="rounded-md bg-muted/60 px-1.5 py-px font-mono text-ui-3xs tabular-nums text-muted-foreground">{databases.length}</span>
          </span>
          <div class="ml-auto flex items-center gap-1">
            {#if spec}
              <Button
                variant="ghost"
                size="xs"
                class="h-6 px-2 text-muted-foreground hover:text-foreground"
                disabled={phase === 'building'}
                onclick={() => (creatingDb = true)}
              >
                <Plus class="size-3 shrink-0" aria-hidden="true" />
                New
              </Button>
            {/if}
            <button
              type="button"
              class="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
              title="Refresh databases"
              aria-label="Refresh databases"
              disabled={refreshing}
              onclick={async () => { refreshing = true; try { await loadDatabases({ quiet: true }) } finally { refreshing = false } }}
            ><RefreshCw class={cn('size-3.5 shrink-0', refreshing && 'animate-spin')} /></button>
          </div>
        </div>
        <SearchableMenu
          items={dbItems}
          placeholder="Search {databases.length} databases…"
          empty="No matching database"
          contentClass="w-[var(--bits-popover-anchor-width)] min-w-[17.5rem]"
          align="start"
          onselect={(it) => { clearTimeout(hoverTimer); pick(it.value) }}
          onhover={(it) => hoverRow(it.value)}
        >
          {#snippet trigger(props)}
            <button
              {...props}
              type="button"
              aria-labelledby="pc-db-label"
              disabled={phase === 'building'}
              class="field-surface flex h-9 w-full items-center gap-2 rounded-lg bg-background/60 pl-3 pr-2.5 text-left text-ui-xs transition-[border-color,box-shadow] hover:border-border focus:outline-none disabled:opacity-60 data-[state=open]:border-ring"
            >
              <DbIcon id={provider} class={cn('size-4 shrink-0', selectedDbName ? 'text-foreground' : 'text-muted-foreground')} />
              <span class={cn('min-w-0 flex-1 truncate', selectedDbName ? 'font-medium text-foreground' : 'text-muted-foreground')}>
                {warming ? `Starting ${selectedDbName || 'the database'}…` : selectedDbName || 'Select a database'}
              </span>
              <!-- The spinner belongs on the trigger now. It used to sit on the
                   selected row, which the dropdown closes over on select, so
                   connecting would have looked like nothing happening. -->
              {#if phase === 'building'}
                <Loader2 class="size-3.5 shrink-0 animate-spin text-primary" />
              {:else}
                <ChevronDown class="size-3.5 shrink-0 text-muted-foreground" />
              {/if}
            </button>
          {/snippet}
          {#snippet item(it)}
            <!-- Names in the UI face: they are project names ("Fantastic Jade
                 Beluga"), not identifiers, and mono made a list of them read as
                 code. Region and kind trail in muted text, the check last. -->
            <DbIcon id={provider} class={cn('size-4 shrink-0', it.value === selectedRef ? 'text-foreground' : 'text-muted-foreground')} />
            <span class="min-w-0 flex-1 truncate leading-snug">{it.label}</span>
            {#if it.region}<span class="shrink-0 font-mono text-ui-3xs text-muted-foreground">{it.region}</span>{/if}
            {#if it.value === selectedRef}<Check class="size-3.5 shrink-0 text-primary" />{/if}
          {/snippet}
        </SearchableMenu>
      </div>
    {:else}
      <!-- The same shape as the sidebar's empty tabs: a mark, a title, one
     line on what to do, one button. Generous padding, because this block is
     the whole content of the panel when it shows. -->
      <div class="flex flex-col items-center gap-4 px-6 py-10 text-center">
        <DbIcon id={provider} class="size-7 text-muted-foreground" />
        <div class="flex max-w-[36ch] flex-col gap-1">
          <p class="text-ui-sm font-medium text-foreground">No databases yet</p>
          <p class="text-pretty text-ui-xs leading-relaxed text-muted-foreground">
            {#if spec}
              Nothing on this {meta?.name ?? ''} account yet. Create one here and Stroke connects to it when it's ready.
            {:else if elsewhere}
              {elsewhere.reason}
            {:else}
              Nothing on this {meta?.name ?? ''} account yet. Create one in the {meta?.name ?? 'provider'} dashboard, then refresh.
            {/if}
          </p>
        </div>
        <div class="flex flex-wrap items-center justify-center gap-2">
          {#if spec}
            <Button onclick={() => (creatingDb = true)}>
              <Plus class="size-3.5 shrink-0" aria-hidden="true" />
              Create database
            </Button>
          {:else if elsewhere}
            <Button variant="outline" onclick={openDashboard}>
              Open {meta?.name} dashboard
              <ExternalLink class="size-3.5 shrink-0" aria-hidden="true" />
            </Button>
          {/if}
          <Button variant={spec || elsewhere ? 'ghost' : 'outline'} class="group" onclick={() => loadDatabases()}>
            <RefreshCw class="size-3.5 shrink-0" aria-hidden="true" />
            Refresh
          </Button>
        </div>
      </div>
    {/if}

  {/if}
</div>

<ConfirmDialog
  bind:open={confirmSignOut}
  icon="log-out"
  title="Sign out of {meta?.name ?? 'this provider'}?"
  description="Stroke forgets its {meta?.name ?? 'provider'} sign-in on this machine."
  note="Connections you already saved keep working. To browse your {meta?.name ?? ''} databases again, sign in again."
  confirmLabel="Sign out"
  confirmIcon="log-out"
  confirmOnEnter
  onconfirm={() => void handleLogout()}
/>
