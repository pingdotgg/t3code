// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer, Logger, Option, Redacted, Schema, SchemaGetter } from "effect"
import { Component, Feature, MessageLog, UiSchema } from "effect/ui"
import { Html, HtmlServer } from "effect/ui/html"
import * as BrowserHost from "effect/ui/html/BrowserHost"
import * as HtmlHydrate from "effect/ui/html/HtmlHydrate"
import { Story } from "effect/ui/testing"
import * as v8 from "node:v8"
import * as vm from "node:vm"

const tick = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))

const container = (html: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const app = document.createElement("div")
      app.innerHTML = html
      document.body.appendChild(app)
      return app
    }),
    (app) => Effect.sync(() => app.remove())
  )

const comments = (node: Node): number => {
  const walker = document.createTreeWalker(node, 128)
  let count = 0
  while (walker.nextNode() !== null) count++
  return count
}

const Bumped = UiSchema.TaggedEnum({ Bumped: {} })

const RowMessage = UiSchema.TaggedEnum({ Clicked: {} })
const Row = Html.component({
  name: "Row",
  props: Schema.Struct({ label: Schema.String }),
  model: Schema.Number,
  message: RowMessage
}).make({
  init: () => 0,
  update: ($) => $.model + 1,
  view: (h, clicks) =>
    h.li(
      h.button.on("click", RowMessage.Clicked()).children(h.props.label),
      h.span(`${clicks} clicked`),
      h.em(`row ${h.props.label}`)
    )
})

const List = Html.component({
  name: "List",
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.div(
      h.h1("rows"),
      h.ul(...["A", "B", "C"].map((label) => Row(h, { key: label, props: { label } }))),
      "tail ",
      "text"
    )
})

const sameElements = (app: Element, server: ReadonlyArray<Element>) => {
  const now = [...app.querySelectorAll("*")]
  assert.strictEqual(now.length, server.length)
  now.forEach((node, index) =>
    assert.strictEqual(
      node,
      server[index],
      `element ${index}, ${node.outerHTML}`
    )
  )
}

const texts = (app: Element, selector: string) => [...app.querySelectorAll(selector)].map((node) => node.textContent)

let serving = false
let lateGate: Effect.Effect<void> = Effect.void
const LateLabel = Schema.String.pipe(Schema.decode({
  decode: SchemaGetter.transformEffect((label: string) =>
    Effect.andThen(Effect.suspend(() => lateGate), Effect.succeed(label))
  ),
  encode: SchemaGetter.passthrough()
}))

const Late = Html.component({
  name: "Late",
  model: LateLabel,
  message: Schema.Never
}).make({
  init: () => "late",
  update: ($) => $.model,
  view: (h) => serving ? h.p.class("server").children("extra") : h.p()
})

const LateHolder = Html.component({
  name: "LateHolder",
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.div(Late(h, { key: "l" }), h.i("after"))
})

const renderLate = Effect.fnUntraced(function*<A, E>(
  render: Effect.Effect<A, E>
) {
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      serving = false
      lateGate = Effect.void
    })
  )
  serving = true
  const rendered = yield* render
  serving = false
  const latch = yield* Deferred.make<void>()
  lateGate = Deferred.await(latch)
  return [rendered, Deferred.succeed(latch, undefined)] as const
})

// Like `@ui-sdk/web`'s parts, once on connect: it marks itself, wraps its
// children in a button when it has no element child, binds its buttons and
// adds an element of its own.
class XTab extends HTMLElement {
  connectedCallback() {
    this.setAttribute("data-bound", "")
    if (this.firstElementChild === null) {
      const button = document.createElement("button")
      button.append(...this.childNodes)
      this.append(button)
    }
    for (const button of this.querySelectorAll(":scope > button")) {
      button.setAttribute("role", "tab")
      button.setAttribute("tabindex", "-1")
      button.addEventListener(
        "click",
        () => button.setAttribute("aria-selected", "true")
      )
    }
    this.append(document.createElement("i"))
  }
}
const Tab = Html.customElement({ tag: "x-tab" })

const Word = Html.component({
  name: "Word",
  props: Schema.Struct({ word: Schema.String }),
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.text(h.props.word)
})

const LateWord = Html.component({
  name: "LateWord",
  model: LateLabel,
  message: Schema.Never
}).make({
  init: () => "late",
  update: ($) => $.model,
  view: (h) => h.text("late word")
})

const Tabs = Html.component({
  name: "Tabs",
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.div(
      Tab(h).children(
        h.button.attr("tabindex", "0").children("now"),
        Word(h, { key: "a", props: { word: "after" } })
      ),
      Tab(h).children("wrapped"),
      Tab(h).children(Word(h, { key: "b", props: { word: "word" } })),
      Tab(h).children(LateWord(h, { key: "c" })),
      h.p("outside")
    )
})

const submitted = (form: Element): boolean =>
  form.dispatchEvent(
    new Event("submit", { bubbles: true, cancelable: true })
  )

const Search = Html.component({
  name: "Search",
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.form.attr("method", "dialog").children(h.input.attr("name", "q"))
})

const LateForm = Html.component({
  name: "LateForm",
  model: LateLabel,
  message: Schema.Never
}).make({
  init: () => "late",
  update: ($) => $.model,
  view: (h) => h.form.attr("method", "dialog").children(h.input.attr("name", "q"))
})

const LateFormHolder = Html.component({
  name: "LateFormHolder",
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.div(LateForm(h, { key: "f" }))
})

let layerGate: Effect.Effect<void> = Effect.void
const Gated = Component.provide(
  Html.component({
    name: "Gated",
    model: Schema.Null,
    message: Schema.Never
  }).make({
    init: () => null,
    update: ($) => $.model,
    view: (h) => h.form.attr("method", "dialog").children(h.input.attr("name", "q"))
  }),
  Layer.effectDiscard(Effect.suspend(() => layerGate))
)

describe("HtmlHydrate", () => {
  it.effect("adopts the fallback the server showed for a child that failed to start", () =>
    Effect.gen(function*() {
      const Boom = Html.component({
        name: "Boom",
        model: Schema.Null,
        message: Schema.Never
      })
        .make({
          init: () => {
            throw new Error("boom")
          },
          update: ($) => $.model,
          view: (h) => h.p("never")
        })
      const Holder = Html.component({
        name: "Holder",
        model: Schema.Null,
        message: Schema.Never
      }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) =>
          h.div(
            Boom(h, { key: "b", fallback: () => h.span("boom fallback") }),
            h.i("after")
          )
      })
      const rendered = yield* HtmlServer.renderToHtml(Holder, {})
      const app = yield* container(rendered.html)
      const server = [...app.querySelectorAll("*")]
      assert.deepStrictEqual(server.map((node) => node.localName), [
        "div",
        "span",
        "i"
      ])
      yield* HtmlHydrate.hydrateEffect(Holder, {}, app, rendered.state)
      sameElements(app, server)
      assert.strictEqual(app.textContent, "boom fallbackafter")
    }).pipe(Effect.scoped))

  it.effect("shows the fallback the server shipped for a Layer-backed child until the Layer is ready here", () =>
    Effect.gen(function*() {
      class Panel extends Feature.Service<Panel>()("Panel", {
        props: Schema.Struct({}),
        events: Schema.Never
      }) {}
      const PanelLive = Html.component({
        name: "PanelLive",
        model: Schema.Null,
        message: Schema.Never
      }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) => h.p("panel")
      })
      const gate = yield* Deferred.make<void>()
      const Shell = Component.provide(
        Html.component({
          name: "Shell",
          model: Schema.Number,
          message: Bumped
        }).make({
          init: () => 0,
          update: ($) => $.model + 1,
          view: (h, count) =>
            h.div(
              h.button.on("click", Bumped.Bumped()).children(String(count)),
              Panel.render(h, {
                key: "p",
                props: {},
                fallback: () => h.p("loading")
              }),
              h.i("after")
            )
        }),
        Layer.merge(
          Panel.toLayer(PanelLive),
          Layer.effectDiscard(Deferred.await(gate))
        ),
        { server: false }
      )
      const rendered = yield* HtmlServer.renderToHtml(Shell, {})
      assert.include(rendered.html, "<p>loading</p>")
      assert.deepStrictEqual(rendered.state["~deferred"], ["/Shell"])
      const app = yield* container(rendered.html)
      const server = [...app.querySelectorAll("*")]
      yield* HtmlHydrate.hydrateEffect(Shell, {}, app, rendered.state)
      sameElements(app, server)
      assert.strictEqual(app.textContent, "0loadingafter")
      yield* Deferred.succeed(gate, undefined)
      yield* tick
      assert.strictEqual(app.textContent, "0panelafter")
      const [div, button, loading, after] = server as Array<HTMLElement>
      assert.notStrictEqual(app.querySelector("p"), loading)
      assert.deepStrictEqual(
        [...app.querySelectorAll("*")].filter((node) => node.localName !== "p"),
        [
          div,
          button,
          after
        ]
      )
      button!.click()
      yield* tick
      assert.strictEqual(app.textContent, "1panelafter")
    }).pipe(Effect.scoped))

  it.effect("decodes the shipped Model through the component's Schema", () =>
    Effect.gen(function*() {
      const Picked = Html.component({
        name: "Picked",
        model: Schema.Struct({
          pick: Schema.Option(Schema.String),
          at: Schema.Date
        }),
        message: Schema.Never
      }).make({
        init: () => ({ pick: Option.some("server"), at: new Date(0) }),
        update: ($) => $.model,
        view: (h, model) =>
          h.p(
            Option.getOrElse(model.pick, () => "none"),
            " ",
            String(model.at.getTime())
          )
      })
      const rendered = yield* HtmlServer.renderToHtml(Picked, {})
      const encoded = rendered.state["/Picked"] as {
        pick: unknown
        at: unknown
      }
      assert.strictEqual(typeof encoded.at, "string")
      const app = yield* container(rendered.html)
      const server = [...app.querySelectorAll("*")]
      const root = yield* HtmlHydrate.hydrateEffect(
        Picked,
        {},
        app,
        rendered.state
      )
      sameElements(app, server)
      const model = root.model()!
      assert.isTrue(Option.isOption(model.pick))
      assert.isTrue(model.at instanceof Date)
      assert.strictEqual(app.textContent, "server 0")
    }).pipe(Effect.scoped))

  it.effect("adopts a preloaded lazy child and restores its saved model", () =>
    Effect.gen(function*() {
      const Page = Html.component({
        name: "Page",
        model: Schema.Date,
        message: Schema.Never
      }).make({
        init: () => new Date(0),
        update: ($) => $.model,
        view: (h, at) => h.p(String(at.getTime()))
      })
      const LazyPage = Component.lazy("LazyPage", () => Promise.resolve(Page))
      const App = Html.component({
        name: "App",
        model: Schema.Null,
        message: Schema.Never
      }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) => h.div(LazyPage(h, { key: "p" }))
      })
      const rendered = yield* HtmlServer.renderToHtml(App, {})
      yield* Effect.promise(() => LazyPage.preload())
      const app = yield* container(rendered.html)
      const server = [...app.querySelectorAll("*")]
      yield* HtmlHydrate.hydrateEffect(App, {}, app, {
        ...rendered.state,
        "/App/LazyPage[p]": "1970-01-01T00:00:01.000Z"
      })
      sameElements(app, server)
      assert.strictEqual(app.textContent, "1000")
    }).pipe(Effect.scoped))

  describe("a served lazy child", () => {
    let decodeGate: Effect.Effect<void> = Effect.void
    // The client's init differs, so only the restored Model renders the server's text.
    let initial = 0
    const Page = Html.component({
      name: "Page",
      model: Schema.Date.pipe(Schema.decode({
        decode: SchemaGetter.transformEffect((at: Date) =>
          Effect.andThen(Effect.suspend(() => decodeGate), Effect.succeed(at))
        ),
        encode: SchemaGetter.passthrough()
      })),
      message: Schema.Never
    }).make({
      init: () => new Date(initial),
      update: ($) => $.model,
      view: (h, at) => h.text("Settings" + at.getTime())
    })
    const app = (load: () => Promise<typeof Page>) => {
      const LazyPage = Component.lazy("LazyPage", load)
      return Html.component({
        name: "App",
        model: Schema.Number,
        message: Bumped
      }).make({
        init: () => 0,
        update: ($) => $.model + 1,
        view: (h, count) =>
          h.div(
            h.button.on("click", Bumped.Bumped()).children(String(count)),
            LazyPage(h, {
              key: "p",
              fallback: (result) => h.p(result._tag === "Failure" ? "Failed" : "Loading…")
            })
          )
      })
    }
    const served = HtmlServer.renderToHtml(
      app(() => Promise.resolve(Page)),
      {}
    )

    it.effect("keeps its nodes while its module loads and its state decodes, then adopts them", () =>
      Effect.gen(function*() {
        const rendered = yield* served
        let release!: () => void
        const loaded = new Promise<void>((resolve) => release = resolve)
        const decoding = yield* Deferred.make<void>()
        decodeGate = Deferred.await(decoding)
        initial = 1
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            decodeGate = Effect.void
            initial = 0
          })
        )
        const App = app(() => loaded.then(() => Page))
        const root = yield* container(rendered.html)
        const server = [...root.querySelectorAll("*")]
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
        while (walker.nextNode()!.textContent !== "Settings0");
        const text = walker.currentNode
        const hydrated = yield* HtmlHydrate.hydrateEffect(
          App,
          {},
          root,
          rendered.state
        )
        let adopted = false
        yield* hydrated.adopted.pipe(
          Effect.tap(() => Effect.sync(() => adopted = true)),
          Effect.forkScoped
        )
        yield* tick
        root.querySelector("button")!.click()
        yield* tick
        assert.strictEqual(root.textContent, "1Settings0")
        release()
        yield* tick
        assert.strictEqual(root.textContent, "1Settings0")
        assert.isFalse(adopted)
        yield* Deferred.succeed(decoding, undefined)
        yield* hydrated.adopted
        sameElements(root, server)
        assert.strictEqual(root.textContent, "1Settings0")
        assert.isTrue(text.isConnected)
      }).pipe(Effect.scoped))

    it.effect("shows the Failure fallback without loading again when its module fails", () =>
      Effect.gen(function*() {
        const rendered = yield* served
        let loads = 0
        const App = app(() => {
          loads++
          return Promise.reject(new Error("offline"))
        })
        const root = yield* container(rendered.html)
        yield* HtmlHydrate.hydrateEffect(App, {}, root, rendered.state)
        yield* tick
        assert.strictEqual(root.textContent, "0Failed")
        assert.strictEqual(loads, 1)
      }).pipe(Effect.scoped))
  })

  it.effect("hydrates two keyed roots in reverse order and preserves their server ids", () =>
    Effect.gen(function*() {
      const Slot = Html.component({
        name: "Slot",
        model: Schema.Null,
        message: Schema.Never
      }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) => h.button.id(h.id("trigger")).children("Open")
      })
      const renderedA = yield* HtmlServer.renderToHtml(Slot, {}, { key: "a" })
      const renderedB = yield* HtmlServer.renderToHtml(Slot, {}, { key: "b" })
      const appA = yield* container(renderedA.html)
      const appB = yield* container(renderedB.html)
      const buttonA = appA.querySelector("button")!
      const buttonB = appB.querySelector("button")!
      const [idA, idB] = [buttonA.id, buttonB.id]
      yield* HtmlHydrate.hydrateEffect(Slot, {}, appB, renderedB.state, {
        head: false
      })
      yield* HtmlHydrate.hydrateEffect(Slot, {}, appA, renderedA.state, {
        head: false
      })
      sameElements(appA, [buttonA])
      sameElements(appB, [buttonB])
      assert.strictEqual(buttonA.id, idA)
      assert.strictEqual(buttonB.id, idB)
      assert.strictEqual(document.getElementById(idA), buttonA)
      assert.strictEqual(document.getElementById(idB), buttonB)
    }).pipe(Effect.scoped))

  it.effect("keeps nodes before a mismatch inside a row, rebuilds the rest of that row, and keeps sibling rows", () =>
    Effect.gen(function*() {
      const rendered = yield* HtmlServer.renderToHtml(List, {})
      const html = rendered.html.replace(
        "<span>0 clicked</span><em>row B",
        "<i>x</i><em>row B"
      )
      assert.notStrictEqual(html, rendered.html)
      const app = yield* container(html)
      const [itemA, itemB, itemC] = [...app.querySelectorAll("li")]
      const bButton = itemB!.querySelector("button")!
      const bEm = itemB!.querySelector("em")!
      yield* HtmlHydrate.hydrateEffect(List, {}, app, {
        ...rendered.state,
        "/List/Row[A]": 1,
        "/List/Row[C]": 3
      })
      assert.deepStrictEqual(texts(app, "li"), [
        "A1 clickedrow A",
        "B0 clickedrow B",
        "C3 clickedrow C"
      ])
      assert.strictEqual(comments(app), 0)
      const [a, b, c] = [...app.querySelectorAll("li")]
      assert.strictEqual(a, itemA)
      assert.strictEqual(b, itemB)
      assert.strictEqual(c, itemC)
      assert.strictEqual(b!.firstElementChild, bButton)
      const nextEm = b!.querySelector("em")
      assert.isNotNull(nextEm)
      assert.notStrictEqual(nextEm, bEm)
      assert.isFalse(bEm.isConnected)
      for (const button of app.querySelectorAll("button")) button.click()
      yield* tick
      assert.deepStrictEqual(texts(app, "span"), [
        "2 clicked",
        "1 clicked",
        "4 clicked"
      ])
    }).pipe(Effect.scoped))

  it.effect("creates a missing SVG child as SVG and leaves a MathML form's submits alone", () =>
    Effect.gen(function*() {
      const Icon = Html.component({
        name: "Icon",
        model: Schema.Null,
        message: Schema.Never
      }).make({
        init: () => null,
        update: ($) => $.model,
        // Keep the form before the missing title so hydration adopts it.
        view: (h) => h.div(h.el("math", h.form.attr("method", "dialog")), h.el("svg", h.el("title", "Chart")))
      })
      const rendered = yield* HtmlServer.renderToHtml(Icon, {})
      const app = yield* container(rendered.html.replace("<title>Chart</title>", ""))
      // The test DOM parses <math> children as HTML; browsers use MathML.
      const form = document.createElementNS("http://www.w3.org/1998/Math/MathML", "form")
      form.setAttribute("method", "dialog")
      app.querySelector("math")!.replaceChildren(form)
      yield* HtmlHydrate.hydrateEffect(Icon, {}, app, rendered.state)
      assert.strictEqual(app.querySelector("title")!.namespaceURI, "http://www.w3.org/2000/svg")
      assert.strictEqual(app.querySelector("math")!.firstElementChild, form)
      assert.isTrue(submitted(form))
    }).pipe(Effect.scoped))

  it.effect("replaces a stale element with text inside comment markers while keeping surrounding siblings", () =>
    Effect.gen(function*() {
      const Texty = Html.component({
        name: "Texty",
        model: Schema.Null,
        message: Schema.Never
      }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) => h.text("hello")
      })
      const Holder = Html.component({
        name: "Holder",
        model: Schema.Null,
        message: Schema.Never
      }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) => h.div(h.b("before"), Texty(h, { key: "t" }), h.i("after"))
      })
      const rendered = yield* HtmlServer.renderToHtml(Holder, {})
      assert.include(
        rendered.html,
        "<!--[/Holder/Texty[t]-->hello<!--]/Holder/Texty[t]-->"
      )
      const html = rendered.html.replace("hello", "<s>stale</s>")
      const app = yield* container(html)
      const before = app.querySelector("b")!
      const stale = app.querySelector("s")!
      const after = app.querySelector("i")!
      yield* HtmlHydrate.hydrateEffect(Holder, {}, app, rendered.state)
      assert.strictEqual(
        app.innerHTML,
        "<div><b>before</b>hello<i>after</i></div>"
      )
      assert.strictEqual(comments(app), 0)
      assert.strictEqual(app.querySelector("b"), before)
      assert.strictEqual(app.querySelector("i"), after)
      assert.isFalse(stale.isConnected)
    }).pipe(Effect.scoped))

  it.effect("adopts an element as a mount builds it: stale attributes go, then properties are set, then handlers", () =>
    Effect.gen(function*() {
      customElements.define(
        "x-clicks-when-set",
        class extends HTMLElement {
          set foo(_: number) {
            this.dispatchEvent(new Event("click", { bubbles: true }))
          }
        }
      )
      const Page = Html.component({
        name: "Page",
        model: Schema.Number,
        message: Bumped
      }).make({
        init: () => 0,
        update: ($) => $.model + 1,
        view: (h, clicks) =>
          h.div.prop("className", "note").prop("tabIndex", -1).children(
            h.input.attr("type", "checkbox").prop("checked", false),
            h.el("x-clicks-when-set").prop("foo", 1)
              .on("click", Bumped.Bumped()).children(String(clicks))
          )
      })
      const { html, state } = yield* HtmlServer.renderToHtml(Page, {})
      const app = yield* container(
        html.replace("type=\"checkbox\"", "type=\"checkbox\" hidden")
      )
      yield* HtmlHydrate.hydrateEffect(Page, {}, app, state)
      yield* tick
      assert.strictEqual(
        app.firstElementChild!.outerHTML,
        "<div class=\"note\" tabindex=\"-1\"><input type=\"checkbox\"><x-clicks-when-set>0</x-clicks-when-set></div>"
      )
    }).pipe(Effect.scoped))

  describe("children whose state decodes asynchronously", () => {
    it.effect("drop the server's attributes and children the view doesn't render once they adopt", () =>
      Effect.gen(function*() {
        const [rendered, open] = yield* renderLate(
          HtmlServer.renderToHtml(LateHolder, {})
        )
        assert.include(rendered.html, "<p class=\"server\">extra</p>")
        const app = yield* container(rendered.html)
        const served = app.querySelector("p")
        yield* HtmlHydrate.hydrateEffect(LateHolder, {}, app, rendered.state)
        yield* open
        yield* tick
        assert.strictEqual(app.querySelector("p"), served)
        assert.strictEqual(
          app.innerHTML,
          "<div><p></p><i>after</i></div>"
        )
      }).pipe(Effect.scoped))

    // `gc` comes from Node's V8 flags, unavailable on Bun and Deno.
    it.effect.skipIf(
      process.versions.bun !== undefined || process.versions.deno !== undefined
    )("release a root.adopted wait that is interrupted before they adopt", () =>
      Effect.gen(function*() {
        const [rendered, open] = yield* renderLate(
          HtmlServer.renderToHtml(LateHolder, {})
        )
        const app = yield* container(rendered.html)
        const root = yield* HtmlHydrate.hydrateEffect(
          LateHolder,
          {},
          app,
          rendered.state
        )
        const waiting = yield* Effect.promise(async () => {
          const fiber = Effect.runFork(root.adopted)
          const ref = new WeakRef(fiber)
          await Effect.runPromise(Fiber.interrupt(fiber))
          return ref
        })
        v8.setFlagsFromString("--expose-gc")
        const gc = vm.runInNewContext("gc") as () => void
        yield* tick
        gc()
        assert.isTrue(
          waiting.deref() === undefined,
          "the interrupted fiber is retained"
        )
        yield* open
        yield* root.adopted
      }).pipe(Effect.scoped))
  })

  it.effect("keeps what a defined custom element added to itself and its children", () =>
    Effect.gen(function*() {
      const [rendered, open] = yield* renderLate(
        HtmlServer.renderToHtml(Tabs, {})
      )
      if (customElements.get("x-tab") === undefined) {
        customElements.define("x-tab", XTab)
      }
      const app = yield* container(rendered.html)
      app.querySelector("p")!.setAttribute("data-drift", "")
      const served = [...app.querySelectorAll("button")]
      yield* HtmlHydrate.hydrateEffect(Tabs, {}, app, rendered.state)
      yield* open
      yield* tick
      const tab = (label: string) => `<button role="tab" tabindex="-1">${label}</button>`
      assert.strictEqual(
        app.innerHTML,
        `<div><x-tab data-bound=""><button tabindex="0" role="tab">now</button>after<i></i></x-tab><x-tab data-bound="">${
          tab("wrapped")
        }<i></i></x-tab><x-tab data-bound="">${tab("word")}<i></i></x-tab><x-tab data-bound="">${
          tab("late word")
        }<i></i></x-tab><p>outside</p></div>`
      )
      assert.deepStrictEqual([...app.querySelectorAll("button")], served)
      for (const wrapper of served.slice(1)) {
        wrapper.click()
        assert.strictEqual(wrapper.getAttribute("aria-selected"), "true")
      }
    }).pipe(Effect.scoped))

  it.effect("drops drift in a parsed document, which has no custom elements", () =>
    Effect.gen(function*() {
      const rendered = yield* HtmlServer.renderToHtml(Search, {})
      const parsed = new DOMParser().parseFromString(
        `<div>${rendered.html}</div>`,
        "text/html"
      )
      Object.defineProperty(parsed, "defaultView", { value: null })
      const app = parsed.body.firstElementChild!
      app.querySelector("input")!.setAttribute("data-stale", "")
      yield* HtmlHydrate.hydrateEffect(Search, {}, app, rendered.state)
      assert.strictEqual(
        app.innerHTML,
        "<form method=\"dialog\"><input name=\"q\"></form>"
      )
    }).pipe(Effect.scoped))

  describe("forms", () => {
    it.effect("own an adopted form's submissions, as a built one's", () =>
      Effect.gen(function*() {
        const rendered = yield* HtmlServer.renderToHtml(Search, {})
        const built = yield* container("")
        yield* BrowserHost.mountEffect(Search, {}, built)
        assert.isFalse(submitted(built.querySelector("form")!))
        const app = yield* container(rendered.html)
        const served = app.querySelector("form")!
        yield* HtmlHydrate.hydrateEffect(Search, {}, app, rendered.state)
        assert.strictEqual(app.querySelector("form"), served)
        assert.isFalse(submitted(served))
      }).pipe(Effect.scoped))

    it.effect("leave an instance's form to submit natively while its Layer builds", () =>
      Effect.gen(function*() {
        const rendered = yield* HtmlServer.renderToHtml(Gated, {})
        assert.notInclude(rendered.state["~deferred"] ?? [], "/Gated")
        const latch = yield* Deferred.make<void>()
        layerGate = Deferred.await(latch)
        const app = yield* container(rendered.html)
        const served = app.querySelector("form")!
        const root = yield* HtmlHydrate.hydrateEffect(
          Gated,
          {},
          app,
          rendered.state
        )
        yield* tick
        assert.isTrue(submitted(served))
        yield* Deferred.succeed(latch, undefined)
        yield* root.adopted
        assert.strictEqual(app.querySelector("form"), served)
        assert.isFalse(submitted(served))
      }).pipe(
        Effect.ensuring(Effect.sync(() => layerGate = Effect.void)),
        Effect.scoped
      ))

    it.effect("leave a rebuilt form to submit natively while its Layer builds", () =>
      Effect.gen(function*() {
        const rendered = yield* HtmlServer.renderToHtml(Gated, {})
        const latch = yield* Deferred.make<void>()
        layerGate = Deferred.await(latch)
        const app = yield* container(
          rendered.html.replaceAll("<form", "<section").replaceAll(
            "</form>",
            "</section>"
          )
        )
        const root = yield* HtmlHydrate.hydrateEffect(
          Gated,
          {},
          app,
          rendered.state
        )
        yield* tick
        const built = app.querySelector("form")!
        assert.isNull(app.querySelector("section"))
        assert.isTrue(submitted(built))
        yield* Deferred.succeed(latch, undefined)
        yield* root.adopted
        assert.strictEqual(app.querySelector("form"), built)
        assert.isFalse(submitted(built))
      }).pipe(
        Effect.ensuring(Effect.sync(() => layerGate = Effect.void)),
        Effect.scoped
      ))

    it.effect("leave a held child's form to submit natively until it adopts", () =>
      Effect.gen(function*() {
        const [rendered, open] = yield* renderLate(
          HtmlServer.renderToHtml(LateFormHolder, {})
        )
        const app = yield* container(rendered.html)
        const served = app.querySelector("form")!
        const root = yield* HtmlHydrate.hydrateEffect(
          LateFormHolder,
          {},
          app,
          rendered.state
        )
        yield* tick
        assert.isTrue(submitted(served))
        yield* open
        yield* root.adopted
        assert.strictEqual(app.querySelector("form"), served)
        assert.isFalse(submitted(served))
      }).pipe(Effect.scoped))
  })

  describe("setProps", () => {
    it.effect("keeps props updated while a hydrated root waits for its Layer", () =>
      Effect.gen(function*() {
        const GatedRow = Component.provide(
          Row,
          Layer.effectDiscard(Effect.suspend(() => layerGate))
        )
        const rendered = yield* HtmlServer.renderToHtml(GatedRow, {
          label: "one"
        })
        const latch = yield* Deferred.make<void>()
        layerGate = Deferred.await(latch)
        const app = yield* container(rendered.html)
        const log = MessageLog.makeMemory()
        const root = yield* HtmlHydrate.hydrateEffect(
          GatedRow,
          { label: "one" },
          app,
          rendered.state
        ).pipe(Effect.provideService(MessageLog.MessageLog, log))

        root.setProps({ label: "two" })
        yield* tick
        yield* Deferred.succeed(latch, undefined)
        yield* root.adopted
        yield* tick

        assert.strictEqual(app.textContent, "two0 clickedrow two")
        const replay = Story.fromLog(GatedRow, log.entries())
        assert.deepStrictEqual(replay.props, { label: "two" })
      }).pipe(
        Effect.ensuring(Effect.sync(() => layerGate = Effect.void)),
        Effect.scoped
      ))
  })

  describe("root props", () => {
    const News = Html.component({
      name: "News",
      props: Schema.Struct({
        items: Schema.Array(Schema.String),
        publishedAt: Schema.Date
      }),
      model: Schema.Null,
      message: Schema.Never
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) =>
        h.ol.attr("data-at", String(h.props.publishedAt.getTime())).children(
          ...h.props.items.map((title) => h.li.key(title).children(title))
        )
    })
    const props = {
      items: ["first story", "second story"],
      publishedAt: new Date(1000)
    }

    it.effect("adopts server nodes using root props included in the state", () =>
      Effect.gen(function*() {
        const rendered = yield* HtmlServer.renderToHtml(News, props, {
          includeProps: true
        })
        const state = JSON.parse(HtmlServer.serializeState(rendered.state))
        const app = yield* container(rendered.html)
        const server = [...app.querySelectorAll("*")]
        const root = yield* HtmlHydrate.hydrateEffect(
          News,
          HtmlHydrate.decodeProps(News, state),
          app,
          state
        )
        yield* root.adopted
        sameElements(app, server)
        assert.deepStrictEqual(texts(app, "li"), props.items)
        assert.strictEqual(
          app.querySelector("ol")!.getAttribute("data-at"),
          "1000"
        )
      }).pipe(Effect.scoped))

    it.effect("leaves out root props that don't encode, with a warning, instead of failing the render", () => {
      const warnings: Array<string> = []
      const logger = Logger.make<unknown, void>((options) => {
        if (options.logLevel === "Warn") warnings.push(String(options.message))
      })
      const SecretProps = Html.component({
        name: "SecretProps",
        props: Schema.Struct({ token: Schema.Redacted(Schema.String) }),
        model: Schema.Null,
        message: Schema.Never
      }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) => h.p("ok")
      })
      const key = Symbol.for("key")
      const SymbolProps = Html.component({
        name: "SymbolProps",
        // Suspended, the field's codec is built only when it is parsed.
        props: Schema.Struct({
          child: Schema.suspend(() => Schema.Struct({ [key]: Schema.String }))
        }),
        model: Schema.Null,
        message: Schema.Never
      }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) => h.p("ok")
      })
      return Effect.gen(function*() {
        const secret = yield* HtmlServer.renderToHtml(
          SecretProps,
          { token: Redacted.make("top-secret") },
          { includeProps: true }
        )
        assert.notInclude(HtmlServer.serializeState(secret.state), "top-secret")
        const symbol = yield* HtmlServer.renderToHtml(
          SymbolProps,
          { child: { [key]: "value" } },
          { includeProps: true }
        )
        assert.isUndefined(symbol.state["~props"])
        assert.strictEqual(warnings.length, 2)
        const error = yield* Effect.flip(
          HtmlHydrate.decodeProps(SymbolProps, { "~props": { child: {} } })
        )
        assert.isTrue(Schema.isSchemaError(error))
      }).pipe(Effect.provide(Logger.layer([logger])))
    })
  })
})
