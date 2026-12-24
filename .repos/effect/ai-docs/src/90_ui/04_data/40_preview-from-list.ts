/**
 * @title Showing a preview from a list while a detail query loads
 *
 * Show a clicked note's title while its detail query loads. A shared
 * `UiAtom` holds the preview outside the detail query's cache.
 */
import { Note } from "#domain/Note"
import { GetNote } from "#queries/GetNote"
import { ListNotes } from "#queries/ListNotes"
import { Layer, Option, Schema, Struct } from "effect"
import { AsyncResult, Atom } from "effect/reactivity"
import { Component, UiAtom, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Notes } from "../fixtures/notes/services/Notes.ts"
import { AppRoute } from "../fixtures/routes.ts"

// Keep the card schema and preview slot in a shared module so neither page
// needs to import the other's queries.
export const NoteCard = Schema.Struct(Struct.pick(Note.fields, ["id", "title"]))
export type NoteCard = typeof NoteCard.Type

// A single slot bounds storage to one card. `keepAlive` retains it between
// the list unmounting and the detail page mounting.
export const NotePreview = UiAtom.share(
  Atom.make<Option.Option<NoteCard>>(Option.none()).pipe(Atom.keepAlive),
  {
    name: "NotePreview",
    schema: Schema.Option(NoteCard)
  }
)

export const NotesListMessage = UiSchema.TaggedEnum({
  ClickedNote: { card: NoteCard }
})

export const NotesListNoDeps = Html.component({
  name: "NotesList",
  model: Schema.Null,
  message: NotesListMessage,
  queries: { notes: { query: ListNotes, args: () => ({}) } }
}).make({
  init: () => null,
  // This update runs before the Router follows the link in the same tab,
  // making the card available on the detail page's first render.
  update: ($, { card }) => $.run(NotePreview.set(Option.some(card))),
  view: (h) =>
    AsyncResult.match(h.queries.notes, {
      onInitial: () => h.p("Loading notes…"),
      onFailure: () => h.p("The notes couldn't be loaded."),
      onSuccess: ({ value: notes }) =>
        h.ul(
          notes.map((note) =>
            h.li.key(note.id).children(
              h.a.attr("href", AppRoute.Note.href({ params: { id: note.id } }))
                .on("click", NotesListMessage.ClickedNote({ card: { id: note.id, title: note.title } }))
                .children(note.title)
            )
          )
        )
    })
})

export const NoteDetailNoDeps = Html.component({
  name: "NoteDetail",
  props: Schema.Struct({ id: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    note: {
      query: GetNote,
      args: ({ props }) => ({ id: props.id }),
      // On an ID change, show the next preview or loading message rather than
      // the previous note while the new query loads.
      dropPrevious: true
    }
  },
  // Provide a shared `AtomRegistry` at the app root so both pages use the same slot.
  reads: { preview: NotePreview }
}).make({
  init: () => null,
  update: () => null,
  view: (h) => {
    // A direct visit or a different card in the slot shows only the loading
    // message until the query settles. A matching preview also stays on failure.
    const heading = Option.match(
      Option.filter(h.reads.preview, (card) => card.id === h.props.id),
      { onNone: () => null, onSome: (card) => h.h1(card.title) }
    )

    return AsyncResult.match(h.queries.note, {
      onInitial: () => h.article(heading, h.p("Loading note…")),
      onFailure: () => h.article(heading, h.p.attr("role", "alert").children("Couldn't load this note.")),
      onSuccess: ({ value: note }) =>
        h.article(
          h.h1(note.title),
          h.p(note.body)
        )
    })
  }
})

export const NotesList = NotesListNoDeps.pipe(
  Component.provide(ListNotes.layer.pipe(Layer.provide(Notes.layerHttp)))
)

export const NoteDetail = NoteDetailNoDeps.pipe(
  Component.provide(GetNote.layer.pipe(Layer.provide(Notes.layerHttp)))
)
