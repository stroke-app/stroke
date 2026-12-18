<script>
  import Smartphone from "@lucide/svelte/icons/smartphone";
  import Power from "@lucide/svelte/icons/power";
  import PowerOff from "@lucide/svelte/icons/power-off";
  import Copy from "@lucide/svelte/icons/copy";
  import Check from "@lucide/svelte/icons/check";
  import ShieldCheck from "@lucide/svelte/icons/shield-check";
  import { toast } from "$lib/components/ui/sonner/toast.svelte.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import * as Dialog from "$lib/components/ui/dialog/index.js";
  import { cn } from "$lib/utils.js";
  import { mobileStatus, mobileStart, mobileStop, mobilePairingCode, mobileCancelPairing, mobileRevokeDevice } from "$lib/api.js";

  let { open = $bindable(false) } = $props();

  /** @type {import('$lib/api.js').MobileStatus | null} */
  let status = $state(null);
  let toggling = $state(false);
  /** @type {{ code: string, expiresAt: number } | null} */
  let pairing = $state(null);
  let now = $state(Date.now());
  let copied = $state(false);
  /** @type {string} */
  let revoking = $state('');

  $effect(() => {
    if (open) void refresh();
  });

  // A phone finished pairing: close the code and show it in the list.
  $effect(() => {
    if (!open) return;
    /** @type {(() => void) | null} */
    let off = null;
    let gone = false;
    void import("@tauri-apps/api/event").then(({ listen }) =>
      listen("mobile-paired", (e) => {
        const d = /** @type {{ name?: string }} */ (e.payload ?? {});
        pairing = null;
        toast.success(`${d.name || "Your phone"} is paired`);
        void refresh();
      }).then((u) => { if (gone) u(); else off = u; }),
    ).catch(() => {});
    return () => { gone = true; off?.(); };
  });

  // The countdown ticks once a second, and only while a code is on screen.
  $effect(() => {
    if (!pairing) return;
    const timer = setInterval(() => {
      now = Date.now();
      if (pairing && now >= pairing.expiresAt) pairing = null;
    }, 1000);
    return () => clearInterval(timer);
  });

  // Closing the panel withdraws an open code.
  $effect(() => {
    if (!open && pairing) {
      pairing = null;
      void mobileCancelPairing().catch(() => {});
    }
  });

  async function refresh() {
    try { status = await mobileStatus(); } catch { status = null; }
  }

  async function toggle() {
    toggling = true;
    try {
      status = status?.running ? await mobileStop() : await mobileStart();
      if (!status.running) pairing = null;
    } catch (e) {
      toast.error(String(e instanceof Error ? e.message : e));
    } finally {
      toggling = false;
    }
  }

  async function pair() {
    try {
      const p = await mobilePairingCode();
      now = Date.now();
      pairing = { code: p.code, expiresAt: now + p.expiresInSecs * 1000 };
    } catch (e) {
      toast.error(String(e instanceof Error ? e.message : e));
    }
  }

  /** @param {import('$lib/api.js').MobileDevice} d */
  async function revoke(d) {
    revoking = d.id;
    try { status = await mobileRevokeDevice(d.id); }
    catch (e) { toast.error(String(e instanceof Error ? e.message : e)); }
    finally { revoking = ''; }
  }

  async function copyAddress() {
    if (!address) return;
    await navigator.clipboard.writeText(address);
    copied = true;
    setTimeout(() => { copied = false; }, 2000);
  }

  const address = $derived(status?.addresses?.[0] ?? '');
  const shownCode = $derived(pairing ? `${pairing.code.slice(0, 4)}-${pairing.code.slice(4)}` : '');
  const remaining = $derived.by(() => {
    if (!pairing) return '';
    const s = Math.max(0, Math.round((pairing.expiresAt - now) / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  });

  /** @param {number} secs */
  function ago(secs) {
    if (!secs) return 'never';
    const d = Math.max(0, Date.now() / 1000 - secs);
    if (d < 60) return 'just now';
    if (d < 3600) return `${Math.floor(d / 60)} min ago`;
    if (d < 86400) return `${Math.floor(d / 3600)} h ago`;
    return new Date(secs * 1000).toLocaleDateString();
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="w-full max-w-xl gap-0 overflow-hidden rounded-2xl border-border/60 p-0 sm:max-w-xl">

    <div class="flex items-center gap-3 border-b border-border/40 px-6 py-5 pr-12">
      <Smartphone class="size-5 shrink-0 text-muted-foreground" />
      <div class="flex min-w-0 flex-col gap-1">
        <Dialog.Title class="text-ui-xl font-semibold leading-none tracking-tight text-foreground">
          Mobile app
        </Dialog.Title>
        <Dialog.Description class="text-ui-sm leading-snug text-muted-foreground">
          Browse this computer's databases from your phone on the same network.
        </Dialog.Description>
      </div>
    </div>

    <div class="flex flex-col overflow-y-auto" style="max-height: 70vh">

      <!-- Server: the address a phone types, and the switch. -->
      <div class="flex items-center gap-2 border-b border-border/30 px-6 py-4">
        <div
          class={cn(
            "flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-lg border border-border/40 bg-muted/20 pl-3 pr-1",
            !status?.running && "text-muted-foreground"
          )}
        >
          <span class={cn("size-1.5 shrink-0 rounded-full", status?.running ? "bg-success" : "bg-muted-foreground/40")} aria-hidden="true"></span>
          <code class={cn("min-w-0 flex-1 truncate font-mono text-ui-xs", status?.running ? "text-foreground/85" : "text-muted-foreground")}>
            {status?.running ? (address || `Port ${status.port}, no network found`) : 'Not running'}
          </code>
          <span class={cn("shrink-0 text-ui-2xs font-medium", status?.running ? "text-success" : "text-muted-foreground")}>
            {status?.running ? 'Running' : 'Stopped'}
          </span>
          {#if status?.running && address}
            <Button type="button" variant="ghost" size="icon-sm" class="text-muted-foreground hover:text-foreground" onclick={() => void copyAddress()} aria-label="Copy address" title="Copy address">
              {#if copied}<Check class="size-3.5 shrink-0 text-success" />{:else}<Copy class="size-3.5 shrink-0" />{/if}
            </Button>
          {/if}
        </div>
        <Button
          type="button"
          variant={status?.running ? 'ghost' : 'default'}
          size="lg"
          class={cn("w-24 shrink-0", status?.running && "bg-muted/50 text-foreground hover:bg-destructive/15 hover:text-destructive dark:hover:bg-destructive/15")}
          disabled={toggling || !status}
          onclick={() => void toggle()}
        >
          {#if toggling}
            <span class="size-3 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent"></span>
            {status?.running ? 'Stopping' : 'Starting'}
          {:else if status?.running}
            <PowerOff class="size-3.5 shrink-0" data-icon="inline-start" />
            Stop
          {:else}
            <Power class="size-3.5 shrink-0" data-icon="inline-start" />
            Start
          {/if}
        </Button>
      </div>

      <!-- Pairing -->
      {#if status?.running}
        <div class="flex flex-col gap-3 border-b border-border/30 px-6 py-5">
          <div class="flex items-center gap-3">
            <div class="flex min-w-0 flex-1 flex-col gap-0.5">
              <p class="text-ui-sm font-medium text-foreground">Pair a phone</p>
              <p class="text-ui-xs text-muted-foreground">
                Open Stroke on your phone and enter this computer's address and the code.
              </p>
            </div>
            {#if !pairing}
              <Button type="button" size="sm" class="shrink-0" onclick={() => void pair()}>Show code</Button>
            {/if}
          </div>
          {#if pairing}
            <div class="flex items-center gap-4 rounded-lg border border-border/40 bg-muted/20 px-4 py-3">
              <code class="select-all font-mono text-ui-2xl font-semibold tracking-widest text-foreground">{shownCode}</code>
              <span class="ml-auto shrink-0 font-mono text-ui-xs tabular-nums text-muted-foreground">{remaining}</span>
              <Button type="button" variant="ghost" size="sm" class="shrink-0" onclick={() => { pairing = null; void mobileCancelPairing().catch(() => {}); }}>Cancel</Button>
            </div>
          {/if}
        </div>
      {/if}

      <!-- Paired phones -->
      <div class="flex flex-col gap-3 px-6 py-5">
        <p class="text-ui-sm font-medium text-foreground">Paired phones</p>
        {#if status?.devices?.length}
          <div class="flex flex-col divide-y divide-border/40 overflow-hidden rounded-lg border border-border/40">
            {#each status.devices as d (d.id)}
              <div class="flex items-center gap-3 px-3.5 py-3">
                <Smartphone class="size-4 shrink-0 text-muted-foreground" />
                <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span class="truncate text-ui-sm font-medium text-foreground">{d.name}</span>
                  <span class="truncate text-ui-2xs text-muted-foreground">Last used {ago(d.lastSeen)}</span>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  class="shrink-0 bg-muted/50 text-foreground/85 hover:bg-destructive/15 hover:text-destructive"
                  disabled={revoking === d.id}
                  onclick={() => void revoke(d)}
                >Remove</Button>
              </div>
            {/each}
          </div>
        {:else}
          <p class="text-ui-xs text-muted-foreground">No phones yet.</p>
        {/if}
        <div class="flex items-start gap-2.5 pt-1">
          <ShieldCheck class="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
          <p class="text-ui-xs leading-snug text-muted-foreground">
            Read-only. A paired phone sees your saved connection names and can open one, then browse its tables and rows. Passwords stay on this computer. Remove a phone to cut it off at once.
          </p>
        </div>
      </div>
    </div>
  </Dialog.Content>
</Dialog.Root>
