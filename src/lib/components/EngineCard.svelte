<script>
  /**
   * One engine or provider in the connect page's grid: a flat fill with no border.
   * The highlighted one is a lighter fill, like a highlighted row.
   */
  import DbIcon from './DbIcon.svelte'
  import { engineTint } from '$lib/engine-tint.js'
  import { cn } from '$lib/utils.js'

  /**
   * @type {{
   *   id: string, engine: { value: string, label: string, beta?: boolean, provider?: boolean, runs?: string, signedIn?: boolean },
   *   on?: boolean, onpick?: () => void,
   * }}
   */
  let { id, engine, on = false, onpick = () => {} } = $props()
</script>

<div
  {id} role="option" tabindex="-1" aria-selected={on}
  class={cn('card group flex min-w-0 cursor-pointer items-center outline-none', engine.runs ? 'h-14 gap-3 px-3.5' : 'h-11 gap-2.5 px-3', on && 'on')}
  onclick={onpick} onkeydown={() => {}}
>
  <DbIcon id={engine.value} class={cn('shrink-0', engine.runs ? 'size-5' : 'size-4.5', engineTint(engine.value))} />
  <span class="flex min-w-0 flex-1 flex-col">
    <span class="flex min-w-0 items-baseline gap-1.5"><span class={cn('truncate text-ui', engine.runs && 'font-medium')}>{engine.label}</span>{#if engine.beta}<span class="shrink-0 text-ui-2xs text-muted-foreground">Beta</span>{/if}</span>
    {#if engine.runs}<span class="truncate text-ui-xs text-muted-foreground group-[.on]:text-foreground/80">{engine.runs}</span>{/if}
  </span>
  <!-- The dot is the only thing a sign-in changes. A count of databases here
       changed under the pointer each time a page was visited. -->
  {#if engine.signedIn}
    <svg viewBox="0 0 6 6" class="size-1.5 shrink-0 text-success" aria-hidden="true"><circle cx="3" cy="3" r="3" fill="currentColor" /></svg>
    <span class="sr-only">Signed in</span>
  {/if}
</div>

<style>
  .card { border-radius: 12px; background: color-mix(in oklab, var(--foreground) 4%, transparent); }
  .card.on { background: color-mix(in oklab, var(--foreground) 9%, transparent); }
  :global(.dark) .card { background: color-mix(in oklab, var(--foreground) 4.5%, transparent); }
  :global(.dark) .card.on { background: color-mix(in oklab, var(--foreground) 12%, transparent); }
  /* The fills are flat colours, which this mode drops. */
  @media (forced-colors: active) { .card.on { outline: 2px solid Highlight; } }
</style>
