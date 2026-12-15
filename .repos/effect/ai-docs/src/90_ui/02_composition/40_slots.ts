/**
 * @title Filling a component's slots
 *
 * Pass markup and children into a component's named slots, and when to use
 * slots over headless.
 */
import { Note } from "#domain/Note"
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
// `Collapsible` declares `slots: ["summary", "body"]` and places each one
// with `h.slots.<name>`. Read `fixtures/kit/Collapsible.ts` for that side.
import { Collapsible } from "../fixtures/kit/Collapsible.ts"
import { NoteLinkPicker } from "../fixtures/notes/components/NoteLinkPicker.ts"

// Slots or headless? Use slots when the child owns the frame and its state
// and the parent only fills the holes: a collapsible, a card, a dialog
// shell. Use a headless component when the parent draws all of the markup
// and the child brings only behaviour: a listbox, a menu. A component can't
// have both.

export const NoteDetailsMessage = UiSchema.TaggedEnum({
  LinkedNote: { id: Schema.String }
})

export const NoteDetails = Html.component({
  name: "NoteDetails",
  props: Schema.Struct({ note: Note }),
  model: Schema.Struct({ links: Schema.Array(Schema.String) }),
  message: NoteDetailsMessage
}).make({
  init: () => ({ links: [] }),
  update: {
    LinkedNote: ($, { id }) => $.evolve({ links: (links) => [...links, id] })
  },
  view: (h, model) =>
    // The slot content is written with this view's `h`, so it is this
    // component's: its handlers send `NoteDetailsMessage`s, the picker's
    // events map through this `onEmit`, and the picker's services resolve
    // from where `NoteDetails` sits, not from the Collapsible's Layers.
    // When this view re-renders, only the slot content is patched; the
    // Collapsible's own view doesn't run.
    Collapsible(h, {
      key: "links",
      slots: {
        summary: h.h3(`Links (${model.links.length})`),
        // The Collapsible decides whether and where a slot shows. While it is
        // closed the body isn't placed, so the picker is unmounted and its
        // state is lost; reopening mounts a fresh one. A slot left out of
        // `slots` shows nothing.
        //
        // A child in a slot gets a path under the slot:
        // `/NoteDetails/Collapsible[links]/[body]/NoteLinkPicker[]`.
        body: [
          h.ul(model.links.map((id) => h.li.key(id).children(id))),
          NoteLinkPicker(h, {
            props: { noteId: h.props.note.id },
            onEmit: { Linked: ({ id }) => NoteDetailsMessage.LinkedNote({ id }) }
          })
        ]
      }
    })
})

// Testing: a Scene of `NoteDetails` shows the content it passes. A Scene of
// the slotted component alone passes its own content:
// `yield* Scene.make(Collapsible, {}, { slots: (h) => ({ summary: h.h3("Links") }) })`.
