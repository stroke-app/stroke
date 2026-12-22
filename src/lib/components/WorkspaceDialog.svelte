<script>
  // Create or edit a workspace: its name and colour, and (not the default one)
  // delete it. Deleting moves its connections to the default workspace.
  import * as Dialog from '$lib/components/ui/dialog/index.js'
  import { PILL, SUBMIT_PILL } from './connect-pills.js'
  import WorkspaceMark from './WorkspaceMark.svelte'
  import { cn } from '$lib/utils.js'
  import { Input } from '$lib/components/ui/input/index.js'
  import ColorSwatches from './ColorSwatches.svelte'
  import { createWorkspace, updateWorkspace, deleteWorkspace, setActiveWorkspace, DEFAULT_WORKSPACE_ID } from '$lib/stores/workspaces.js'
  import { releaseWorkspace } from '$lib/stores/connections.js'

  /**
   * @type {{
   *   open?: boolean,
   *   workspace?: import('$lib/stores/workspaces.js').Workspace | null,
   *   onchanged?: () => void,
   *   onclosed?: () => void,
   * }}
   */
  let { open = $bindable(false), workspace = null, onchanged = () => {}, onclosed } = $props()

  let name = $state('')
  let color = $state(/** @type {import('$lib/stores/workspaces.js').ColorId} */ ('blue'))
  let confirmDelete = $state(false)

  $effect(() => {
    if (!open) return
    name = workspace?.name ?? ''
    color = workspace?.color ?? 'green'
    confirmDelete = false
  })

  function submit() {
    if (!name.trim()) return
    if (workspace) {
      updateWorkspace(workspace.id, { name, color })
    } else {
      const w = createWorkspace(name, color)
      setActiveWorkspace(w.id)
    }
    open = false
    onchanged()
  }

  function remove() {
    if (!workspace || workspace.id === DEFAULT_WORKSPACE_ID) return
    if (!confirmDelete) {
      confirmDelete = true
      return
    }
    deleteWorkspace(workspace.id, releaseWorkspace)
    open = false
    onchanged()
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content
    showCloseButton={false}
    class="lit-sheet w-[min(26rem,calc(100vw-2rem))] gap-0 overflow-hidden p-0 sm:max-w-none"
    onCloseAutoFocus={(e) => {
      // bits-ui also calls this once while it opens.
      if (open || !onclosed) return
      e.preventDefault()
      onclosed()
    }}
  >
    <form onsubmit={(e) => { e.preventDefault(); submit() }}>
      <div class="lit-sheet-body flex flex-col gap-5 px-5 pt-5 pb-5">
        <div>
          <Dialog.Title class="text-ui-lg font-medium text-foreground">{workspace ? 'Edit workspace' : 'New workspace'}</Dialog.Title>
          <Dialog.Description class="mt-1 text-ui-sm text-muted-foreground text-pretty">
            A workspace keeps a set of connections together, like Home, Office or a client.
          </Dialog.Description>
        </div>
        <div class="flex items-center gap-3">
          <WorkspaceMark workspace={{ name: name.trim() || 'W', color }} size="lg" />
          <Input bind:value={name} placeholder="Office" aria-label="Name" class="h-9" autofocus />
        </div>
        <ColorSwatches value={color} label="Colour" onchange={(c) => (color = /** @type {any} */ (c ?? 'gray'))} />
      </div>
      <div class="flex h-13 items-center gap-1.5 px-3">
        {#if workspace && workspace.id !== DEFAULT_WORKSPACE_ID}
          <button type="button" class={cn(PILL, 'px-3.5', confirmDelete ? 'border-destructive/40 text-destructive hover:text-destructive' : 'hover:text-destructive')} onclick={remove}>
            {confirmDelete ? 'Delete, and move its connections to Personal' : 'Delete'}
          </button>
        {/if}
        <span class="flex-1"></span>
        {#if !confirmDelete}<button type="button" class={cn(PILL, 'px-3.5')} onclick={() => (open = false)}>Cancel</button>{/if}
        <button type="submit" class={cn(SUBMIT_PILL, 'pe-4')} disabled={!name.trim()}>{workspace ? 'Save' : 'Create'}</button>
      </div>
    </form>
  </Dialog.Content>
</Dialog.Root>
