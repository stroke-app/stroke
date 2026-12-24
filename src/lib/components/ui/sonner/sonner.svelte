<script>
  import './sonner.css'
  import { fly } from 'svelte/transition'
  import { flip } from 'svelte/animate'
  import CircleCheck from '@lucide/svelte/icons/circle-check'
  import Info from '@lucide/svelte/icons/info'
  import OctagonX from '@lucide/svelte/icons/octagon-x'
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert'
  import Star from '@lucide/svelte/icons/star'
  import X from '@lucide/svelte/icons/x'
  import LoaderCircle from '@lucide/svelte/icons/loader-circle'
  import { toast } from './toast.svelte.js'
  import { cn } from '$lib/utils.js'

  let {
    position = 'top-right',
    offset = '12px',
  } = $props()

  /**
   * How many cards the stack draws at once.
   *
   * It drew all of them. A batch operation that fails per row - 219 invalid
   * values in one paste - put 219 absolutely-sized cards on screen, each with an
   * enter transition and a flip animation, and the column ran off the bottom of
   * the window. The rest are not lost: their timers are in the store and they
   * come up as the ones above them expire, and the count says how many are
   * waiting.
   */
  const VISIBLE_MAX = 4
  /** Exit duration, and the gap between one card leaving and the next. */
  const OUT_MS = 180
  const STAGGER_MS = 40
  const visible = $derived(toast.toasts.slice(0, VISIBLE_MAX))
  const queued = $derived(Math.max(0, toast.toasts.length - VISIBLE_MAX))
  const showClearAll = $derived(toast.toasts.length > 1)

  /**
   * True while a Clear all is playing, which turns the flip animation off.
   *
   * Clear all used to dismiss one toast every 45ms. With four toasts that reads
   * as a sweep; with two hundred it is a ten-second crawl in which every single
   * removal re-triggers the 200ms flip of everything still on screen, so each
   * card is animating a shift while already animating its own exit. That is the
   * jitter: dozens of overlapping, restarting animations on the same elements.
   *
   * Now the store is emptied in one go and the cards leave together, staggered
   * by their own exit delay - a fixed cost, whether the queue is 4 deep or 400.
   */
  let clearing = $state(false)
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let clearingTimer

  function clearAll() {
    clearing = true
    clearTimeout(clearingTimer)
    toast.dismiss()
    // Held until the longest exit (duration + the last card's delay) has played,
    // so a toast arriving mid-sweep does not get the flip it would have skipped.
    clearingTimer = setTimeout(() => { clearing = false }, OUT_MS + VISIBLE_MAX * STAGGER_MS)
  }

  /**
   * Motion the user has asked not to see.
   *
   * The app-wide reduced-motion rules in app.css are CSS `!important`
   * overrides, and a Svelte transition animates inline styles from JS - it does
   * not read them. Both sources are checked here, in the same order the
   * stylesheet resolves them: the in-app setting wins, and the OS preference
   * decides when the setting is "System".
   */
  const reduced = $derived.by(() => {
    if (typeof document === 'undefined') return false
    const attr = document.documentElement.dataset.motion
    if (attr === 'reduced') return true
    if (attr === 'full') return false
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
  })

  const base =
    'pointer-events-auto relative flex w-full items-start gap-2.5 overflow-hidden rounded-lg border border-border/50 bg-popover py-3 ps-3.5 pe-2.5 text-popover-foreground elevate-2-rim'

  // One title line high, so the icon, the close button and a button beside the
  // text all sit on the centre of the first line at any text size.
  const line = 'flex h-lh shrink-0 items-center text-ui-sm leading-snug'

  const actionClass =
    'inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md bg-foreground/[0.08] px-2.5 text-ui-xs font-medium text-foreground outline-none hover:bg-foreground/[0.14] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring'

  /** A button fits beside a short message only; a long one keeps the full width. @param {import('./toast.svelte.js').Toast} t */
  const below = (t) => !!t.code || t.progress != null || Math.max(t.title.length, t.description.length) + (t.action?.label.length ?? 0) > 32

  const iconClass = {
    success: 'text-success',
    error: 'text-destructive',
    info: 'text-info',
    warning: 'text-warning',
    loading: 'text-muted-foreground',
  }

  /** @param {string} pos @param {string | Record<string, string | number>} off */
  function hostInsetStyle(pos, off) {
    const [y, x] = pos.split('-')
    /** @type {Record<string, string>} */
    const style = { width: 'min(22rem, calc(100vw - 1.5rem))' }

    const apply = (/** @type {Record<string, string | number>} */ o) => {
      // Only the corner's own two edges: an offset object may carry all four
      // (one per corner the user can pick), and pinning both top and bottom
      // would stretch the stack down the whole window.
      for (const key of ['top', 'right', 'bottom', 'left'].filter((k) => k === y || k === x)) {
        const v = o[key]
        if (v !== undefined) style[key] = typeof v === 'number' ? `${v}px` : String(v)
      }
    }

    if (typeof off === 'string' || typeof off === 'number') {
      const v = typeof off === 'number' ? `${off}px` : off
      if (y === 'top') style.top = v
      if (y === 'bottom') style.bottom = v
      if (x === 'right') style.right = v
      if (x === 'left') style.left = v
      if (x === 'center') {
        style.left = '50%'
        style.transform = 'translateX(-50%)'
      }
    } else if (off && typeof off === 'object') {
      apply(off)
    }

    return Object.entries(style)
      .map(([k, v]) => `${k}: ${v}`)
      .join('; ')
  }

  const hostStyle = $derived(hostInsetStyle(position, offset))

  // Toasts enter from the top edge; the stack lives in normal flow so adding /
  // removing a card just reflows the column - no manual height measurement.
  const flyY = $derived(String(position).startsWith('bottom') ? 16 : -16)
</script>

{#snippet actionButton(/** @type {import('./toast.svelte.js').Toast} */ t)}
  <button type="button" class={actionClass} onclick={() => { t.action?.onClick(); toast.dismiss(t.id) }}>
    {#if t.action?.icon === 'star'}<Star class="size-3 shrink-0 fill-warning text-warning" aria-hidden="true" />{/if}{t.action?.label}
  </button>
{/snippet}

<section
  class="studio-toast-root pointer-events-none fixed z-[9999] flex flex-col gap-2.5"
  style={hostStyle}
  aria-label="Notifications"
  onmouseenter={toast.pauseAll}
  onmouseleave={toast.resumeAll}
>
  {#if showClearAll}
    <!-- At the far end of the stack, so showing up moves no card. -->
    <div class={cn('flex shrink-0 items-center gap-1.5', String(position).endsWith('left') ? 'mr-auto' : 'ml-auto', !String(position).startsWith('bottom') && 'order-last')} transition:fly={{ y: -8, duration: reduced ? 0 : 160 }}>
      {#if queued > 0}
        <!-- Says the stack is capped, rather than leaving the other 215 to look
             like they were dropped. -->
        <span class="pointer-events-none rounded-lg border border-border/40 bg-popover/90 px-2 py-1 font-mono text-ui-3xs tabular-nums text-muted-foreground shadow-sm dark:border-white/[0.06]">
          +{queued.toLocaleString('en-US')}
        </span>
      {/if}
      <button
        type="button"
        class="studio-toast-clear-all pointer-events-auto shrink-0 rounded-lg border border-border/50 bg-popover px-2.5 py-1 text-ui-2xs font-medium text-muted-foreground shadow-sm transition-colors hover:bg-muted/60 hover:text-foreground dark:border-white/[0.08]"
        onclick={clearAll}
      >
        Clear all
      </button>
    </div>
  {/if}

  {#each visible as t, i (t.id)}
    {@const actionBelow = !!t.action && below(t)}
    <div
      class={base}
      style="font-family: var(--font-sans); font-size: var(--app-font-size);"
      role="status"
      in:fly={{ y: flyY, duration: reduced ? 0 : 200 }}
      out:fly={{ x: String(position).endsWith('left') ? -24 : 24, duration: reduced ? 0 : OUT_MS, delay: clearing && !reduced ? i * STAGGER_MS : 0 }}
      animate:flip={{ duration: clearing || reduced ? 0 : 200 }}
    >
      {#if t.type !== 'message'}
        <span class={cn(line, iconClass[t.type])} aria-hidden="true">
          {#if t.type === 'success'}<CircleCheck class="size-3.5 shrink-0" strokeWidth={2} />
          {:else if t.type === 'error'}<OctagonX class="size-3.5 shrink-0" strokeWidth={2} />
          {:else if t.type === 'info'}<Info class="size-3.5 shrink-0" strokeWidth={2} />
          {:else if t.type === 'warning'}<TriangleAlert class="size-3.5 shrink-0" strokeWidth={2} />
          {:else if t.type === 'loading'}<LoaderCircle class="size-3.5 shrink-0 animate-spin" strokeWidth={2} />{/if}
        </span>
      {/if}

      <div class="flex min-w-0 flex-1 flex-col [overflow-wrap:anywhere]">
        <div class="text-ui-sm font-medium leading-snug text-foreground">{t.title}</div>
        {#if t.description}
          {#if t.code}
            <pre class="app-scroll mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-ui-2xs leading-relaxed text-muted-foreground">{t.description}</pre>
          {:else}
            <div class="mt-0.5 text-pretty text-ui-xs leading-snug text-muted-foreground">{t.description}</div>
          {/if}
        {/if}
        {#if t.progress != null}
          <!-- Determinate when a fraction is known, a sweep while it is not. -->
          <div class="mt-2 h-1 w-full overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow={t.progress >= 0 ? Math.round(t.progress * 100) : undefined}>
            {#if t.progress >= 0}
              <div class="h-full rounded-full bg-primary transition-[width] duration-300 ease-out" style="width: {Math.max(4, Math.min(100, t.progress * 100))}%"></div>
            {:else}
              <div class="toast-indeterminate h-full w-1/3 rounded-full bg-primary"></div>
            {/if}
          </div>
        {/if}
        {#if actionBelow}<div class="mt-2.5 flex">{@render actionButton(t)}</div>{/if}
      </div>
      <!-- Beside a short message, on the middle of the card. -->
      {#if t.action && !actionBelow}<div class="-my-1 flex shrink-0 self-center">{@render actionButton(t)}</div>{/if}

      <!-- Always there: shown on hover only, nobody without a mouse over the
           card knew it could be closed. -->
      <span class={cn(line, t.action && !actionBelow && 'h-auto self-center')}>
        <button
          type="button"
          aria-label="Close"
          class="-my-1 flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-foreground/[0.08] hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          onclick={() => toast.dismiss(t.id)}
        >
          <X class="size-3 shrink-0" strokeWidth={2} />
        </button>
      </span>
    </div>
  {/each}
</section>
