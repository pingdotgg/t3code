/**
 * @title Keyboard shortcuts on the whole page
 *
 * Page-wide keyboard shortcuts with `HtmlSubscription.keySequences`, gated on
 * the Model.
 */
import { Note } from "#domain/Note"
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import { HtmlLocator, HtmlPlay, HtmlScene } from "effect/ui/html/testing"
import { Locator, TestHost } from "effect/ui/testing"

const HELP = "j/k: move, g g: top, Esc: close help"

const NoteListMessage = UiSchema.TaggedEnum({
  PressedNext: {},
  PressedPrevious: {},
  PressedGoToTop: {},
  PressedHelp: {},
  PressedEscape: {}
})

// Keys for the whole page go in `subscriptions`. A key that only matters
// inside a field belongs to that field's `.on("keydown", ...)`.
export const NoteList = Html.component({
  name: "NoteList",
  props: Schema.Struct({ notes: Schema.Array(Note) }),
  model: Schema.Struct({ selected: Schema.Number, helpOpen: Schema.Boolean }),
  message: NoteListMessage
}).make({
  init: () => ({ selected: 0, helpOpen: false }),
  update: {
    PressedNext: ($) =>
      $.evolve({
        selected: (i) => Math.min(i + 1, $.props.notes.length - 1)
      }),
    PressedPrevious: ($) => $.evolve({ selected: (i) => Math.max(i - 1, 0) }),
    PressedGoToTop: ($) => $.evolve({ selected: 0 }),
    PressedHelp: ($) => $.evolve({ helpOpen: true }),
    PressedEscape: ($) => $.evolve({ helpOpen: false })
  },
  view: (h, model) =>
    h.div(
      h.ul.attr("role", "listbox").attr("aria-label", "Notes").children(
        h.props.notes.map((note, i) =>
          h.li.attrs({
            role: "option",
            "aria-selected": `${i === model.selected}`
          }).children(note.title)
        )
      ),
      model.helpOpen && h.p(HELP)
    ),
  // An instance has one `keydown` listener on the document per phase, and
  // `shortcuts`, `keySequences` and `onDocument("keydown")` all take it.
  // Listing two fails as a duplicate key, so every row goes in one table:
  // `keySequences` takes single-key rows too.
  //
  // Rows skip keys typed into a field unless `whileTyping` is set. The
  // listener reads the table from the latest `subscriptions`, so a row can
  // depend on the Model: Escape is listed only while help is open.
  // Use `onWindow` for window focus, page scroll, and viewport resize events.
  subscriptions: ({ model }) => [
    HtmlSubscription.keySequences([
      { key: "j", message: NoteListMessage.PressedNext() },
      { key: "k", message: NoteListMessage.PressedPrevious() },
      { keys: ["g", "g"], message: NoteListMessage.PressedGoToTop() },
      { key: "?", message: NoteListMessage.PressedHelp() },
      ...(model.helpOpen
        ? [{
          key: "Escape",
          message: NoteListMessage.PressedEscape(),
          whileTyping: true
        }]
        : [])
    ])
  ]
})

const notes: ReadonlyArray<Note> = [
  { id: "a", title: "Groceries", body: "" },
  { id: "b", title: "Reading list", body: "" },
  { id: "c", title: "Trip plan", body: "" }
]

const selected = (title: string) => HtmlLocator.role("option", { name: title })

// `fireDocument` runs the active listener with the payload, its missing
// fields defaulted, and throws when nothing listens. `timeStamp` drives the
// sequence timeout (one second by default) without a clock.
export const movedWithKeys = Effect.gen(function*() {
  const s = yield* HtmlScene.make(NoteList, { notes })
  s.fireDocument("keydown", { key: "j" }).expectDefaultPrevented()
    .fireDocument("keydown", { key: "j" })
    .expect(selected("Trip plan")).toHaveAttribute("aria-selected", "true")
    // Typed into a field: ignored.
    .fireDocument("keydown", { key: "k", editable: true }).expectIgnored()
    .fireDocument("keydown", { key: "g", timeStamp: 0 })
    .fireDocument("keydown", { key: "g", timeStamp: 300 })
    .expect(selected("Groceries")).toHaveAttribute("aria-selected", "true")
})

// `HtmlPlay.press` presses a key as a user would: the focused element hears
// it first, then the document listeners. A `Play` without the HTML steps
// provides `TestGlobalEvents.layer` and calls `TestGlobalEvents.fire`.
export const helpOpenedAndClosed = Effect.gen(function*() {
  const play = yield* HtmlPlay.make(NoteList, { notes })
  yield* play.press("?")
  yield* play.expect(Locator.text(HELP)).toExist()
  yield* play.press("Escape")
  yield* play.expect(Locator.text(HELP)).toBeAbsent()
}).pipe(Effect.provide(TestHost.layer()))
