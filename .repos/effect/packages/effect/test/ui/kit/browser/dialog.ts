import { Effect, Layer, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { Dialog } from "effect/ui/kit"

const search = new URLSearchParams(location.search)
const Message = UiSchema.TaggedEnum({ RequestedClose: {}, MadeModal: {} })

const Page = Html.component({
  name: "Page",
  props: Schema.Struct({}),
  model: Schema.Struct({ open: Schema.Boolean, modal: Schema.Boolean }),
  message: Message
}).make({
  init: () => ({ open: true, modal: !search.has("trapFocus") }),
  update: {
    RequestedClose: ($) => $.evolve({ open: false }),
    MadeModal: ($) => $.evolve({ modal: true })
  },
  view: (h, model) =>
    Dialog(h, {
      props: {
        open: model.open,
        holdExit: search.has("holdExit"),
        modal: model.modal || "trap-focus"
      },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => Message.RequestedClose(),
        Settled: () => undefined
      },
      view: (dialog) =>
        h.div(
          dialog.portal(h.div)?.children(
            dialog.popup(h.div).children(
              h.input,
              // Preserve the check's iframes across renders in a shadow root.
              h.div,
              h.button.on("click", Message.MadeModal())
            )
          )
        )
    })
})

const root = document.getElementById("root")!
const mode = search.get("shadow")
// The check reaches a closed root through this global.
const shadow = mode === null ? undefined : root.attachShadow({
  mode: mode === "closed" ? "closed" : "open"
})
Object.assign(globalThis, { shadow })

BrowserHost.mount(
  Page,
  {},
  shadow?.appendChild(document.createElement("div")) ?? root
).pipe(Layer.launch, Effect.runFork)
