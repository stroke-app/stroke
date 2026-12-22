<script>
  /**
   * First-run tour: what Stroke is, signing in, the first database. It is the
   * connect page's own card, at the same place and size on every step, so the
   * last step turns into the connect page without anything moving.
   *
   * Stroke needs no account: signing in is offered, never required.
   */
  import { fade } from 'svelte/transition'
  import CornerDownLeft from '@lucide/svelte/icons/corner-down-left'
  import Icon from './Icon.svelte'
  import Kbd from './Kbd.svelte'
  import DbIcon from './DbIcon.svelte'
  import ConnectPage from './ConnectPage.svelte'
  import ConnectCard from './ConnectCard.svelte'
  import EngineCard from './EngineCard.svelte'
  import AccountSignInButtons from './AccountSignInButtons.svelte'
  import AccountAvatar from './AccountAvatar.svelte'
  import { PILL, SUBMIT_PILL } from './connect-pills.js'
  import { nextInGrid } from '$lib/connect-search.js'
  import { engineTint } from '$lib/engine-tint.js'
  import { motionReduced } from '$lib/panel-motion.js'
  import { cn } from '$lib/utils.js'
  import { account, signIn, signInState } from '$lib/stores/account.js'

  let {
    open = $bindable(false),
    /** The connect page is what is under the tour: the title bar stays over both. */
    home = true,
    /** Go to the connect page, with an engine's own page open when one was picked. */
    onconnect = (/** @type {string} */ _engine) => {},
    onsample = () => {},
  } = $props()

  const KEY = 'stroke:onboarded'
  const TOTAL = 3
  let step = $state(1)

  const isMac = typeof document !== 'undefined' && document.documentElement.dataset.os === 'macos'

  /** What the connect page can open, as marks under the card. */
  const ENGINES = [
    ['postgres', 'Postgres'], ['mysql', 'MySQL'], ['sqlite', 'SQLite'], ['mssql', 'SQL Server'], ['oracle', 'Oracle'],
    ['duckdb', 'DuckDB'], ['clickhouse', 'ClickHouse'], ['mongodb', 'MongoDB'], ['redis', 'Redis'], ['dynamodb', 'DynamoDB'],
    ['elasticsearch', 'Elasticsearch'], ['cassandra', 'Cassandra'], ['neo4j', 'Neo4j'], ['d1', 'Cloudflare D1'], ['supabase', 'Supabase'],
    ['neon', 'Neon'], ['planetscale', 'PlanetScale'], ['turso', 'Turso'],
  ]

  /** Each card shows a small picture of the thing it names. */
  const FEATURES = [
    { id: 'rows', title: 'Browse and edit rows', desc: 'Filter, sort and edit like a spreadsheet.' },
    { id: 'sql', title: 'Write SQL', desc: 'Tabs, completion from your schema, history.' },
    { id: 'ai', title: 'Ask AI', desc: 'Write queries and fix errors with any model.' },
  ]
  const SYNC_POINTS = [
    { id: 'backups', title: 'Scheduled backups', desc: 'Copies of a database, kept in the cloud.' },
    { id: 'sync', title: 'Encrypted sync', desc: 'Connections on each of your computers.' },
    { id: 'queries', title: 'Saved queries', desc: 'Write one here, open it there.' },
  ]
  const ROWS = [['1', 'Ada', 'pro'], ['2', 'Grace', 'team'], ['3', 'Linus', 'free'], ['4', 'Margaret', 'pro']]

  /** The databases most people start with. */
  const FIRST = [
    { value: 'postgres', label: 'PostgreSQL', runs: 'Local or hosted' },
    { value: 'mysql', label: 'MySQL', runs: 'Local or hosted' },
    { value: 'sqlite', label: 'SQLite', runs: 'A file' },
    { value: 'mongodb', label: 'MongoDB', runs: 'Local or Atlas' },
    { value: 'redis', label: 'Redis', runs: 'Local or hosted' },
    { value: 'duckdb', label: 'DuckDB', runs: 'A file' },
    { value: 'supabase', label: 'Supabase', runs: 'Sign in' },
    { value: 'neon', label: 'Neon', runs: 'Sign in' },
    { value: 'd1', label: 'Cloudflare D1', runs: 'Sign in' },
  ]
  let picked = $state(FIRST[0].value)

  const KEYS = [
    { combo: 'Mod+K', label: 'Commands' },
    { combo: 'Mod+P', label: 'Find a table' },
  ]

  const signedIn = $derived(!!$account?.signed_in)
  const user = $derived($account?.user ?? null)
  const title = $derived(step === 1 ? 'Welcome to Stroke' : step === 2 ? (signedIn ? "You're signed in" : 'Take it with you') : 'Add your first database')

  function next() { step = Math.min(step + 1, TOTAL) }
  function back() { step = Math.max(step - 1, 1) }

  function finish() {
    try { localStorage.setItem(KEY, '1') } catch {}
    open = false
  }
  /** Leave for the connect page. @param {string} [engine] */
  function connect(engine = '') {
    finish()
    onconnect(engine)
  }
  function trySample() {
    finish()
    onsample()
  }
  /** Signing in is under way in the browser, or it failed. */
  const signingIn = $derived(!signedIn && ($signInState.phase === 'waiting' || $signInState.phase === 'error'))
  async function startSignIn() {
    if ((await signIn(null)) && step === 2) next()
  }
  /** The main button, and Enter. */
  function forward() {
    if (step === TOTAL) connect(picked)
    else if (step === 2 && !signedIn && !signingIn) void startSignIn()
    else next()
  }

  /** @type {HTMLElement | null} */
  let gridEl = $state(null)
  /** @param {'up' | 'down' | 'left' | 'right'} dir */
  function move(dir) {
    const cells = [...(gridEl?.querySelectorAll('[role="option"]') ?? [])].map((el) => el.getBoundingClientRect())
    const at = FIRST.findIndex((e) => e.value === picked)
    const to = nextInGrid(cells, at, dir)
    if (to === at && dir === 'left') back()
    else if (to >= 0) picked = FIRST[to].value
  }

  /** @param {KeyboardEvent} e */
  function onWindowKeydown(e) {
    if (!open || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return
    const at = /** @type {HTMLElement | null} */ (e.target instanceof HTMLElement ? e.target : null)
    if (e.key === 'Escape') { e.preventDefault(); finish(); return }
    // A focused button does its own Enter, and a field keeps its arrow keys.
    if (at?.closest('input, textarea')) return
    if (e.key === 'Enter') { if (!at?.closest('button, a')) { e.preventDefault(); forward() } }
    else if (step === TOTAL && e.key.startsWith('Arrow')) { e.preventDefault(); move(/** @type {any} */ (e.key.slice(5).toLowerCase())) }
    else if (e.key === 'ArrowRight') next()
    else if (e.key === 'ArrowLeft') back()
  }

  /** The page has the focus, so Tab starts in it and not in what is underneath. @param {HTMLElement} el */
  const takeFocus = (el) => el.focus({ preventScroll: true })

  // Keep the app's global hotkeys from firing behind the overlay; native
  // editing combos still work.
  $effect(() => {
    if (!open) return
    /** @param {KeyboardEvent} e */
    function blockAppHotkeys(e) {
      const mod = e.metaKey || e.ctrlKey
      if (!mod && !e.altKey) return
      const k = e.key.toLowerCase()
      if (mod && !e.altKey && ['c', 'v', 'x', 'a', 'z', 'y'].includes(k)) return
      e.stopImmediatePropagation()
    }
    window.addEventListener('keydown', blockAppHotkeys, { capture: true })
    return () => window.removeEventListener('keydown', blockAppHotkeys, { capture: true })
  })
</script>

<svelte:window onkeydown={onWindowKeydown} />

{#snippet picture(/** @type {string} */ id)}
  {#if id === 'rows'}
    <div class="grid grid-cols-[1.5rem_1fr_3.25rem] font-mono text-ui-2xs">
      {#each ROWS as row, y (y)}
        {#each row as cell, x (x)}
          <span class={cn('flex h-6 items-center border-e border-b border-foreground/[0.07] px-2', x === 0 ? 'justify-center px-0 text-muted-foreground' : 'text-foreground/80', y === 1 && x === 2 && 'rounded-sm text-foreground outline-1 -outline-offset-1 outline-primary')}>{cell}{#if y === 1 && x === 2}<i class="ms-px h-3 w-px bg-primary"></i>{/if}</span>
        {/each}
      {/each}
    </div>
  {:else if id === 'sql'}
    <div class="flex flex-col gap-1.5 p-3 font-mono text-ui-2xs text-foreground/80">
      <span><b>select</b> name, plan</span>
      <span><b>from</b> users</span>
      <span class="flex"><b>where</b>&nbsp;pl<i class="ms-px h-3.5 w-px bg-primary"></i></span>
      <span class="ms-10 -mt-0.5 flex w-fit items-center gap-1.5 rounded-md border border-foreground/12 bg-popover px-2 py-1 text-foreground">plan <em>text</em></span>
    </div>
  {:else if id === 'ai'}
    <div class="flex flex-col gap-2 p-3 text-ui-2xs">
      <span class="ms-auto rounded-lg rounded-br-sm bg-foreground/10 px-2 py-1 text-foreground">Who is on the pro plan?</span>
      <span class="flex items-start gap-1.5 text-foreground/80"><Icon name="sparkles" class="mt-px size-3 shrink-0 text-primary" />Ada and Margaret.</span>
      <span class="ms-4.5 w-fit rounded-md border border-foreground/12 px-1.5 py-0.5 font-mono text-muted-foreground">plan = 'pro'</span>
    </div>
  {:else if id === 'backups'}
    <div class="flex flex-col text-ui-2xs">
      {#each ['Today', 'Yesterday', 'Monday', 'Sunday'] as day (day)}
        <span class="flex h-6 items-center gap-2 border-b border-foreground/[0.07] px-3 text-foreground/80"><Icon name="check" class="size-3 shrink-0 text-success" />{day}<span class="ms-auto tabular-nums text-muted-foreground">02:00</span></span>
      {/each}
    </div>
  {:else if id === 'sync'}
    <div class="flex h-full items-center justify-center gap-2 text-foreground/80">
      <Icon name="laptop" class="size-7 shrink-0" />
      <span class="w-4 border-t border-dashed border-foreground/30"></span>
      <span class="grid size-7 place-items-center rounded-full border border-foreground/12 bg-foreground/[0.06]"><Icon name="lock" class="size-3.5 shrink-0 text-primary" /></span>
      <span class="w-4 border-t border-dashed border-foreground/30"></span>
      <Icon name="laptop" class="size-7 shrink-0" />
    </div>
  {:else}
    <div class="flex flex-col gap-1.5 p-3 text-ui-2xs">
      {#each ['Active users', 'Orders by month', 'Slow queries'] as q (q)}
        <span class="flex h-6 items-center gap-2 rounded-md bg-foreground/[0.06] px-2 text-foreground/80"><Icon name="bookmark" class="size-3 shrink-0 text-muted-foreground" />{q}</span>
      {/each}
    </div>
  {/if}
{/snippet}

{#snippet cards(/** @type {{ id: string, title: string, desc: string }[]} */ list)}
  <ul class="grid flex-1 grid-cols-3 gap-2 pb-1">
    {#each list as p (p.id)}
      <li class="flex min-w-0 flex-col overflow-hidden rounded-xl bg-foreground/[0.04] dark:bg-foreground/[0.045]">
        <div class="picture min-h-24 flex-1 overflow-hidden" aria-hidden="true">{@render picture(p.id)}</div>
        <div class="flex flex-col gap-1 p-3">
          <span class="truncate text-ui font-medium text-foreground">{p.title}</span>
          <span class="min-h-[2lh] text-ui-xs text-muted-foreground text-pretty">{p.desc}</span>
        </div>
      </li>
    {/each}
  </ul>
{/snippet}

{#if open}
  <!-- As high as the connect page without its status bar, or a small window would
       show the logo here and not there. Over the connect page and under its title bar (z-20), or over an open
       database and under menus and dialogs (z-50). -->
  <div
    use:takeFocus tabindex="-1" role="dialog" aria-label="Welcome to Stroke"
    class={cn('fixed inset-x-0 bottom-0 flex bg-background text-foreground outline-none', home ? 'z-[15]' : 'z-[45]')}
    style="top: {home || isMac ? '0px' : 'var(--app-titlebar-h, 38px)'}; padding-bottom: var(--app-statusbar-h, 0px); --page-h: calc(100vh - var(--app-statusbar-h, 0px));"
    out:fade={{ duration: motionReduced() ? 0 : 160 }}
  >
    {#if isMac && !home}<div class="absolute inset-x-0 top-0 z-10 h-(--app-titlebar-h)" data-tauri-drag-region></div>{/if}
    <ConnectPage>
      <ConnectCard>
        {#snippet field()}
          <div class="flex h-15 shrink-0 items-center gap-3 px-5">
            <h1 class="min-w-0 flex-1 truncate text-ui-xl font-semibold tracking-tight">{title}</h1>
            <span class="flex shrink-0 items-center gap-1.5" role="img" aria-label="Step {step} of {TOTAL}">
              {#each { length: TOTAL } as _, i (i)}
                <span class={cn('h-1.5 rounded-full', i + 1 === step ? 'w-5 bg-foreground' : 'w-1.5 bg-foreground/20')}></span>
              {/each}
            </span>
          </div>
        {/snippet}

        <div class="min-h-0 flex-1">
          {#key step}
            <div class="flex h-full flex-col gap-4 overflow-y-auto overscroll-contain px-5 pb-2" in:fade={{ duration: motionReduced() ? 0 : 160 }}>
              {#if step === 1}
                <p class="max-w-[56ch] text-ui text-muted-foreground text-pretty">One fast app for all of your databases.</p>
                {@render cards(FEATURES)}
              {:else if step === 2}
                <p class="max-w-[56ch] text-ui text-muted-foreground text-pretty">
                  {signedIn ? 'Sync, cloud backups and shares are ready on this device.' : 'A free account adds these. The app works without one.'}
                </p>
                {#if signedIn}
                  <!-- `user` can be missing while the profile is still loading (or
                       the backend is local); this still says that it worked. -->
                  <div class="flex flex-1 flex-col items-center justify-center gap-3 pb-6 text-center">
                    {#if user}<AccountAvatar {user} class="size-12" />
                    {:else}<Icon name="check" class="size-8 shrink-0 text-success" />{/if}
                    <span class="flex max-w-full flex-col gap-0.5">
                      <span class="truncate text-ui-lg font-medium">{user?.name || user?.email || 'Stroke account'}</span>
                      <span class="truncate text-ui-sm text-muted-foreground">{user?.name && user?.email ? user.email : 'Signed in'}</span>
                    </span>
                  </div>
                {:else if signingIn}
                  <div class="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center pb-6"><AccountSignInButtons onsignedin={next} /></div>
                {:else}
                  {@render cards(SYNC_POINTS)}
                {/if}
              {:else}
                <p class="max-w-[56ch] text-ui text-muted-foreground text-pretty">Pick one to set it up. The next page has all the others.</p>
                <!-- svelte-ignore a11y_no_static_element_interactions -->
                <div
                  bind:this={gridEl} role="listbox" aria-label="Databases" tabindex="-1" class="grid grid-cols-3 gap-2 outline-none"
                  onpointermove={(e) => {
                    const id = /** @type {HTMLElement} */ (e.target).closest?.('[role="option"]')?.id.slice('first-'.length)
                    if (id && id !== picked && (e.movementX || e.movementY)) picked = id
                  }}
                >
                  {#each FIRST as e (e.value)}
                    <EngineCard id="first-{e.value}" engine={e} on={picked === e.value} onpick={() => connect(e.value)} />
                  {/each}
                </div>
              {/if}
            </div>
          {/key}
        </div>

        {#snippet bar()}
          <button type="button" class={cn(PILL, step === 1 && 'invisible')} onclick={back}><Icon name="chevron-left" class="size-3.5 shrink-0" />Back</button>
          {#if step === TOTAL}
            <button type="button" class={PILL} onclick={trySample}><Icon name="flask-conical" class="size-3.5 shrink-0" />Try a sample database</button>
          {/if}
          <span class="flex-1"></span>
          {#if step === 2 && !signedIn && !signingIn}<button type="button" class={cn(PILL, 'px-3.5')} onclick={next}>Not now</button>{/if}
          <button type="button" class={SUBMIT_PILL} onclick={forward}>
            {step === 1 ? 'Get started' : step === 2 ? (signedIn ? 'Continue' : signingIn ? 'Skip' : 'Sign in') : 'Set up'}<CornerDownLeft class="size-3.5 shrink-0 opacity-60" />
          </button>
        {/snippet}

        {#snippet strip()}
          <button
            type="button"
            class="-ms-2 inline-flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-ui-xs text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            onclick={finish}
          >Skip the tour <Kbd combo="Escape" size="sm" /></button>
          <span class="flex-1"></span>
          {#each KEYS as k (k.combo)}
            <span class="flex shrink-0 items-center gap-2 pe-2 text-ui-xs text-muted-foreground">{k.label} <Kbd combo={k.combo} size="sm" /></span>
          {/each}
        {/snippet}

        {#snippet sources()}
          <ul class="mx-auto grid w-fit grid-cols-9 gap-x-6 gap-y-4" aria-label="Databases Stroke opens">
            {#each ENGINES as [id, name] (id)}
              <li title={name}><DbIcon {id} class={cn('size-5 shrink-0', engineTint(id))} /><span class="sr-only">{name}</span></li>
            {/each}
          </ul>
        {/snippet}
      </ConnectCard>
    </ConnectPage>
  </div>
{/if}

<style>
  /* The page's own colour, so a picture reads as a window in the card. */
  .picture { background: color-mix(in oklab, var(--background) 65%, transparent); }
  .picture b { font-weight: 500; color: var(--primary); }
  .picture em { font-style: normal; color: var(--muted-foreground); }
  .picture i { display: inline-block; }
</style>
