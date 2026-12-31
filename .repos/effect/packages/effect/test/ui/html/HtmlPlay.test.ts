// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest"
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Schema, type Scope } from "effect"
import { type Component, Mount } from "effect/ui"
import { BrowserHost, Html, HtmlCommand, HtmlSubscription } from "effect/ui/html"
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing"
import { Case, Locator, TestHost } from "effect/ui/testing"
import { Menu } from "./fixtures/headless.ts"
import { Panes } from "./fixtures/panes.ts"
import { Settings } from "./fixtures/settings.ts"
import { TodoItem } from "./fixtures/todos.ts"

const Checkout = Html.component({
  name: "Checkout",
  model: Schema.Struct({
    log: Schema.Array(Schema.String),
    zip: Schema.String
  }),
  message: Schema.String
}).make({
  init: () => ({ log: [], zip: "old" }),
  update: ($, message) => ({
    log: [...$.model.log, message],
    zip: message === "fill" ? "new" : $.model.zip
  }),
  view: (h, model) =>
    h.div(
      h.form.on("focus", "form focus").on("submit", ({ entries }) =>
        `submit:${entries.map(([name, value]) => `${name}=${value}`).join("&")}`)
        .children(
          h.input.attr("name", "zip").attr("aria-label", "Zip").value(model.zip)
            .on("input", () =>
              undefined),
          h.input.attr("name", "note").attr("aria-label", "Note").on("input", (
            { value }
          ) => `note:${value}`),
          h.input.attr("type", "radio").attr("name", "size").attr("value", "s")
            .attr("aria-label", "S").attr(
              "checked",
              ""
            ),
          h.input.attr("type", "radio").attr("name", "size").attr("value", "m")
            .attr("aria-label", "M")
            .on("change", ({ value }) => `size:${value}`),
          h.button.on("click", "fill").children("Fill"),
          h.button.on("click", "stopped", { preventDefault: true }).children(
            "Stop"
          )
        ),
      h.output(model.log.join("|"))
    )
})

const log = Locator.tag("output")

const frame = () => new Promise<void>((resolve) => setTimeout(resolve, 30))

const inBrowser = Effect.fnUntraced(function*(
  component: Component.Any,
  act: (app: HTMLElement) => void | Promise<void>
) {
  const app = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement("div"))),
    (element) => Effect.sync(() => element.remove())
  )
  yield* BrowserHost.mountEffect(component as typeof Settings, {}, app)
  yield* Effect.promise(async () => act(app))
  yield* Effect.promise(frame)
  return app.querySelector("output")!.textContent
}, Effect.scoped)

const play = <A, E>(
  test: Effect.Effect<A, E, TestHost.TestHost | Scope.Scope>
) => test.pipe(Effect.scoped, Effect.provide(TestHost.layer()))

const Shortcuts = Html.component({
  name: "Shortcuts",
  model: Schema.String,
  message: Schema.String
}).make({
  init: () => "",
  update: (_, key) => key,
  view: (h, key) => h.output(key),
  subscriptions: () => [
    HtmlSubscription.onDocument("keydown", ({ key }) => key)
  ]
})

const Focus = Mount.make(
  "Focus",
  { args: {} },
  (element: HTMLElement) => Effect.succeed(element.tagName)
)

// Shows the tag its button's Focus mount sends.
const Counter = Html.component({
  name: "Counter",
  props: Schema.Struct({ label: Schema.String }),
  model: Schema.String,
  message: Schema.String
}).make({
  init: () => "",
  update: (_, tag) => tag,
  view: (h, tag) => h.p(h.button.onMount(Focus({})).children(h.props.label), `:${tag}`)
})

const Tab = Html.ref("Tab", "button")

const Roving = Html.component({
  name: "Roving",
  model: Schema.Struct({
    stop: Schema.Number,
    log: Schema.Array(Schema.String)
  }),
  message: Schema.String
}).make({
  init: () => ({ stop: 0, log: [] }),
  update: ($, entry) => {
    const log = [...$.model.log, entry]
    if (entry !== "next") return { ...$.model, log }
    const stop = ($.model.stop + 1) % 3
    return $.set({ stop, log }).run(
      HtmlCommand.focus(Tab.at(stop), ({ found }) => `found:${found}`)
    )
  },
  view: (h, model) =>
    h.div(
      h.div.attr("role", "tablist").on(
        "keydown",
        ({ key }) => key === "ArrowRight" ? "next" : undefined
      ).children(
        ...[0, 1, 2].map((i) =>
          h.button.key(String(i)).ref(Tab.at(i)).attr("role", "tab")
            .attr("tabindex", i === model.stop ? "0" : "-1")
            .on("focus", `focus:${i}`).children(`Tab ${i}`)
        )
      ),
      h.output(model.log.join("|"))
    ),
  subscriptions: () => [
    // Only ArrowRight: the other tests' keys reach the shared document too.
    HtmlSubscription.onDocument(
      "keydown",
      ({ key }) => key === "ArrowRight" ? `doc:${key}` : undefined
    )
  ]
})

const tab = (name: string) => HtmlLocator.role("tab", { name })

const Fields = Html.component({
  name: "Fields",
  model: Schema.Struct({
    off: Schema.Boolean,
    log: Schema.Array(Schema.String)
  }),
  message: Schema.String
}).make({
  init: () => ({ off: false, log: [] }),
  update: ($, entry) =>
    entry === "off" || entry === "on"
      ? { ...$.model, off: entry === "off" }
      : { ...$.model, log: [...$.model.log, entry] },
  view: (h, model) =>
    h.div(
      h.button.disabled(model.off).on(
        "focus",
        ({ focusVisible }) => `button:${focusVisible}`
      ).children("Go"),
      h.input.attr("aria-label", "Name").on(
        "focus",
        ({ focusVisible }) => `name:${focusVisible}`
      ),
      h.input.attr("type", "hidden").attr("tabindex", "0"),
      h.button.on("focus", () => undefined).children("Quiet"),
      h.details(h.summary("More"), h.button.children("Inside")),
      h.dialog.attr("open", "").attr("id", "note").children("Note")
    )
})

const Keys = Html.component({
  name: "Keys",
  model: Schema.Struct({
    modal: Schema.Boolean,
    log: Schema.Array(Schema.String)
  }),
  message: Schema.String
}).make({
  init: () => ({ modal: false, log: [] }),
  update: ($, entry) =>
    entry === "open"
      ? { ...$.model, modal: true }
      : { ...$.model, log: [...$.model.log, entry] },
  view: (h, model) =>
    h.div(
      h.button.on(
        "keydown",
        ({ key }) => key === "Enter" ? "open" : `el:${key}`
      ).children("Key"),
      h.dialog.attr("aria-label", "Box").modal(model.modal).children(
        h.button.children("Inside")
      )
    ),
  subscriptions: () => [
    HtmlSubscription.onDocument("keydown", ({ key }) => `cap:${key}`, {
      capture: true
    }),
    HtmlSubscription.onDocument(
      "keydown",
      ({ key, modal, timeStamp }) => `doc:${key}:${timeStamp}:${modal}`
    )
  ]
})

describe("HtmlPlay", () => {
  it.effect("focus follows a roving tab stop on TestHost alone, and toBeFocused names the element that has focus", () =>
    Effect.gen(function*() {
      // Tests share the document and run concurrently, so another can take
      // focus: the key goes to Tab 0 itself, and `focus:1` in the log shows
      // where focus went.
      const browser = yield* inBrowser(Roving, async (app) => {
        const first = HtmlLocator.getByRole(app, "tab", { name: "Tab 0" })
        first.focus()
        await frame()
        first.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })
        )
      })
      yield* play(Effect.gen(function*() {
        const p = yield* HtmlPlay.make(Roving, {})
        yield* p.focus(tab("Tab 0"))
        yield* p.press("ArrowRight")
        yield* p.expect(tab("Tab 1")).toBeFocused()
        yield* p.expect(log).toHaveText(browser!)
        yield* p.click("Tab 2")
        const stale = yield* Effect.exit(p.expect(tab("Tab 1")).toBeFocused())
        assert.match(
          Exit.isFailure(stale) ? Cause.pretty(stale.cause) : "",
          /Tab 2/
        )
        const unfocusable = yield* Effect.exit(p.focus(log))
        assert.match(
          Exit.isFailure(unfocusable) ? Cause.pretty(unfocusable.cause) : "",
          /focusable/
        )
      }))
      assert.strictEqual(
        browser,
        "focus:0|next|doc:ArrowRight|focus:1|found:true"
      )
    }))

  it.effect("click shows a focus ring on a field only, and a commit that disables the focused element drops focus for good", () =>
    Effect.gen(function*() {
      const p = yield* HtmlPlay.make(Fields, {})
      const go = HtmlLocator.role("button", { name: "Go" })
      yield* p.click("Go")
      yield* p.click(HtmlLocator.role("textbox", { name: "Name" }))
      assert.deepStrictEqual(p.root.model()?.log, ["button:false", "name:true"])
      yield* p.click("Quiet")
      yield* p.expectIgnored()
      for (
        const locator of [
          Locator.attr("type", "hidden"),
          HtmlLocator.role("button", { name: "Inside", hidden: true })
        ]
      ) {
        const exit = yield* Effect.exit(p.focus(locator))
        assert.match(
          Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "",
          /focusable/
        )
      }
      yield* p.focus(Locator.text("More"))
      yield* p.focus(Locator.attr("id", "note"))
      yield* p.focus(go)
      // Two renders with no read of focus between them.
      p.root.send("off")
      yield* TestHost.settle
      p.root.send("on")
      yield* TestHost.settle
      const lost = yield* Effect.exit(p.expect(go).toBeFocused())
      assert.match(
        Exit.isFailure(lost) ? Cause.pretty(lost.cause) : "",
        /nothing has focus/
      )
    }).pipe(play))

  it.effect("press reaches document capture listeners, then the focused element, then the document, with the timeStamp given and modal while a modal is open", () =>
    Effect.gen(function*() {
      const p = yield* HtmlPlay.make(Keys, {})
      yield* p.focus(HtmlLocator.role("button", { name: "Key" }))
      yield* p.press("a", { timeStamp: 400 })
      yield* p.press("Enter")
      yield* p.focus(HtmlLocator.role("button", { name: "Inside" }))
      yield* p.press("b")
      assert.deepStrictEqual(p.root.model()?.log, [
        "cap:a",
        "el:a",
        "doc:a:400:false",
        "cap:Enter",
        "doc:Enter:0:false",
        "cap:b",
        "doc:b:0:true"
      ])
    }).pipe(play))

  it.effect("click and type refuse inert targets even when found with hidden: true, and fire still delivers", () =>
    Effect.gen(function*() {
      const Guarded = Html.component({
        name: "Guarded",
        model: Schema.Array(Schema.String),
        message: Schema.String
      }).make({
        init: (): ReadonlyArray<string> => [],
        update: ($, message) => [...$.model, message],
        view: (h, entries) =>
          h.div(
            h.section.attr("inert", "").children(
              h.button.on("click", "delete").children("Delete"),
              h.input.attr("aria-label", "Name").on(
                "input",
                ({ value }) => `name:${value}`
              ),
              h.img.onMount(Focus().pipe(Mount.map((tag) => `mount:${tag}`)))
            ),
            h.output(entries.join("|"))
          )
      })
      const p = yield* HtmlPlay.make(Guarded, {})
      const deleteButton = HtmlLocator.role("button", {
        name: "Delete",
        hidden: true
      })
      for (
        const step of [
          p.click(deleteButton),
          p.type(
            HtmlLocator.role("textbox", { name: "Name", hidden: true }),
            "x"
          )
        ]
      ) {
        const exit = yield* Effect.exit(step)
        assert.match(
          Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "",
          /is inert/
        )
      }
      yield* p.fire(deleteButton, "click")
      yield* p.expectMount(Locator.tag("img"), Focus())
      yield* p.mounted(Locator.tag("img"), Focus, "IMG")
      yield* p.expect(log).toHaveText("delete|mount:IMG")
    }).pipe(play))

  it.effect("type, keydown and a click's defaults send what BrowserHost sends", () =>
    Effect.gen(function*() {
      const browser = yield* inBrowser(Settings, (app) => {
        const zip = HtmlLocator.getByRole(app, "textbox", {
          name: "Zip code"
        }) as HTMLInputElement
        HtmlLocator.type(zip, "10001")
        zip.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            shiftKey: true,
            bubbles: true
          })
        )
        HtmlLocator.click(
          HtmlLocator.getByRole(app, "checkbox", { name: "Agree" })
        )
        HtmlLocator.click(HtmlLocator.getByRole(app, "button", { name: "Go" }))
      })
      yield* play(Effect.gen(function*() {
        const settings = yield* HtmlPlay.make(Settings, {})
        yield* settings.type(HtmlLocator.label("Zip code"), "10001")
        yield* settings.keydown(HtmlLocator.label("Zip code"), "Enter", {
          shift: true
        })
        yield* settings.click(HtmlLocator.role("checkbox", { name: "Agree" }))
        yield* settings.expect(HtmlLocator.label("Agree")).toBeChecked()
        yield* settings.expect(HtmlLocator.label("Off")).toHaveAttribute(
          "disabled"
        )
        yield* settings.click(HtmlLocator.role("button", { name: "Go" }))
        yield* settings.expect(log).toHaveText(browser!)
        yield* settings.click("Menu")
        yield* settings.click("Menu")
        yield* settings.expect(log).toHaveText(
          `${browser}|toggle:open|toggle:closed`
        )
      }))
      assert.strictEqual(
        browser,
        "zip:10001|key:Enter+shift|agree:true|submit:zip=10001&agree=on&via=go"
      )
    }))

  it.effect("a submit reads the fields as they were before the click's own message, and keeps what was entered", () =>
    Effect.gen(function*() {
      const browser = yield* inBrowser(Checkout, async (app) => {
        const zip = HtmlLocator.getByRole(app, "textbox", {
          name: "Zip"
        }) as HTMLInputElement
        HtmlLocator.type(zip, "rejected")
        const note = HtmlLocator.getByRole(app, "textbox", {
          name: "Note"
        }) as HTMLInputElement
        note.focus()
        await frame()
        assert.strictEqual(zip.value, "old")
        HtmlLocator.type(note, "hi")
        HtmlLocator.click(HtmlLocator.getByRole(app, "radio", { name: "M" }))
        HtmlLocator.click(
          HtmlLocator.getByRole(app, "button", { name: "Stop" })
        )
        HtmlLocator.click(
          HtmlLocator.getByRole(app, "button", { name: "Fill" })
        )
      })
      yield* play(Effect.gen(function*() {
        const checkout = yield* HtmlPlay.make(Checkout, {})
        yield* checkout.type(HtmlLocator.label("Zip"), "rejected")
        yield* checkout.expectIgnored()
        yield* checkout.expect(HtmlLocator.label("Zip")).toHaveValue("old")
        yield* checkout.focus(HtmlLocator.label("Note"))
        yield* checkout.expect(HtmlLocator.label("Note")).toBeFocused()
        yield* checkout.type(HtmlLocator.label("Note"), "hi")
        yield* checkout.click(HtmlLocator.role("radio", { name: "M" }))
        yield* checkout.click("Stop")
        yield* checkout.click("Fill")
        yield* checkout.expect(log).toHaveText(browser!)
      }))
      assert.strictEqual(
        browser,
        "note:hi|size:m|stopped|fill|submit:zip=old&note=hi&size=m"
      )
    }))

  it.effect("a part's message counts as handled, and a key no part takes is ignored", () =>
    Effect.gen(function*() {
      const Toolbar = Html.component({
        name: "Toolbar",
        model: Schema.Null,
        message: Schema.Never
      })
        .make({
          init: () => null,
          update: ($) => $.model,
          view: (h) =>
            Menu(h, {
              props: { items: [] },
              view: (menu) =>
                h.div(
                  menu.trigger(h.button).children("Actions"),
                  h.p(menu.open ? "open" : "closed")
                )
            })
        })
      const toolbar = yield* HtmlPlay.make(Toolbar, {})
      yield* toolbar.keydown(Locator.text("Actions"), "Shift")
      yield* toolbar.expectIgnored()
      yield* toolbar.click("Actions")
      yield* toolbar.expect(Locator.tag("p")).toHaveText("open")
      const exit = yield* Effect.exit(toolbar.expectIgnored())
      assert.match(
        Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "",
        /produced a message/
      )
    }).pipe(play))

  it.effect("keydown resolves inherited editability and accepts full key details", () =>
    Effect.gen(function*() {
      const Keys = Html.component({
        name: "Keys",
        model: Schema.Array(Schema.String),
        message: Schema.String
      }).make({
        init: (): ReadonlyArray<string> => [],
        update: ($, entry) => [...$.model, entry],
        view: (h, entries) =>
          h.div.on(
            "keydown",
            ({ code, editable, key, repeat }) => `${key}:${code}:${editable}:${repeat}`
          ).children(
            h.div.prop("contentEditable", "true").children(
              h.span.attr("id", "play-ce-child").children("Edit")
            ),
            h.output(entries.join(","))
          )
      })
      const p = yield* HtmlPlay.make(Keys, {})
      yield* p.keydown(Locator.attr("id", "play-ce-child"), "g")
      yield* p.keydown(Locator.attr("id", "play-ce-child"), "∑", {
        code: "KeyW",
        repeat: true,
        editable: false
      })
      yield* p.expect(log).toHaveText("g::true:false,∑:KeyW:false:true")
    }).pipe(play))

  it.effect("click sends pointerdown, mousedown, pointerup, mouseup, click in order, settles between press and release, and follows browser cancel rules", () =>
    Effect.gen(function*() {
      const Sequence = Html.component({
        name: "Sequence",
        model: Schema.Struct({
          log: Schema.Array(Schema.String),
          pressed: Schema.Boolean,
          gone: Schema.Boolean,
          off: Schema.Boolean
        }),
        message: Schema.String
      }).make({
        init: () => ({ log: [], pressed: false, gone: false, off: false }),
        update: ($, message) => ({
          log: [...$.model.log, message],
          pressed: $.model.pressed || message === "md",
          gone: $.model.gone || message === "remove-down",
          off: $.model.off || message === "disable-down"
        }),
        view: (h, model) =>
          h.div(
            h.form.on("submit", "submit").children(
              h.button.on("pointerdown", "pd")
                .on("mousedown", "md")
                .on("pointerup", ({ pointerId }) => `pu${pointerId}`)
                .on("mouseup", ({ pointerId }) => `mu${pointerId}`)
                .on("click", model.pressed ? "ck-down" : "ck-up")
                .children(model.pressed ? "AllDown" : "All"),
              h.button.on("pointerdown", "pd-cancel", { preventDefault: true })
                .on("mousedown", "md")
                .on("pointerup", "pu")
                .on("mouseup", "mu")
                .on("click", "ck")
                .children("CancelPD"),
              h.button.on("pointerdown", "pd")
                .on("mousedown", "md-cancel", { preventDefault: "always" })
                .on("mouseup", "mu-cancel", { preventDefault: "always" })
                .on("click", "ck")
                .children("CancelMouse")
            ),
            model.gone
              ? undefined
              : h.div(
                h.button.attr("type", "button")
                  .on("mousedown", "remove-down")
                  .on("mouseup", "remove-up")
                  .on("click", "remove-click")
                  .children("Remove")
              ),
            h.button.attr("type", "button")
              .disabled(model.off)
              .on("mousedown", "disable-down")
              .on("mouseup", "disable-up")
              .on("click", "disable-click")
              .children("Disable"),
            h.span("Unhandled"),
            h.output(model.log.join("|"))
          )
      })
      const p = yield* HtmlPlay.make(Sequence, {})
      yield* p.click("All")
      yield* p.expect(log).toHaveText("pd|md|pu1|mu-1|ck-down|submit")
      yield* p.click("CancelPD")
      yield* p.expect(log).toHaveText(/\|pd-cancel\|pu\|ck\|submit$/)
      yield* p.click("CancelMouse")
      yield* p.expect(log).toHaveText(
        /\|pd\|md-cancel\|mu-cancel\|ck\|submit$/
      )
      yield* p.click("Remove")
      yield* p.expect(log).toHaveText(/\|remove-down$/)
      yield* p.click("Disable")
      yield* p.expect(log).toHaveText(/\|disable-down$/)
      const exit = yield* Effect.exit(p.click("Unhandled"))
      assert.match(
        Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "",
        /nothing handles "click"/
      )
    }).pipe(play))

  it.effect("a press the parent captures sends the release, the click and the defaults to the parent, even when the press removes the child", () =>
    Effect.gen(function*() {
      const p = yield* HtmlPlay.make(Panes, {})
      yield* p.click("Grab")
      yield* p.expect(log).toHaveText("grab|up|ck")
      yield* p.click("Pass")
      yield* p.expect(log).toHaveText("grab|up|ck|pass|submit")
      yield* p.click("Drop")
      yield* p.expect(log).toHaveText(/\|submit\|drop\|drop up$/)
    }).pipe(play))

  it.effect("clicking label text clicks its control once", () =>
    Effect.gen(function*() {
      const Labels = Html.component({
        name: "Labels",
        model: Schema.Array(Schema.String),
        message: Schema.String
      }).make({
        init: (): ReadonlyArray<string> => [],
        update: ($, message) => [...$.model, message],
        view: (h, model) =>
          h.div(
            h.label(
              h.button.attr("type", "button").on("click", "a").children("A"),
              h.span("Wrapped text")
            ),
            h.label.attr("for", "b").children("External text"),
            h.button.attrs({ type: "button", id: "b" }).on("click", "b")
              .children("B"),
            h.output(model.join("|"))
          )
      })
      const p = yield* HtmlPlay.make(Labels, {})
      yield* p.click("Wrapped text")
      yield* p.click("External text")
      yield* p.expect(log).toHaveText("a|b")
    }).pipe(play))

  it.effect("a part's preventDefault: true cancels only when the part's own handler sends", () =>
    Effect.gen(function*() {
      const Guard = Html.component({
        name: "Guard",
        model: Schema.Null,
        message: Schema.String
      }).make({
        init: () => null,
        update: ($) => $.model,
        parts: (p) => ({
          root: p.part(
            "button",
            (b) => b.on("click", () => undefined, { preventDefault: true })
          )
        })
      })
      const Form = Html.component({
        name: "Form",
        model: Schema.Array(Schema.String),
        message: Schema.String
      }).make({
        init: (): ReadonlyArray<string> => [],
        update: ($, message) => [...$.model, message],
        view: (h, model) =>
          h.div(
            h.form.on("submit", "submit").children(
              Guard(h, {
                key: "guard",
                view: (guard) => guard.root(h.button).on("click", "ck").children("Go")
              })
            ),
            h.output(model.join("|"))
          )
      })
      const p = yield* HtmlPlay.make(Form, {})
      yield* p.click("Go")
      yield* p.expect(log).toHaveText("ck|submit")
    }).pipe(play))

  it.effect("press with nothing focused reaches the document, settles without advancing TestClock, and fails when nothing listens", () =>
    Effect.gen(function*() {
      const start = yield* Clock.currentTimeMillis
      const p = yield* HtmlPlay.make(Shortcuts, {})
      yield* p.press("ArrowUp")
      assert.strictEqual(p.root.text(), "ArrowUp")
      assert.strictEqual(yield* Clock.currentTimeMillis, start)
      const quiet = yield* HtmlPlay.make(Checkout, {})
      const missing = yield* Effect.exit(quiet.press("a"))
      assert.match(
        Exit.isFailure(missing) ? Cause.pretty(missing.cause) : "",
        /nothing listens for "keydown"/
      )
    }).pipe(play))

  it.effect("gives each run of one HtmlPlay Effect its own document keys", () =>
    Effect.gen(function*() {
      // Both runs start, and wait for their props, before either makes its steps.
      const props = yield* Deferred.make<{}>()
      const make = HtmlPlay.make(Shortcuts, Deferred.await(props))
      const runs = [
        yield* Effect.forkChild(make),
        yield* Effect.forkChild(make)
      ]
      yield* Effect.yieldNow
      yield* Deferred.succeed(props, {})
      const [first, second] = yield* Fiber.joinAll(runs)
      yield* first!.press("a")
      assert.strictEqual(first!.root.text(), "a")
      assert.strictEqual(second!.root.text(), "")
    }).pipe(play))

  it.effect("keySequences keeps its prefix across updates, and drops it when the key switches to shortcuts", () =>
    Effect.gen(function*() {
      const App = Html.component({
        name: "KeySequencePlay",
        model: Schema.Struct({
          sequences: Schema.Boolean,
          log: Schema.Array(Schema.String)
        }),
        message: Schema.String
      }).make({
        init: () => ({ sequences: false, log: [] }),
        update: ($, entry) =>
          entry === "switch"
            ? { ...$.model, sequences: !$.model.sequences }
            : { ...$.model, log: [...$.model.log, entry] },
        view: (h, model) =>
          h.div(
            h.button.on("click", "switch").children("Switch"),
            h.button.on("click", "ping").children("Ping"),
            h.output(model.log.join(","))
          ),
        subscriptions: ({ model }) => [
          model.sequences
            ? HtmlSubscription.keySequences([{
              keys: ["g", "l"],
              message: "list"
            }])
            : HtmlSubscription.shortcuts([{ key: "/", message: "search" }])
        ]
      })

      const p = yield* HtmlPlay.make(App, {})
      // The keydown listener was attached for `shortcuts`.
      yield* p.click("Switch")
      yield* p.press("g")
      yield* p.click("Ping")
      yield* p.press("l")
      yield* p.expect(log).toHaveText("ping,list")
      yield* p.press("g")
      yield* p.click("Switch")
      yield* p.click("Switch")
      yield* p.press("l")
      yield* p.expectIgnored()
    }).pipe(play))

  it.effect("fromCase mounts a Case and returns an HtmlPlay", () =>
    Effect.gen(function*() {
      const cases = Case.make(TodoItem, {
        open: { props: { todo: { id: "t1", title: "Buy milk", done: false } } }
      })
      const p = yield* HtmlPlay.fromCase(cases.open)
      yield* p.expect(HtmlLocator.role("button", { name: "Delete Buy milk" }))
        .toExist()
    }).pipe(play))

  it.effect("mounted answers a child's mount, and a locator picks one of several", () =>
    Effect.gen(function*() {
      const Pair = Html.component({
        name: "Pair",
        model: Schema.Null,
        message: Schema.Never
      }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) =>
          h.main(
            Counter(h, { key: "a", props: { label: "a" } }),
            Counter(h, { key: "b", props: { label: "b" } })
          )
      })
      const p = yield* HtmlPlay.make(Pair, {})
      const exit = yield* Effect.exit(p.mounted(Focus, "BUTTON"))
      const failure = Exit.isFailure(exit) ? Cause.pretty(exit.cause) : ""
      assert.match(failure, /Counter\[a\].*Counter\[b\]/)
      const expectExit = yield* Effect.exit(p.expectMount(Focus()))
      assert.isTrue(Exit.isFailure(expectExit))
      yield* p.expectMount(HtmlLocator.role("button", { name: "a" }), Focus())
      yield* p.mounted(
        HtmlLocator.role("button", { name: "b" }),
        Focus,
        "BUTTON"
      )
      yield* p.expect(Locator.tag("main")).toHaveText("a:b:BUTTON")
      // b's mount ended with its result, so only a's matches now.
      yield* p.mounted(Focus, "BUTTON")
      yield* p.expect(Locator.tag("main")).toHaveText("a:BUTTONb:BUTTON")
    }).pipe(play))
})
