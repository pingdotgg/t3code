/**
 * @title Choosing a popup or modal by who closes it
 *
 * Choose a popover or dialog mode by who decides when it closes.
 */
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

// Pick the element by who decides when it closes:
//
// - The caller owns `open` (a prop): `.popover("manual", open)`. Report
//   Escape and an outside press as dismissal requests the caller can refuse.
// - The component owns `open` in its Model and nobody can refuse a browser
//   dismissal: `.popover("auto", open)` with a `toggle` handler, as the
//   Listbox fixture's popup does.
// - A controlled modal where the browser owns modality: a dialog with
//   `.modal(open)`, as below.
// - A modal that must leave other top-layer surfaces usable (toasts, nested
//   popups): `.popover("manual", open)`, with the component owning focus,
//   outside-interaction blocking and close requests. `effect/ui/kit`'s
//   `Dialog` does this, so prefer it to writing your own.

const DeleteDialogMessage = UiSchema.TaggedEnum({
  CancelledDialog: {},
  ClosedDialog: {},
  ClickedDelete: {}
})

export const DeleteDialogEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  Confirmed: {}
})

export const DeleteDialog = Html.component({
  name: "DeleteDialog",
  props: Schema.Struct({ open: Schema.Boolean, title: Schema.String }),
  // No copy of `open`: the prop is the one source.
  model: Schema.Null,
  message: DeleteDialogMessage,
  events: DeleteDialogEvents
}).make({
  init: () => null,
  update: ($, message) =>
    DeleteDialogMessage.match(message, {
      // Escape arrives as `cancel`: a request, not a close.
      CancelledDialog: () => $.emit(DeleteDialogEvents.RequestedClose()),
      // `close` fires for every close, the caller's own included. It's a
      // dismissal only while `open` is still true: the browser can force a
      // modal closed, and the host reopens it while the prop stays true.
      // (TestHost doesn't model the forced close.)
      ClosedDialog: () => $.props.open ? $.emit(DeleteDialogEvents.RequestedClose()) : $.model,
      ClickedDelete: () => $.emit(DeleteDialogEvents.Confirmed())
    }),
  view: (h) =>
    h.dialog.attr("aria-label", "Delete note").modal(h.props.open)
      .on("cancel", DeleteDialogMessage.CancelledDialog())
      .on("close", DeleteDialogMessage.ClosedDialog())
      .children(
        h.p(`Delete "${h.props.title}"? This can't be undone.`),
        h.button.on("click", DeleteDialogMessage.ClickedDelete())
          .children("Delete")
      )
})

const NoteActionsMessage = UiSchema.TaggedEnum({
  ClickedDelete: {},
  RequestedCloseDialog: {},
  ConfirmedDelete: {}
})

export const NoteActionsEvents = UiSchema.TaggedEnum({ Deleted: {} })

// The caller decides. Returning `$.model` from `RequestedCloseDialog` would
// refuse the dismissal, say while a delete is running.
export const NoteActions = Html.component({
  name: "NoteActions",
  props: Schema.Struct({ title: Schema.String }),
  model: Schema.Struct({ confirming: Schema.Boolean }),
  message: NoteActionsMessage,
  events: NoteActionsEvents
}).make({
  init: () => ({ confirming: false }),
  update: ($, message) =>
    NoteActionsMessage.match(message, {
      ClickedDelete: () => ({ confirming: true }),
      RequestedCloseDialog: () => ({ confirming: false }),
      ConfirmedDelete: () => $.set({ confirming: false }).emit(NoteActionsEvents.Deleted())
    }),
  view: (h, model) =>
    h.div(
      h.button.on("click", NoteActionsMessage.ClickedDelete()).children(
        "Delete"
      ),
      DeleteDialog(h, {
        props: { open: model.confirming, title: h.props.title },
        onEmit: {
          RequestedClose: () => NoteActionsMessage.RequestedCloseDialog(),
          Confirmed: () => NoteActionsMessage.ConfirmedDelete()
        }
      })
    )
})

// A dialog for a self-contained workflow, such as an import wizard, is
// always open while mounted. The parent mounts it
// (`model.importing && ImportWizard(h, ...)`) instead of passing `open`, and
// the wizard owns its step in its Model and emits `Finished` or
// `Cancelled`. A forced close there is a cancel.
