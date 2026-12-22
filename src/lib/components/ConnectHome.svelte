<script>
  /**
   * The connect screen: one field and one list.
   *
   * The field takes a name, an engine or a connection string, and the list
   * under it is everything that matches: saved connections, databases running
   * on this computer, then engines and providers for a new one. Enter opens the
   * highlighted row, a click opens any row. Saved connections connect at once;
   * editing one is the pencil, Mod+E or the right-click menu.
   *
   * ConnectionModal owns the connections and the connecting; this shows them
   * and calls back.
   */
  import { tick } from 'svelte'
  import Icon from './Icon.svelte'
  import DbIcon from './DbIcon.svelte'
  import Kbd from './Kbd.svelte'
  import WorkspaceSwitcher from './WorkspaceSwitcher.svelte'
  import * as ContextMenu from '$lib/components/ui/context-menu/index.js'
  import { engineTint } from '$lib/engine-tint.js'
  import { colorOf } from '$lib/stores/workspaces.js'
  import { engineText, rankMatches, uriTarget } from '$lib/connect-search.js'
  import { comboTitle } from '$lib/shortcuts.js'
  import { cn } from '$lib/utils.js'

  /**
   * @typedef {{ conn: any, mark: string, kind: string, detail: string, when: string }} SavedRow
   * @typedef {import('./ConnectionModal.svelte').LocalTarget} LocalTarget
   * @typedef {{ value: string, label: string, keywords?: string[], beta?: boolean, provider?: boolean }} Engine
   * @typedef {{ type: string, uri: string, label: string, direct: boolean }} Detected
   * @typedef {{ id: string, run: () => void, edit?: () => void }} Option
   */
  let {
    query = $bindable(''),
    /** @type {HTMLInputElement | null} */
    inputEl = $bindable(null),
    /** Every saved connection, for the workspace switcher's counts. @type {any[]} */
    allSaved = [],
    /** The active workspace's connections, most recent first. @type {SavedRow[]} */
    saved = [],
    /** One heading per database kind (Settings, Labs). */
    grouped = false,
    /** @type {LocalTarget[]} */
    local = [],
    scanning = false,
    /** Every engine and provider. @type {Engine[]} */
    engines = [],
    /** The connection string in the field, when it is one. @type {Detected | null} */
    detected = null,
    /** Id of the connection being dialled. */
    busyId = '',
    /** What went wrong with the text in the field. */
    hint = '',
    /** Container a Docker action is running on. */
    dockerBusy = '',
    onconnect = (/** @type {any} */ conn) => {},
    onedit = (/** @type {any} */ conn) => {},
    onremove = (/** @type {any} */ conn) => {},
    oncopyurl = (/** @type {any} */ conn) => {},
    onlocal = (/** @type {LocalTarget} */ t) => {},
    onlocalcopy = (/** @type {LocalTarget} */ t) => {},
    ondocker = (/** @type {LocalTarget} */ t, /** @type {'stop' | 'restart'} */ action) => {},
    onpick = (/** @type {string} */ engine) => {},
    /** Use the string in the field. `review` opens the form instead of connecting. */
    onuri = (/** @type {{ review: boolean }} */ opts) => {},
    onbrowse = () => {},
    onrescan = () => {},
    /** A click into the empty field may paste a connection string. */
    onfieldclick = () => {},
    onfieldinput = () => {},
    /** Choices the field asks for (which engine an http address is). @type {import('svelte').Snippet | undefined} */
    choices = undefined,
  } = $props()

  /** Rows of saved connections before "Show all": the new-connection list stays in view. */
  const SAVED_SHOWN = 7
  /** The engines most connections are; the rest are one click or two letters away. */
  const COMMON = ['postgres', 'mysql', 'sqlite', 'mongodb', 'redis', 'mssql', 'clickhouse', 'duckdb']

  let showAllSaved = $state(false)
  let showAllEngines = $state(false)

  const searching = $derived(!!query.trim() && !detected)

  const savedHits = $derived(
    detected ? [] : rankMatches(saved, query, (r) => ({ label: r.conn.name ?? '', rest: `${r.kind} ${r.detail} ${r.conn.database ?? ''} ${r.conn.host ?? ''} ${engineText({ value: r.conn.type, label: '' }).rest}` })),
  )
  const savedRows = $derived(searching || showAllSaved || grouped ? savedHits : savedHits.slice(0, SAVED_SHOWN))
  /** Saved rows under their headings. One group with no heading unless grouping is on. */
  const savedGroups = $derived.by(() => {
    if (!grouped) return savedRows.length ? [{ kind: '', mark: '', rows: savedRows }] : []
    /** @type {Map<string, { kind: string, mark: string, rows: SavedRow[] }>} */
    const byKind = new Map()
    for (const r of savedRows) {
      const g = byKind.get(r.kind)
      if (g) g.rows.push(r)
      else byKind.set(r.kind, { kind: r.kind, mark: r.mark, rows: [r] })
    }
    return [...byKind.values()]
  })
  const localHits = $derived(
    detected ? [] : rankMatches(local, query, (t) => ({ label: t.title, rest: `${t.subtitle} ${t.mark}` })),
  )
  const engineHits = $derived.by(() => {
    if (detected) return []
    if (searching) return rankMatches(engines, query, engineText)
    if (showAllEngines) return engines.filter((e) => !e.provider)
    return COMMON.map((id) => engines.find((e) => e.value === id)).filter((e) => !!e)
  })
  const providerHits = $derived(detected || searching ? [] : engines.filter((e) => e.provider))

  /** Everything the arrow keys walk, in the order it is drawn. @type {Option[]} */
  const options = $derived.by(() => {
    /** @type {Option[]} */
    const out = []
    if (detected) {
      if (detected.direct) out.push({ id: 'uri-connect', run: () => onuri({ review: false }), edit: () => onuri({ review: true }) })
      out.push({ id: 'uri-review', run: () => onuri({ review: true }) })
      return out
    }
    for (const g of savedGroups) {
      for (const r of g.rows) out.push({ id: `saved-${r.conn.id}`, run: () => onconnect(r.conn), edit: () => onedit(r.conn) })
    }
    for (const t of localHits) if (t.conn) out.push({ id: `local-${t.id}`, run: () => onlocal(t) })
    for (const e of [...engineHits, ...providerHits]) out.push({ id: `engine-${e.value}`, run: () => onpick(e.value) })
    return out
  })

  // The highlight is an id, not a position: a scan that finishes and adds rows
  // above it must not move what Enter opens.
  let activeId = $state('')
  /** The highlight shows once the keyboard is in use; the first row otherwise only reacts to Enter. */
  const active = $derived(options.find((o) => o.id === activeId) ?? options[0] ?? null)
  const domId = (/** @type {string} */ id) => `connect-${id.replace(/[^a-zA-Z0-9_-]/g, '_')}`

  /** @param {number} step */
  function move(step) {
    if (!options.length) return
    const at = active ? options.indexOf(active) : -1
    activeId = options[(at + step + options.length) % options.length].id
    void tick().then(() => document.getElementById(domId(activeId))?.scrollIntoView({ block: 'nearest' }))
  }

  /** @param {KeyboardEvent} e */
  function onkeydown(e) {
    const mod = e.metaKey || e.ctrlKey
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1) }
    else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (!options.length) onuri({ review: true }) // says why the text can't be used
      else if (mod && active?.edit) active.edit()
      else active?.run()
    } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'e' && active?.edit) {
      e.preventDefault()
      e.stopPropagation()
      active.edit()
    } else if (e.key === 'Escape' && query) {
      // Clears the text first; the next Escape closes the dialog.
      e.preventDefault()
      e.stopPropagation()
      query = ''
      activeId = ''
      onfieldinput()
    }
  }

  /** What the right-click menu acts on. @type {{ saved?: SavedRow, local?: LocalTarget } | null} */
  let menuFor = $state(null)

  const ROW = 'group relative flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-md px-2.5 text-left outline-none'
  const rowClass = (/** @type {string} */ id) => cn(ROW, active?.id === id ? 'bg-accent text-foreground' : 'text-foreground hover:bg-accent/50')
  const HEAD = 'text-ui-xs font-medium text-muted-foreground'
  const LINK = 'rounded-sm text-ui-xs text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
</script>

{#snippet engineRow(/** @type {Engine} */ e)}
  <div
    id={domId(`engine-${e.value}`)}
    role="option"
    tabindex="-1"
    aria-selected={active?.id === `engine-${e.value}`}
    class={cn(rowClass(`engine-${e.value}`), 'h-9 gap-2.5')}
    onclick={() => onpick(e.value)}
    onkeydown={() => {}}
  >
    <DbIcon id={e.value} class={cn('size-4 shrink-0', engineTint(e.value))} />
    <span class="min-w-0 truncate text-ui-sm">{e.label}</span>
    {#if e.beta}<span class="shrink-0 text-ui-3xs text-muted-foreground">Beta</span>{/if}
  </div>
{/snippet}

<div class="min-h-0 flex-1 overflow-y-auto overscroll-contain">
  <div class="@container mx-auto flex w-full max-w-3xl flex-col px-6 pt-[clamp(0.5rem,7vh,5rem)] pb-10">
    <div class="flex items-end justify-between gap-4">
      <h2 class="min-w-0 text-ui-3xl font-normal tracking-tight text-foreground">Connect a database</h2>
      <WorkspaceSwitcher connections={allSaved} class="max-w-56 shrink-0" />
    </div>

    <!-- One field: a name finds a connection, an engine starts one, a
         connection string is ready to open. -->
    <div class="search-shell mt-5 flex h-12 items-center gap-2.5 rounded-lg ps-3.5 pe-2">
      <Icon name={detected ? 'link-2' : 'search'} class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <input
        bind:this={inputEl}
        bind:value={query}
        type="text"
        role="combobox"
        aria-expanded="true"
        aria-controls="connect-results"
        aria-activedescendant={active ? domId(active.id) : undefined}
        aria-label="Search connections and engines, or paste a connection string"
        placeholder="Search, or paste a connection string"
        spellcheck="false"
        autocomplete="off"
        autocapitalize="off"
        class="no-focus-ring no-field-frame h-full min-w-0 flex-1 border-0 bg-transparent text-ui text-foreground shadow-none outline-none placeholder:text-muted-foreground"
        onclick={onfieldclick}
        oninput={() => { activeId = ''; onfieldinput() }}
        {onkeydown}
      />
      {#if query}
        <button
          type="button"
          aria-label="Clear"
          title="Clear (Esc)"
          class="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          onclick={() => { query = ''; activeId = ''; onfieldinput(); inputEl?.focus() }}
        ><Icon name="x" class="size-3.5 shrink-0" /></button>
      {:else}
        <Kbd combo="Mod+L" size="sm" class="shrink-0" />
      {/if}
      <button
        type="button"
        aria-label="Open a database file"
        title="Open a database file (SQLite, DuckDB)"
        class="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        onclick={onbrowse}
      ><Icon name="folder-open" class="size-4 shrink-0" /></button>
    </div>
    {#if hint}<p class="mt-2 px-0.5 text-ui-xs text-muted-foreground" role="status">{hint}</p>{/if}
    {@render choices?.()}

    <ContextMenu.Root onOpenChange={(o) => { if (!o) menuFor = null }}>
      <ContextMenu.Trigger>
        {#snippet child({ props })}
          <div
            {...props}
            id="connect-results"
            role="listbox"
            aria-label="Databases"
            tabindex="-1"
            class="mt-6 flex flex-col gap-7 outline-none"
            oncontextmenu={(e) => {
              const key = /** @type {HTMLElement} */ (e.target).closest?.('[data-row]')?.getAttribute('data-row') ?? ''
              const s = saved.find((r) => `saved-${r.conn.id}` === key)
              const l = local.find((t) => `local-${t.id}` === key)
              menuFor = s ? { saved: s } : l ? { local: l } : null
              // Between rows there is nothing to act on, so no menu.
              if (menuFor) /** @type {any} */ (props).oncontextmenu?.(e)
              else e.preventDefault()
            }}
          >
            {#if detected}
              <div role="group" aria-label="Connection string">
                {#if detected.direct}
                  <div
                    id={domId('uri-connect')} role="option" tabindex="-1" aria-selected={active?.id === 'uri-connect'}
                    class={cn(rowClass('uri-connect'), 'h-12')}
                    onclick={() => onuri({ review: false })} onkeydown={() => {}}
                  >
                    <DbIcon id={detected.type} class={cn('size-4 shrink-0', engineTint(detected.type))} />
                    <span class="shrink-0 text-ui-sm font-medium">Connect to {detected.label}</span>
                    <span class="min-w-0 flex-1 truncate font-mono text-ui-xs text-muted-foreground">{uriTarget(detected.uri)}</span>
                    <Kbd keys={['↵']} size="sm" />
                  </div>
                {/if}
                <div
                  id={domId('uri-review')} role="option" tabindex="-1" aria-selected={active?.id === 'uri-review'}
                  class={cn(rowClass('uri-review'), 'h-10')}
                  onclick={() => onuri({ review: true })} onkeydown={() => {}}
                >
                  {#if detected.direct}
                    <Icon name="sliders-horizontal" class="size-4 shrink-0 text-muted-foreground" />
                    <span class="min-w-0 flex-1 truncate text-ui-sm">Name it or change settings first</span>
                  {:else}
                    <DbIcon id={detected.type} class={cn('size-4 shrink-0', engineTint(detected.type))} />
                    <span class="shrink-0 text-ui-sm font-medium">Continue with {detected.label}</span>
                    <span class="min-w-0 flex-1 truncate font-mono text-ui-xs text-muted-foreground">{uriTarget(detected.uri)}</span>
                  {/if}
                </div>
              </div>
            {/if}

            {#if savedGroups.length}
              <div role="group" aria-label="Your connections">
                {#each savedGroups as g (g.kind)}
                  {#if g.kind || !searching}
                    <h3 class={cn(HEAD, 'mb-1.5 flex items-center gap-2 px-2.5', g !== savedGroups[0] && 'mt-4')}>
                      {g.kind || 'Your connections'}
                    </h3>
                  {/if}
                  {#each g.rows as r (r.conn.id)}
                    {@const id = `saved-${r.conn.id}`}
                    <div
                      id={domId(id)} data-row={id} role="option" tabindex="-1" aria-selected={active?.id === id}
                      class={cn(rowClass(id), 'h-10')}
                      onclick={() => onconnect(r.conn)} onkeydown={() => {}}
                    >
                      {#if busyId === r.conn.id}
                        <Icon name="loader-2" class="size-4 shrink-0 animate-spin" />
                      {:else}
                        <DbIcon id={r.mark} class={cn('size-4 shrink-0', engineTint(r.mark))} />
                      {/if}
                      <span class="flex min-w-0 max-w-[55%] shrink-0 items-center gap-2">
                        <span class="min-w-0 truncate text-ui-sm">{r.conn.name || 'Unnamed'}</span>
                        {#if colorOf(r.conn.color)}<span class={cn('size-1.5 shrink-0 rounded-full', colorOf(r.conn.color)?.dot)} style={colorOf(r.conn.color)?.style}></span>{/if}
                      </span>
                      <span class="min-w-0 flex-1 truncate text-ui-xs text-muted-foreground">{r.detail && r.detail !== '—' ? `${r.kind} · ${r.detail}` : r.kind}</span>
                      <span class="shrink-0 text-ui-xs tabular-nums text-muted-foreground group-hover:invisible">{r.when}</span>
                      <!-- Over the time, so showing them moves nothing. -->
                      <span class="absolute inset-y-0 right-1.5 hidden items-center gap-0.5 group-hover:flex">
                        <button
                          type="button" tabindex="-1"
                          title="Edit ({comboTitle('Mod+E')})" aria-label="Edit {r.conn.name || 'this connection'}"
                          class="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-background hover:text-foreground"
                          onclick={(e) => { e.stopPropagation(); onedit(r.conn) }}
                        ><Icon name="pencil" class="size-3.5 shrink-0" /></button>
                        <button
                          type="button" tabindex="-1"
                          title="Delete" aria-label="Delete {r.conn.name || 'this connection'}"
                          class="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-background hover:text-destructive"
                          onclick={(e) => { e.stopPropagation(); onremove(r.conn) }}
                        ><Icon name="trash-2" class="size-3.5 shrink-0" /></button>
                      </span>
                    </div>
                  {/each}
                {/each}
                {#if !searching && !grouped && savedHits.length > SAVED_SHOWN}
                  <button type="button" class={cn(LINK, 'mt-1.5 ms-2.5')} onclick={() => { showAllSaved = !showAllSaved; inputEl?.focus() }}>
                    {showAllSaved ? 'Show fewer' : `Show all ${savedHits.length}`}
                  </button>
                {/if}
              </div>
            {/if}

            {#if localHits.length || (scanning && !searching && !detected)}
              <div role="group" aria-label="On this computer">
                <h3 class={cn(HEAD, 'mb-1.5 flex h-6 items-center gap-1 px-2.5')}>
                  On this computer
                  <button
                    type="button" tabindex="-1" disabled={scanning}
                    title="Look again ({comboTitle('Mod+R')})" aria-label={scanning ? 'Looking for local databases' : 'Look for local databases again'}
                    class="inline-flex size-6 items-center justify-center rounded-md hover:bg-accent hover:text-foreground"
                    onclick={onrescan}
                  ><Icon name="refresh-cw" class={cn('size-3 shrink-0', scanning && 'animate-spin')} /></button>
                </h3>
                {#each localHits as t (t.id)}
                  {@const id = `local-${t.id}`}
                  <div
                    id={domId(id)} data-row={id} role="option" tabindex="-1" aria-selected={active?.id === id} aria-disabled={!t.conn}
                    class={cn(rowClass(id), 'h-10', !t.conn && 'cursor-default text-muted-foreground')}
                    title={t.hint}
                    onclick={() => t.conn && onlocal(t)} onkeydown={() => {}}
                  >
                    {#if busyId === t.id}
                      <Icon name="loader-2" class="size-4 shrink-0 animate-spin" />
                    {:else if t.conn}
                      <DbIcon id={t.mark} class={cn('size-4 shrink-0', engineTint(t.mark))} />
                    {:else}
                      <Icon name="alert-triangle" class="size-4 shrink-0 text-warning" />
                    {/if}
                    <span class="max-w-[55%] shrink-0 truncate text-ui-sm">{t.title}</span>
                    <span class="min-w-0 flex-1 truncate text-ui-xs text-muted-foreground">{t.subtitle}</span>
                    {#if t.container}<span class="shrink-0 text-ui-xs text-muted-foreground">Docker</span>{/if}
                  </div>
                {/each}
              </div>
            {/if}

            {#if engineHits.length}
              <div role="group" aria-label="New connection">
                <div class="mb-1.5 flex items-baseline justify-between px-2.5">
                  <h3 class={HEAD}>New connection</h3>
                  {#if !searching}
                    <button type="button" class={LINK} onclick={() => { showAllEngines = !showAllEngines; inputEl?.focus() }}>
                      {showAllEngines ? 'Common databases' : 'All databases'}
                    </button>
                  {/if}
                </div>
                <div class="grid grid-cols-2 gap-x-1 @xl:grid-cols-4">
                  {#each engineHits as e (e.value)}{@render engineRow(e)}{/each}
                </div>
              </div>
            {/if}
            {#if providerHits.length}
              <div role="group" aria-label="Sign in to a provider">
                <h3 class={cn(HEAD, 'mb-1.5 px-2.5')}>Sign in to a provider</h3>
                <div class="grid grid-cols-2 gap-x-1 @xl:grid-cols-4">
                  {#each providerHits as e (e.value)}{@render engineRow(e)}{/each}
                </div>
              </div>
            {/if}

            {#if searching && !options.length && !hint}
              <p class="px-2.5 text-ui-sm text-muted-foreground">Nothing matches "{query.trim()}".</p>
            {/if}
          </div>
        {/snippet}
      </ContextMenu.Trigger>
      <ContextMenu.Content class="min-w-52">
        {#if menuFor?.saved}
          {@const conn = menuFor.saved.conn}
          <ContextMenu.Item onSelect={() => onconnect(conn)}><Icon name="plug" /> Connect</ContextMenu.Item>
          <ContextMenu.Item onSelect={() => onedit(conn)}><Icon name="pencil" /> Edit</ContextMenu.Item>
          <ContextMenu.Item onSelect={() => oncopyurl(conn)}><Icon name="link-2" /> Copy connection URL</ContextMenu.Item>
          <ContextMenu.Separator />
          <ContextMenu.Item variant="destructive" onSelect={() => onremove(conn)}><Icon name="trash-2" /> Delete</ContextMenu.Item>
        {:else if menuFor?.local}
          {@const t = menuFor.local}
          <ContextMenu.Item disabled={!t.conn} onSelect={() => onlocal(t)}><Icon name="plug" /> Connect</ContextMenu.Item>
          <ContextMenu.Item disabled={!t.conn} onSelect={() => onlocalcopy(t)}><Icon name="link-2" /> Copy connection URL</ContextMenu.Item>
          {#if t.container}
            <ContextMenu.Separator />
            <ContextMenu.Item disabled={dockerBusy === t.container} onSelect={() => ondocker(t, 'restart')}><Icon name="refresh-cw" /> Restart container</ContextMenu.Item>
            <ContextMenu.Item disabled={dockerBusy === t.container} onSelect={() => ondocker(t, 'stop')}><Icon name="square" /> Stop container</ContextMenu.Item>
          {/if}
        {/if}
      </ContextMenu.Content>
    </ContextMenu.Root>
  </div>
</div>
