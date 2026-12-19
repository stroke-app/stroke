<script>
  // Account: who is signed in, their devices, and sync. Stroke is free and
  // open source and needs no account; signing in only adds the services that
  // keep data on stroke.click.
  import AccountAvatar from './AccountAvatar.svelte'
  import AccountSignInButtons from './AccountSignInButtons.svelte'
  import SyncSection from './SyncSection.svelte'
  import { account, signOut, openManageAccount, refreshAccount } from '$lib/stores/account.js'
  import { Button } from '$lib/components/ui/button/index.js'
  import { cn } from '$lib/utils.js'
  import Laptop from '@lucide/svelte/icons/laptop'
  import RefreshCw from '@lucide/svelte/icons/refresh-cw'
  import { toast } from '$lib/components/ui/sonner/toast.svelte.js'
  import ExternalLink from '@lucide/svelte/icons/external-link'
  import RefreshCcw from '@lucide/svelte/icons/refresh-ccw'
  import DatabaseBackup from '@lucide/svelte/icons/database-backup'
  import Share2 from '@lucide/svelte/icons/share-2'

  /** What a free account adds. Everything else works without one. */
  const services = [
    { icon: RefreshCcw, label: 'Sync across devices' },
    { icon: DatabaseBackup, label: 'Scheduled cloud backups' },
    { icon: Share2, label: 'Shared links' },
  ]

  // ── Account ──────────────────────────────────────────────────────────────
  const signedIn = $derived(!!$account?.signed_in)
  const user = $derived($account?.user ?? null)
  const devices = $derived($account?.devices ?? [])
  let signingOut = $state(false)
  async function handleSignOut() {
    if (signingOut) return
    signingOut = true
    const r = await signOut()
    signingOut = false
    if (!r.ok) toast.error('Could not sign out', { description: r.error })
  }
  /** macos → macOS, the way the OS names itself. @param {string | null | undefined} os */
  function osName(os) {
    const k = String(os ?? '').toLowerCase()
    return ({ macos: 'macOS', windows: 'Windows', linux: 'Linux', ios: 'iOS', android: 'Android' })[k] ?? (os ?? '')
  }

  /** @param {number} secs */
  function ago(secs) {
    const d = Math.max(0, Date.now() / 1000 - secs)
    if (d < 120) return 'just now'
    if (d < 3600) return `${Math.floor(d / 60)} min ago`
    if (d < 86400) return `${Math.floor(d / 3600)} h ago`
    return `${Math.floor(d / 86400)} d ago`
  }
  const sectionLabel = 'text-ui-3xs font-semibold uppercase tracking-[0.06em] text-muted-foreground'
</script>

<div class="app-scroll flex min-h-0 flex-1 flex-col overflow-y-auto bg-background">
  <div class="mx-auto flex w-full max-w-xl flex-col gap-10 px-8 py-12">
    <!-- Header -->
    <header class="flex flex-col gap-1.5">
      <h1 class="text-ui-xl font-semibold tracking-tight text-foreground">Account</h1>
      <p class="flex items-center gap-2 text-ui-sm text-muted-foreground">
        <span class={cn('size-1.5 shrink-0 rounded-full', signedIn ? 'bg-success' : 'bg-muted-foreground/40')}></span>
        {signedIn ? 'Signed in' : 'Not signed in'}
      </p>
    </header>

    <!-- Profile -->
    <section class="flex flex-col gap-3">
      <h2 class={sectionLabel}>Profile</h2>
      {#if signedIn && user}
        <div class="flex items-center gap-3">
          <AccountAvatar {user} class="size-10 text-ui-xs" />
          <div class="min-w-0 flex-1">
            <p class="truncate text-ui-sm font-medium text-foreground">{user.name || user.email}</p>
            {#if user.name}<p class="truncate text-ui-xs text-muted-foreground">{user.email}</p>{/if}
          </div>
        </div>
        {#if $account?.offline}<p class="text-ui-xs text-muted-foreground">Offline. Showing the last saved account details.</p>{/if}
        <div class="flex items-center gap-1">
          <Button variant="secondary" size="sm" onclick={() => void openManageAccount()}>Manage account <ExternalLink class="size-3.5 shrink-0" /></Button>
          <Button variant="ghost" size="sm" class="text-muted-foreground" disabled={signingOut} onclick={() => void handleSignOut()}>{signingOut ? 'Signing out…' : 'Sign out'}</Button>
        </div>
      {:else if signedIn}
        <div class="flex items-start justify-between gap-3">
          <div class="flex flex-col gap-0.5">
            <p class="text-ui-sm text-foreground">Couldn't load your account</p>
            <p class="text-ui-xs text-muted-foreground">{$account?.error ?? 'The server answer could not be verified.'}</p>
          </div>
          <div class="flex shrink-0 items-center gap-1">
            <Button variant="secondary" size="sm" onclick={() => void refreshAccount()}><RefreshCw class="size-3.5 shrink-0" /> Try again</Button>
            <Button variant="ghost" size="sm" class="text-muted-foreground" onclick={() => void handleSignOut()}>Sign out</Button>
          </div>
        </div>
      {:else}
        <div class="flex flex-col gap-3">
          <p class="text-ui-sm leading-relaxed text-muted-foreground">
            Stroke is free and works without an account. Sign in to add the services below, on every device you sign in on.
          </p>
          <AccountSignInButtons size="sm" />
        </div>
      {/if}
    </section>

    {#if signedIn && devices.length}
      <section class="flex flex-col gap-2">
        <h2 class={sectionLabel}>Devices · {devices.length}</h2>
        <ul class="flex flex-col">
          {#each devices as d (d.device_id)}
            <li class="flex h-10 items-center gap-3 border-b border-border/40 last:border-b-0">
              <Laptop class="size-4 shrink-0 text-muted-foreground" />
              <div class="flex min-w-0 flex-1 items-center gap-2">
                <span class="min-w-0 truncate text-ui-sm text-foreground">{d.name || 'Unnamed device'}</span>
                {#if d.current}<span class="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-ui-3xs font-medium text-muted-foreground">This device</span>{/if}
              </div>
              <span class="shrink-0 whitespace-nowrap text-right text-ui-2xs tabular-nums text-muted-foreground">
                {[osName(d.os), d.last_seen_at ? ago(d.last_seen_at) : ''].filter(Boolean).join(' · ')}
              </span>
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    {#if signedIn}
      <SyncSection {sectionLabel} />
    {/if}

    <section class="flex flex-col gap-3">
      <h2 class={sectionLabel}>Free with an account</h2>
      <ul class="grid grid-cols-2 gap-x-6 gap-y-2.5">
        {#each services as f (f.label)}
          <li class="flex items-center gap-2 text-ui-sm text-muted-foreground">
            <f.icon class="size-4 shrink-0 text-muted-foreground" />
            {f.label}
          </li>
        {/each}
      </ul>
    </section>
  </div>
</div>
