/**
 * @title Building a dialog from kit parts
 *
 * A rename dialog from `Dialog`, `Form`, `Field`, `Input` and `Button`, with
 * refused close requests.
 */
import { Note } from "#domain/Note"
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, Dialog, DialogDismissReason, Field, Form, Input } from "effect/ui/kit"

// A message for a kit event names the control it came from, since it sits in
// a union with the component's other messages.
export const RenameNoteMessage = UiSchema.TaggedEnum({
  RequestedOpenRenameDialog: {},
  RequestedCloseRenameDialog: { reason: DialogDismissReason },
  UpdatedTitleInput: { title: Schema.String },
  SubmittedRenameForm: {}
})

// The parent saves. This component only reports the title the user chose.
export const RenameNoteEvents = UiSchema.TaggedEnum({
  Renamed: { title: Schema.String }
})

export const RenameNote = Html.component({
  name: "RenameNote",
  props: Schema.Struct({ note: Note }),
  // Kit components are controlled: whether the dialog is open and what the
  // input shows live in this Model, and the kit only asks for changes.
  model: Schema.Struct({ open: Schema.Boolean, title: Schema.String }),
  message: RenameNoteMessage,
  events: RenameNoteEvents
}).make({
  init: ($) => ({ open: false, title: $.props.note.title }),
  update: {
    RequestedOpenRenameDialog: ($) => $.evolve({ open: true, title: $.props.note.title }),
    // A close event is a request, and the dialog stays open until `open`
    // changes. A stray press outside keeps an edited title on screen, while
    // Escape and Cancel still close.
    RequestedCloseRenameDialog: ($, { reason }) =>
      reason === "outside-press" && $.model.title !== $.props.note.title
        ? $.model
        : $.evolve({ open: false }),
    UpdatedTitleInput: ($, { title }) => $.evolve({ title }),
    // An empty title stays open. `Form` then focuses the input, which
    // `Field` marks `aria-invalid`.
    SubmittedRenameForm: ($) =>
      $.model.title.trim() === ""
        ? $.model
        : $.evolve({ open: false }).emit(RenameNoteEvents.Renamed({ title: $.model.title.trim() }))
  },
  view: (h, model) =>
    Dialog(h, {
      props: { open: model.open },
      // The record form needs a handler for every event. Return `undefined`
      // to ignore one.
      onEmit: {
        RequestedOpen: () => RenameNoteMessage.RequestedOpenRenameDialog(),
        RequestedClose: ({ reason }) => RenameNoteMessage.RequestedCloseRenameDialog({ reason }),
        Settled: () => undefined
      },
      // `view` gets the parts, named after the component. Each part takes
      // your builder and returns it with ids, ARIA, handlers and data
      // attributes applied, so classes and children chain on as usual.
      view: (dialog) =>
        h.div(
          dialog.trigger(h.button.class("button")).children("Rename"),
          // The portal is `undefined` while the dialog is closed.
          dialog.portal(h.div)?.children(
            dialog.viewport(h.div.class("viewport")).children(
              dialog.popup(h.div.class("popup")).children(
                dialog.title(h.h2).children("Rename note"),
                Form(h, {
                  onEmit: { Submitted: () => RenameNoteMessage.SubmittedRenameForm() },
                  view: (form) =>
                    form.root(h.form).children(
                      Field(h, {
                        props: { invalid: model.title.trim() === "" },
                        view: (field) =>
                          field.root(h.div.class("field")).children(
                            field.label(h.label).children("Title"),
                            // A part's result is a builder, so it can be another
                            // kit call's `element`: both apply to one `<input>`.
                            Input(h, {
                              element: field.control(h.input),
                              props: { value: model.title },
                              onUpdate: ({ value }) => RenameNoteMessage.UpdatedTitleInput({ title: value })
                            }),
                            field.error(h.p)?.children("A note needs a title")
                          )
                      }),
                      // The close part asks to close with "close-press".
                      Button(h, { element: dialog.close(h.button) }).children("Cancel"),
                      Button(h, { props: { type: "submit" } }).children("Save")
                    )
                })
              )
            )
          )
        )
    })
})

// The kit draws nothing you can see. Style your classes, and states by the
// data attributes the parts write:
//
//   .viewport { position: fixed; inset: 0; display: grid; place-items: center }
//   .popup { transition: opacity 150ms }
//   .popup[data-starting-style], .popup[data-ending-style] { opacity: 0 }
//   .field[data-invalid] input { border-color: crimson }
