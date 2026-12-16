import { Effect, Layer, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { BrowserHost, Html, HtmlScheduler } from "effect/ui/html"
import { Dialog, Select } from "effect/ui/kit"

const items = [
  { value: "apple", label: "Apple" },
  { value: "banana", label: "Banana" },
  { value: "cherry", label: "Cherry" }
]

const Message = UiSchema.TaggedEnum({
  RequestedOpen: {},
  Opened: {},
  RequestedClose: {}
})

const Page = Html.component({
  name: "Page",
  props: Schema.Struct({ decline: Schema.Boolean }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: Message
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpen: ($) => ({ open: !$.props.decline }),
    Opened: () => ({ open: true }),
    RequestedClose: () => ({ open: false })
  },
  view: (h, model) =>
    Select(h, {
      props: {
        open: model.open,
        items,
        id: "trigger"
      },
      onEmit: {
        RequestedOpen: () => Message.RequestedOpen(),
        RequestedClose: () => Message.RequestedClose(),
        // With ?dialog, a pick opens a dialog on the page outside the shadow root.
        Picked: () => {
          document.getElementById("pick")?.click()
        },
        Settled: () => undefined
      },
      view: (select) =>
        h.div(
          h.input.attr("id", "field"),
          select.trigger(h.button).children(select.value(h.span)),
          h.button.attr("id", "open").on("click", Message.Opened())
            .children("Open"),
          select.positioner(h.div).children(
            select.popup(h.div.class("popup")).children(
              ...items.map(({ label, value }) =>
                select.item({ element: h.div, value }).children(
                  select.itemText(h.div).children(label)
                )
              )
            )
          )
        )
    })
})

const search = new URLSearchParams(location.search)
const root = document.getElementById("root")!

const DialogMessage = UiSchema.TaggedEnum({ Toggled: { open: Schema.Boolean } })
const DialogPage = Html.component({
  name: "DialogPage",
  model: Schema.Struct({ open: Schema.Boolean }),
  message: DialogMessage
}).make({
  init: () => ({ open: false }),
  update: { Toggled: (_, { open }) => ({ open }) },
  view: (h, model) =>
    h.div(
      h.button.attrs({ id: "pick", hidden: "" }).on("click", DialogMessage.Toggled({ open: true })),
      Dialog(h, {
        props: { open: model.open },
        onEmit: {
          RequestedOpen: () => undefined,
          RequestedClose: () => DialogMessage.Toggled({ open: false }),
          Settled: () => undefined
        },
        view: (dialog) =>
          h.div(
            dialog.portal(h.div)?.children(
              dialog.popup(h.div).children(dialog.close(h.button.attr("id", "close")).children("Close"))
            )
          )
      })
    )
})

if (search.has("dialog")) {
  BrowserHost.mount(DialogPage, {}, document.body.appendChild(document.createElement("div"))).pipe(
    Layer.provide(HtmlScheduler.layer({ budget: "1 second" })),
    Layer.launch,
    Effect.runFork
  )
}

BrowserHost.mount(
  Page,
  { decline: search.has("decline") },
  search.has("shadow")
    ? root.attachShadow({ mode: "open" }).appendChild(
      document.createElement("div")
    )
    : root
).pipe(
  // An unbundled dev build can outrun the default 5ms budget and defer the
  // open past the press. A long budget opens it within the mousedown, as a
  // production build does.
  Layer.provide(HtmlScheduler.layer({ budget: "1 second" })),
  Layer.launch,
  Effect.runFork
)
