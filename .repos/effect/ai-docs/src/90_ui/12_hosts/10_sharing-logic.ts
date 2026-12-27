/**
 * @title Sharing a component across hosts
 *
 * Write logic once with `.logic(...)` and finish it with `Html.component` and
 * `OpenTui.component`.
 */
import { Note } from "#domain/Note"
import { OpenTui, OpenTuiCommand, OpenTuiSubscription } from "@effect/ui-opentui"
import { Effect, Schema } from "effect"
import { Command, Component, Head, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Story } from "effect/ui/testing"
import { Notes } from "../fixtures/notes/services/Notes.ts"

// The logic lives in a module that imports no host. Name messages after what
// the user asked for, not the gesture: `RequestedSave` is a form submit in
// the browser and Enter in the terminal.
export const QuickNoteMessage = UiSchema.TaggedEnum({
  ChangedTitle: { title: Schema.String },
  RequestedSave: {},
  SucceededSave: { note: Note },
  FailedSave: { reason: Schema.String }
})

// The write is a `Command.Service` over `Notes`, so both apps provide the
// same `layer` and only the HTTP client under `Notes` differs.
export class CaptureNote extends Command.Service<CaptureNote>()(
  "notes/CaptureNote",
  { args: { title: Schema.String }, success: QuickNoteMessage }
) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const notes = yield* Notes
    return ({ title }) =>
      notes.save({ id: crypto.randomUUID(), title, body: "" }).pipe(
        Effect.match({
          onSuccess: (note) => QuickNoteMessage.SucceededSave({ note }),
          onFailure: (error) => QuickNoteMessage.FailedSave({ reason: error.reason })
        })
      )
  }))
}

// `.logic` takes everything but the view. Logic can't have `shares` or
// `parts`, and hosts can't add props, queries, `reads`, slots or events.
const QuickNoteDef = Component.define({
  name: "QuickNote",
  model: Schema.Struct({
    title: Schema.String,
    saving: Schema.Boolean,
    error: Schema.NullOr(Schema.String)
  }),
  message: QuickNoteMessage
})

export const QuickNoteLogic = QuickNoteDef.logic({
  init: () => ({ title: "", saving: false, error: null }),
  update: {
    ChangedTitle: ($, { title }) => $.evolve({ title }),
    RequestedSave: ($) =>
      $.model.saving || $.model.title.trim() === ""
        ? $.model
        : $.evolve({ saving: true, error: null }).run(
          CaptureNote.make({ title: $.model.title.trim() })
        ),
    SucceededSave: () => ({ title: "", saving: false, error: null }),
    FailedSave: ($, { reason }) => $.evolve({ saving: false, error: reason })
  },
  // The tab title in the browser, the window title in a terminal.
  head: ({ model }) => [Head.title(model.saving ? "Saving..." : "Quick note")]
})

// The logic has an empty view, so a Story tests every rule with no host.
export const testLogic = Effect.gen(function*() {
  const story = yield* Story.make(QuickNoteLogic, {})
  story.send(QuickNoteMessage.ChangedTitle({ title: "  Groceries " }))
  story.send(QuickNoteMessage.RequestedSave())
    .expectExact(CaptureNote.make({ title: "Groceries" }))
    .resolve(CaptureNote, QuickNoteMessage.FailedSave({ reason: "Offline" }))
  return story.model // { title: "  Groceries ", saving: false, error: "Offline" }
}).pipe(Effect.scoped)

const ErrorText = Html.ref("QuickNote.error", "p")

// The browser host. A host handler for a shared tag is optional and runs
// after the logic's, on the Model it returned: here it focuses the error.
export const WebQuickNote = Html.component(QuickNoteLogic).make({
  update: {
    FailedSave: ($) => $.run(HtmlCommand.focus(ErrorText, () => Component.noop))
  },
  view: (h, model) =>
    h.form.on("submit", QuickNoteMessage.RequestedSave()).children(
      h.input.attr("aria-label", "Title").value(model.title)
        .on("input", ({ value }) => QuickNoteMessage.ChangedTitle({ title: value })),
      h.button.attr("type", "submit").children("Save"),
      model.error !== null &&
        h.p.ref(ErrorText).attr("tabindex", "-1").children(model.error)
    )
})

// The terminal host adds a message only it has (`model` adds Model fields)
// and must handle every tag it adds.
const TuiMessage = UiSchema.TaggedEnum({ PressedEscape: {} })

export const TuiQuickNote = OpenTui.component(QuickNoteLogic, {
  message: TuiMessage
}).make({
  update: { PressedEscape: ($) => $.run(OpenTuiCommand.quit()) },
  subscriptions: () => [
    OpenTuiSubscription.shortcuts([
      { key: "escape", message: TuiMessage.PressedEscape(), whileTyping: true }
    ])
  ],
  view: (h, model) =>
    h.box.style({ flexDirection: "column", border: true }).title("Quick note")
      .children(
        h.input.style({ width: 40 }).value(model.title).focused(true)
          .on("input", ({ value }) => QuickNoteMessage.ChangedTitle({ title: value }))
          .on("enter", QuickNoteMessage.RequestedSave()),
        model.error !== null && h.text.style({ fg: "red" }).children(model.error)
      )
})
