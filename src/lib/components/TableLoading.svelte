<script>
  import { cn } from '$lib/utils.js'
  import LoaderCircle from '@lucide/svelte/icons/loader-circle'
  import { nextLoadingMessage } from '$lib/loading-messages.js'
  import { Button } from '$lib/components/ui/button/index.js'

  let {
    embedded = false,
    /** Hold the loader back 200ms (app.css .loading-reveal). Off where the caller already delays it. */
    delay = true,
    /** Offered once the wait runs long: lets go of the load. @type {(() => void) | null} */
    onstop = null,
  } = $props()

  const message = nextLoadingMessage()
  /** A read that has not answered in this long is probably not going to soon. */
  const SLOW_MS = 6000
  let slow = $state(false)
  $effect(() => {
    if (!onstop) return
    const t = setTimeout(() => (slow = true), SLOW_MS)
    return () => clearTimeout(t)
  })
</script>

<div
  class={cn(
    'flex w-full items-center justify-center',
    delay && 'loading-reveal',
    embedded ? 'h-40' : 'min-h-0 flex-1',
  )}
  role="status"
  aria-label="Loading"
>
  <div class="flex flex-col items-center gap-3">
    <!-- Crisp arc over a subtle static track so rotation is always unmistakable
         and runs smoothly on its own GPU compositor layer. -->
    <span class="relative grid size-6 shrink-0 place-items-center" aria-hidden="true">
      <span class="absolute inset-0.5 rounded-full border-2 border-muted-foreground/20"></span>
      <LoaderCircle class="size-6 animate-spin text-foreground/75" />
    </span>
    <p class="font-mono text-ui-xs text-muted-foreground">{slow ? 'Still waiting for the database…' : message}</p>
    <!-- Reserve button height when `onstop` is wired so the spinner never shifts vertically when Stop appears. -->
    {#if onstop}
      <div class="flex h-8 items-center justify-center">
        {#if slow}
          <Button variant="outline" size="sm" onclick={() => onstop?.()}>Stop</Button>
        {/if}
      </div>
    {/if}
  </div>
</div>
