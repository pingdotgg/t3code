/**
 * @title Writing to rows of a stream query
 *
 * Optimistic writes to rows of a stream query, a version overlay and queued
 * renames.
 */
import { Context, Effect, Layer, Schema, Stream } from "effect"
import { Command } from "effect/ui"
import { LiveNotes } from "./20_stream-queries.ts"
import { applyChange, LiveNote, NoteSync } from "./fixtures/NoteSync.ts"

// Why an overlay: a run that only patches an open stream doesn't reopen it.
// On success the patch is held only until the NEXT element, and that
// element can predate the write or be about another row, so the old title
// flashes back. Recording the row the server wrote, with its version, and
// laying it over older rows keeps the new title until the stream catches up.
export class WrittenNotes extends Context.Service<WrittenNotes, {
  record(folderId: string, row: LiveNote): void
  overlay(folderId: string, rows: ReadonlyMap<string, LiveNote>): ReadonlyMap<string, LiveNote>
}>()("app/WrittenNotes") {
  // Records are keyed by folder, and the Layer is built once per client.
  // On a server, build it per request so one user's writes never reach
  // another's render. Clear the records if the source resets its versions.
  static readonly layer = Layer.sync(WrittenNotes, () => {
    const folders = new Map<string, Map<string, LiveNote>>()
    return WrittenNotes.of({
      record: (folderId, row) => {
        let mine = folders.get(folderId)
        if (mine === undefined) folders.set(folderId, mine = new Map())
        if ((mine.get(row.id)?.version ?? -1) < row.version) mine.set(row.id, row)
      },
      overlay: (folderId, rows) => {
        const mine = folders.get(folderId)
        if (mine === undefined || mine.size === 0) return rows
        const next = new Map(rows)
        for (const [id, row] of mine) {
          const current = rows.get(id)
          // The stream caught up (or the row is gone): drop the record.
          if (current === undefined || current.version >= row.version) mine.delete(id)
          else next.set(id, row)
        }
        return next
      }
    })
  })
}

// The `LiveNotes` Layer for an app that writes rows: the same fold as its
// plain `layer`, with every element passed through the overlay.
export const LiveNotesLayer = LiveNotes.toLayer(
  Effect.gen(function*() {
    const sync = yield* NoteSync
    const written = yield* WrittenNotes
    return ({ folderId }) =>
      sync.changes(folderId).pipe(
        Stream.mapAccum(
          (): ReadonlyMap<string, LiveNote> => new Map(),
          (rows, change) => {
            const next = applyChange(rows, change)
            return [next, [written.overlay(folderId, next)]] as const
          }
        )
      )
  })
)

// `mode: "queue"` with `group: ["id"]` runs renames of one note in order.
// Without it, a push could confirm the second rename while the first one's
// live patch still writes the older title. The queue orders runs within one
// component instance, so send a row's renames from one place.
export class RenameNote extends Command.Service<RenameNote>()("notes/RenameNote", {
  args: { folderId: Schema.String, id: Schema.String, title: Schema.String },
  success: LiveNote,
  mode: "queue",
  group: ["id"],
  // The patch is live from issue, so the new title shows at once. Set the
  // title rather than deriving it from the old value: an element that
  // already holds the rename can arrive while the patch is live.
  optimistic: ({ folderId, id, title }) => [
    LiveNotes.patch({ folderId }, (rows) => {
      const row = rows.get(id)
      return row === undefined ? rows : new Map(rows).set(id, { ...row, title })
    })
  ]
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const sync = yield* NoteSync
      const written = yield* WrittenNotes
      return ({ folderId, id, title }) =>
        sync.rename(id, title).pipe(
          Effect.tap((row) => Effect.sync(() => written.record(folderId, row)))
        )
    })
  )
}

// One `WrittenNotes` must back both the query and the Command.
export const NoteWritesLayer = Layer.mergeAll(LiveNotesLayer, RenameNote.layer).pipe(
  Layer.provide(WrittenNotes.layer)
)
