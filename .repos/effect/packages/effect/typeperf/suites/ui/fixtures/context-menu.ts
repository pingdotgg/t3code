// Measures a component that renders a ContextMenu from effect/ui/kit.
import { Effect, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ContextMenu } from "effect/ui/kit"

Effect.void

const actions = [
  { value: "rename", label: "Rename" },
  { value: "delete", label: "Delete" }
]

const FileMessage = UiSchema.TaggedEnum({
  RequestedOpenMenu: {},
  RequestedCloseMenu: {},
  PickedAction: { value: Schema.String }
})

export const File = Html.component({
  name: "File",
  model: Schema.Struct({ open: Schema.Boolean }),
  message: FileMessage
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpenMenu: ($) => $.evolve({ open: true }),
    RequestedCloseMenu: ($) => $.evolve({ open: false }),
    PickedAction: ($) => $.model
  },
  view: (h, model) =>
    ContextMenu(h, {
      props: { open: model.open, items: actions },
      onEmit: {
        RequestedOpen: () => FileMessage.RequestedOpenMenu(),
        RequestedClose: () => FileMessage.RequestedCloseMenu(),
        Picked: ({ value }) => FileMessage.PickedAction({ value }),
        Highlighted: () => undefined,
        Settled: () => undefined
      },
      view: (contextMenu) =>
        h.div(
          contextMenu.trigger(h.div.class("row")).children("report.pdf"),
          contextMenu.positioner(h.div).children(
            contextMenu.popup(h.div).children(
              actions.map(({ label, value }) => contextMenu.item({ element: h.div, value }).children(label))
            )
          )
        )
    })
})
