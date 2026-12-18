// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Schema, SchemaGetter } from "effect"
import { Component } from "effect/ui"
import { BrowserHost, Html, HtmlHydrate, HtmlServer } from "effect/ui/html"

const tick = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 30)))
const container = Effect.acquireRelease(
  Effect.sync(() => document.body.appendChild(document.createElement("div"))),
  (element) => Effect.sync(() => element.remove())
)

const Where = Schema.Literals(["main", "aside", "none"])

// Each test makes its own, as tests in a file run at once.
const makeEditor = () => {
  let drafts = 0
  const Draft = Html.component({ name: "Draft", model: Schema.String, message: Schema.Never }).make({
    init: () => "draft from the " + (drafts++ === 0 ? "server" : "client"),
    update: ($) => $.model,
    view: (h, draft) => h.form(h.p(draft), h.input)
  })
  const Editor = Html.component({
    name: "Editor",
    props: Schema.Struct({ where: Where }),
    model: Schema.NullOr(Where),
    message: Where,
    children: () => ({ draft: Component.child(Draft, { key: "d" }) })
  }).make({
    init: () => null,
    update: (_, where) => where,
    view: (h, where) => {
      const at = where ?? h.props.where
      return h.div(
        h.main(at === "main" ? h.children.draft() : null),
        h.aside(at === "aside" ? h.children.draft() : null)
      )
    }
  })
  return { Editor, drafts: () => drafts }
}

// Its tests check document focus, so they run one at a time.
describe("bound children in the browser", { concurrent: false }, () => {
  it.effect("keep their nodes, value and focus across moves, wrapping and removed ancestors", () =>
    Effect.gen(function*() {
      const Field = Html.component({ name: "Field", model: Schema.Null, message: Schema.Never }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) => h.form(h.input)
      })
      const Places = Html.component({
        name: "Places",
        model: Schema.Literals(["direct", "wrapped", "aside"]),
        message: Schema.Literals(["direct", "wrapped", "aside"]),
        children: () => ({ field: Component.child(Field, { key: "f" }) })
      }).make({
        init: () => "direct",
        update: (_, place) => place,
        // The old place comes first when moving from main (or its removed section) to aside.
        view: (h, place) =>
          h.div(
            h.main(
              place === "direct"
                ? h.children.field()
                : place === "wrapped"
                ? h.section(h.children.field())
                : null
            ),
            h.aside(place === "aside" ? h.children.field() : null)
          )
      })
      const app = yield* container
      const root = yield* BrowserHost.mountEffect(Places, {}, app)
      yield* tick
      const input = app.querySelector("main input") as HTMLInputElement
      input.value = "typed"
      input.focus()

      root.send("aside")
      yield* tick
      assert.strictEqual(app.querySelector("main")!.childElementCount, 0)
      assert.strictEqual(app.querySelector("aside input"), input)
      assert.strictEqual(input.value, "typed")
      assert.strictEqual(document.activeElement, input)

      root.send("direct")
      yield* tick
      assert.strictEqual(app.querySelector("aside")!.childElementCount, 0)
      assert.strictEqual(app.querySelector("main > form > input"), input)
      assert.strictEqual(document.activeElement, input)

      root.send("wrapped")
      yield* tick
      assert.strictEqual(app.querySelector("main > section > form > input"), input)
      assert.strictEqual(document.activeElement, input)

      root.send("direct")
      yield* tick
      assert.isNull(app.querySelector("section"))
      assert.strictEqual(app.querySelector("main > form > input"), input)
      assert.strictEqual(document.activeElement, input)

      root.send("wrapped")
      yield* tick
      root.send("aside")
      yield* tick
      assert.strictEqual(app.querySelector("main")!.childElementCount, 0)
      assert.strictEqual(app.querySelector("aside > form > input"), input)
      assert.strictEqual(input.value, "typed")
      assert.strictEqual(document.activeElement, input)
    }).pipe(Effect.scoped))

  it.effect("draw new nodes with the same Model when moved across a namespace, and keep them otherwise", () =>
    Effect.gen(function*() {
      let inits = 0
      const Shape = Html.component({ name: "Shape", model: Schema.Number, message: Schema.Never }).make({
        init: () => inits++,
        update: ($) => $.model,
        view: (h) => h.el("a").attr("href", "#")
      })
      const Mover = Html.component({
        name: "Mover",
        model: Schema.Literals(["html", "svg", "section"]),
        message: Schema.Literals(["html", "svg", "section"]),
        children: () => ({ shape: Component.child(Shape, { key: "s" }) })
      }).make({
        init: () => "html",
        update: (_, where) => where,
        // The new place comes first when moving into the svg, last when moving out.
        view: (h, where) =>
          h.div(
            where === "svg" ? h.el("svg", h.el("g", h.children.shape())) : null,
            where === "html" ? h.p(h.children.shape()) : null,
            where === "section" ? h.section(h.children.shape()) : null
          )
      })
      const SVG = "http://www.w3.org/2000/svg"
      const HTML = "http://www.w3.org/1999/xhtml"
      const app = yield* container
      const root = yield* BrowserHost.mountEffect(Mover, {}, app)
      yield* tick
      const first = app.querySelector("a")!
      assert.strictEqual(first.namespaceURI, HTML)
      root.send("svg")
      yield* tick
      assert.strictEqual(app.querySelectorAll("a").length, 1)
      assert.strictEqual(app.querySelector("g > a")!.namespaceURI, SVG)
      root.send("html")
      yield* tick
      assert.strictEqual(app.querySelectorAll("a").length, 1)
      const back = app.querySelector("p > a")!
      assert.strictEqual(back.namespaceURI, HTML)
      root.send("section")
      yield* tick
      assert.strictEqual(app.querySelector("section > a"), back)
      assert.strictEqual(inits, 1)
    }).pipe(Effect.scoped))

  it.effect("drop their nodes when unplaced, and draw new ones with the same Model when placed again", () =>
    Effect.gen(function*() {
      const { Editor, drafts } = makeEditor()
      const app = yield* container
      const root = yield* BrowserHost.mountEffect(Editor, { where: "main" }, app)
      yield* tick
      const input = app.querySelector("input") as HTMLInputElement
      input.value = "typed"
      root.send("none")
      yield* tick
      assert.strictEqual(app.querySelector("form"), null)
      root.send("main")
      yield* tick
      assert.notStrictEqual(app.querySelector("input"), input)
      assert.strictEqual(app.querySelector("input")!.value, "")
      assert.strictEqual(app.querySelector("p")!.textContent, "draft from the server")
      assert.strictEqual(drafts(), 1)
    }).pipe(Effect.scoped))
})

const hydrate = Effect.fnUntraced(function*(server: typeof Where.Type, client: typeof Where.Type) {
  const { Editor } = makeEditor()
  const rendered = yield* HtmlServer.renderToHtml(Editor, { where: server })
  const app = yield* container
  app.innerHTML = rendered.html
  const form = app.querySelector("form")
  const root = yield* HtmlHydrate.hydrateEffect(Editor, { where: client }, app, rendered.state)
  yield* root.adopted
  return { app, root, form, html: rendered.html }
})

describe("bound children rendered on the server", () => {
  it.effect("adopt the server's nodes and Model where both place them", () =>
    Effect.gen(function*() {
      const { app, form } = yield* hydrate("main", "main")
      assert.isNotNull(form)
      assert.strictEqual(app.querySelector("form"), form)
      assert.strictEqual(app.querySelector("p")!.textContent, "draft from the server")
    }).pipe(Effect.scoped))

  it.effect("send the state of one the server doesn't place, and the client takes it when it places it", () =>
    Effect.gen(function*() {
      const { app, html, root } = yield* hydrate("none", "none")
      assert.notInclude(html, "draft from")
      assert.strictEqual(app.querySelector("form"), null)
      root.send("aside")
      yield* tick
      assert.strictEqual(app.querySelector("aside p")!.textContent, "draft from the server")
    }).pipe(Effect.scoped))

  it.effect("keep the server's Model when the client places them somewhere else", () =>
    Effect.gen(function*() {
      const { app } = yield* hydrate("main", "aside")
      assert.strictEqual(app.querySelector("main form"), null)
      assert.strictEqual(app.querySelector("aside p")!.textContent, "draft from the server")
    }).pipe(Effect.scoped))
})

const gatedString = () => {
  let gate: Effect.Effect<void> = Effect.void
  const schema = Schema.String.pipe(Schema.decode({
    decode: SchemaGetter.transformEffect((text: string) => Effect.as(Effect.suspend(() => gate), text)),
    encode: SchemaGetter.passthrough()
  }))
  return {
    schema,
    setGate: (next: Effect.Effect<void>): void => {
      gate = next
    }
  }
}

describe("bound children whose served state decodes asynchronously", () => {
  it.effect("keep the server's nodes while it decodes, then adopt them with the server's Model", () =>
    Effect.gen(function*() {
      const latch = yield* Deferred.make<void>()
      const late = gatedString()
      let inits = 0
      const Field = Html.component({ name: "Field", model: late.schema, message: Schema.Never }).make({
        init: () => inits++ === 0 ? "server" : "client",
        update: ($) => $.model,
        view: (h, text) => h.input.value(text)
      })
      const Holder = Html.component({
        name: "Holder",
        model: Schema.Null,
        message: Schema.Never,
        children: () => ({ field: Component.child(Field, { key: "f" }) })
      }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) => h.div(h.children.field())
      })
      const rendered = yield* HtmlServer.renderToHtml(Holder, {})
      const app = yield* container
      app.innerHTML = rendered.html
      const input = app.querySelector("input")!
      late.setGate(Deferred.await(latch))
      const root = yield* HtmlHydrate.hydrateEffect(Holder, {}, app, rendered.state)
      yield* tick
      assert.strictEqual(app.querySelector("input"), input)
      yield* Deferred.succeed(latch, undefined)
      yield* root.adopted
      yield* tick
      assert.strictEqual(app.querySelector("input"), input)
      assert.strictEqual(input.value, "server")
    }).pipe(Effect.scoped))

  it.effect("finish hydrating when the binding goes before its state decodes", () =>
    Effect.gen(function*() {
      const late = gatedString()
      const Field = Html.component({ name: "Field", model: late.schema, message: Schema.Never }).make({
        init: () => "server",
        update: ($) => $.model,
        view: (h, text) => h.p(text)
      })
      const Holder = Html.component({
        name: "Holder",
        model: Schema.Boolean,
        message: Schema.Boolean,
        children: ({ model }) => ({ field: model ? Component.child(Field, { key: "f" }) : null })
      }).make({
        init: () => true,
        update: (_, bound) => bound,
        view: (h) => h.div()
      })
      const rendered = yield* HtmlServer.renderToHtml(Holder, {})
      const app = yield* container
      app.innerHTML = rendered.html
      // Its interruption takes as long as the test holds it.
      const closing = yield* Deferred.make<void>()
      late.setGate(Effect.onInterrupt(Effect.never, () => Deferred.await(closing)))
      const root = yield* HtmlHydrate.hydrateEffect(Holder, {}, app, rendered.state)
      yield* tick
      root.send(false)
      yield* root.adopted.pipe(Effect.timeout("1 second"))
      yield* Deferred.succeed(closing, undefined)
    }).pipe(Effect.scoped))
})

describe("lazy bound children on hydration", () => {
  it.effect("keep the server's nodes while the module loads and its Model decodes, then adopt them with the server's Model", () =>
    Effect.gen(function*() {
      const decoding = yield* Deferred.make<void>()
      const late = gatedString()
      let inits = 0
      const Leaf = Html.component({ name: "Leaf", model: Schema.String, message: Schema.Never }).make({
        init: () => inits++ === 0 ? "leaf-server" : "leaf-client",
        update: ($) => $.model,
        view: (h, text) => h.span(text)
      })
      let fieldInits = 0
      const Field = Html.component({ name: "Field", model: late.schema, message: Schema.Never }).make({
        init: () => fieldInits++ === 0 ? "server" : "client",
        update: ($) => $.model,
        view: (h, text) => h.div(h.input.value(text), Leaf(h, {}))
      })
      const holder = (load: () => Promise<typeof Field>) => {
        const LazyField = Component.lazy("LazyField", load)
        return Html.component({
          name: "Holder",
          model: Schema.Null,
          message: Schema.Never,
          children: () => ({ field: Component.child(LazyField, { key: "f" }) })
        }).make({
          init: () => null,
          update: ($) => $.model,
          view: (h) => h.div(h.children.field({ fallback: () => h.p("loading") }))
        })
      }
      const rendered = yield* HtmlServer.renderToHtml(holder(() => Promise.resolve(Field)), {})
      const app = yield* container
      app.innerHTML = rendered.html
      const input = app.querySelector("input")!
      const span = app.querySelector("span")!
      let release!: () => void
      const loaded = new Promise<void>((resolve) => release = resolve)
      late.setGate(Deferred.await(decoding))
      const root = yield* HtmlHydrate.hydrateEffect(holder(() => loaded.then(() => Field)), {}, app, rendered.state)
      yield* tick
      assert.strictEqual(app.querySelector("input"), input)
      release()
      yield* tick
      assert.strictEqual(app.querySelector("input"), input)
      yield* Deferred.succeed(decoding, undefined)
      yield* root.adopted
      yield* tick
      assert.strictEqual(app.querySelector("input"), input)
      assert.strictEqual(app.querySelector("span"), span)
      assert.strictEqual(input.value, "server")
      assert.strictEqual(span.textContent, "leaf-server")
    }).pipe(Effect.scoped))

  it.effect("take the server's Model for one no view places whose module loads after the pass", () =>
    Effect.gen(function*() {
      let inits = 0
      const Draft = Html.component({ name: "Draft", model: Schema.String, message: Schema.Never }).make({
        init: () => inits++ === 0 ? "server" : "client",
        update: ($) => $.model,
        view: (h, text) => h.p(text)
      })
      const holder = (load: () => Promise<typeof Draft>) => {
        const LazyDraft = Component.lazy("LazyDraft", load)
        return Html.component({
          name: "Holder",
          model: Schema.Boolean,
          message: Schema.Boolean,
          children: () => ({ draft: Component.child(LazyDraft, { key: "d" }) })
        }).make({
          init: () => false,
          update: (_, shown) => shown,
          view: (h, shown) => h.div(shown ? h.children.draft() : null)
        })
      }
      const rendered = yield* HtmlServer.renderToHtml(holder(() => Promise.resolve(Draft)), {})
      const app = yield* container
      app.innerHTML = rendered.html
      let release!: () => void
      const loaded = new Promise<void>((resolve) => release = resolve)
      const root = yield* HtmlHydrate.hydrateEffect(holder(() => loaded.then(() => Draft)), {}, app, rendered.state)
      yield* tick
      release()
      yield* root.adopted
      yield* tick
      root.send(true)
      yield* tick
      assert.strictEqual(app.querySelector("p")!.textContent, "server")
    }).pipe(Effect.scoped))

  it.effect("show the failure in place of the server's nodes when the module fails to load", () =>
    Effect.gen(function*() {
      const Field = Html.component({ name: "Field", model: Schema.String, message: Schema.Never }).make({
        init: () => "server",
        update: ($) => $.model,
        view: (h, text) => h.input.value(text)
      })
      const holder = (load: () => Promise<typeof Field>) => {
        const LazyField = Component.lazy("LazyField", load)
        return Html.component({
          name: "Holder",
          model: Schema.Null,
          message: Schema.Never,
          children: () => ({ field: Component.child(LazyField, { key: "f" }) })
        }).make({
          init: () => null,
          update: ($) => $.model,
          view: (h) =>
            h.div(h.children.field({ fallback: (result) => h.p(result._tag === "Failure" ? "failed" : "loading") }))
        })
      }
      const rendered = yield* HtmlServer.renderToHtml(holder(() => Promise.resolve(Field)), {})
      const app = yield* container
      app.innerHTML = rendered.html
      let fail!: () => void
      const failing = new Promise<never>((_, reject) => fail = () => reject(new Error("offline")))
      let loads = 0
      const Holder = holder(() => loads++ === 0 ? failing : Promise.resolve(Field))
      const root = yield* HtmlHydrate.hydrateEffect(Holder, {}, app, rendered.state)
      yield* tick
      assert.isNotNull(app.querySelector("input"))
      fail()
      yield* root.adopted
      yield* tick
      assert.strictEqual(app.querySelector("div")!.innerHTML, "<p>failed</p>")
      // Another root retries the module, and this one shows it too.
      yield* BrowserHost.mountEffect(Holder, {}, yield* container)
      yield* tick
      assert.isNotNull(app.querySelector("input"))
    }).pipe(Effect.scoped))
})
