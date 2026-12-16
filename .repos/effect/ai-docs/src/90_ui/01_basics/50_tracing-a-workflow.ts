/**
 * @title Tracing a workflow across Commands
 *
 * Continue one trace across several Commands with `Command.SpanContext` and
 * `withParentSpan`.
 */
import { Note } from "#domain/Note"
import { Effect, Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Notes } from "../fixtures/notes/services/Notes.ts"

// Each Command run gets its own span, with its work and RPCs as children. A
// workflow spread over several runs, such as "check, ask, then rename", is
// clearer as one trace.

// A shared check: it returns how many other notes already use the title.
class CountTitleClashes extends Command.Service<CountTitleClashes>()(
  "notes/CountTitleClashes",
  { args: { note: Note }, success: Schema.Number }
) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const notes = yield* Notes
    return ({ note }) =>
      notes.list.pipe(
        Effect.map((all) => all.filter((n) => n.id !== note.id && n.title === note.title).length)
      )
  }))
}

// Without `success` a Command.Service is silent: its run sends no message.
class SaveTitle extends Command.Service<SaveTitle>()("notes/SaveTitle", { args: { note: Note } }) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const notes = yield* Notes
    return ({ note }) => notes.save(note).pipe(Effect.ignore)
  }))
}

const RenameMessage = UiSchema.TaggedEnum({
  SubmittedTitle: { title: Schema.String },
  // `Command.SpanContext` is the Schema for a span kept in the Model.
  CompletedCountTitleClashes: { count: Schema.Number, span: Command.SpanContext },
  ClickedConfirmRename: {}
})

export const RenameNoDeps = Html.component({
  name: "Rename",
  props: Schema.Struct({ note: Note }),
  model: Schema.Struct({
    title: Schema.String,
    confirm: Schema.NullOr(Schema.Struct({ count: Schema.Number, span: Command.SpanContext }))
  }),
  message: RenameMessage
}).make({
  init: ($) => ({ title: $.props.note.title, confirm: null }),
  update: {
    // The mapping in `Command.map` and `Command.match` gets the run's span
    // context as its second argument.
    SubmittedTitle: ($, { title }) =>
      $.evolve({ title }).run(
        CountTitleClashes.make({ note: { ...$.props.note, title } }).pipe(
          Command.map((count, span) => RenameMessage.CompletedCountTitleClashes({ count, span }))
        )
      ),
    // No clash: rename now, under the check's span. A clash: keep the span in
    // the Model while the user decides. No span or fiber stays open during
    // the wait, so the trace shows it as a gap between the two runs.
    CompletedCountTitleClashes: ($, { count, span }) =>
      count === 0
        ? $.run(
          SaveTitle.make({ note: { ...$.props.note, title: $.model.title } })
            .pipe(Command.withParentSpan(span))
        )
        : $.evolve({ confirm: { count, span } }),
    // Without `withParentSpan`, a Command starts a trace of its own, even
    // when issued while handling another Command's result.
    ClickedConfirmRename: ($) =>
      $.evolve({ confirm: null }).run(
        SaveTitle.make({ note: { ...$.props.note, title: $.model.title } })
          .pipe(Command.withParentSpan($.model.confirm?.span))
      )
  },
  view: (h, model) =>
    h.div(
      h.form.on("submit", ({ entries }) =>
        RenameMessage.SubmittedTitle({
          title: String(entries.find(([name]) => name === "title")?.[1] ?? "")
        })).children(
          h.input.attrs({ name: "title", value: model.title }),
          h.button.children("Rename")
        ),
      model.confirm !== null &&
        h.p(
          `${model.confirm.count} other notes use this title. `,
          h.button.on("click", RenameMessage.ClickedConfirmRename()).children("Rename anyway")
        )
    )
})

// Refetches caused by a run's `invalidates` are children of the run's span.
// In the message log, `CommandStarted` and `FetchStarted` carry the parent
// span id.
