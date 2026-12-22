<script>
  /**
   * The connect screen: one card. A field, what it finds, and tiles under it for
   * where a database can come from: my saved connections, Docker, this machine,
   * the hosting providers. "New connection" lists every engine.
   *
   * Typing searches all of it at once and a pasted connection string becomes the
   * row that opens it. Enter or the round button opens the highlighted row, a
   * click opens any row. Arrow keys and Tab walk the rows, and left and right go on to
   * the next tab, and Mod+1 to Mod+4 open one. The tab stays the one that was
   * open last. Editing is the pencil, Mod+E or the right-click menu.
   *
   * ConnectionModal owns the connections and the connecting; this shows them
   * and calls back.
   */
  import { onMount } from 'svelte'
  import CornerDownLeft from '@lucide/svelte/icons/corner-down-left'
  import Icon from './Icon.svelte'
  import DbIcon from './DbIcon.svelte'
  import Kbd from './Kbd.svelte'
  import EngineCard from './EngineCard.svelte'
  import ConnectCard from './ConnectCard.svelte'
  import { PILL, STRIP_PILL, SUBMIT_PILL } from './connect-pills.js'
  import ConnectSources from './ConnectSources.svelte'
  import WorkspaceSwitcher from './WorkspaceSwitcher.svelte'
  import * as ContextMenu from '$lib/components/ui/context-menu/index.js'
  import { engineTint } from '$lib/engine-tint.js'
  import { colorOf, workspaces } from '$lib/stores/workspaces.js'
  import { engineText, nextInGrid, rankMatches, sameTarget, uriTarget } from '$lib/connect-search.js'
  import { comboTitle } from '$lib/shortcuts.js'
  import { halfShown } from '$lib/half-shown.js'
  import { cn } from '$lib/utils.js'

  /**
   * @typedef {{ conn: any, mark: string, kind: string, detail: string, when: string }} SavedRow
   * @typedef {import('./ConnectionModal.svelte').LocalTarget} LocalTarget
   * @typedef {{ value: string, label: string, keywords?: string[], beta?: boolean, provider?: boolean, runs?: string, signedIn?: boolean }} Engine
   * @typedef {{ type: string, uri: string, label: string, direct: boolean }} Detected
   * @typedef {{ id: string, label: string, verb: string, run: () => void, edit?: () => void }} Option
   */
  let {
    query = $bindable(''),
    /** @type {HTMLInputElement | null} */
    inputEl = $bindable(null),
    /** The open tab; '' picks one: saved connections, or every engine when there are none.
     *  @type {'' | 'saved' | 'docker' | 'machine' | 'providers' | 'new'} */
    tab = $bindable(''),
    /** Id of the highlighted row, kept by the caller so coming back from a form
     *  finds the row it was opened from. */
    activeId = $bindable(''),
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
    /** Id of the connection that is open behind this page, '' when none is. */
    currentId = '',
    /** Its name, also when it is not in this list (another workspace's). */
    currentName = '',
    /** The open connection stopped answering. */
    currentLost = false,
    /** What went wrong with the text in the field. */
    hint = '',
    /** Container a Docker action is running on. */
    dockerBusy = '',
    onconnect = (/** @type {any} */ conn) => {},
    onedit = (/** @type {any} */ conn) => {},
    ondisconnect = () => {},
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
    /** Create an empty SQLite file and open it. */
    onnewfile = () => {},
    appVersion = '',
    checkingUpdate = false,
    oncheckupdates = () => {},
    /** A click into the empty field may paste a connection string. */
    onfieldclick = () => {},
    onfieldinput = () => {},
    /** Choices the field asks for (which engine an http address is). @type {import('svelte').Snippet | undefined} */
    choices = undefined,
  } = $props()

  /** The engines most connections are, first in the list of all of them. */
  const COMMON = ['postgres', 'mysql', 'sqlite', 'mongodb', 'redis', 'mssql', 'clickhouse', 'duckdb', 'mariadb']

  const searching = $derived(!!query.trim() && !detected)
  /** What the list shows: a tab, or '' for matches and a pasted string. */
  const view = $derived(searching || detected ? '' : tab || (saved.length ? 'saved' : 'new'))

  /** The saved connection that opens a local database, by the local id, and back. */
  const savedForLocal = $derived.by(() => {
    /** @type {Map<string, SavedRow>} */
    const out = new Map()
    for (const t of local) {
      const row = t.conn && saved.find((r) => sameTarget(r.conn, t.conn))
      if (row) out.set(t.id, row)
    }
    return out
  })
  const localForSaved = (/** @type {string} */ id) => local.find((t) => t.container && savedForLocal.get(t.id)?.conn.id === id)

  const docker = $derived(local.filter((t) => t.container))
  const machine = $derived(local.filter((t) => !t.container))
  const allEngines = $derived.by(() => {
    const own = engines.filter((e) => !e.provider)
    return [...COMMON.map((id) => own.find((e) => e.value === id)).filter((e) => !!e), ...own.filter((e) => !COMMON.includes(e.value))]
  })
  const providers = $derived(engines.filter((e) => e.provider))

  const savedRows = $derived(
    view === 'saved' ? saved
    : searching ? rankMatches(saved, query, (r) => ({ label: r.conn.name ?? '', rest: `${r.kind} ${r.detail} ${r.conn.database ?? ''} ${r.conn.host ?? ''} ${engineText({ value: r.conn.type, label: '' }).rest}` }))
    : [],
  )
  /** Saved rows under their headings. One group with no heading unless grouping is on. */
  const savedGroups = $derived.by(() => {
    if (!grouped) return savedRows.length ? [{ kind: '', rows: savedRows }] : []
    /** @type {Map<string, { kind: string, rows: SavedRow[] }>} */
    const byKind = new Map()
    for (const r of savedRows) {
      const g = byKind.get(r.kind)
      if (g) g.rows.push(r)
      else byKind.set(r.kind, { kind: r.kind, rows: [r] })
    }
    return [...byKind.values()]
  })
  // Among the matches a database that is saved is listed once, as the saved one.
  // Its own tab still shows it: that one answers "what is running".
  const localRows = $derived(
    view === 'docker' ? docker
    : view === 'machine' ? machine
    : searching ? rankMatches(local.filter((t) => !savedForLocal.has(t.id)), query, (t) => ({ label: t.title, rest: `${t.subtitle} ${t.mark} ${t.container ? 'docker' : 'local'}` }))
    : [],
  )
  const engineRows = $derived(
    view === 'new' ? allEngines
    : view === 'providers' ? providers
    : searching ? rankMatches(engines, query, engineText)
    : [],
  )

  /** @param {LocalTarget} t */
  function openLocal(t) {
    const row = savedForLocal.get(t.id)
    if (row) onconnect(row.conn)
    else if (t.conn) onlocal(t)
  }

  /** Everything the arrow keys walk, in the order it is drawn. @type {Option[]} */
  const options = $derived.by(() => {
    /** @type {Option[]} */
    const out = []
    if (detected) {
      if (detected.direct) out.push({ id: 'uri-connect', label: `Connect to ${detected.label}`, verb: 'Connect', run: () => onuri({ review: false }), edit: () => onuri({ review: true }) })
      out.push({ id: 'uri-review', label: `Continue with ${detected.label}`, verb: 'Continue', run: () => onuri({ review: true }) })
      return out
    }
    for (const g of savedGroups) {
      for (const r of g.rows) out.push({ id: `saved-${r.conn.id}`, label: `Connect to ${r.conn.name || 'this connection'}`, verb: r.conn.id === currentId && !currentLost ? 'Go back' : 'Connect', run: () => onconnect(r.conn), edit: () => onedit(r.conn) })
    }
    for (const t of localRows) if (t.conn) out.push({ id: `local-${t.id}`, label: `Connect to ${t.title}`, verb: 'Connect', run: () => openLocal(t) })
    for (const e of engineRows) out.push({ id: `engine-${e.value}`, label: `New ${e.label} connection`, verb: e.provider ? 'Open' : 'Set up', run: () => onpick(e.value) })
    return out
  })

  // The highlight is an id, not a position: a scan that finishes and adds rows
  // above it must not move what Enter opens.
  const active = $derived(options.find((o) => o.id === activeId) ?? options[0] ?? null)
  const domId = (/** @type {string} */ id) => `connect-${id.replace(/[^a-zA-Z0-9_-]/g, '_')}`

  /** @type {HTMLElement | null} */
  let listEl = $state(null)
  let listH = $state(0)
  let gridH = $state(0)
  /** The cards fit without scrolling, so their smoke may leave the list. */
  const roomy = $derived(view === 'providers' && gridH > 0 && gridH <= listH)
  // Back from a form: the row it was opened from is in view again.
  onMount(() => {
    if (activeId) document.getElementById(domId(activeId))?.scrollIntoView({ block: 'nearest' })
  })

  /** @param {'' | 'saved' | 'docker' | 'machine' | 'providers' | 'new'} next */
  export function show(next) {
    tab = next
    activeId = ''
    if (query) { query = ''; onfieldinput() }
    if (listEl) listEl.scrollTop = 0
    inputEl?.focus()
  }

  /** Arrow keys go by where the rows are drawn. @param {'up' | 'down' | 'left' | 'right'} dir */
  function move(dir) {
    /** @type {{ id: string, el: HTMLElement }[]} */
    const drawn = []
    for (const o of options) {
      const el = document.getElementById(domId(o.id))
      if (el) drawn.push({ id: o.id, el })
    }
    const at = drawn.findIndex((d) => d.id === active?.id)
    const next = nextInGrid(drawn.map(({ el }) => el.getBoundingClientRect()), at, dir)
    if ((dir === 'left' || dir === 'right') && (next < 0 || next === at)) {
      const order = /** @type {const} */ (['saved', 'docker', 'machine', 'providers', 'new'])
      const to = order.findIndex((id) => id === view) + (dir === 'right' ? 1 : -1)
      if (order[to]) show(order[to])
      return
    }
    if (next < 0) return
    activeId = drawn[next].id
    drawn[next].el.scrollIntoView({ block: 'nearest' })
  }

  /** Tab walks the rows one by one. Past either end it goes on to the buttons (ConnectPage). @param {1 | -1} by */
  function step(by) {
    const next = options[options.findIndex((o) => o.id === active?.id) + by]
    if (!next) return false
    activeId = next.id
    document.getElementById(domId(next.id))?.scrollIntoView({ block: 'nearest' })
    return true
  }

  /**
   * The pointer moves the same highlight the arrow keys do, so there is only ever
   * one, and it is what Enter and the button open. Not when a row scrolls in under
   * a pointer that is still.
   * @param {PointerEvent} e
   */
  function point(e) {
    if (!e.movementX && !e.movementY) return
    const row = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target).closest?.('[role="option"]'))
    const id = row?.id
    if (!id || (active && domId(active.id) === id) || !halfShown(row)) return
    const hit = options.find((o) => domId(o.id) === id)
    if (hit) activeId = hit.id
  }

  /** @param {KeyboardEvent} e */
  function onkeydown(e) {
    const mod = e.metaKey || e.ctrlKey
    if (e.key === 'ArrowDown') { e.preventDefault(); move('down') }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move('up') }
    else if (e.key === 'Tab' && !mod && !e.altKey && step(e.shiftKey ? -1 : 1)) e.preventDefault()
    // With text in the field these move the caret.
    else if (!query && !mod && !e.shiftKey && !e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { e.preventDefault(); move(e.key === 'ArrowLeft' ? 'left' : 'right') }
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

  /**
   * The cursor stays in the field: a click on a row, a pill or a tile does not
   * take it, a click on nothing gives it back.
   * @param {MouseEvent} e
   */
  function keepFocus(e) {
    const el = /** @type {HTMLElement} */ (e.target)
    if (el.closest('input, [aria-haspopup]')) return
    if (el.closest('button, [role="option"]')) e.preventDefault()
  }
  /** Typing with the focus elsewhere goes to the field. @param {KeyboardEvent} e */
  function typeAnywhere(e) {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1 || e.key === ' ') return
    const at = /** @type {HTMLElement | null} */ (document.activeElement)
    if (!inputEl || at === inputEl || at?.closest('input, textarea, select, [contenteditable="true"], [role="menu"], [role="dialog"]:not([data-connection-modal]), [role="alertdialog"]')) return
    if (document.querySelector('[role="menu"][data-state="open"], [role="dialog"][data-state="open"]:not([data-connection-modal]), [role="alertdialog"]')) return
    inputEl.focus()
  }

  /** What the right-click menu acts on. @type {{ saved?: SavedRow, local?: LocalTarget } | null} */
  let menuFor = $state(null)

  const ROW = 'group relative flex h-10 w-full min-w-0 cursor-pointer items-center gap-3 rounded-lg px-3 text-left outline-none'
  const rowClass = (/** @type {string} */ id) => cn(ROW, active?.id === id ? 'on bg-foreground/[0.06] dark:bg-foreground/[0.09]' : '')
  const MARK = 'size-4.5 shrink-0'
  const HEAD = 'flex h-7 items-center px-3 text-ui-xs font-medium text-muted-foreground'
  const META = 'text-ui-xs text-muted-foreground group-[.on]:text-foreground/80'
  const ROUND = 'inline-flex size-8 shrink-0 items-center justify-center rounded-full outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring'
  const ACTION = 'inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/10'
</script>

{#snippet dockerItems(/** @type {LocalTarget} */ t)}
  <ContextMenu.Separator />
  <ContextMenu.Item disabled={dockerBusy === t.container} onSelect={() => ondocker(t, 'restart')}><Icon name="refresh-cw" /> Restart container</ContextMenu.Item>
  <ContextMenu.Item disabled={dockerBusy === t.container} onSelect={() => ondocker(t, 'stop')}><Icon name="square" /> Stop container</ContextMenu.Item>
{/snippet}

{#snippet savedRow(/** @type {SavedRow} */ r)}
  {@const id = `saved-${r.conn.id}`}
  <div
    id={domId(id)} data-row={id} role="option" tabindex="-1" aria-selected={active?.id === id}
    class={rowClass(id)}
    onclick={() => onconnect(r.conn)} onkeydown={() => {}}
  >
    {#if busyId === r.conn.id}
      <Icon name="loader-2" class={cn(MARK, 'animate-spin')} />
    {:else}
      <DbIcon id={r.mark} class={cn(MARK, engineTint(r.mark))} />
    {/if}
    <span class="flex min-w-0 max-w-[55%] shrink-0 items-center gap-2">
      <span class="min-w-0 truncate text-ui font-medium">{r.conn.name || 'Unnamed'}</span>
      {#if colorOf(r.conn.color)}<span class={cn('size-1.5 shrink-0 rounded-full', colorOf(r.conn.color)?.dot)} style={colorOf(r.conn.color)?.style}></span>{/if}
    </span>
    <span class={cn(META, 'min-w-0 flex-1 truncate')}>{r.detail && r.detail !== '—' ? `${r.kind} · ${r.detail}` : r.kind}</span>
    {#if r.conn.id === currentId}
      <span class={cn(META, 'flex shrink-0 items-center gap-1.5 group-hover:invisible')}>
        <span class={cn('size-1.5 shrink-0 rounded-full', currentLost ? 'bg-destructive' : 'bg-success')} aria-hidden="true"></span>
        {currentLost ? 'Not responding' : 'Connected'}
      </span>
    {:else}
      <span class={cn(META, 'shrink-0 tabular-nums group-hover:invisible')}>{r.when}</span>
    {/if}
    <!-- Over the time, so showing them moves nothing. -->
    <span class="absolute inset-y-0 right-1.5 hidden items-center gap-0.5 group-hover:flex">
      <button
        type="button" tabindex="-1"
        title="Edit ({comboTitle('Mod+E')})" aria-label="Edit {r.conn.name || 'this connection'}"
        class={cn(ACTION, 'hover:text-foreground')}
        onclick={(e) => { e.stopPropagation(); onedit(r.conn) }}
      ><Icon name="pencil" class="size-3.5 shrink-0" /></button>
      <button
        type="button" tabindex="-1"
        title="Delete" aria-label="Delete {r.conn.name || 'this connection'}"
        class={cn(ACTION, 'hover:text-destructive')}
        onclick={(e) => { e.stopPropagation(); onremove(r.conn) }}
      ><Icon name="trash-2" class="size-3.5 shrink-0" /></button>
    </span>
  </div>
{/snippet}

{#snippet localRow(/** @type {LocalTarget} */ t)}
  {@const id = `local-${t.id}`}
  {@const known = savedForLocal.get(t.id)}
  <div
    id={domId(id)} data-row={id} role="option" tabindex="-1" aria-selected={active?.id === id} aria-disabled={!t.conn}
    class={cn(rowClass(id), !t.conn && 'cursor-default text-muted-foreground')}
    title={t.hint}
    onclick={() => openLocal(t)} onkeydown={() => {}}
  >
    {#if busyId === t.id || (known && busyId === known.conn.id)}
      <Icon name="loader-2" class={cn(MARK, 'animate-spin')} />
    {:else if t.conn}
      <DbIcon id={t.mark} class={cn(MARK, engineTint(t.mark))} />
    {:else}
      <Icon name="alert-triangle" class={cn(MARK, 'text-warning')} />
    {/if}
    <span class="max-w-[55%] shrink-0 truncate text-ui font-medium">{t.title}</span>
    <span class={cn(META, 'min-w-0 flex-1 truncate')}>{t.subtitle}</span>
    {#if known && known.conn.name !== t.title}
      <span class={cn(META, 'max-w-[35%] shrink-0 truncate')}>Saved as {known.conn.name}</span>
    {:else if searching && t.container}
      <span class={cn(META, 'shrink-0')}>Docker</span>
    {/if}
  </div>
{/snippet}

{#snippet engineGrid(/** @type {Engine[]} */ list)}
  <!-- Clipped, or the smoke of a card in the last row would make the list longer. -->
  <div bind:offsetHeight={gridH} class={cn('grid gap-2 p-2', searching && '-mx-2', !roomy && 'overflow-clip', view === 'providers' ? 'grid-cols-3 sm:grid-cols-4' : 'grid-cols-2 sm:grid-cols-3')}>
    {#each list as e (e.value)}
      {@const id = `engine-${e.value}`}
      <EngineCard id={domId(id)} engine={view === 'providers' ? e : { ...e, runs: undefined }} on={active?.id === id} onpick={() => onpick(e.value)} />
    {/each}
  </div>
{/snippet}

{#snippet empty(/** @type {string} */ title, /** @type {string} */ body)}
  <div class="flex h-full flex-col items-center justify-center gap-1 px-6 py-6 text-center">
    <p class="text-ui text-foreground">{title}</p>
    <p class="max-w-sm text-ui-sm text-muted-foreground text-pretty">{body}</p>
  </div>
{/snippet}

<svelte:window onkeydown={typeAnywhere} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="contents" onmousedown={keepFocus}>
<ConnectCard>
  {#snippet field()}
    <div class="flex h-15 shrink-0 items-center gap-3 ps-5 pe-3">
      <Icon name={detected ? 'link-2' : 'search'} class={cn(MARK, 'text-muted-foreground')} aria-hidden="true" />
      <input
        bind:this={inputEl}
        bind:value={query}
        type="text"
        role="combobox"
        aria-expanded="true"
        aria-controls="connect-results"
        aria-activedescendant={active ? domId(active.id) : undefined}
        aria-label="Search connections and databases, or paste a connection string"
        placeholder="Search, or paste a connection string"
        spellcheck="false"
        autocomplete="off"
        autocapitalize="off"
        class="no-focus-ring no-field-frame h-full min-w-0 flex-1 border-0 bg-transparent text-ui-lg text-foreground shadow-none outline-none placeholder:text-muted-foreground"
        onclick={onfieldclick}
        oninput={() => { activeId = ''; onfieldinput() }}
        {onkeydown}
      />
      <!-- Always there, so the text and the switcher keep their places. -->
        <button
          type="button"
          aria-label="Clear"
          title="Clear (Esc)"
          class={cn(ROUND, '-mx-1.5 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground', !query && 'invisible')}
          onclick={() => { query = ''; activeId = ''; onfieldinput(); inputEl?.focus() }}
        ><Icon name="x" class="size-4 shrink-0" /></button>
      {#if $workspaces.length > 1}
        <WorkspaceSwitcher connections={allSaved} look="pill" class="max-w-48 shrink-0" onclosed={() => inputEl?.focus()} />
      {/if}
    </div>
    {#if hint || choices}
      <div class="px-5 empty:hidden">
        {#if hint}<p class="pb-2 text-ui-sm text-muted-foreground" role="status">{hint}</p>{/if}
        {@render choices?.()}
      </div>
    {/if}
  {/snippet}

  <ContextMenu.Root onOpenChange={(o) => { if (!o) menuFor = null }}>
    <ContextMenu.Trigger>
      {#snippet child({ props })}
        <div
          {...props}
          bind:this={listEl}
          id="connect-results"
          role="listbox"
          aria-label="Databases"
          tabindex="-1"
          bind:clientHeight={listH}
          class={cn('min-h-0 flex-1 outline-none', roomy ? 'overflow-visible' : 'results overflow-y-auto overscroll-contain', !searching && engineRows.length ? 'cards' : 'px-2 pb-2')}
          onpointermove={point}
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
            {#if detected.direct}
              <div
                id={domId('uri-connect')} role="option" tabindex="-1" aria-selected={active?.id === 'uri-connect'}
                class={rowClass('uri-connect')}
                onclick={() => onuri({ review: false })} onkeydown={() => {}}
              >
                <DbIcon id={detected.type} class={cn(MARK, engineTint(detected.type))} />
                <span class="shrink-0 text-ui font-medium">Connect to {detected.label}</span>
                <span class="min-w-0 flex-1 truncate font-mono text-ui-xs text-muted-foreground group-[.on]:text-foreground/80">{uriTarget(detected.uri)}</span>
                <Kbd keys={['↵']} size="sm" />
              </div>
            {/if}
            <div
              id={domId('uri-review')} role="option" tabindex="-1" aria-selected={active?.id === 'uri-review'}
              class={rowClass('uri-review')}
              onclick={() => onuri({ review: true })} onkeydown={() => {}}
            >
              {#if detected.direct}
                <Icon name="sliders-horizontal" class={cn(MARK, 'text-muted-foreground')} />
                <span class="min-w-0 flex-1 truncate text-ui">Name it or change settings first</span>
              {:else}
                <DbIcon id={detected.type} class={cn(MARK, engineTint(detected.type))} />
                <span class="shrink-0 text-ui font-medium">Continue with {detected.label}</span>
                <span class="min-w-0 flex-1 truncate font-mono text-ui-xs text-muted-foreground group-[.on]:text-foreground/80">{uriTarget(detected.uri)}</span>
              {/if}
            </div>
          {/if}

          {#if savedGroups.length}
            <div role="group" aria-label="Connections">
              {#each savedGroups as g (g.kind)}
                {#if g.kind || searching}<h3 class={HEAD}>{g.kind || 'Connections'}</h3>{/if}
                {#each g.rows as r (r.conn.id)}{@render savedRow(r)}{/each}
              {/each}
            </div>
          {/if}
          {#if localRows.length}
            <div role="group" aria-label="Running on this computer">
              {#if searching}<h3 class={HEAD}>On this computer</h3>{/if}
              {#each localRows as t (t.id)}{@render localRow(t)}{/each}
            </div>
          {/if}
          {#if engineRows.length}
            <div role="group" aria-label={view === 'providers' ? 'Sign in to a provider' : 'New connection'}>
              {#if searching}<h3 class={HEAD}>New connection</h3>{/if}
              {@render engineGrid(engineRows)}
            </div>
          {/if}

          {#if view === 'saved' && !saved.length}
            {@render empty('No saved connections', 'A database you connect to is kept here, one click away.')}
          {:else if view === 'docker' && !docker.length}
            {#if scanning}{@render empty('Looking for containers', 'Running databases show up here on their own.')}
            {:else}{@render empty('No databases running in Docker', 'Start a container with a published port, then look again.')}{/if}
          {:else if view === 'machine' && !machine.length}
            {#if scanning}{@render empty('Looking for databases', 'Servers and local studios on this machine show up here.')}
            {:else}{@render empty('No databases running on this machine', 'Start Postgres, MySQL or Redis here, then look again.')}{/if}
          {:else if searching && !options.length && !hint}
            {@render empty(`Nothing matches "${query.trim()}"`, 'Try a name, a host or an engine, or paste a whole connection string.')}
          {/if}
        </div>
      {/snippet}
    </ContextMenu.Trigger>
    <ContextMenu.Content class="min-w-52">
      {#if menuFor?.saved}
        {@const conn = menuFor.saved.conn}
        {@const t = localForSaved(conn.id)}
        {#if conn.id === currentId && !currentLost}
          <ContextMenu.Item onSelect={() => ondisconnect()}><Icon name="unplug" /> Disconnect</ContextMenu.Item>
        {:else}
          <ContextMenu.Item onSelect={() => onconnect(conn)}><Icon name="plug" /> Connect</ContextMenu.Item>
        {/if}
        <ContextMenu.Item onSelect={() => onedit(conn)}><Icon name="pencil" /> Edit</ContextMenu.Item>
        <ContextMenu.Item onSelect={() => oncopyurl(conn)}><Icon name="link-2" /> Copy connection URL</ContextMenu.Item>
        {#if t}{@render dockerItems(t)}{/if}
        <ContextMenu.Separator />
        <ContextMenu.Item variant="destructive" onSelect={() => onremove(conn)}><Icon name="trash-2" /> Delete</ContextMenu.Item>
      {:else if menuFor?.local}
        {@const t = menuFor.local}
        <ContextMenu.Item disabled={!t.conn} onSelect={() => openLocal(t)}><Icon name="plug" /> Connect</ContextMenu.Item>
        <ContextMenu.Item disabled={!t.conn} onSelect={() => onlocalcopy(t)}><Icon name="link-2" /> Copy connection URL</ContextMenu.Item>
        {#if t.container}{@render dockerItems(t)}{/if}
      {/if}
    </ContextMenu.Content>
  </ContextMenu.Root>

  {#snippet bar()}
    <button
      type="button"
      title="Open a SQLite or DuckDB file"
      class={PILL}
      onclick={onbrowse}
    ><Icon name="folder-open" class="size-3.5 shrink-0" />Open a file</button>
    <button
      type="button"
      title="Create an empty SQLite database file and open it"
      class={PILL}
      onclick={onnewfile}
    ><Icon name="plus" class="size-3.5 shrink-0" />New SQLite file</button>
    <span class="flex-1"></span>
    {#if view === 'docker' || view === 'machine'}
      <button
        type="button" disabled={scanning}
        title="Look again ({comboTitle('Mod+R')})" aria-label={scanning ? 'Looking for local databases' : 'Look for local databases again'}
        class={cn(ROUND, 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground')}
        onclick={onrescan}
      ><Icon name="refresh-cw" class={cn('size-4 shrink-0', scanning && 'animate-spin')} /></button>
    {/if}
    <button
      type="button" disabled={!active || !!busyId}
      title={active?.label}
      class={SUBMIT_PILL}
      onclick={() => active?.run()}
    >{active?.verb ?? 'Connect'}{#if busyId}<Icon name="loader-2" class="size-3.5 shrink-0 animate-spin" />{:else}<CornerDownLeft class="size-3.5 shrink-0 opacity-60" />{/if}</button>
  {/snippet}

  {#snippet strip()}
    {#if currentName}
      <span class={cn('size-1.5 shrink-0 rounded-full', currentLost ? 'bg-destructive' : 'bg-success')} aria-hidden="true"></span>
      <span class="-ms-1 min-w-0 truncate text-ui-xs text-muted-foreground">{currentLost ? `${currentName} is not responding` : `Connected to ${currentName}`}</span>
      <button
        type="button"
        class="-ms-1 inline-flex h-7 shrink-0 items-center rounded-md px-2 text-ui-xs font-medium text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        onclick={() => ondisconnect()}
      >Disconnect</button>
    {:else}
      <!-- With no connection open there is no sidebar, and so no update button. -->
      <p class="flex min-w-0 items-center gap-2 text-ui-xs text-muted-foreground">
        {#if appVersion}<span class="tabular-nums">v{appVersion}</span><span aria-hidden="true">·</span>{/if}
        <button
          type="button" disabled={checkingUpdate}
          class="rounded-sm outline-none hover:text-foreground disabled:pointer-events-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          onclick={oncheckupdates}
        >{checkingUpdate ? 'Checking' : 'Check for updates'}</button>
      </p>
    {/if}
    <button
      type="button" aria-pressed={view === 'new'}
      class={STRIP_PILL}
      onclick={() => show(view === 'new' && saved.length ? 'saved' : 'new')}
    ><Icon name="plus" class="size-3.5 shrink-0" />New connection</button>
  {/snippet}

  {#snippet sources()}
    <ConnectSources value={view} counts={{ saved: saved.length, docker: docker.length, machine: machine.length }} onpick={show} />
  {/snippet}
</ConnectCard>
</div>

<style>
  /* The last few pixels fade, so a row cut by the edge reads as more to scroll. */
  .results { mask-image: linear-gradient(to bottom, #000 calc(100% - 0.75rem), transparent); }
  /* A card at the top is as close to the edge, and has smoke. */
  .results.cards { mask-image: linear-gradient(to bottom, transparent, #000 0.5rem calc(100% - 0.75rem), transparent); }
</style>
