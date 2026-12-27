/**
 * @title Command results and lifetime
 *
 * Return your own messages from a Command, `Command.match` a shared one, and
 * pick which instance issues it.
 */
import { Note, NoteSaveError, NotesTag } from "#domain/Note"
import { ListNotes } from "#queries/ListNotes"
import { Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Notes } from "../fixtures/notes/services/Notes.ts"

// Two ways to shape a Command's result:
//
// - Only one component consumes it (the usual case, like `SaveNote` in the
//   NoteEditor fixture): the body returns that component's messages and
//   turns its typed failure into one with `Effect.match`. The Command lives
//   in that component's file.
// - Several components issue it, or it comes from a library (a Router's
//   `replace`): the body returns its own result and keeps its typed error.
//   `make` then gives an `Unmatched` Command, which `$.run` rejects until
//   each caller maps it with `Command.match` (or `Command.map` and
//   `Command.asNoop` when it can't fail).
//
// `DuplicateNote` is the second kind: the note list and the note page both
// offer "Duplicate", so it knows neither component's messages.
export class DuplicateNote extends Command.Service<DuplicateNote>()(
  "notes/DuplicateNote",
  { args: { note: Note }, success: Note, error: NoteSaveError, invalidates: () => [NotesTag] }
) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const notes = yield* Notes
    return ({ note }) => notes.save({ ...note, id: crypto.randomUUID(), title: `${note.title} (copy)` })
  }))
}

export const NoteListMessage = UiSchema.TaggedEnum({
  ClickedDuplicate: { note: Note },
  SucceededDuplicateNote: { id: Schema.String },
  FailedDuplicateNote: { reason: Schema.String }
})

// The list's `.pipe(Component.provide(...))` would add `DuplicateNote.layer`
// and `ListNotes.layer`, as in the fixtures.
export const NoteListNoDeps = Html.component({
  name: "NoteList",
  model: Schema.Struct({ notice: Schema.String }),
  message: NoteListMessage,
  queries: { notes: { query: ListNotes, args: () => ({}) } }
}).make({
  init: () => ({ notice: "" }),
  update: {
    // Every run belongs to the instance that issued it: when that instance
    // unmounts, its running Commands are interrupted and queued ones dropped.
    // So issue a Command from the instance that outlives its effect. Here the
    // list issues it for a row: a row that issued an optimistic delete would
    // unmount when the patch removes it, interrupting its own delete. A save
    // that must survive leaving the page goes on the layout. Wrapping the body
    // in `Effect.uninterruptible` only lets a started run finish, and its
    // result then reaches no `update`.
    //
    // In development, moving a child to another element or slot can report
    // `Command.InterruptedByRemount`: the same view remounted the same component
    // and key in one flush, losing Command runs or undelivered results.
    // `TestHost.settle` and Play tests fail unless you consume the problem with
    // `expectProblem`. Bind the child with `children` on the definition and
    // place it with `h.children` to keep its instance across placement moves.
    // Remounting in a later flush can still lose work but produces no warning.
    ClickedDuplicate: ($, { note }) =>
      $.run(
        DuplicateNote.make({ note }).pipe(
          Command.match({
            onSuccess: (copy) => NoteListMessage.SucceededDuplicateNote({ id: copy.id }),
            onFailure: (error) => NoteListMessage.FailedDuplicateNote({ reason: error.reason })
          })
        )
      ),
    SucceededDuplicateNote: ($) => $.evolve({ notice: "Duplicated" }),
    FailedDuplicateNote: ($, { reason }) => $.evolve({ notice: reason })
  },
  view: (h, model) =>
    h.section(
      AsyncResult.match(h.queries.notes, {
        onInitial: () => h.p("Loading…"),
        onFailure: () => h.p("The notes couldn't be loaded."),
        onSuccess: ({ value }) =>
          h.ul(value.map((note) =>
            h.li.key(note.id).children(
              note.title,
              h.button.on("click", NoteListMessage.ClickedDuplicate({ note })).children("Duplicate")
            )
          ))
      }),
      model.notice !== "" && h.p.attr("role", "status").children(model.notice)
    )
})

// In a `Story` or `Scene`, a Command whose body returns a message resolves
// with that message. A matched one resolves with its own value
// (`s.resolve(DuplicateNote, copy)`) or fails with its typed error, and the
// mapping above runs in the test.
