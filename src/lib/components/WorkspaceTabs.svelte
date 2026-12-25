<script>
  // The workspaces as one row of tabs, above a list that shows one workspace's
  // connections. Always one line: names that do not fit scroll sideways, and the
  // open one is brought into view. `step(1 | -1)` moves along the row for a menu
  // whose search field keeps the focus.
  import { untrack } from 'svelte'
  import { activeWorkspaceId, colorOf, setActiveWorkspace, workspaces } from '$lib/stores/workspaces.js'
  import { cn } from '$lib/utils.js'

  /** @type {{ label?: string, class?: string }} */
  let { label = 'Workspace', class: className = '' } = $props()

  let row = $state(/** @type {HTMLElement | null} */ (null))
  let more = $state({ left: false, right: false })

  function measure() {
    if (!row) return
    const left = row.scrollLeft > 1
    const right = row.scrollLeft + row.clientWidth < row.scrollWidth - 1
    if (left !== more.left || right !== more.right) more = { left, right }
  }

  /** @param {number} by */
  export function step(by) {
    const list = $workspaces
    const at = Math.max(0, list.findIndex((w) => w.id === $activeWorkspaceId))
    setActiveWorkspace(list[(at + by + list.length) % list.length].id)
  }

  // The open tab with a piece of its neighbour, so it is plain there are more.
  $effect(() => {
    $activeWorkspaceId
    $workspaces
    const el = /** @type {HTMLElement | null | undefined} */ (row?.querySelector('[aria-selected="true"]'))
    if (!row || !el) return
    const peek = 28
    const start = Math.max(0, el.offsetLeft - peek)
    const end = el.offsetLeft + el.offsetWidth + peek
    if (start < row.scrollLeft) row.scrollLeft = start
    else if (end > row.scrollLeft + row.clientWidth) row.scrollLeft = end - row.clientWidth
    untrack(measure)
  })

  $effect(() => {
    if (!row || typeof ResizeObserver === 'undefined') return
    const seen = new ResizeObserver(measure)
    seen.observe(row)
    return () => seen.disconnect()
  })

  /** A mouse wheel only turns one way. @param {WheelEvent} e */
  function onwheel(e) {
    if (!row || Math.abs(e.deltaY) <= Math.abs(e.deltaX) || row.scrollWidth <= row.clientWidth) return
    e.preventDefault()
    row.scrollLeft += e.deltaY
  }

  /** @param {KeyboardEvent} e */
  function onkeydown(e) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    e.stopPropagation()
    step(e.key === 'ArrowRight' ? 1 : -1)
    requestAnimationFrame(() => /** @type {HTMLElement | null | undefined} */ (row?.querySelector('[aria-selected="true"]'))?.focus())
  }
</script>

<div
  bind:this={row}
  role="tablist"
  tabindex="-1"
  aria-label={label}
  class={cn(
    'app-scroll-x relative flex items-center gap-0.5 overflow-x-auto overscroll-x-contain',
    more.left && more.right && '[mask-image:linear-gradient(to_right,transparent,black_1.5rem,black_calc(100%-1.5rem),transparent)]',
    more.left && !more.right && '[mask-image:linear-gradient(to_right,transparent,black_1.5rem)]',
    !more.left && more.right && '[mask-image:linear-gradient(to_right,black_calc(100%-1.5rem),transparent)]',
    className,
  )}
  onscroll={measure}
  {onwheel}
  {onkeydown}
>
  {#each $workspaces as w (w.id)}
    {@const on = w.id === $activeWorkspaceId}
    <!-- One weight, open or not: a bolder name is wider and would move the rest. -->
    <button
      type="button"
      role="tab"
      aria-selected={on}
      tabindex={on ? 0 : -1}
      title={w.name}
      data-tip-overflow
      class={cn(
        'flex h-7 shrink-0 items-center gap-2 rounded-full px-2.5 text-ui-xs font-medium outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
        on ? 'bg-foreground/[0.08] text-foreground' : 'text-muted-foreground hover:text-foreground',
      )}
      onmousedown={(e) => e.preventDefault()}
      onclick={() => setActiveWorkspace(w.id)}
    >
      <span style={colorOf(w.color)?.style} class={cn('size-1.5 shrink-0 rounded-full', colorOf(w.color)?.dot)} aria-hidden="true"></span>
      <span class="max-w-32 truncate">{w.name}</span>
    </button>
  {/each}
</div>
