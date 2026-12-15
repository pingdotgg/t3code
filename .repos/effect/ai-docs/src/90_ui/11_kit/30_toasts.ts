/**
 * @title Showing toasts from components and services
 *
 * Draw `ToastProvider` in the app shell and post toasts from components and
 * services.
 */
import { Note, NotesTag } from "#domain/Note"
import { Effect, Layer, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Toaster, ToasterRelay, ToastProvider } from "effect/ui/kit"
import { App } from "../fixtures/App.ts"
import { Notes } from "../fixtures/notes/services/Notes.ts"
import { AppRoute } from "../fixtures/routes.ts"

// The shell is the new root. The toast list lives in the provider's own
// Model, so a closing toast keeps its content through its exit transition.
// The shell provides `Toaster.layer`: a service below it, such as a sync
// worker, posts with `Toaster`'s `add`, `update` and `close`, and the
// `ToasterRelay` passes those posts to the provider.
export const Shell = Html.component({
  name: "Shell",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    ToastProvider(h, {
      props: { limit: 3, swipeDirections: ["right"] },
      view: (toastProvider) =>
        h.div(
          App(h, { props: { route: h.props.route } }),
          ToasterRelay(h, {}),
          toastProvider.viewport(h.div.class("toasts")).children(
            toastProvider.toasts.map((toast) =>
              toastProvider.root({ element: h.div.class("toast"), toast })
                .children(
                  toastProvider.title({ element: h.strong, toast })
                    .children(toast.title),
                  toast.description !== undefined &&
                    toastProvider.description({ element: h.p, toast })
                      .children(toast.description),
                  toastProvider.close({
                    element: h.button.attr("aria-label", "Dismiss"),
                    toast
                  }).children("×")
                )
            )
          )
        )
    })
}).pipe(Component.provide(Toaster.layer))

// The provider writes `data-type` and stacking variables on each toast:
//
//   .toast { translate: 0 calc(var(--toast-index) * -0.5rem); transition: 200ms }
//   .toasts[data-expanded] .toast { translate: 0 calc(var(--toast-offset-y) * -1) }
//   .toast[data-starting-style], .toast[data-ending-style] { opacity: 0 }
//   .toast[data-type="error"] { border-color: var(--danger) }

export const DuplicateNoteMessage = UiSchema.TaggedEnum({
  ClickedDuplicate: {},
  SucceededDuplicateNote: { note: Note },
  FailedDuplicateNote: { reason: Schema.String }
})

export class DuplicateNote extends Command.Service<DuplicateNote>()(
  "notes/DuplicateNote",
  { args: { note: Note }, success: DuplicateNoteMessage, invalidates: () => [NotesTag] }
) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const notes = yield* Notes
      return ({ note }) =>
        notes.save({ ...note, id: `${note.id}-copy`, title: `${note.title} (copy)` }).pipe(
          Effect.match({
            onSuccess: (note) => DuplicateNoteMessage.SucceededDuplicateNote({ note }),
            onFailure: ({ reason }) => DuplicateNoteMessage.FailedDuplicateNote({ reason })
          })
        )
    })
  )
}

// The sender picks the toast's id from domain data, so a later update can
// name the same toast. A loading toast never times out; the update gives it
// a type that does.
const toastId = (note: Note) => `duplicate-${note.id}`

const DuplicateNoteButtonNoDeps = Html.component({
  name: "DuplicateNoteButton",
  props: Schema.Struct({ note: Note }),
  model: Schema.Null,
  message: DuplicateNoteMessage
}).make({
  init: () => null,
  update: {
    // `$.send` posts to the nearest `ToastProvider` above this component.
    // It only compiles where a provider is above, such as under `Shell`.
    ClickedDuplicate: ($) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: toastId($.props.note), title: "Duplicating…", type: "loading" }
      }).run(DuplicateNote.make({ note: $.props.note })),
    SucceededDuplicateNote: ($, { note }) =>
      $.send(ToastProvider, {
        _tag: "RequestedUpdate",
        id: toastId($.props.note),
        title: `Created "${note.title}"`,
        type: "success"
      }),
    // `priority: "high"` announces the toast at once to screen readers.
    FailedDuplicateNote: ($, { reason }) =>
      $.send(ToastProvider, {
        _tag: "RequestedUpdate",
        id: toastId($.props.note),
        title: "The note couldn't be duplicated",
        description: reason,
        type: "error",
        priority: "high"
      })
  },
  view: (h) =>
    h.button.on("click", DuplicateNoteMessage.ClickedDuplicate())
      .children("Duplicate")
})

export const DuplicateNoteButton = DuplicateNoteButtonNoDeps.pipe(
  Component.provide(DuplicateNote.layer.pipe(Layer.provide(Notes.layerHttp)))
)
