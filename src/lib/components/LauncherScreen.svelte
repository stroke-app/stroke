<script>
  import { tx } from '$lib/i18n.js'
  // The window with no database open and the connect page closed: the last
  // connections, one click back to work, in that page's own card. It takes what
  // it shows and calls back for what it opens.
  import ConnectCard from './ConnectCard.svelte'
  import ConnectSources from './ConnectSources.svelte'
  import Kbd from './Kbd.svelte'
  import DbIcon from './DbIcon.svelte'
  import Icon from './Icon.svelte'
  import { cn } from '$lib/utils.js'
  import { engineTint } from '$lib/engine-tint.js'
  import { ago } from '$lib/plugins/extensions/id-decoder.js'
  import { engineId, providerOf } from '$lib/connection-provider.js'
  import { engineLabel } from '$lib/db-capabilities.js'

  let {
    /** @type {import('$lib/stores/connections.js').SavedConnection[]} */
    savedConnections = [],
    /** A dialog owns the window: the button does not take focus. */
    dialogOpen = false,
    appVersion = '',
    checkingUpdate = false,
    /** New connection, optionally for one engine. @type {(engine: string | null) => void} */
    onnew = () => {},
    /** The connect page on one of its tabs; 'new' lists every engine. */
    ontab = (/** @type {string} */ _tab) => {},
    /** @type {(conn: any) => void} */
    onopen = () => {},
    oncheckupdates = () => {},
    /** @type {(url: string) => void} */
    onopenlink = () => {},
    /** A database file in one step. @type {(how: 'new' | 'open') => void} */
    onfiledb = () => {},
  } = $props()

  /** The last six connections actually opened. */
  const recentConnections = $derived(
    savedConnections.filter((c) => c.lastConnectedAt).sort((a, b) => (b.lastConnectedAt ?? 0) - (a.lastConnectedAt ?? 0)).slice(0, 6),
  )

  /** "Postgres · shop", "SQLite · app.db": the engine, then the database or where it lives. @param {import('$lib/stores/connections.js').SavedConnection} c */
  function welcomeTarget(c) {
    const x = /** @type {any} */ (c)
    let where = x.database || ''
    if (x.filePath) where = x.filePath === ':memory:' ? 'in memory' : String(x.filePath).split(/[\\/]/).pop() ?? ''
    else if (!where && x.host) where = `${x.host}${x.port ? `:${x.port}` : ''}`
    else if (!where && x.url) { try { where = new URL(String(x.url).replace(/^libsql:/, 'https:')).host } catch { /* the engine alone will do */ } }
    return [engineLabel(engineId(c)), where].filter(Boolean).join(' · ')
  }

  /** @type {HTMLElement | null} */
  let connectBtn = $state(null)
  // The field starts with focus: Enter opens the page and Tab walks the rows.
  // Skipped while a dialog owns the window.
  $effect(() => {
    if (dialogOpen || !connectBtn) return
    connectBtn.focus({ preventScroll: true })
  })

  const ROW = 'flex h-10 w-full min-w-0 items-center gap-3 rounded-lg px-3 text-left outline-none hover:bg-foreground/[0.05] focus-visible:bg-primary/12 dark:focus-visible:bg-primary/30 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring'
  const PILL = 'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-foreground/12 ps-2.5 pe-3.5 text-ui-sm text-muted-foreground outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring'
</script>

<!-- The same card as the connect page, so opening that page only puts the
     cursor in the field. -->
<ConnectCard>
  {#snippet field()}
    <button
      type="button"
      bind:this={connectBtn}
      class="flex h-15 w-full cursor-text items-center gap-3 ps-5 pe-3 text-left text-ui-lg text-muted-foreground outline-none"
      onclick={() => onnew(null)}
    >
      <Icon name="search" class="size-4.5 shrink-0" />
      <span class="min-w-0 truncate">{$tx('launch.search', 'Search, or paste a connection string')}</span>
    </button>
  {/snippet}

  <div class="results overflow-y-auto overscroll-contain px-2 pb-2">
    {#if recentConnections.length}
      <h2 class="sr-only">{$tx('sidebar.recent', 'Recent')}</h2>
      <ul>
        {#each recentConnections as conn (conn.id)}
          {@const slot = savedConnections.indexOf(conn) + 1}
          <li>
            <button type="button" class={cn(ROW, 'group')} onclick={() => onopen(conn)}>
              <DbIcon id={providerOf(conn) ?? engineId(conn)} class={cn('size-4.5 shrink-0', engineTint(providerOf(conn) ?? engineId(conn)))} />
              <span class="min-w-0 shrink truncate text-ui font-medium">{conn.name}</span>
              <span class="min-w-0 flex-1 truncate text-ui-xs text-muted-foreground">{welcomeTarget(conn)}</span>
              <span class="shrink-0 text-ui-xs tabular-nums text-muted-foreground group-hover:hidden group-focus-visible:hidden">{ago(conn.lastConnectedAt ?? 0)}</span>
              <span class="hidden shrink-0 group-hover:inline-flex group-focus-visible:inline-flex">
                {#if slot > 0 && slot <= 9}<Kbd command={`connection.switchTo.${slot}`} size="sm" />{:else}<span class="text-ui-2xs">{$tx('connection.connect', 'Connect')}</span>{/if}
              </span>
            </button>
          </li>
        {/each}
      </ul>
    {:else}
      <!-- Nothing to go back to yet: each engine opens its own form. -->
      <h2 class="sr-only">{$tx('launch.startWith', 'Start with')}</h2>
      <div class="grid grid-cols-2 gap-x-1 sm:grid-cols-3">
        {#each [['postgres','PostgreSQL'],['mysql','MySQL'],['sqlite','SQLite'],['mongodb','MongoDB'],['redis','Redis'],['d1','Cloudflare D1']] as [id, label] (id)}
          <button type="button" title="New {label} connection" class={ROW} onclick={() => onnew(id)}>
            <DbIcon {id} class={cn('size-4.5 shrink-0', engineTint(id))} />
            <span class="truncate text-ui">{label}</span>
          </button>
        {/each}
      </div>
    {/if}
  </div>

  {#snippet bar()}
    <!-- A local file needs no form: pick where it goes (or which one) and it opens. -->
    <button type="button" class={PILL} title={$tx('launch.newSqlite.title', 'Create an empty SQLite database file and open it')} onclick={() => onfiledb('new')}>
      <Icon name="plus" class="size-3.5 shrink-0" />{$tx('cmd.New SQLite database', 'New SQLite database')}
    </button>
    <button type="button" class={PILL} title={$tx('launch.openFile.title', 'Open a SQLite or DuckDB file')} onclick={() => onfiledb('open')}>
      <Icon name="folder-open" class="size-3.5 shrink-0" />{$tx('launch.openFile', 'Open file…')}
    </button>
    <span class="flex-1"></span>
    <Kbd command="palette.open" size="sm" class="pe-2" />
  {/snippet}

  {#snippet strip()}
    <!-- The version and a way to check for a newer one: with no connection open
         there is no sidebar, and so no update button. -->
    <p class="flex min-w-0 items-center gap-2 text-ui-xs text-muted-foreground">
      {#if appVersion}<span class="tabular-nums">v{appVersion}</span><span aria-hidden="true">·</span>{/if}
      <button
        type="button"
        disabled={checkingUpdate}
        class="rounded-sm outline-none hover:text-foreground disabled:pointer-events-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        onclick={oncheckupdates}
      >{checkingUpdate ? $tx('launch.checking', 'Checking') : $tx('launch.checkUpdates', 'Check for updates')}</button>
    </p>
    <button type="button" class="ms-auto inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-foreground/15 bg-foreground/[0.06] ps-3 pe-4 text-ui-sm font-medium text-foreground outline-none hover:bg-foreground/[0.11] aria-pressed:bg-foreground/15 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring" onclick={() => ontab('new')}>
      <Icon name="plus" class="size-3.5 shrink-0" />{$tx('launch.newConnection', 'New connection')}
    </button>
  {/snippet}

  {#snippet sources()}
    <ConnectSources value="saved" counts={{ saved: savedConnections.length }} onpick={ontab} />
  {/snippet}
</ConnectCard>

<style>
  .results { height: var(--list-h); }
</style>
