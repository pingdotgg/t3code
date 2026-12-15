/**
 * @title Following server-pushed data with a stream query
 *
 * A `Query.StreamService` over server-pushed changes, shared by several
 * filtered views.
 */
import { Effect, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { applyChange, LiveNote, NoteSync } from "./fixtures/NoteSync.ts"

// A stream query is declared like any query, without `staleTime`: an entry
// is fresh while its stream is open. Every watcher of one folder shares one
// entry and one open stream, and each element replaces the entry's value.
//
// Keep a collection as ONE entry of rows per folder, not one entry per row.
// One pushed change then reaches every view of the folder, and a server
// render ships the rows once.
export class LiveNotes extends Query.StreamService<LiveNotes>()("notes/LiveNotes", {
  args: { folderId: Schema.String },
  success: Schema.ReadonlyMap(Schema.String, LiveNote)
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const sync = yield* NoteSync
      // Fold the pushed changes into a map of rows. Each folded map is one
      // element, so the components always see the whole folder.
      return ({ folderId }) =>
        sync.changes(folderId).pipe(
          Stream.mapAccum(
            (): ReadonlyMap<string, LiveNote> => new Map(),
            (rows, change) => {
              const next = applyChange(rows, change)
              return [next, [next]] as const
            }
          )
        )
    })
  )
}

export const FolderMessage = UiSchema.TaggedEnum({
  ToggledPinnedOnly: {}
})

// A row is a function of the row object alone. `applyChange` keeps the
// object of a row that didn't change, so `h.lazy` reuses its node and only
// the changed rows are built again on each push.
const noteRow = (h: Html.H<typeof FolderMessage.Type>, note: LiveNote) =>
  h.li.key(note.id).children(note.pinned ? `${note.title} (pinned)` : note.title)

export const FolderNoDeps = Html.component({
  name: "Folder",
  props: Schema.Struct({ folderId: Schema.String }),
  model: Schema.Struct({ pinnedOnly: Schema.Boolean }),
  message: FolderMessage,
  queries: {
    notes: { query: LiveNotes, args: ({ props }) => ({ folderId: props.folderId }) }
  }
}).make({
  init: () => ({ pinnedOnly: false }),
  update: { ToggledPinnedOnly: ($) => $.evolve({ pinnedOnly: (b) => !b }) },
  // The view reads the pushed rows from `h.queries`, never from a copy in
  // the Model, and filters and sorts them itself. A sidebar showing pinned
  // notes of the same folder watches the same entry with its own filter.
  view: (h, model) =>
    h.section(
      h.label(
        h.input.attr("type", "checkbox").checked(model.pinnedOnly)
          .on("change", FolderMessage.ToggledPinnedOnly()),
        "Pinned only"
      ),
      AsyncResult.match(h.queries.notes, {
        onInitial: () => h.p("Connecting…"),
        onFailure: () => h.p("Lost the connection to this folder."),
        onSuccess: ({ value }) =>
          h.ul(
            Array.from(value.values())
              .filter((note) => !model.pinnedOnly || note.pinned)
              .sort((a, b) => a.title.localeCompare(b.title))
              .map((note) => h.lazy(noteRow, note))
          )
      })
    )
})

// The stream closes `idleTimeToLive` (5 minutes by default) after the last
// watcher leaves, so moving between folders doesn't reconnect each time.
// `NoteSync` holds the app's one connection, so the entry module provides it.
export const Folder = FolderNoDeps.pipe(Component.provide(LiveNotes.layer))
