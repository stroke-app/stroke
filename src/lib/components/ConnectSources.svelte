<script>
  /**
   * Where a database can come from, as four tiles under the connect card. They
   * are the card's tabs: the one that is lit is what its list shows.
   */
  import Icon from './Icon.svelte'
  import DbIcon from './DbIcon.svelte'
  import { comboTitle } from '$lib/shortcuts.js'
  import { cn } from '$lib/utils.js'

  /** @typedef {'saved' | 'docker' | 'machine' | 'providers'} Source */
  let {
    /** The lit tile; anything else lights none. */
    value = '',
    /** @type {Partial<Record<Source, number>>} */
    counts = {},
    onpick = (/** @type {Source} */ _id) => {},
  } = $props()

  /** @type {{ id: Source, label: string }[]} */
  const SOURCES = [
    { id: 'saved', label: 'Connections' },
    { id: 'docker', label: 'Docker' },
    { id: 'machine', label: 'This machine' },
    { id: 'providers', label: 'Providers' },
  ]
</script>

<div role="tablist" aria-label="Where to look" class="grid w-full grid-cols-4">
  {#each SOURCES as s, i (s.id)}
    {@const on = value === s.id}
    {@const n = counts[s.id] ?? 0}
    <button
      type="button" role="tab" aria-selected={on} aria-controls="connect-results" aria-keyshortcuts="Control+{i + 1} Meta+{i + 1}"
      class={cn('group flex min-w-0 flex-col items-center gap-2.5 rounded-lg py-2 text-ui-sm outline-none focus-visible:outline-2 focus-visible:outline-ring', on ? 'text-foreground' : 'text-muted-foreground hover:text-foreground')}
      onclick={() => onpick(s.id)}
    >
      <span class={cn('tile relative grid size-13 place-items-center rounded-2xl border transition-[scale] duration-[120ms] ease-[var(--ease-out)] group-active:scale-[0.97]', on ? 'on border-foreground/25' : 'border-border/70')}>
        {#if s.id === 'docker'}<DbIcon id="docker" class="size-6" />
        {:else if s.id === 'saved'}<Icon name="database" class="size-5.5" />
        {:else if s.id === 'machine'}<Icon name="laptop" class="size-5.5" />
        {:else}<Icon name="cloud" class="size-5.5" />{/if}
        {#if n}
          <span class="absolute -end-1.5 -top-1.5 grid h-5 min-w-5 place-items-center rounded-full count px-1.5 text-ui-2xs font-medium tabular-nums text-foreground">{n > 99 ? '99+' : n}</span>
        {/if}
      </span>
      <span class="flex max-w-full items-baseline gap-1.5 whitespace-nowrap px-1"><span class="min-w-0 truncate">{s.label}</span><span class="shrink-0 text-ui-2xs text-muted-foreground" aria-hidden="true">{comboTitle(`Mod+${i + 1}`)}</span></span>
    </button>
  {/each}
</div>

<style>
  /* Light: the tiles lie flat on the page and the open one is a white key. Dark:
     all four are raised and the open one is lit. */
  .tile { background: color-mix(in oklab, var(--foreground) 3%, var(--background)); }
  .tile.on { background: var(--popover); box-shadow: 0 1px 2px color-mix(in oklab, var(--foreground) 14%, transparent), 0 6px 14px -6px color-mix(in oklab, var(--foreground) 24%, transparent); }
  .count { background: color-mix(in oklab, var(--foreground) 12%, var(--background)); box-shadow: 0 0 0 2px var(--page, var(--background)); }
  :global(.dark) .tile { background: linear-gradient(to bottom, color-mix(in oklab, var(--foreground) 7%, var(--popover)), var(--popover)); box-shadow: var(--rim), var(--elevate-2); }
  :global(.dark) .tile.on { background: linear-gradient(to bottom, color-mix(in oklab, var(--foreground) 20%, var(--popover)), color-mix(in oklab, var(--foreground) 11%, var(--popover))); }
  :global(.dark) .count { background: color-mix(in oklab, var(--foreground) 16%, var(--background)); }
</style>
