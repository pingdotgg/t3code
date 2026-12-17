/**
 * @title Declaring a component's queries
 *
 * Query entries with args, `queryMany`, debounce, disabling, `waiting` and
 * `onChange`.
 */
import { GetNote } from "#queries/GetNote"
import { SearchNotes } from "#queries/SearchNotes"
import { Layer, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Notes } from "../fixtures/notes/services/Notes.ts"

export const NoteSidebarMessage = UiSchema.TaggedEnum({
  UpdatedSearch: { q: Schema.String },
  SubmittedSearch: {},
  MissedNote: {}
})

export const NoteSidebarEvents = UiSchema.TaggedEnum({
  Linked: { id: Schema.String },
  // The parent closes the sidebar when its note is gone.
  Missing: { id: Schema.String }
})

export const NoteSidebarNoDeps = Html.component({
  name: "NoteSidebar",
  props: Schema.Struct({
    noteId: Schema.String,
    linkedIds: Schema.Array(Schema.String)
  }),
  // Only what the user did lives in the Model. Every fetched value lives in
  // the query results, so there is no copy to keep in sync.
  model: Schema.Struct({ q: Schema.String }),
  message: NoteSidebarMessage,
  events: NoteSidebarEvents,
  queries: {
    note: {
      query: GetNote,
      args: ({ props }) => ({ id: props.noteId }),
      // Give an entry an `onChange` only when `update` must react to a new
      // result. Return `undefined` for results it doesn't care about.
      // Only a missing note closes the sidebar. A load error stays in the
      // view, since the next fetch may succeed.
      onChange: (result) =>
        Option.exists(AsyncResult.error(result), (error) => error._tag === "NoteNotFound")
          ? NoteSidebarMessage.MissedNote()
          : undefined
    },
    // One query at many args: one cache entry per linked note, shared with
    // every other component that shows the same note.
    linked: {
      queryMany: GetNote,
      args: ({ props }) => props.linkedIds.map((id) => ({ id }))
    },
    results: {
      query: SearchNotes,
      debounce: "300 millis",
      // `undefined` disables the query: an empty box sends no request.
      args: ({ model }) => model.q === "" ? undefined : { q: model.q, page: 1, sort: "asc" as const }
    }
  }
}).make({
  init: () => ({ q: "" }),
  update: {
    UpdatedSearch: (_, { q }) => ({ q }),
    // `update` reads results through `$.queries`. Enter links the first
    // match, but only when the results belong to what is typed now: a kept
    // result for older args is `waiting`.
    SubmittedSearch: ($) => {
      const results = $.queries.results
      const first = AsyncResult.isSuccess(results) && !results.waiting
        ? results.value.notes[0]
        : undefined
      return first === undefined
        ? $.model
        : $.set({ q: "" }).emit(NoteSidebarEvents.Linked({ id: first.id }))
    },
    MissedNote: ($) => $.emit(NoteSidebarEvents.Missing({ id: $.props.noteId }))
  },
  view: (h, model) =>
    h.aside(
      AsyncResult.match(h.queries.note, {
        onInitial: () => h.p("Loading…"),
        onFailure: () => h.p.attr("role", "alert").children("Couldn't load this note."),
        onSuccess: ({ value }) => h.h2(value.title)
      }),
      // A `queryMany` result is a list of `{ args, result }`, one per args,
      // in order. Each row loads on its own; key each row by hand.
      h.ul.attr("aria-label", "Linked notes").children(
        h.queries.linked.map(({ args, result }) =>
          h.li.key(args.id).children(
            AsyncResult.isSuccess(result) ? result.value.title : "Loading…"
          )
        )
      ),
      h.form.on("submit", NoteSidebarMessage.SubmittedSearch()).children(
        h.input.attrs({ type: "search", "aria-label": "Link a note" }).value(model.q)
          .on("input", ({ value }) => NoteSidebarMessage.UpdatedSearch({ q: value }))
      ),
      // While new args load (and during the debounce), the last Success is
      // kept with `waiting: true`, so the list dims instead of flashing
      // empty. Set `dropPrevious: true` on the entry when old results would
      // mislead, such as another customer's orders.
      AsyncResult.match(h.queries.results, {
        onInitial: ({ waiting }) => waiting ? h.p("Searching…") : null,
        onFailure: () => h.p("The search failed."),
        onSuccess: ({ value, waiting }) =>
          h.ul.attr("aria-busy", `${waiting}`).children(
            value.notes.map((note) => h.li.key(note.id).children(note.title))
          )
      })
    )
})

// Both entries use `GetNote`, so one Layer serves them.
export const NoteSidebar = NoteSidebarNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(GetNote.layer, SearchNotes.layer).pipe(Layer.provide(Notes.layerHttp))
  )
)
