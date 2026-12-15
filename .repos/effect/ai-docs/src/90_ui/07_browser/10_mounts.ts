/**
 * @title Attaching a third-party widget with a mount
 *
 * Hand an element to an editor library with `Mount.makeStream`, and test it in
 * a Scene.
 */
import { Note } from "#domain/Note"
import { Effect, Queue, Schema, Stream } from "effect"
import { Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Scene } from "effect/ui/testing"

// The library's API, such as a CodeMirror-style editor. A real app imports
// it; all it needs is a host element.
interface Editor {
  readonly text: () => string
  readonly setText: (text: string) => void
  readonly onChange: (f: (text: string) => void) => void
  readonly destroy: () => void
}
declare const createEditor: (node: HTMLElement, text: string) => Editor

// A mount is defined once, at module level, like a Command, and named for
// what it does to the element. Use `Mount.make` for work that ends with one
// result, such as measuring a box, and `Mount.makeStream` for work that
// reports as it goes, such as an editor's changes.
//
// The `node` annotation is the node the body needs, so `onMount` rejects
// an element that renders to anything else.
export const AttachEditor = Mount.makeStream(
  "AttachEditor",
  { args: { text: Schema.String } },
  (node: HTMLElement, { text }, changes) =>
    Stream.callback<string>(Effect.fnUntraced(function*(queue) {
      // The body runs in the mount's Scope, which closes when the element is
      // removed, so `acquireRelease` ties the editor's life to the element.
      const editor = yield* Effect.acquireRelease(
        Effect.sync(() => createEditor(node, text)),
        (editor) => Effect.sync(() => editor.destroy())
      )
      editor.onChange((text) => Queue.offerUnsafe(queue, text))
      // A render doesn't rebuild the editor. `changes` gives the args each
      // time a render changes them, so the Model's text is pushed in, and
      // the echo of the user's own typing is skipped.
      yield* Stream.runForEach(changes, ({ text }) =>
        Effect.sync(() => {
          if (editor.text() !== text) editor.setText(text)
        })).pipe(Effect.forkScoped)
    }))
)

// A stream mount reports facts, as a Subscription does.
const NoteBodyMessage = UiSchema.TaggedEnum({
  ChangedEditor: { text: Schema.String },
  ClickedRevert: {}
})

export const NoteBody = Html.component({
  name: "NoteBody",
  props: Schema.Struct({ note: Note }),
  model: Schema.Struct({ body: Schema.String }),
  message: NoteBodyMessage
}).make({
  init: ($) => ({ body: $.props.note.body }),
  update: {
    ChangedEditor: ($, { text }) => $.evolve({ body: text }),
    // Reverting only changes the Model: the mount's `changes` carries the
    // new text to the editor.
    ClickedRevert: ($) => $.evolve({ body: $.props.note.body })
  },
  // An element takes one mount. `Mount.map` turns the definition's result
  // into this component's message, and each result goes through the latest
  // render's map. Mounts never run on the server, so the server sends an
  // empty `<div>` and the editor appears once the client mounts it.
  view: (h, model) =>
    h.section(
      h.div.class("editor").onMount(
        AttachEditor({ text: model.body }).pipe(
          Mount.map((text) => NoteBodyMessage.ChangedEditor({ text }))
        )
      ),
      h.button.on("click", NoteBodyMessage.ClickedRevert())
        .disabled(model.body === h.props.note.body)
        .children("Revert")
    )
})

// Nothing runs in a Scene, and `TestHost` records mounts without running
// their bodies. `expectMount` asserts on the args the view rendered, and
// `mounted` sends what the body would have produced, before `Mount.map`.
// A mount the view starts is work in flight: the next message step fails
// until one of them names it. A `Play` has the same steps for any mount in
// the tree, and `mounted(locator, AttachEditor, text)` picks one element's.
const note: Note = { id: "n1", title: "Groceries", body: "milk" }

export const editedAndReverted = Effect.gen(function*() {
  const s = yield* Scene.make(NoteBody, { note })
  s.expectMount(AttachEditor({ text: "milk" }))
    .mounted(AttachEditor, "milk, eggs")
    .expectMount(AttachEditor({ text: "milk, eggs" }))
    .click("Revert")
    .expectMount(AttachEditor({ text: "milk" }))
})
