import { Effect, Layer, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { BrowserHost, Html, HtmlScheduler } from "effect/ui/html"
import { Combobox, Dialog, Menu } from "effect/ui/kit"

const items = [
  { value: "apple", label: "Apple" },
  { value: "banana", label: "Banana" }
]
const more = [{ value: "cherry", label: "Cherry" }]

const Message = UiSchema.TaggedEnum({
  Toggled: {
    which: Schema.Literals(["menu", "more", "combobox"]),
    open: Schema.Boolean
  },
  Picked: { value: Schema.NullOr(Schema.String) },
  Highlighted: { value: Schema.NullOr(Schema.String) }
})
const toggle = (which: "menu" | "more" | "combobox") => ({
  RequestedOpen: () => Message.Toggled({ which, open: true }),
  RequestedClose: () => Message.Toggled({ which, open: false })
})
const ignored = () => undefined
const search = new URLSearchParams(location.search)

const Page = Html.component({
  name: "Page",
  props: Schema.Struct({ decline: Schema.Boolean }),
  model: Schema.Struct({
    menu: Schema.Boolean,
    more: Schema.Boolean,
    combobox: Schema.Boolean,
    picked: Schema.NullOr(Schema.String),
    highlighted: Schema.NullOr(Schema.String)
  }),
  message: Message
}).make({
  init: () => ({ menu: false, more: false, combobox: false, picked: null, highlighted: null }),
  update: {
    Toggled: ($, { open, which }) => $.evolve({ [which]: open && !$.props.decline }),
    Picked: ($, { value }) => $.evolve({ picked: value }),
    Highlighted: ($, { value }) => $.evolve({ highlighted: value })
  },
  view: (h, model) =>
    h.div(
      Menu(h, {
        props: { open: model.menu, items: [...items, { value: "more", label: "More" }] },
        onEmit: {
          ...toggle("menu"),
          // A pick opens a dialog, as an item such as "Rename…" does.
          Picked: ({ value }) => Message.Picked({ value }),
          Highlighted: ({ value }) => Message.Highlighted({ value }),
          RequestedQuery: ignored,
          Settled: ignored
        },
        view: (menu) =>
          h.div(
            menu.trigger({ element: h.button.attr("id", "menu") }).children(
              "Menu"
            ),
            menu.positioner(h.div).children(
              menu.popup(h.div.class("popup")).children(
                ...items.map(({ label, value }) => menu.item({ element: h.div, value }).children(label)),
                Menu(h, {
                  props: { open: model.more, items: more, parentItem: "more" },
                  onEmit: {
                    ...toggle("more"),
                    Picked: ({ value }) => Message.Picked({ value }),
                    Highlighted: ignored,
                    RequestedQuery: ignored,
                    Settled: ignored
                  },
                  view: (submenu) =>
                    h.div(
                      menu.item({ element: submenu.submenuTrigger(h.div), value: "more" }).children("More"),
                      submenu.positioner(h.div).children(
                        submenu.popup(h.div.class("popup")).children(
                          ...more.map(({ label, value }) => submenu.item({ element: h.div, value }).children(label))
                        )
                      )
                    )
                })
              )
            )
          )
      }),
      Dialog(h, {
        props: { open: model.picked !== null },
        onEmit: {
          RequestedOpen: ignored,
          RequestedClose: () => Message.Picked({ value: null }),
          Settled: ignored
        },
        view: (dialog) =>
          h.div(
            dialog.portal(h.div)?.children(
              dialog.popup(h.div).children(
                model.picked === "apple"
                  ? h.input.attr("id", "name")
                  : search.has("check")
                  ? dialog.initialFocus(h.input.attrs({ type: "checkbox", id: "first" }))
                  : h.button.attr("id", "first").children("First"),
                dialog.close(h.button.attr("id", "close")).children("Close")
              )
            )
          )
      }),
      h.output.attr("id", "highlighted").children(String(model.highlighted)),
      Combobox(h, {
        props: {
          open: model.combobox,
          inputValue: "",
          value: null,
          items,
          inputInPopup: true
        },
        onEmit: {
          ...toggle("combobox"),
          Picked: ignored,
          RequestedInputValue: ignored,
          Highlighted: ignored,
          Settled: ignored
        },
        view: (combobox) =>
          h.div(
            combobox.trigger(h.button.attr("id", "combobox")).children(
              combobox.value(h.span)
            ),
            combobox.positioner(h.div).children(
              combobox.popup(h.div.class("popup")).children(
                combobox.input(h.input),
                combobox.list(h.div).children(
                  ...combobox.items.map(({ label, value }) => combobox.item({ element: h.div, value }).children(label))
                )
              )
            )
          )
      })
    )
})

BrowserHost.mount(
  Page,
  { decline: search.has("decline") },
  document.getElementById("root")!
).pipe(
  // Mount during mousedown, before the browser's default focus action.
  Layer.provide(HtmlScheduler.layer({ budget: "1 second" })),
  Layer.launch,
  Effect.runFork
)
