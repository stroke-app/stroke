<script>
  /**
   * One engine or provider in the connect page's grid. The highlighted card has
   * its border lit in the engine's own colour and a thin smoke off the outside of
   * it. The card's face does not change: the light is a detail, not a fill.
   *
   * The smoke moves for a few seconds after a card is highlighted and then comes
   * to rest, so a page left open draws nothing. With Reduce motion on it is there
   * at once and does not move. It lies over the other cards and never over its own.
   */
  import { fade } from 'svelte/transition'
  import DbIcon from './DbIcon.svelte'
  import { engineGlow, engineTint } from '$lib/engine-tint.js'
  import { motionReduced } from '$lib/panel-motion.js'
  import { SPREAD, STILL, clock, drawSmoke, settled } from '$lib/smoke.js'
  import { cn } from '$lib/utils.js'

  /**
   * @type {{
   *   id: string, engine: { value: string, label: string, beta?: boolean, provider?: boolean, runs?: string, signedIn?: boolean },
   *   on?: boolean, onpick?: () => void,
   * }}
   */
  let { id, engine, on = false, onpick = () => {} } = $props()

  const glow = $derived(engineGlow(engine.value))
  const RADIUS = 12

  /** @param {HTMLCanvasElement} canvas */
  function smoke(canvas) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    const card = canvas.parentElement
    if (!ctx || !card) return
    // The colour as the theme prints it, read back as numbers.
    ctx.fillStyle = getComputedStyle(canvas).color
    ctx.fillRect(0, 0, 1, 1)
    const px = ctx.getImageData(0, 0, 1, 1).data
    const rgb = /** @type {[number, number, number]} */ ([px[0], px[1], px[2]])
    const dark = document.documentElement.classList.contains('dark')
    const { offsetWidth: w, offsetHeight: h } = card
    canvas.width = w + SPREAD * 2
    canvas.height = h + SPREAD * 2
    const paint = (/** @type {number} */ t) => drawSmoke(ctx, t, w, h, RADIUS, rgb, dark)
    if (motionReduced()) { paint(STILL); return }
    let from = 0
    let frame = requestAnimationFrame(function step(now) {
      from ||= now
      const t = (now - from) / 1000
      paint(clock(t))
      if (!settled(t)) frame = requestAnimationFrame(step)
    })
    return () => cancelAnimationFrame(frame)
  }
</script>

<div
  {id} role="option" tabindex="-1" aria-selected={on}
  class={cn('card group relative flex min-w-0 cursor-pointer outline-none', engine.runs ? 'h-21 flex-col justify-between p-3' : 'h-11 items-center gap-2.5 px-3', on && 'on')}
  style:--glow={glow}
  onclick={onpick} onkeydown={() => {}}
>
  {#if on}
    <canvas
      {@attach smoke} class="smoke" aria-hidden="true"
      style:inset="{-SPREAD - 1}px" out:fade={{ duration: motionReduced() ? 0 : 180 }}
    ></canvas>
  {/if}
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
  /* The smoke lies over the neighbours, also while it fades out after the
     highlight has moved on. */
  .card:has(.smoke) { z-index: 1; }
  .card.on {
    z-index: 2;
    border-color: color-mix(in oklab, var(--glow) 55%, transparent);
  }
  .smoke { position: absolute; max-width: none; color: var(--glow); pointer-events: none; }
</style>
