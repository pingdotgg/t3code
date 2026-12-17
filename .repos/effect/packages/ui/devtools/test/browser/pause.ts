import { DevTools } from "@effect/ui-devtools"
import { Effect, Layer, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"

const SceneMessage = UiSchema.TaggedEnum({
  ClickedCount: {},
  ClickedMenu: {},
  ToggledMenu: { open: Schema.Boolean },
  ClickedOpenDialog: {},
  ClickedCloseDialog: {}
})

const Scene = Html.component({
  name: "Scene",
  model: Schema.Struct({
    count: Schema.Number,
    menu: Schema.Boolean,
    dialog: Schema.Boolean
  }),
  message: SceneMessage
}).make({
  init: () => ({ count: 0, menu: false, dialog: false }),
  update: {
    ClickedCount: ($) => $.evolve({ count: $.model.count + 1 }),
    ClickedMenu: ($) => $.evolve({ menu: true }),
    ToggledMenu: ($, { open }) => $.evolve({ menu: open }),
    ClickedOpenDialog: ($) => $.evolve({ dialog: true }),
    ClickedCloseDialog: ($) => $.evolve({ dialog: false })
  },
  view: (h, model) =>
    h.main(
      h.button.on("click", SceneMessage.ClickedCount()).children(
        "Count " + model.count
      ),
      h.button.on("click", SceneMessage.ClickedMenu()).children("Open menu"),
      h.div.attr("id", "menu").popover("auto", model.menu).on("toggle", (
        { open }
      ) => SceneMessage.ToggledMenu({ open }))
        .children(
          h.p("Menu"),
          h.button.on("click", SceneMessage.ClickedOpenDialog()).children(
            "Open dialog"
          )
        ),
      h.dialog.attr("aria-label", "Settings").modal(model.dialog).on(
        "cancel",
        SceneMessage.ClickedCloseDialog()
      )
        .children(
          h.p("Settings"),
          h.button.on("click", SceneMessage.ClickedCloseDialog()).children(
            "Close dialog"
          )
        )
    )
})

// Shadow-root popover toggle events cannot reach the document listener.
const root = document.getElementById("root")!
const Main = BrowserHost.mount(
  Scene,
  {},
  location.search === "?shadow"
    ? root.attachShadow({ mode: "open" }).appendChild(document.createElement("div"))
    : root
)
  .pipe(
    Layer.provide(DevTools.layer({ position: "BottomRight" }))
  )

Layer.launch(Main).pipe(Effect.runFork)
document.body.setAttribute("data-ready", "")
