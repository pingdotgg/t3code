import { Context, type Effect, Schema, type Stream } from "effect"

// A note as the sync engine stores it. `version` grows on every write, so a
// client can tell which of two copies of a row is newer.
export const LiveNote = Schema.Struct({
  id: Schema.String,
  folderId: Schema.String,
  title: Schema.String,
  pinned: Schema.Boolean,
  version: Schema.Number
})
export type LiveNote = typeof LiveNote.Type

// What the sync engine pushes for a folder: the whole folder when the
// subscription opens or resets, then one change per write.
export type NoteChange =
  | { readonly _tag: "Snapshot"; readonly rows: ReadonlyArray<LiveNote> }
  | { readonly _tag: "Upsert"; readonly row: LiveNote }
  | { readonly _tag: "Delete"; readonly id: string }

// The client of a sync engine, such as one over a WebSocket.
export class NoteSync extends Context.Service<NoteSync, {
  changes(folderId: string): Stream.Stream<NoteChange>
  // Writes the title and returns the row the server stored, with its version.
  rename(id: string, title: string): Effect.Effect<LiveNote>
}>()("app/NoteSync") {}

// Folds one change into the rows. Unchanged rows keep their object, so
// `h.lazy` sees the same argument and skips them.
export const applyChange = (
  rows: ReadonlyMap<string, LiveNote>,
  change: NoteChange
): ReadonlyMap<string, LiveNote> => {
  switch (change._tag) {
    case "Snapshot":
      return new Map(change.rows.map((row) => {
        const current = rows.get(row.id)
        return [row.id, current?.version === row.version ? current : row]
      }))
    case "Upsert":
      return new Map(rows).set(change.row.id, change.row)
    case "Delete": {
      const next = new Map(rows)
      next.delete(change.id)
      return next
    }
  }
}
