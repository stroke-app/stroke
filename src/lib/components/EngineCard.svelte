<script>
  /**
   * One engine or provider in the connect page's grid. The highlighted card's
   * border takes the engine's own colour, over the same grey as a highlighted row.
   */
  import DbIcon from './DbIcon.svelte'
  import { engineGlow, engineTint } from '$lib/engine-tint.js'
  import { cn } from '$lib/utils.js'

  /**
   * @type {{
   *   id: string, engine: { value: string, label: string, beta?: boolean, provider?: boolean, runs?: string, signedIn?: boolean },
   *   on?: boolean, onpick?: () => void,
   * }}
   */
  let { id, engine, on = false, onpick = () => {} } = $props()

  const glow = $derived(engineGlow(engine.value))
</script>

<div
  {id} role="option" tabindex="-1" aria-selected={on}
  class={cn('card group relative flex min-w-0 cursor-pointer outline-none', engine.runs ? 'h-21 flex-col justify-between p-3' : 'h-11 items-center gap-2.5 px-3', on && 'on')}
  style:--glow={glow}
  onclick={onpick} onkeydown={() => {}}
>
  <DbIcon id={engine.value} class={cn('shrink-0', engine.runs ? 'size-5' : 'size-4.5', engineTint(engine.value))} />
  {#if engine.runs}
    <!-- The dot is the only thing a sign-in changes. A count of databases here
         changed under the pointer each time a page was visited. -->
    {#if engine.signedIn}<svg viewBox="0 0 6 6" class="absolute end-3.5 top-4.5 size-1.5 text-success" aria-hidden="true"><circle cx="3" cy="3" r="3" fill="currentColor" /></svg>{/if}
    <span class="flex min-w-0 flex-col gap-0.5">
      <span class="flex min-w-0 items-baseline gap-1.5"><span class="truncate text-ui font-medium">{engine.label}</span>{#if engine.beta}<span class="shrink-0 text-ui-2xs text-muted-foreground">Beta</span>{/if}</span>
      <span class="truncate text-ui-xs text-muted-foreground group-[.on]:text-foreground/80">{engine.runs}</span>
      {#if engine.signedIn}<span class="sr-only">Signed in</span>{/if}
    </span>
  {:else}
    <span class="min-w-0 truncate text-ui">{engine.label}</span>
    {#if engine.beta}<span class="shrink-0 text-ui-2xs text-muted-foreground">Beta</span>{/if}
  {/if}
</div>

<style>
  .card {
    --rim: color-mix(in oklab, var(--foreground) 11%, transparent);
    border: 1px solid var(--rim);
    border-radius: 12px;
    background: color-mix(in oklab, var(--foreground) 2.5%, transparent);
  }
  :global(.dark) .card { background: color-mix(in oklab, var(--foreground) 3.5%, transparent); }
  .card.on, :global(.dark) .card.on { border-color: color-mix(in oklab, var(--glow) 70%, transparent); background: color-mix(in oklab, var(--foreground) 7%, transparent); }
</style>
