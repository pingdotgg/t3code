import { DevTools } from "@effect/ui-devtools"
import { Effect, Layer, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { Dialog } from "effect/ui/kit"

const SceneMessage = UiSchema.TaggedEnum({ RequestedClose: {} })

const Scene = Html.component({
  name: "Scene",
  model: Schema.Struct({ open: Schema.Boolean }),
  message: SceneMessage
}).make({
  init: () => ({ open: true }),
  update: { RequestedClose: ($) => $.evolve({ open: false }) },
  view: (h, model) =>
    Dialog(h, {
      props: { open: model.open },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => SceneMessage.RequestedClose(),
        Settled: () => undefined
      },
      view: (dialog) =>
        h.div(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div),
            dialog.popup(h.div).children(
              dialog.title(h.h2).children("Settings"),
              h.button.attr("popovertarget", "menu").children("Menu")
            )
          )
        )
    })
})

const Main = BrowserHost.mount(Scene, {}, document.getElementById("root")!)
  .pipe(
    Layer.provide(DevTools.layer({ position: "BottomRight" }))
  )

Layer.launch(Main).pipe(Effect.runFork)
Layer.launch(DevTools.layer({ position: "TopLeft", webMcp: false })).pipe(
  Effect.runFork
)
document.body.setAttribute("data-ready", "")
