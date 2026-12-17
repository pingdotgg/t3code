/**
 * @title Children, keys and events
 *
 * Keyed children, mapping their events and failures, and restarting a child by
 * changing its key.
 */
import { Note } from "#domain/Note"
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { NoteEditor } from "../fixtures/notes/components/NoteEditor.ts"

export const OpenNotesMessage = UiSchema.TaggedEnum({
  // A child's event: the event's verb, then this parent's name for the child.
  SavedNote: { id: Schema.String },
  FailedEditor: { id: Schema.String },
  ClickedDiscardAll: {}
})

export const OpenNotes = Html.component({
  name: "OpenNotes",
  props: Schema.Struct({ notes: Schema.Array(Note) }),
  model: Schema.Struct({
    lastSaved: Schema.NullOr(Schema.String),
    // Part of every editor's key. Bumping it remounts them all.
    generation: Schema.Number
  }),
  message: OpenNotesMessage
}).make({
  init: () => ({ lastSaved: null, generation: 0 }),
  update: {
    SavedNote: ($, { id }) => $.evolve({ lastSaved: id }),
    FailedEditor: ($) => $.model,
    // A parent can't send a child a message, so it can't tell the editors
    // to drop their drafts. It starts them over instead: a child whose key
    // changes unmounts and a fresh one mounts with `init` from its props.
    // State a parent must control goes down through props.
    ClickedDiscardAll: ($) => $.evolve({ generation: (n) => n + 1 })
  },
  view: (h, model) =>
    h.div(
      h.button.on("click", OpenNotesMessage.ClickedDiscardAll()).children("Discard all drafts"),
      // A child is declared by calling the component with this view's `h`.
      // Each instance has its own Model and Scope at the path `Name[key]`
      // under its parent, here `NoteEditor[n1:0]`. Every row of a list needs
      // its own key; leave the key out only for the one child of that
      // component in this view. Two calls that resolve to one path are one
      // instance even in different branches of a conditional, so key the
      // branches apart when their state shouldn't carry over.
      h.props.notes.map((note) =>
        NoteEditor(h, {
          key: `${note.id}:${model.generation}`,
          props: { note },
          // One handler per event tag, checked against this component's
          // messages. Return `undefined` to ignore an event.
          onEmit: { Saved: (event) => OpenNotesMessage.SavedNote({ id: event.note.id }) },
          // Every child is a failure boundary. A failed child shows `fallback`
          // until its key changes, the rest of the page keeps working, and
          // `onFailure` tells the parent.
          onFailure: () => OpenNotesMessage.FailedEditor({ id: note.id }),
          fallback: () => h.p(`"${note.title}" couldn't be opened.`)
        })
      ),
      model.lastSaved !== null && h.p.attr("role", "status").children(`Saved ${model.lastSaved}`)
    )
})

// `NoteEditor` provides its own `SaveNote` Layer, so `OpenNotes` requires
// nothing it doesn't use. A Scene names a child by component, then key:
// `s.childEmit(NoteEditor, "n1:0", event)`.
