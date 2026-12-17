// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { Mount, UiSchema } from "effect/ui"
import { BrowserHost, Html, HtmlCommand, HtmlHydrate, HtmlServer } from "effect/ui/html"
import { HtmlLocator, ssr } from "effect/ui/html/testing"
import { TestHost } from "effect/ui/testing"
import { Dialog, type Item, Menu } from "./fixtures/headless.ts"
import { popoverStub } from "./fixtures/popover.ts"

/** Lets the render flush and Commands run. */
const tick = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 30)))

const container = Effect.acquireRelease(
  Effect.sync(() => document.body.appendChild(document.createElement("div"))),
  (element) => Effect.sync(() => element.remove())
)

const items: ReadonlyArray<Item> = [
  { id: "a", label: "Archive" },
  { id: "b", label: "Block", disabled: true },
  { id: "c", label: "Copy" }
]

// ---------------------------------------------------------------------------
// A Menu inside a Dialog, both placed by Picker
// ---------------------------------------------------------------------------

const PickerMessage = UiSchema.TaggedEnum({
  Picked: { id: Schema.String },
  Closed: {},
  Clicked: { id: Schema.String }
})

const Picker = Html.component({
  name: "Picker",
  model: Schema.Array(Schema.String),
  message: PickerMessage
}).make({
  init: () => [],
  update: ($, message) => [
    ...$.model,
    PickerMessage.match(message, {
      Picked: ({ id }) => "picked " + id,
      Closed: () => "closed",
      Clicked: ({ id }) => "clicked " + id
    })
  ],
  view: (h, log) =>
    Dialog(h, {
      key: "confirm",
      props: { label: "Confirm" },
      onEmit: () => PickerMessage.Closed(),
      view: (dialog) =>
        h.div(
          dialog.trigger(h.button).children("Open"),
          dialog.popup(h.dialog).children(
            dialog.title(h.h2).children("Pick one"),
            Menu(h, {
              key: "actions",
              props: { items },
              onEmit: (event) => PickerMessage.Picked({ id: event.id }),
              view: (menu) =>
                h.ul.children(menu.visible.map((item) =>
                  dialog.close(menu.item(h.li.key(item.id), item))
                    .on("click", PickerMessage.Clicked({ id: item.id }))
                    .children(item.label)
                ))
            })
          ),
          h.output(log.join(", "))
        )
    })
})

// ---------------------------------------------------------------------------
// A toolbar with a filterable Menu, and a ref of its own inside the closure
// ---------------------------------------------------------------------------

const Mine = Html.ref("Toolbar.filter", "input")

const ToolbarMessage = UiSchema.TaggedEnum({
  Picked: { id: Schema.String },
  Focus: {},
  Focused: { found: Schema.Boolean }
})

const Toolbar = Html.component({
  name: "Toolbar",
  model: Schema.Array(Schema.String),
  message: ToolbarMessage
}).make({
  init: () => [],
  update: ($, message) =>
    ToolbarMessage.match(message, {
      Picked: ({ id }) => [...$.model, "picked " + id],
      Focus: () => $.run(HtmlCommand.focus(Mine, ({ found }) => ToolbarMessage.Focused({ found }))),
      Focused: ({ found }) => [...$.model, "focused " + String(found)]
    }),
  view: (h, log) =>
    Menu(h, {
      key: "actions",
      props: { items },
      onEmit: (event) => ToolbarMessage.Picked({ id: event.id }),
      view: (menu) =>
        h.div.class("toolbar").children(
          menu.trigger(h.button.class("btn")).children("Actions"),
          menu.popup(h.div.class("menu")).children(
            // The Menu's part puts its ref on this input, and so does the Toolbar.
            menu.input(h.input.ref(Mine).attr("aria-label", "Filter actions")),
            menu.visible.length === 0 && h.p("No actions found."),
            h.ul.children(
              menu.visible.map((item) => menu.item(h.li.key(item.id), item).children(item.label))
            )
          ),
          h.output(log.join(", "))
        )
    })
})

// ---------------------------------------------------------------------------
// A part with a mount, applied to an element that stays
// ---------------------------------------------------------------------------

const mounts: Array<string> = []

const PlaceAnchor = Mount.make(
  "PlaceAnchor",
  { args: {} },
  (node: HTMLElement) =>
    Effect.as(
      Effect.acquireRelease(
        Effect.sync(() => mounts.push("start " + node.textContent)),
        () => Effect.sync(() => mounts.push("stop"))
      ),
      "placed" as const
    )
)

const Anchor = Html.component({
  name: "Anchor",
  model: Schema.Number,
  message: Schema.Literal("placed")
}).make({
  init: () => 0,
  update: ($) => $.model + 1,
  parts: (p, count) => ({
    count,
    anchor: p.part(
      "button",
      (b) => b.attr("data-anchored", "").onMount(PlaceAnchor())
    )
  })
})

const Tip = Html.component({
  name: "Tip",
  model: Schema.Boolean,
  message: Schema.Literal("toggle")
}).make({
  init: () => true,
  update: ($) => !$.model,
  view: (h, on) =>
    Anchor(h, {
      key: "anchor",
      view: (anchor) => {
        const button = h.button.attr("aria-label", "Target")
        return h.div(
          (on ? anchor.anchor(button) : button).children("target"),
          h.output(String(anchor.count))
        )
      }
    })
})

// ---------------------------------------------------------------------------
// A headless child whose closure throws on the server
// ---------------------------------------------------------------------------

const flaky = { throws: false }

const Page = Html.component({
  name: "Page",
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.main(
      Menu(h, {
        key: "ok",
        props: { items },
        view: (menu) =>
          h.div(
            menu.trigger(h.button).children("Actions"),
            menu.popup(h.div).children(
              h.ul.children(
                menu.visible.map((item) => menu.item(h.li.key(item.id), item).children(item.label))
              )
            )
          )
      }),
      Menu(h, {
        key: "flaky",
        props: { items },
        fallback: () => h.p("menu down"),
        view: (menu) => {
          if (flaky.throws) throw new Error("the closure threw")
          return menu.trigger(h.button).children("More")
        }
      })
    )
})

// ---------------------------------------------------------------------------
// A key handler on a container part, and one on the part that has focus
// ---------------------------------------------------------------------------

const Keys = Html.component({
  name: "Keys",
  model: Schema.Array(Schema.String),
  message: Schema.String
}).make({
  init: () => [],
  update: ($, message) => [...$.model, message],
  parts: (p, seen) => ({
    seen,
    container: p.part(
      "div",
      (b) => b.on("keydown", ({ key }) => "container " + key)
    ),
    focused: p.part(
      "input",
      (b) => b.on("keydown", ({ key }) => "focused " + key)
    )
  })
})

const KeysApp = Html.component({
  name: "KeysApp",
  model: Schema.Array(Schema.String),
  message: Schema.String
}).make({
  init: () => [],
  update: ($, message) => [...$.model, message],
  view: (h, seen) =>
    Keys(h, {
      key: "keys",
      view: (keys) =>
        keys.container(h.div).children(
          h.input.attr("aria-label", "Bare"),
          // A handler of the consumer's that sends nothing still takes the event from the container.
          h.input.attr("aria-label", "Shadowing").on(
            "keydown",
            () => undefined
          ),
          keys.focused(h.input.attr("aria-label", "Composed")).on("keydown", (
            { key }
          ) => "consumer " + key),
          h.output(keys.seen.join(", ") + " | " + seen.join(", "))
        )
    })
})

// ---------------------------------------------------------------------------
// A Dialog on its own
// ---------------------------------------------------------------------------

const Confirm = Html.component({
  name: "Confirm",
  model: Schema.Number,
  message: Schema.Literal("closed")
}).make({
  init: () => 0,
  update: ($) => $.model + 1,
  view: (h, closed) =>
    Dialog(h, {
      key: "confirm",
      props: { label: "Confirm" },
      onEmit: () => "closed" as const,
      view: (dialog) =>
        h.div(
          dialog.trigger(h.button).children("Open"),
          dialog.popup(h.dialog).children(dialog.title(h.h2).children("Sure?")),
          h.output(String(closed))
        )
    })
})

describe("headless components on BrowserHost", { concurrent: false }, () => {
  it.effect("an inner handler takes a key from a container part, and a part on the focused element composes", () =>
    Effect.gen(function*() {
      const app = yield* container
      yield* BrowserHost.mountEffect(KeysApp, {}, app)
      yield* tick
      const press = (label: string, key: string) =>
        Effect.andThen(
          Effect.sync(() =>
            HtmlLocator.getByRole(app, "textbox", { name: label })
              .dispatchEvent(
                new KeyboardEvent("keydown", {
                  key,
                  bubbles: true,
                  cancelable: true
                })
              )
          ),
          tick
        )
      const output = () => app.querySelector("output")!.textContent
      yield* press("Bare", "a")
      assert.strictEqual(output(), "container a | ")
      yield* press("Shadowing", "b")
      assert.strictEqual(output(), "container a | ")
      yield* press("Composed", "c")
      assert.strictEqual(output(), "container a, focused c | consumer c")
    }).pipe(Effect.scoped))

  it.effect("the Dialog opens as a modal, and cancelling it closes it and tells the consumer", () =>
    Effect.gen(function*() {
      const app = yield* container
      const root = yield* BrowserHost.mountEffect(Confirm, {}, app)
      yield* tick
      const dialog = app.querySelector("dialog")!
      assert.strictEqual(
        dialog.getAttribute("aria-labelledby"),
        app.querySelector("h2")!.id
      )
      HtmlLocator.click(app.querySelector("button")!)
      yield* tick
      assert.isTrue(dialog.open)
      dialog.dispatchEvent(new Event("cancel", { cancelable: true }))
      yield* tick
      assert.isFalse(dialog.open)
      assert.strictEqual(root.model(), 1)
    }).pipe(Effect.scoped))

  it.effect("ssr() adopts a headless child, and defers one whose closure threw on the server", () =>
    Effect.gen(function*() {
      // The closure throws once: on the server, which renders before the client mounts.
      flaky.throws = true
      const failing = Html.component({
        name: "Shell",
        model: Schema.Null,
        message: Schema.Never
      })
        .make({
          init: () => null,
          update: ($) => $.model,
          view: (h) =>
            h.main(
              Menu(h, {
                key: "ok",
                props: { items },
                view: (menu) =>
                  h.div(
                    menu.trigger(h.button).children("Actions"),
                    menu.popup(h.div).children(
                      h.ul.children(
                        menu.visible.map((item) =>
                          menu.item(h.li.key(item.id), item).children(
                            item.label
                          )
                        )
                      )
                    )
                  )
              }),
              Menu(h, {
                key: "flaky",
                props: { items },
                fallback: () => h.p("menu down"),
                view: (menu) => {
                  if (flaky.throws) {
                    flaky.throws = false
                    throw new Error("the closure threw")
                  }
                  return menu.trigger(h.button).children("More")
                }
              })
            )
        })
      // ssr() fails if the client rebuilds a node the server rendered outside a deferred instance.
      const result = yield* ssr(failing, {})
      assert.deepStrictEqual(result.state["~deferred"], ["/Shell/Menu[flaky]"])
      assert.include(result.html, "menu down")
      assert.include(result.adopted, "/Shell/Menu[ok]")
      assert.notInclude(result.adopted, "/Shell/Menu[flaky]")
      const trigger = result.container.querySelector("button")!
      const popup = result.container.querySelector("[role=menu]")!
      assert.strictEqual(trigger.getAttribute("aria-controls"), popup.id)
      assert.include(result.html, `id="${popup.id}"`)
      assert.strictEqual(
        result.container.querySelectorAll("button")[1]!.textContent,
        "More"
      )
    }).pipe(Effect.provide(TestHost.layer())))

  it.effect("three owners on one element each get a real click, and one layer's preventDefault holds", () =>
    Effect.gen(function*() {
      const app = yield* container
      const root = yield* BrowserHost.mountEffect(Picker, {}, app)
      yield* tick
      const copy = HtmlLocator.getByRole(app, "menuitem", {
        name: "Copy",
        hidden: true
      })
      const event = new MouseEvent("click", { bubbles: true, cancelable: true })
      copy.dispatchEvent(event)
      yield* tick
      assert.deepStrictEqual(root.model(), ["picked c", "closed", "clicked c"])
      // Only the Dialog's layer asked for it, and its handler returned a message.
      assert.isTrue(event.defaultPrevented)
      assert.strictEqual(
        app.querySelector("output")!.textContent,
        "picked c, closed, clicked c"
      )
    }).pipe(Effect.scoped))

  it.effect("the Menu focuses its own refs, and the Toolbar a ref it put on the same element", () =>
    Effect.gen(function*() {
      const stub = yield* popoverStub
      const app = yield* container
      const root = yield* BrowserHost.mountEffect(Toolbar, {}, app)
      yield* tick
      const settle = Effect.andThen(Effect.sync(stub.run), tick)
      const trigger = app.querySelector("button")!
      const input = app.querySelector("input")!
      assert.strictEqual(trigger.getAttribute("class"), "btn")
      assert.strictEqual(trigger.getAttribute("aria-expanded"), "false")

      HtmlLocator.click(trigger)
      yield* tick
      yield* settle
      assert.strictEqual(trigger.getAttribute("aria-expanded"), "true")
      assert.strictEqual(document.activeElement, input)

      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true
        })
      )
      yield* tick
      yield* settle
      assert.strictEqual(trigger.getAttribute("aria-expanded"), "false")
      assert.strictEqual(document.activeElement, trigger)

      root.send(ToolbarMessage.Focus())
      yield* tick
      assert.deepStrictEqual(root.model(), ["focused true"])
      assert.strictEqual(document.activeElement, input)
    }).pipe(Effect.scoped))

  it.effect("a part's mount runs while the part is applied to an element that stays", () =>
    Effect.gen(function*() {
      mounts.length = 0
      const app = yield* container
      const root = yield* BrowserHost.mountEffect(Tip, {}, app)
      yield* tick
      const button = app.querySelector("button")!
      assert.deepStrictEqual(mounts, ["start target"])
      // The mount's message went to Anchor, whose part it is.
      assert.strictEqual(app.querySelector("output")!.textContent, "1")
      assert.isTrue(button.hasAttribute("data-anchored"))

      root.send("toggle")
      yield* tick
      assert.strictEqual(app.querySelector("button"), button)
      assert.isFalse(button.hasAttribute("data-anchored"))
      assert.deepStrictEqual(mounts, ["start target", "stop"])

      root.send("toggle")
      yield* tick
      assert.strictEqual(app.querySelector("button"), button)
      assert.deepStrictEqual(mounts, ["start target", "stop", "start target"])
      assert.strictEqual(app.querySelector("output")!.textContent, "2")
    }).pipe(Effect.scoped))

  it.effect("a server render is adopted, ids match, and a headless child that failed is built fresh", () =>
    Effect.gen(function*() {
      flaky.throws = true
      const rendered = yield* HtmlServer.renderToHtml(Page, {})
      flaky.throws = false
      assert.deepStrictEqual(rendered.state["~deferred"], ["/Page/Menu[flaky]"])
      assert.include(rendered.html, "menu down")

      const app = yield* container
      app.innerHTML = rendered.html
      const trigger = app.querySelector("button")!
      const popup = app.querySelector("[role=menu]")!
      const rows = Array.from(app.querySelectorAll("li"))
      const serverIds = [
        trigger.getAttribute("aria-controls"),
        popup.id,
        ...rows.map((row) => row.id)
      ]
      assert.strictEqual(serverIds[0], serverIds[1])

      const stub = yield* popoverStub
      const root = yield* HtmlHydrate.hydrateEffect(
        Page,
        {},
        app,
        rendered.state
      )
      yield* root.adopted
      yield* tick
      // Adopted: the same nodes, with the ids the server wrote.
      assert.strictEqual(app.querySelector("button"), trigger)
      assert.strictEqual(app.querySelector("[role=menu]"), popup)
      assert.deepStrictEqual(Array.from(app.querySelectorAll("li")), rows)
      assert.deepStrictEqual(
        [
          trigger.getAttribute("aria-controls"),
          popup.id,
          ...rows.map((row) => row.id)
        ],
        serverIds
      )
      // And live: the part's handler reaches the Menu.
      HtmlLocator.click(trigger)
      yield* tick
      assert.strictEqual(trigger.getAttribute("aria-expanded"), "true")
      assert.isTrue(stub.showing.has(popup))
      // The one that failed on the server was deferred, and the client built it.
      assert.notInclude(app.textContent, "menu down")
      assert.strictEqual(app.querySelectorAll("button")[1]!.textContent, "More")
    }).pipe(Effect.scoped))

  it.effect("a layer's preventDefault false leaves another layer's prevention in place", () =>
    Effect.gen(function*() {
      const Hit = Html.component({
        name: "Hit",
        model: Schema.Number,
        message: Schema.Literal("hit")
      })
        .make({
          init: () => 0,
          update: ($) => $.model + 1,
          parts: (p) => ({
            button: p.part(
              "button",
              (b) => b.on("click", "hit", { preventDefault: true })
            )
          })
        })
      const App = Html.component({
        name: "App",
        model: Schema.Null,
        message: Schema.Never
      }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) =>
          Hit(h, {
            key: "h",
            view: (hit) =>
              hit.button(h.button).on("click", () => undefined, {
                preventDefault: false
              }).children("hit")
          })
      })
      const app = yield* container
      yield* BrowserHost.mountEffect(App, {}, app)
      const event = new MouseEvent("click", { bubbles: true, cancelable: true })
      app.querySelector("button")!.dispatchEvent(event)
      assert.isTrue(event.defaultPrevented)
    }).pipe(Effect.scoped))

  it.effect("the author's own preventDefault holds on an element a part decorated", () =>
    Effect.gen(function*() {
      const Plain = Html.component({
        name: "Plain",
        model: Schema.Null,
        message: Schema.Literal("hit")
      }).make({
        init: () => null,
        update: ($) => $.model,
        parts: (p) => ({
          button: p.part("button", (b) => b.on("click", "hit"))
        })
      })
      const App = Html.component({
        name: "App",
        model: Schema.Null,
        message: Schema.Literal("own")
      })
        .make({
          init: () => null,
          update: ($) => $.model,
          view: (h) =>
            Plain(h, {
              key: "p",
              view: (plain) =>
                plain.button(h.button).on("click", "own", {
                  preventDefault: true
                })
                  .children("hit")
            })
        })
      const app = yield* container
      yield* BrowserHost.mountEffect(App, {}, app)
      const event = new MouseEvent("click", { bubbles: true, cancelable: true })
      app.querySelector("button")!.dispatchEvent(event)
      assert.isTrue(event.defaultPrevented)
    }).pipe(Effect.scoped))

  it.effect("synchronous focusout during removal of a headless part does not throw or invoke the closed owner", () =>
    Effect.gen(function*() {
      let calls = 0
      const Frame = Html.component({
        name: "Frame",
        model: Schema.Null,
        message: Schema.Literal("out")
      }).make({
        init: () => null,
        update: ($) => $.model,
        parts: (p) => ({
          root: p.part("div", (b) =>
            b.on("focusout", () => {
              calls++
              return "out" as const
            }))
        })
      })
      const Page = Html.component({
        name: "Page",
        model: Schema.Boolean,
        message: Schema.Literal("hide")
      }).make({
        init: () => true,
        update: () => false,
        view: (h, shown) =>
          h.main(
            shown
              ? Frame(h, {
                view: (frame) => frame.root(h.div).children(h.button)
              })
              : h.p("gone")
          )
      })
      const app = yield* container
      const root = yield* BrowserHost.mountEffect(Page, {}, app)
      const main = app.querySelector("main")!
      const button = main.querySelector("button")!
      const focusout = () => button.dispatchEvent(new FocusEvent("focusout", { bubbles: true }))
      focusout()
      assert.strictEqual(calls, 1)
      let thrown: unknown
      const removeChild = main.removeChild.bind(main)
      main.removeChild = ((child: Node) => {
        try {
          focusout()
        } catch (error) {
          thrown = error
        }
        return removeChild(child)
      }) as typeof main.removeChild
      root.send("hide")
      yield* tick
      assert.isUndefined(thrown)
      assert.strictEqual(calls, 1)
      assert.strictEqual(main.textContent, "gone")
    }).pipe(Effect.scoped))
})
