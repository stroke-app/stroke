/** Other people in a studio opened through a share link. The host page brings it; without one there is nobody else. */
export interface CellRef {
  table: string
  /** The row's key values as JSON. */
  row: string
  col: string
}
export interface Peer {
  id: number
  name: string
  color: string
  role: 'host' | 'viewer'
  tab: string | null
  cell: CellRef | null
  pointer: (CellRef & { fx: number; fy: number }) | null
  editing: (CellRef & { value: string }) | null
}
export interface Live {
  me: { name: string; color: string }
  peers(): Peer[]
  /** Calls `fn` when anyone moved. Returns how to stop. */
  watch(fn: () => void): () => void
  publish(patch: Partial<Pick<Peer, 'tab' | 'cell' | 'pointer' | 'editing'>>): void
  /** Tells the others a table changed, and hears it from them. */
  changed(table: string): void
  onChanged(fn: (table: string) => void): () => void
  /** The host (an agent, or the app) shows everyone a table. */
  onOpen(fn: (ref: string, by: string) => void): () => void
  /** One text everyone writes in, for the shared console. */
  text?: SharedText
}
export interface SharedText {
  get(): string
  /** Replaces `remove` characters at `at` with `insert`, for everyone. */
  edit(at: number, remove: number, insert: string): void
  /** Hears edits by others, in order. */
  watch(fn: (at: number, remove: number, insert: string) => void): () => void
  /** Where this person's cursor is, for the others to see. */
  select?(from: number, to: number): void
  /** The others' cursors, now and whenever one moves. */
  cursors?(fn: (all: Cursor[]) => void): () => void
}
export interface Cursor {
  id: number
  name: string
  color: string
  from: number
  to: number
}
