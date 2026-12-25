<script>
  // Manage workspaces: search, create, and per row switch / edit / delete.
  // Rows show the workspace's mark, name and how many connections it holds.
  import * as Dialog from '$lib/components/ui/dialog/index.js'
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu/index.js'
  import { Button } from '$lib/components/ui/button/index.js'
  import { STRIP_PILL } from './connect-pills.js'
  import WorkspaceMark from './WorkspaceMark.svelte'
  import WorkspaceDialog from './WorkspaceDialog.svelte'
  import { workspaces, activeWorkspaceId, setActiveWorkspace, inWorkspace, deleteWorkspace, DEFAULT_WORKSPACE_ID } from '$lib/stores/workspaces.js'
  import { releaseWorkspace } from '$lib/stores/connections.js'
  import { cn } from '$lib/utils.js'
  import Search from '@lucide/svelte/icons/search'
  import Plus from '@lucide/svelte/icons/plus'
  import EllipsisVertical from '@lucide/svelte/icons/ellipsis-vertical'
  import Pencil from '@lucide/svelte/icons/pencil'
  import Trash2 from '@lucide/svelte/icons/trash-2'
  import Check from '@lucide/svelte/icons/check'

  /**
   * @type {{ open?: boolean, connections?: { workspaceId?: string | null }[], onchanged?: () => void, onclosed?: () => void }}
   */
  let { open = $bindable(false), connections = [], onchanged = () => {}, onclosed } = $props()

  let query = $state('')
  let editOpen = $state(false)
  let editing = $state(/** @type {import('$lib/stores/workspaces.js').Workspace | null} */ (null))
  let confirmDeleteId = $state(/** @type {string | null} */ (null))

  const shown = $derived.by(() => {
    const q = query.trim().toLowerCase()
    return q ? $workspaces.filter((w) => w.name.toLowerCase().includes(q)) : $workspaces
  })

  /** @param {import('$lib/stores/workspaces.js').Workspace | null} w */
  function edit(w) {
    editing = w
    editOpen = true
  }

  /** @param {string} id */
  function remove(id) {
    if (confirmDeleteId !== id) {
      confirmDeleteId = id
      return
    }
    deleteWorkspace(id, releaseWorkspace)
    confirmDeleteId = null
    onchanged()
  }

  const activeName = $derived($workspaces.find((w) => w.id === $activeWorkspaceId)?.name ?? 'Personal')

  /** @param {string} id */
  function pick(id) {
    setActiveWorkspace(id)
    onchanged()
  }

  /** @param {number} n */
  const countLabel = (n) => (n === 0 ? 'No connections' : n === 1 ? '1 connection' : `${n} connections`)
</script>

<Dialog.Root bind:open>
  <Dialog.Content
    showCloseButton={false}
    class="lit-sheet w-[min(30rem,calc(100vw-2rem))] gap-0 overflow-hidden p-0 sm:max-w-none"
    onCloseAutoFocus={(e) => {
      // bits-ui also calls this once while it opens.
      if (open || !onclosed) return
      e.preventDefault()
      onclosed()
    }}
  >
    <Dialog.Title class="sr-only">Workspaces</Dialog.Title>
    <Dialog.Description class="sr-only">Switch, create, rename, recolour or delete workspaces</Dialog.Description>
    <div class="lit-sheet-body">
      <div class="flex h-15 items-center gap-3 ps-5 pe-3">
        <Search class="size-4.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          bind:value={query}
          data-slash-focus="25"
          placeholder="Find a workspace"
          aria-label="Find a workspace"
          spellcheck="false"
          autocomplete="off"
          class="no-focus-ring no-field-frame h-full min-w-0 flex-1 border-0 bg-transparent text-ui-lg text-foreground shadow-none outline-none placeholder:text-muted-foreground"
          onkeydown={(e) => {
            if (e.key !== 'Enter' || !query.trim() || !shown.length) return
            e.preventDefault()
            pick(shown[0].id)
          }}
        />
      </div>
      <!-- One height, so the dialog does not shrink under the cursor while it filters. -->
      <ul class="app-scroll flex h-[min(20rem,50vh)] flex-col overflow-y-auto px-2 pb-2" role="list">
        {#each shown as w (w.id)}
          {@const n = inWorkspace(connections, w.id, $workspaces).length}
          {@const active = w.id === $activeWorkspaceId}
          <li class={cn('group relative flex h-14 shrink-0 items-center gap-2 rounded-lg pe-2', active ? 'bg-foreground/[0.06] dark:bg-foreground/[0.09]' : 'hover:bg-foreground/[0.04]')}>
            <button type="button" class="flex h-full min-w-0 flex-1 items-center gap-3 rounded-lg ps-3 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring" onclick={() => pick(w.id)} title={w.name} data-tip-overflow>
              <WorkspaceMark workspace={w} size="lg" />
              <span class="flex min-w-0 flex-col">
                <span class="truncate text-ui font-medium text-foreground">{w.name}</span>
                <span class="truncate text-ui-xs text-muted-foreground">{countLabel(n)}{w.id === DEFAULT_WORKSPACE_ID ? ' · Default' : ''}</span>
              </span>
            </button>
            {#if confirmDeleteId === w.id}
              <Button size="sm" variant="destructive" class="rounded-full" onclick={() => remove(w.id)} onblur={() => (confirmDeleteId = null)}>Delete; connections move to Personal</Button>
            {:else}
              {#if active}<Check class="size-4 shrink-0 text-foreground" aria-label="Active" />{/if}
              <DropdownMenu.Root>
                <DropdownMenu.Trigger class="flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground opacity-0 outline-none hover:bg-foreground/10 hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring data-[state=open]:bg-foreground/10 data-[state=open]:opacity-100" aria-label={`Actions for ${w.name}`}>
                  <EllipsisVertical class="size-4 shrink-0" />
                </DropdownMenu.Trigger>
                <DropdownMenu.Content align="end" class="min-w-40">
                  <DropdownMenu.Item onSelect={() => edit(w)}><Pencil /> Edit</DropdownMenu.Item>
                  {#if w.id !== DEFAULT_WORKSPACE_ID}
                    <DropdownMenu.Item onSelect={() => remove(w.id)} class="text-destructive data-highlighted:text-destructive"><Trash2 /> Delete</DropdownMenu.Item>
                  {/if}
                </DropdownMenu.Content>
              </DropdownMenu.Root>
            {/if}
          </li>
        {:else}
          <li class="flex flex-1 items-center justify-center text-ui-sm text-muted-foreground">No workspace is called "{query}"</li>
        {/each}
      </ul>
    </div>
    <div class="flex h-13 items-center gap-3 ps-5 pe-3">
      <p class="min-w-0 truncate text-ui-xs text-muted-foreground">New connections are saved in {activeName}</p>
      <button type="button" class={STRIP_PILL} onclick={() => edit(null)}><Plus class="size-3.5 shrink-0" />New workspace</button>
    </div>
  </Dialog.Content>
</Dialog.Root>

<WorkspaceDialog bind:open={editOpen} workspace={editing} {onchanged} />
