<script>
  /**
   * The databases of a signed-in provider account, as the connect card's list:
   * one line that says whose account it is, then a row per database. A click on
   * a row connects. Cloudflare D1 and the other providers share it.
   *
   * The rows are placeholders of the same height while the list loads, so
   * nothing moves when it lands.
   */
  import { tick } from 'svelte'
  import Check from '@lucide/svelte/icons/check'
  import ChevronsUpDown from '@lucide/svelte/icons/chevrons-up-down'
  import CornerDownLeft from '@lucide/svelte/icons/corner-down-left'
  import Loader2 from '@lucide/svelte/icons/loader-2'
  import LogOut from '@lucide/svelte/icons/log-out'
  import Plus from '@lucide/svelte/icons/plus'
  import RefreshCw from '@lucide/svelte/icons/refresh-cw'
  import Search from '@lucide/svelte/icons/search'
  import DbIcon from './DbIcon.svelte'
  import SearchableMenu from './SearchableMenu.svelte'
  import { PILL } from './connect-pills.js'
  import { cn } from '$lib/utils.js'
  import { engineTint } from '$lib/engine-tint.js'
  import { halfShown } from '$lib/half-shown.js'

  /** @typedef {{ value: string, label: string, meta?: string | null }} Row */

  /**
   * @type {{
   *   provider: string,
   *   providerName: string,
   *   who?: string,
   *   rows?: Row[],
   *   loading?: boolean,
   *   refreshing?: boolean,
   *   selected?: string,
   *   busy?: boolean,
   *   busyLabel?: string,
   *   accounts?: { id: string, name: string }[],
   *   accountId?: string,
   *   onaccount?: (id: string) => void,
   *   onpick: (value: string) => void,
   *   onhover?: (value: string) => void,
   *   onnew?: (() => void) | null,
   *   onrefresh: () => void,
   *   onsignout: () => void,
   *   empty?: import('svelte').Snippet,
   *   body?: import('svelte').Snippet,
   * }}
   */
  let {
    provider,
    providerName,
    /** The email or name of the account, when the provider tells. */
    who = '',
    rows = [],
    loading = false,
    refreshing = false,
    /** The row that is connected or being connected. */
    selected = '',
    /** `selected` is being connected: its row says so and the rest wait. */
    busy = false,
    busyLabel = 'Connecting',
    accounts = [],
    accountId = '',
    onaccount = () => {},
    onpick,
    onhover = () => {},
    onnew = null,
    onrefresh,
    onsignout,
    /** Shown in place of the rows when there are none. */
    empty,
    /** Replaces the list altogether: the new database form, the password step. */
    body,
  } = $props()

  // The page opens on the list from last time and refreshes behind it. What the
  // refresh brings must not move what is on screen, so both of these are settled
  // when the rows first show, and again for another account: whether there is a
  // search field, and the order. New databases go to the end.
  /** A list this long gets a field to search it. */
  const SEARCH_FROM = 8
  /** @type {{ account: string, search: boolean, order: string[] } | null} */
  let settled = null
  const list = $derived.by(() => {
    if (!rows.length) return { search: false, rows }
    if (settled?.account !== accountId) settled = { account: accountId, search: rows.length >= SEARCH_FROM, order: [] }
    const byId = new Map(rows.map((r) => [r.value, r]))
    const kept = settled.order.filter((v) => byId.has(v))
    const known = new Set(kept)
    settled.order = [...kept, ...rows.filter((r) => !known.has(r.value)).map((r) => r.value)]
    return { search: settled.search, rows: settled.order.map((v) => /** @type {Row} */ (byId.get(v))) }
  })
  let query = $state('')
  const searchable = $derived(list.search)
  const shown = $derived.by(() => {
    const words = searchable ? query.trim().toLowerCase().split(/\s+/).filter(Boolean) : []
    if (!words.length) return list.rows
    return list.rows.filter((r) => { const t = `${r.label} ${r.meta ?? ''}`.toLowerCase(); return words.every((w) => t.includes(w)) })
  })

  // One highlight, moved by the pointer and the arrow keys alike, and Enter opens
  // it. It is state and not :focus: the cursor lands a frame after the rows.
  let pointed = $state('')
  const active = $derived((shown.find((r) => r.value === pointed) ?? shown.find((r) => r.value === selected) ?? shown[0])?.value ?? '')

  const accountName = $derived(accounts.find((a) => a.id === accountId)?.name ?? '')
  const ICON = 'inline-flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:opacity-50'

  /** @type {HTMLElement | null} */
  let root = $state(null)
  const rowEls = () => /** @type {HTMLElement[]} */ ([...(root?.querySelectorAll('[data-db-row]') ?? [])])

  /** Up and down walk the rows, and off the top into the search field. @param {KeyboardEvent} e */
  function onKey(e) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return
    const els = rowEls()
    if (!els.length) return
    e.preventDefault()
    const at = shown.findIndex((r) => r.value === active)
    if (e.key === 'Enter') { els[at]?.click(); return }
    if (e.key === 'ArrowUp' && at === 0) { /** @type {HTMLElement | null} */ (root?.querySelector('input'))?.focus(); return }
    const to = Math.min(els.length - 1, Math.max(0, at + (e.key === 'ArrowDown' ? 1 : -1)))
    pointed = shown[to].value
    els[to]?.focus()
  }

  // The keyboard goes to the row last picked, else the search field, else the
  // first row, unless it is already somewhere: Enter connects without the
  // mouse. Again after a step that replaced the list, and after a failed connect.
  let placed = false
  $effect(() => {
    if (body || busy) { placed = false; return }
    if (placed || !rows.length) return
    placed = true
    void tick().then(() => {
      if (!root) return // closed meanwhile, by a connect that worked
      const a = document.activeElement
      if (a && a !== document.body && !a.matches('[data-connection-modal]')) return
      const to = /** @type {HTMLElement | null} */ ((selected ? null : root?.querySelector('input')) ?? rowEls()[shown.findIndex((r) => r.value === active)])
      to?.focus({ preventScroll: true })
    })
  })
</script>

<div bind:this={root} class="flex min-w-0 flex-col" aria-busy={loading || refreshing}>
  {#if body}
    {@render body()}
  {:else}
  <!-- Stays put while the rows scroll under it. -->
  <div class="sticky top-2 z-10 -mx-3 bg-(--face) px-3 before:absolute before:inset-x-0 before:-top-2 before:h-2 before:bg-(--face)">
  <div class="flex h-9 items-center gap-2">
    <!-- The account menu comes after the name: it arrives with the list, and
         nothing already on screen moves for it. -->
    <p class="flex min-w-0 items-center gap-2 text-ui-sm text-muted-foreground">
      <span class={cn('size-1.5 shrink-0 rounded-full', loading ? 'bg-foreground/20' : 'bg-success')} aria-hidden="true"></span>
      {#if !loading}<span class="sr-only">Connected</span>{/if}
      <span class="min-w-0 truncate">{who || (accounts.length === 1 ? accountName : '') || `Signed in to ${providerName}`}</span>
    </p>
    {#if accounts.length > 1}
      <SearchableMenu
        items={accounts.map((a) => ({ value: a.id, label: a.name }))}
        placeholder="Search accounts…"
        empty="No matching account"
        contentClass="w-64"
        align="start"
        onselect={(it) => onaccount(it.value)}
      >
        {#snippet trigger(props)}
          <button
            {...props}
            type="button"
            aria-label={`Account: ${accountName || 'none'}. Switch account`}
            class="flex h-8 min-w-0 shrink items-center gap-2 rounded-full bg-foreground/[0.06] ps-3 pe-2.5 text-ui-sm font-medium text-foreground outline-none hover:bg-foreground/[0.1] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring data-[state=open]:bg-foreground/[0.12]"
          >
            <span class="min-w-0 truncate">{accountName || 'Select an account'}</span>
            <ChevronsUpDown class="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          </button>
        {/snippet}
        {#snippet item(it)}
          <span class="min-w-0 flex-1 truncate">{it.label}</span>
          {#if it.value === accountId}<Check class="size-3.5 shrink-0" />{/if}
        {/snippet}
      </SearchableMenu>
    {/if}
    <span class="flex-1"></span>
    <button type="button" class={ICON} title="Sign out of {providerName}" aria-label="Sign out of {providerName}" onclick={onsignout}>
      <LogOut class="size-4 shrink-0" aria-hidden="true" />
    </button>
    <button type="button" class={ICON} title="Refresh the list" aria-label="Refresh databases" disabled={loading || refreshing || busy} onclick={onrefresh}>
      <RefreshCw class={cn('size-4 shrink-0', refreshing && 'animate-spin')} aria-hidden="true" />
    </button>
    {#if onnew}
      <button type="button" class={PILL} disabled={loading || busy} onclick={() => onnew?.()}>
        <Plus class="size-3.5 shrink-0" aria-hidden="true" />New database
      </button>
    {/if}
  </div>
  {#if searchable && !loading}
    <label class="flex h-10 items-center gap-3">
      <Search class="size-4.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <input
        bind:value={query}
        placeholder="Search {rows.length} databases"
        aria-label="Search databases"
        spellcheck="false" autocomplete="off"
        onkeydown={onKey}
        class="no-focus-ring no-field-frame min-w-0 flex-1 bg-transparent text-ui-sm text-foreground outline-none placeholder:text-muted-foreground"
      />
    </label>
  {/if}
  </div>
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class={cn('-mx-3 flex flex-col', !searchable && 'pt-2')} onkeydown={onKey}>
      {#if loading}
        {#each [40, 28, 34] as w (w)}
          <div class="flex h-10 items-center gap-3 px-3" aria-hidden="true">
            <span class="size-4.5 shrink-0 rounded-md bg-foreground/[0.07]"></span>
            <span class="h-3 rounded-full bg-foreground/[0.07]" style:width="{w}%"></span>
          </div>
        {/each}
        <span class="sr-only" role="status">Loading your {providerName} databases</span>
      {:else if rows.length}
        {#each shown as r (r.value)}
          {@const on = busy && r.value === selected}
          <button
            type="button"
            data-db-row
            disabled={busy}
            aria-current={r.value === selected ? 'true' : undefined}
            class={cn(
              'flex h-10 w-full min-w-0 scroll-mt-22 scroll-mb-5 items-center gap-3 rounded-lg px-3 text-left outline-none',
              (busy ? on : r.value === active) && 'bg-foreground/[0.06] dark:bg-foreground/[0.09]',
              busy && !on && 'opacity-50',
            )}
            onpointermove={(e) => { if ((e.movementX || e.movementY) && active !== r.value && halfShown(e.currentTarget)) { pointed = r.value; onhover(r.value) } }}
            onfocus={() => { pointed = r.value; onhover(r.value) }}
            onclick={() => onpick(r.value)}
          >
            {#if on}<Loader2 class="size-4.5 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
            {:else}<DbIcon id={provider} class={cn('size-4.5 shrink-0', engineTint(provider))} />{/if}
            <span class="min-w-0 truncate text-ui-sm font-medium text-foreground">{r.label}</span>
            {#if r.meta}<span class="min-w-0 shrink truncate text-ui-xs text-muted-foreground">{r.meta}</span>{/if}
            <span class="ms-auto flex shrink-0 items-center gap-1.5 text-ui-xs text-muted-foreground">
              {#if on}{busyLabel}
              {:else if r.value === active}<span class="flex items-center gap-1.5" aria-hidden="true">Connect<CornerDownLeft class="size-3.5 shrink-0" /></span>
              {/if}
            </span>
          </button>
        {:else}
          <p class="px-3 py-6 text-center text-ui-sm text-muted-foreground">Nothing matches "{query.trim()}"</p>
        {/each}
      {:else}
        {@render empty?.()}
      {/if}
    </div>
  {/if}
</div>
