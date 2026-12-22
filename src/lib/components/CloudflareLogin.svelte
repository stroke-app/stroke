<script>
  import { onMount } from 'svelte'
  import Check from '@lucide/svelte/icons/check'
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle'
  import ArrowRight from '@lucide/svelte/icons/arrow-right'
  import DbIcon from './DbIcon.svelte'
  import ProviderDatabases from './ProviderDatabases.svelte'
  import ProviderCreateDatabase from './ProviderCreateDatabase.svelte'
  import { createSpec } from '$lib/provider-create.js'
  import ProviderAuthPanel from './ProviderAuthPanel.svelte'
  import { PILL, SUBMIT_PILL } from './connect-pills.js'
  import { Button } from '$lib/components/ui/button/index.js'
  import ConfirmDialog from './ConfirmDialog.svelte'
  import { cfStartOAuth, cfOAuthStatus, cfLogout, cfGetValidToken, cfRead, cfSessionEnded } from '$lib/cloudflare.js'
  import { providerCancelOAuth } from '$lib/providers.js'
  import { readProviderList, writeProviderList, clearProviderLists } from '$lib/provider-list-cache.js'
  import { cloudflareListAccounts, cloudflareListD1Databases, cloudflareCreateD1Database } from '$lib/api.js'
  import { cn } from '$lib/utils.js'
  import { engineTint } from '$lib/engine-tint.js'

  let {
    /**
     * Called when user has selected an account + database.
     * @type {(info: {accountId: string, databaseId: string, databaseName: string, token: string}) => void | Promise<void>}
     */
    onselect = () => {},
    /** Called when user logs out. */
    ondisconnect = () => {},
    /** The step on screen, for the line under the card. */
    onphase = (/** @type {string} */ _phase) => {},
    // Seeds from a saved connection picked in the dialog's sidebar, so its
    // account and database show as already selected instead of the picker
    // restarting on the first account. Selection only - see `seedFromSaved`.
    initialAccountId = '',
    initialDatabaseId = '',
  } = $props()

  /** @type {'checking' | 'idle' | 'authorizing' | 'fetching' | 'selecting' | 'error'} */
  let phase = $state('checking')
  /** The create form is open in place of the list. */
  let creatingDb = $state(false)
  /** @type {ReturnType<typeof ProviderCreateDatabase> | null} */
  let createEl = $state(null)

  /** Back from a step inside this page. False when there is none, and Back leaves it. */
  export function stepBack() {
    if (phase === 'authorizing') { cancelAuth(); return true }
    if (creatingDb && phase === 'selecting') return createEl?.stepBack() ?? false
    return false
  }
  $effect(() => onphase(creatingDb && phase === 'selecting' ? 'creating' : phase))
  let email = $state('')
  let errorMsg = $state('')

  /** @type {Array<{id: string, name: string}>} */
  let accounts = $state([])
  let selectedAccountId = $state('')
  const selectedAccountName = $derived(accounts.find((a) => a.id === selectedAccountId)?.name ?? '')

  /** @type {Array<{uuid: string, name: string, created_at?: string, num_tables?: number}>} */
  let databases = $state([])
  let selectedDbUuid = $state('')
  // Picking is always yours, even with one D1 database on the account.
  let loadingDbs = $state(false)
  /** The refresh button is fetching the list again; the picker stays usable. */
  let refreshing = $state(false)

  const dbItems = $derived(databases.map((d) => ({
    value: d.uuid,
    label: d.name,
    meta: d.num_tables ? `${d.num_tables} table${d.num_tables === 1 ? '' : 's'}` : '',
  })))
  /** The picked database is being connected. */
  let connecting = $state(false)

  // Show a saved connection's database as the current selection. Deliberately
  // does not call `onselect` - that is what connects, and picking a row in the
  // connections sidebar is not a request to dial it. Latched on the id so it
  // seeds once per saved connection and never fights a manual pick.
  let seededDbId = ''
  $effect(() => {
    const want = initialDatabaseId
    if (!want || seededDbId === want) return
    if (databases.some((d) => d.uuid === want)) {
      seededDbId = want
      selectedDbUuid = want
    }
  })

  /**
   * Nothing loads forever.
   *
   * The panel sat on "Loading your Cloudflare accounts…" indefinitely: the
   * shared Cloudflare HTTP client had no timeout (reqwest has no default), so a
   * stalled request left the Tauri command awaiting and this `await` never
   * returned - no error, no dropdown, no way back. The client is bounded now;
   * this is the backstop for everything else on that path, the keychain read
   * included.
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

  // Cloudflare can omit the email even when OAuth succeeded.
  let canRetry = $state(false)

  /** Turn a raw backend error into a calm title + one-line explanation. */
  function friendlyError(msg) {
    const m = String(msg ?? '')
    if (cfSessionEnded(m))
      return { title: 'Reconnect Cloudflare', detail: 'Sign in again to access your D1 databases.' }
    if (/no Cloudflare accounts/i.test(m))
      return { title: 'No accounts available', detail: 'Check that this Cloudflare login has access to an account.' }
    if (/denied access|lacks D1/i.test(m))
      return { title: 'Permission required', detail: m.replace(/^Error: /, '') }
    if (/timed out/i.test(m) && canRetry)
      return { title: 'Cloudflare took too long to respond', detail: 'Check your connection and try again.' }
    if (/timed out/i.test(m))
      return { title: 'Authorization timed out', detail: 'The browser sign-in took too long. Start again when you are ready.' }
    if (/cancel|denied/i.test(m))
      return { title: 'Authorization not completed', detail: 'The browser closed before authorizing. Try again to connect.' }
    if (/port .*in use|bind any callback/i.test(m))
      return { title: 'Callback port in use', detail: m }
    return { title: 'Something went wrong', detail: m || 'Please try again.' }
  }
  const shownError = $derived(friendlyError(errorMsg))

  const CACHE = 'cloudflare:'
  /** @param {string} accountId */
  const dbsKey = (accountId) => `${CACHE}dbs:${accountId}`

  /** The account to land on: the saved connection's, else the last one used, else the first. */
  function pickAccount(/** @type {Array<{id: string}>} */ list) {
    /** @type {string | undefined} */
    const last = readProviderList(`${CACHE}lastAccount`)
    for (const want of [selectedAccountId, initialAccountId, last]) {
      if (want && list.some((a) => a.id === want)) return want
    }
    return list[0]?.id ?? ''
  }

  onMount(async () => {
    // Open on the accounts and databases from last time, then refresh both
    // underneath. The token read fails with "not signed in" by itself when the
    // session is gone, so the status round-trip only runs with nothing to show.
    /** @type {{ email?: string, accounts?: typeof accounts } | undefined} */
    const cached = readProviderList(`${CACHE}accounts`)
    if (cached?.accounts?.length) {
      email = cached.email ?? ''
      accounts = cached.accounts
      selectedAccountId = pickAccount(accounts)
      databases = readProviderList(dbsKey(selectedAccountId)) ?? []
      phase = 'selecting'
      void loadAccounts({ quiet: true })
      return
    }
    try {
      const status = await cfOAuthStatus()
      if (status.connected) {
        email = status.email ?? ''
        phase = 'fetching'
        await loadAccounts()
        return
      }
    } catch { /* not signed in */ }
    if (phase === 'checking') phase = 'idle'
  })

  /** The sign-in page, pushed by the backend so the panel can offer it again. */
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

  /** Set by Cancel, so the wait's own error on the way out is not shown as a failure. */
  let cancelled = false

  async function startAuth() {
    cancelled = false
    canRetry = false
    phase = 'authorizing'
    errorMsg = ''
    authUrl = ''
    /** @type {(() => void) | undefined} */
    let unlisten
    try {
      const { listen } = await import('@tauri-apps/api/event')
      unlisten = await listen('provider-auth-url', (ev) => {
        authUrl = /** @type {{ url: string }} */ (ev.payload)?.url ?? ''
      })
    } catch { /* not in Tauri */ }
    try {
      const result = await cfStartOAuth()
      email = result.email ?? ''
      phase = 'fetching'
      await loadAccounts()
    } catch (e) {
      // Cancel lands here too: back to the start, not an error.
      if (cancelled || /cancel/i.test(String(e))) { phase = 'idle'; errorMsg = '' }
      else { phase = 'error'; errorMsg = String(e) }
    } finally {
      unlisten?.()
      authUrl = ''
    }
  }

  /** Stop waiting on the browser: frees the callback port and goes back to Sign in. */
  async function cancelAuth() {
    cancelled = true
    try { await providerCancelOAuth() } catch { /* the wait ends on its own */ }
    phase = 'idle'
    errorMsg = ''
  }

  /**
   * A failure while refreshing a cached view keeps that view: a network blip
   * shouldn't swap a usable list for an error card. An ended session still
   * surfaces, because nothing on the cached list would connect.
   * @param {unknown} e @param {boolean} quiet
   */
  function fail(e, quiet) {
    const msg = String(e)
    const ended = cfSessionEnded(msg)
    canRetry = !ended
    if (ended) {
      clearProviderLists(CACHE)
      // The cached email is not a sign-in: show "Sign in", not a retry of a
      // token read that can't succeed.
      email = ''
    }
    if (quiet && !ended) return
    phase = 'error'
    errorMsg = msg
  }

  /** @param {{ quiet?: boolean }} [opts] */
  async function loadAccounts({ quiet = false } = {}) {
    if (!quiet) phase = 'fetching'
    errorMsg = ''
    try {
      let token = await withTimeout(cfGetValidToken(), 20_000, 'reading your Cloudflare session')
      // Start the D1 list for the account we expect to land on alongside the
      // account list, instead of waiting for one to finish before the other.
      /** @type {string} */
      const guess = accounts.length
        ? pickAccount(accounts)
        : initialAccountId || readProviderList(`${CACHE}lastAccount`) || ''
      const early = guess ? cfRead(token, t => cloudflareListD1Databases(t, guess)) : null
      early?.catch(() => {}) // settled below or abandoned; never an unhandled rejection
      accounts = await withTimeout(
        cfRead(token, current => {
          token = current
          return cloudflareListAccounts(current)
        }),
        20_000,
        'listing your Cloudflare accounts',
      )
      writeProviderList(`${CACHE}accounts`, { email, accounts: $state.snapshot(accounts) })
      phase = 'selecting'
      // Auto-select an account so the D1 database list loads immediately; the
      // user can still switch accounts via the dropdown when there are several.
      const id = pickAccount(accounts)
      if (id) await selectAccount(id, { token, pending: id === guess ? early : null, quiet })
    } catch (e) {
      fail(e, quiet)
    }
  }

  /**
   * @param {string} id
   * @param {{ token?: string, pending?: Promise<typeof databases> | null, quiet?: boolean }} [opts]
   */
  async function selectAccount(id, { token, pending = null, quiet = false } = {}) {
    if (id !== selectedAccountId) {
      creatingDb = false
      selectedAccountId = id
      selectedDbUuid = ''
      // Another account's last-known list, if we have one, while it refreshes.
      databases = readProviderList(dbsKey(id)) ?? []
    }
    writeProviderList(`${CACHE}lastAccount`, id)
    loadingDbs = databases.length === 0
    try {
      const tok = token ?? (await withTimeout(cfGetValidToken(), 20_000, 'reading your Cloudflare session'))
      const list = await withTimeout(
        pending ?? cfRead(tok, t => cloudflareListD1Databases(t, id)),
        20_000,
        'listing D1 databases for this account',
      )
      // The user may have switched accounts while this was in flight.
      if (id !== selectedAccountId) return
      databases = list
      writeProviderList(dbsKey(id), $state.snapshot(list))
    } catch (e) {
      // Show the error card - staying in 'selecting' rendered a misleading
      // "No D1 databases in this account" empty state over a real failure.
      if (id === selectedAccountId) fail(e, quiet)
    } finally {
      if (id === selectedAccountId) loadingDbs = false
    }
  }

  async function selectDatabase(uuid) {
    selectedDbUuid = uuid
    const db = databases.find(d => d.uuid === uuid)
    if (!db) return
    try {
      connecting = true
      const token = await cfGetValidToken()
      await onselect({
        accountId: selectedAccountId,
        databaseId: uuid,
        databaseName: db.name,
        token,
      })
    } catch (e) {
      fail(e, false)
    } finally {
      connecting = false
    }
  }

  // ── Create a D1 database ──────────────────────────────────────────────────
  // The sign-in already holds `d1:write`. A D1 database is ready the moment
  // the API answers, so there is nothing to poll.
  const d1Spec = /** @type {import('$lib/provider-create.js').CreateSpec} */ (createSpec('d1'))
  /** Cloudflare's location hints; "auto" sends none and lets Cloudflare place it. */
  const D1_LOCATIONS = [
    { id: 'auto', name: 'Automatic (closest to you)' },
    { id: 'wnam', name: 'Western North America' },
    { id: 'enam', name: 'Eastern North America' },
    { id: 'weur', name: 'Western Europe' },
    { id: 'eeur', name: 'Eastern Europe' },
    { id: 'apac', name: 'Asia-Pacific' },
    { id: 'oc', name: 'Oceania' },
  ]

  async function d1Options() {
    return { scopes: [], scope_label: '', scope: null, regions: D1_LOCATIONS, region_label: 'Location', default_region: 'auto' }
  }

  /** @param {{ name: string, region: string | null }} req */
  async function createD1(req) {
    const token = await cfGetValidToken()
    const hint = req.region && req.region !== 'auto' ? req.region : null
    const d = await cloudflareCreateD1Database(token, selectedAccountId, req.name, hint)
    return { db_ref: d.uuid, name: d.name, ready: true }
  }

  /** @param {{ db_ref: string, name: string }} db */
  async function onD1Created(db) {
    creatingDb = false
    await selectAccount(selectedAccountId)
    if (!databases.some((d) => d.uuid === db.db_ref)) databases = [...databases, { uuid: db.db_ref, name: db.name }]
    if (phase !== 'selecting') return
    await selectDatabase(db.db_ref)
  }

  /** Sign-out asks first: saved D1 connections depend on this sign-in. */
  let confirmSignOut = $state(false)

  async function handleLogout() {
    await cfLogout()
    clearProviderLists(CACHE)
    phase = 'idle'
    email = ''
    accounts = []
    selectedAccountId = ''
    databases = []
    selectedDbUuid = ''
    errorMsg = ''
    ondisconnect()
  }
</script>

{#if phase === 'idle'}
  <ProviderAuthPanel title="Sign in with Cloudflare" subtitle="Your browser opens to approve access. Your D1 databases are then listed here.">
    {#snippet mark()}<DbIcon id="d1" class={cn('size-6 shrink-0', engineTint('d1'))} />{/snippet}
    {#snippet action()}
      <button type="button" class={SUBMIT_PILL} onclick={startAuth}>Sign in<ArrowRight class="size-3.5 shrink-0" aria-hidden="true" /></button>
    {/snippet}
  </ProviderAuthPanel>

{:else if phase === 'authorizing'}
  <ProviderAuthPanel tone="busy" progress title="Waiting for Cloudflare" subtitle="Approve access in your browser. This page carries on by itself." timeout={600}>
    {#snippet mark()}<DbIcon id="d1" class={cn('size-6 shrink-0', engineTint('d1'))} />{/snippet}
    {#snippet action()}<button type="button" class={cn(PILL, 'px-4')} onclick={cancelAuth}>Cancel</button>{/snippet}
    {#snippet footer()}
      {#if authUrl}
        <span class="me-1">Browser didn't open?</span>
        <Button variant="ghost" size="xs" onclick={reopenAuthPage}>Open again</Button>
        <Button variant="ghost" size="xs" onclick={copyAuthLink}>
          {#if linkCopied}<Check class="size-3 shrink-0 text-success" aria-hidden="true" /> Copied{:else}Copy link{/if}
        </Button>
        <span class="sr-only" role="status">{linkCopied ? 'Link copied' : ''}</span>
      {/if}
    {/snippet}
  </ProviderAuthPanel>

{:else if phase === 'error'}
  <!-- Retry the step that failed. When the sign-in is still good and only the
       account or database list fell over, sending the user back through the
       browser is a five-click answer to a one-click problem. -->
  <ProviderAuthPanel tone="error" title={shownError.title} subtitle={shownError.detail} hint={canRetry ? email : ''}>
    {#snippet mark()}<AlertTriangle class="size-6 shrink-0 text-destructive" />{/snippet}
    {#snippet action()}
      {#if canRetry}
        <button type="button" class={cn(PILL, 'px-4')} onclick={() => (confirmSignOut = true)}>Sign out</button>
        <button type="button" class={cn(SUBMIT_PILL, 'pe-4')} onclick={() => loadAccounts()}>Try again</button>
      {:else}
        <button type="button" class={SUBMIT_PILL} onclick={startAuth}>Sign in<ArrowRight class="size-3.5 shrink-0" aria-hidden="true" /></button>
      {/if}
    {/snippet}
  </ProviderAuthPanel>

{:else if phase !== 'checking'}
  {#snippet createForm()}
    <ProviderCreateDatabase
      bind:this={createEl}
      providerName="Cloudflare"
      accountName={accounts.length > 1 ? accounts.find((a) => a.id === selectedAccountId)?.name : ''}
      iconId="d1"
      spec={d1Spec}
      taken={databases.map((d) => d.name)}
      loadOptions={d1Options}
      create={createD1}
      oncreated={(db) => void onD1Created(db)}
      onclose={() => (creatingDb = false)}
    />
  {/snippet}
  <ProviderDatabases
    provider="d1"
    providerName="Cloudflare"
    who={email}
    rows={dbItems}
    loading={phase === 'fetching' || (loadingDbs && !databases.length)}
    {refreshing}
    selected={selectedDbUuid}
    busy={connecting}
    {accounts}
    accountId={selectedAccountId}
    onaccount={(id) => void selectAccount(id)}
    onpick={(uuid) => void selectDatabase(uuid)}
    onnew={() => (creatingDb = true)}
    onrefresh={async () => { refreshing = true; try { await selectAccount(selectedAccountId) } finally { refreshing = false } }}
    onsignout={() => (confirmSignOut = true)}
    body={creatingDb ? createForm : undefined}
  >
    {#snippet empty()}
      <div class="flex flex-col items-center gap-1 px-6 py-10 text-center">
        <p class="text-ui-sm font-medium text-foreground">No databases yet</p>
        <p class="max-w-[40ch] text-pretty text-ui-sm text-muted-foreground">This account has no D1 databases. Create one here and Stroke connects to it.</p>
      </div>
    {/snippet}
  </ProviderDatabases>
{/if}

<!-- Unlike the other providers, a saved D1 connection reconnects by minting a
     fresh token from this sign-in (see d1Call in api.js), so say so. -->
<ConfirmDialog
  bind:open={confirmSignOut}
  icon="log-out"
  title="Sign out of Cloudflare?"
  description={email ? `Stroke forgets the Cloudflare sign-in for ${email} on this machine.` : 'Stroke forgets its Cloudflare sign-in on this machine.'}
  note="Saved D1 connections use this sign-in, so they stop connecting until you sign in again."
  confirmLabel="Sign out"
  confirmIcon="log-out"
  variant="destructive"
  onconfirm={() => void handleLogout()}
/>
