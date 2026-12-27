// @vitest-environment happy-dom
import { expect, it } from "@effect/vitest"
import { Effect, Exit, Layer, Schema, Scope } from "effect"
import { Component, Feature, MessageLog, Mount, UiSchema, View } from "effect/ui"
import { BrowserHost, Canvas, Html } from "effect/ui/html"

const tick = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 30)))

const place = Effect.fnUntraced(function*(tag: string = "div") {
  const page = document.body.appendChild(document.createElement("section"))
  yield* Effect.addFinalizer(() => Effect.sync(() => page.remove()))
  return { page, app: page.appendChild(document.createElement(tag)) }
})

const CounterMessage = UiSchema.TaggedEnum({ Clicked: {} })
let mounts = 0
const Seen = Mount.make("Seen", { args: {} }, () => Effect.sync(() => mounts++))
const Counter = Html.component({
  name: "Counter",
  model: Schema.Number,
  message: CounterMessage
}).make({
  init: () => 0,
  update: ($) => $.model + 1,
  view: (h, count) =>
    h.button.on("click", CounterMessage.Clicked()).onMount(
      Seen().pipe(Mount.map(() => Component.noop))
    )
      .children(`clicked ${count}`)
})

const copies = "[style*=not-allowed]"

const controls = (roots: Array<BrowserHost.Controllable>): BrowserHost.Controllables => ({
  register: (root) => {
    roots.push(root)
    return () => roots.splice(roots.indexOf(root), 1)
  }
})

const register = (roots: Array<BrowserHost.Controllable>) =>
  Effect.provideService(BrowserHost.Controllables, controls(roots))

it.effect("MessageLog.fanout offers each root once to every distinct Controllables, or leaves the outer one", () =>
  Effect.gen(function*() {
    const { app, page } = yield* place()
    const calls: Array<string> = []
    let offered: BrowserHost.Controllable | undefined
    const registry = (name: string, throws?: "register" | "unregister"): BrowserHost.Controllables => ({
      register: (root) => {
        if (throws === "register") throw new Error(name)
        calls.push(`register ${name}`)
        offered = root
        return () => {
          calls.push(`unregister ${name}`)
          if (throws === "unregister") throw new Error(name)
        }
      }
    })
    const fanout = (...registries: Array<BrowserHost.Controllables>) =>
      MessageLog.fanout(registries.map((each) => Layer.succeed(BrowserHost.Controllables, each)))
    const a = registry("A")

    const scope = yield* Scope.make()
    yield* BrowserHost.mountEffect(Counter, {}, app).pipe(
      Effect.provide(fanout(a, registry("X", "unregister"), registry("B"), a)),
      Scope.provide(scope)
    )
    yield* offered!.pause(() => undefined)
    expect(Exit.isFailure(yield* Effect.exit(Scope.close(scope, Exit.void)))).toBe(true)
    expect(calls).toEqual(["register A", "register X", "register B", "unregister B", "unregister X", "unregister A"])
    expect(page.querySelectorAll(copies).length).toBe(0)
    expect(app.style.getPropertyValue("display")).toBe("")

    calls.length = 0
    const failed = yield* BrowserHost.mountEffect(Counter, {}, app).pipe(
      Effect.provide(fanout(a, registry("Y", "register"))),
      Effect.scoped,
      Effect.exit
    )
    expect(Exit.isFailure(failed)).toBe(true)
    expect(calls).toEqual(["register A", "unregister A"])

    calls.length = 0
    yield* BrowserHost.mountEffect(Counter, {}, app).pipe(
      Effect.provide(MessageLog.fanout([Layer.succeed(MessageLog.MessageLog, MessageLog.makeMemory())])),
      Effect.provideService(BrowserHost.Controllables, a)
    )
    expect(calls).toEqual(["register A"])
  }).pipe(Effect.scoped))

it.effect("an attached DevTools gets the roots and entries beside the app's own log and controls", () =>
  Effect.gen(function*() {
    const { app } = yield* place()
    const hooks = window as unknown as Record<symbol, unknown>
    const key = Symbol.for("effect/ui/devtools")
    const devRoots: Array<BrowserHost.Controllable> = []
    const devLog = MessageLog.makeMemory()
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        hooks[key] = { messageLog: devLog, controllables: controls(devRoots) }
      }),
      () => Effect.sync(() => delete hooks[key])
    )
    const appRoots: Array<BrowserHost.Controllable> = []
    const appLog = MessageLog.makeMemory()
    yield* BrowserHost.mountEffect(Counter, {}, app).pipe(
      register(appRoots),
      Effect.provideService(MessageLog.MessageLog, appLog)
    )
    expect([devRoots.length, appRoots.length]).toEqual([1, 1])
    expect(appLog.entries().length).toBeGreaterThan(0)
    expect(devLog.entries()).toEqual(appLog.entries())
  }).pipe(Effect.scoped))

it.effect("pause paints a frozen copy beside the hidden container, and resume shows the live tree again", () =>
  Effect.gen(function*() {
    const { app, page } = yield* place("main")
    app.className = "app"
    app.style.display = "grid"
    const roots: Array<BrowserHost.Controllable> = []
    const root = yield* BrowserHost.mountEffect(Counter, {}, app).pipe(
      register(roots)
    )
    expect(roots.map((root) => root.path)).toEqual(["/Counter"])
    const [pausable] = roots
    const mounted = mounts

    const painted = yield* pausable.pause((path) => path === "/Counter" ? { model: 7 } : undefined)
    expect(painted).toEqual({
      fellBack: [],
      fallbacks: [],
      skipped: ["/Counter"],
      topLayer: false
    })
    const copy = app.nextElementSibling as HTMLElement
    expect(copy.outerHTML).toBe(
      "<main class=\"app\" style=\"display: grid; cursor: not-allowed !important;\"><button>clicked 7</button></main>"
    )
    expect(app.style.getPropertyValue("display")).toBe("none")
    expect(mounts).toBe(mounted)

    root.send(CounterMessage.Clicked())
    copy.querySelector("button")!.click()
    yield* tick
    expect(app.textContent).toBe("clicked 1")
    expect(copy.textContent).toBe("clicked 7")

    yield* pausable.pause(() => undefined)
    expect(page.querySelectorAll(copies).length).toBe(1)
    expect(app.nextElementSibling!.outerHTML).toBe(
      "<main class=\"app\" style=\"display: grid; cursor: not-allowed !important;\"><button>clicked 0</button></main>"
    )

    yield* pausable.resume
    expect(page.querySelectorAll(copies).length).toBe(0)
    expect(app.style.getPropertyValue("display")).toBe("grid")
    expect(app.textContent).toBe("clicked 1")
  }).pipe(Effect.scoped))

const Sketch = Html.component({
  name: "Sketch",
  model: Schema.Number,
  message: UiSchema.TaggedEnum({})
}).make({
  init: () => 0,
  update: ($) => $.model,
  view: (h, width) =>
    Canvas.view(h, {
      width: 30,
      height: 20,
      pixelRatio: 2,
      shapes: [Canvas.Rect({ x: 0, y: 0, width, height: 1, fill: "red" })]
    })
})

it.effect("the copy's canvas is painted from the paused state, or reported as skipped without a 2D context", () =>
  Effect.gen(function*() {
    const drawn = new Map<HTMLCanvasElement, Array<string>>()
    const getContext = HTMLCanvasElement.prototype.getContext
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        HTMLCanvasElement.prototype.getContext = function(
          this: HTMLCanvasElement
        ) {
          const calls: Array<string> = []
          drawn.set(this, calls)
          return new Proxy({}, {
            get: (_, name: string) => (...args: Array<unknown>) => void calls.push(`${name}(${args.join(",")})`),
            set: (_, name: string, value) => {
              calls.push(`${name}=${value}`)
              return true
            }
          })
        } as any
      }),
      () => Effect.sync(() => HTMLCanvasElement.prototype.getContext = getContext)
    )
    const { app } = yield* place()
    const roots: Array<BrowserHost.Controllable> = []
    yield* BrowserHost.mountEffect(Sketch, {}, app).pipe(register(roots))
    yield* tick

    const painted = yield* roots[0].pause(() => ({ model: 5 }))
    const canvas = app.nextElementSibling!.querySelector("canvas")!
    expect([canvas.width, canvas.height]).toEqual([60, 40])
    expect(drawn.get(canvas)).toEqual(
      expect.arrayContaining(["setTransform(2,0,0,2,0,0)", "fillRect(0,0,5,1)"])
    )
    expect(painted).toEqual({ fellBack: [], fallbacks: [], skipped: [], topLayer: false })
    yield* roots[0].resume

    HTMLCanvasElement.prototype.getContext = () => null
    expect(yield* roots[0].pause(() => ({ model: 5 }))).toEqual({
      fellBack: [],
      fallbacks: [],
      skipped: ["/Sketch"],
      topLayer: false
    })
    yield* roots[0].resume
  }).pipe(Effect.scoped))

const FieldMessage = UiSchema.TaggedEnum({ Typed: { value: Schema.String } })
const Field = Html.component({
  name: "Field",
  model: Schema.Struct({ value: Schema.String, typed: Schema.Number }),
  message: FieldMessage
}).make({
  init: () => ({ value: "", typed: 0 }),
  update: ($, { value }) => ({ value, typed: $.model.typed + 1 }),
  view: (h, { value }) =>
    h.input.value(value).on(
      "input",
      ({ value }) => FieldMessage.Typed({ value })
    )
})

it.effect("the copy's host listens only on the copy, so a live event while paused is reported once", () =>
  Effect.gen(function*() {
    const { app } = yield* place()
    const roots: Array<BrowserHost.Controllable> = []
    const root = yield* BrowserHost.mountEffect(Field, {}, app).pipe(
      register(roots)
    )
    yield* roots[0].pause(() => ({ model: { value: "copy", typed: 0 } }))
    const input = app.querySelector("input")!
    input.value = "live"
    input.dispatchEvent(new Event("input", { bubbles: true }))
    yield* tick
    expect(root.model()).toEqual({ value: "live", typed: 1 })
    yield* roots[0].resume
  }).pipe(Effect.scoped))

class Editor extends Feature.Service<Editor>()("Pause/Editor", {
  props: Schema.Struct({})
}) {}
const EditorView = Html.component({
  name: "EditorView",
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.span("editor")
})

const Note = Html.component({
  name: "Note",
  model: Schema.Null,
  message: Schema.Never
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) => h.span("note")
  })

const Pane = Html.component({
  name: "Pane",
  model: Schema.Null,
  message: Schema.Never
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) =>
      h.div(
        Editor.render(h, {
          key: "e",
          props: {},
          fallback: () => h.span("loading")
        }),
        Note(h, { key: "n" })
      )
  })
  .pipe(Component.provide(Editor.toLayer(EditorView)))

const Page = Html.component({
  name: "Page",
  model: Schema.Null,
  message: Schema.Never
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) => h.main(Pane(h, { key: "p" }), Note(h, { key: "n" }))
  })

it.effect("pause reports the instances whose feature slot shows its fallback in the copy", () =>
  Effect.gen(function*() {
    const { app } = yield* place()
    const roots: Array<BrowserHost.Controllable> = []
    yield* BrowserHost.mountEffect(Page, {}, app).pipe(register(roots))
    yield* tick
    expect(app.textContent).toBe("editornotenote")

    const painted = yield* roots[0].pause(() => ({ model: null }))
    expect(app.nextElementSibling!.textContent).toBe("loadingnotenote")
    expect(painted).toEqual({
      fellBack: [],
      fallbacks: ["/Page/Pane[p]"],
      skipped: [],
      topLayer: false
    })
    yield* roots[0].resume
  }).pipe(Effect.scoped))

it.effect("a paint that fails removes its copy and leaves the page as it was", () =>
  Effect.gen(function*() {
    const { app, page } = yield* place()
    app.style.display = "grid"
    const roots: Array<BrowserHost.Controllable> = []
    yield* BrowserHost.mountEffect(Counter, {}, app).pipe(register(roots))
    const boom = () => {
      throw new Error("boom")
    }

    expect(Exit.isFailure(yield* Effect.exit(roots[0].pause(boom)))).toBe(true)
    expect(page.querySelectorAll(copies).length).toBe(0)
    expect(app.style.getPropertyValue("display")).toBe("grid")

    yield* roots[0].pause(() => ({ model: 3 }))
    expect(Exit.isFailure(yield* Effect.exit(roots[0].pause(boom)))).toBe(true)
    expect(
      Array.from(page.querySelectorAll(copies), (copy) => copy.textContent)
    ).toEqual(["clicked 3"])
    expect(app.style.getPropertyValue("display")).toBe("none")
    yield* roots[0].resume
    expect(app.style.getPropertyValue("display")).toBe("grid")
  }).pipe(Effect.scoped))

const DialogMessage = UiSchema.TaggedEnum({ Opened: {}, Closed: {} })
const Settings = Html.component({
  name: "Settings",
  model: Schema.Boolean,
  message: DialogMessage
}).make({
  init: () => false,
  update: (_, message) => message._tag === "Opened",
  view: (h, open) =>
    h.dialog.modal(open).on("cancel", DialogMessage.Closed()).children(
      "settings"
    )
})

it.effect("the live root's modal dialogs are closed while it's paused and shown again on resume", () =>
  Effect.gen(function*() {
    const { app } = yield* place()
    const roots: Array<BrowserHost.Controllable> = []
    const root = yield* BrowserHost.mountEffect(Settings, {}, app).pipe(
      register(roots)
    )
    const dialog = app.querySelector("dialog")!
    root.send(DialogMessage.Opened())
    yield* tick
    expect(dialog.open).toBe(true)

    yield* roots[0].pause(() => ({ model: false }))
    expect(dialog.open).toBe(false)
    yield* roots[0].resume
    expect(dialog.open).toBe(true)

    root.send(DialogMessage.Closed())
    yield* tick
    yield* roots[0].pause(() => ({ model: false }))
    root.send(DialogMessage.Opened())
    yield* tick
    expect(dialog.open).toBe(false)
    yield* roots[0].resume
    expect(dialog.open).toBe(true)
    expect(root.model()).toBe(true)
  }).pipe(Effect.scoped))

const TallyMessage = UiSchema.TaggedEnum({
  Added: { by: Schema.Number },
  Broke: {}
})
const Tally = Html.component({
  name: "Tally",
  model: Schema.Number,
  message: TallyMessage
}).make({
  init: () => 0,
  update: ($, message) => {
    if (message._tag === "Broke") throw new Error("broke")
    return $.model + message.by
  },
  view: (h, total) => h.span(`total ${total}`)
})
const Board = Html.component({
  name: "Board",
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.div(Tally(h, { key: "t" }))
})

const mountBoard = Effect.fnUntraced(function*() {
  const { app } = yield* place()
  const log = MessageLog.makeMemory()
  const roots: Array<BrowserHost.Controllable> = []
  yield* BrowserHost.mountEffect(Board, {}, app).pipe(
    register(roots),
    Effect.provideService(MessageLog.MessageLog, log)
  )
  const mounted = log.entries().find((entry) => entry._tag === "Mounted" && entry.path === "/Board/Tally[t]")!
  return {
    app,
    log,
    root: roots[0],
    tally: (mounted as MessageLog.Mounted).instance
  }
})

it.effect("a tool sends a message to an instance by its number, as a dispatch", () =>
  Effect.gen(function*() {
    const { app, log, root, tally } = yield* mountBoard()
    expect(root.instance(tally)).toMatchObject({
      instance: tally,
      path: "/Board/Tally[t]",
      component: "Tally",
      message: TallyMessage
    })
    expect(root.instance(tally + 100)).toBeUndefined()

    const outcome = yield* root.instance(tally)!.dispatch(
      TallyMessage.Added({ by: 2 })
    )
    expect(outcome._tag).toBe("Updated")
    expect(
      log.entries().find((entry) => entry.seq === (outcome as { readonly seq: number }).seq)
    ).toMatchObject({
      _tag: "Update",
      path: "/Board/Tally[t]",
      source: { _tag: "Dispatch" },
      message: TallyMessage.Added({ by: 2 }),
      model: 2
    })
    yield* tick
    expect(app.textContent).toBe("total 2")
  }).pipe(Effect.scoped))

it.effect("a dispatch whose update throws tells the Failed entry, and the failed instance is gone", () =>
  Effect.gen(function*() {
    const { log, root, tally } = yield* mountBoard()

    const outcome = yield* root.instance(tally)!.dispatch(TallyMessage.Broke())
    expect(outcome._tag).toBe("Failed")
    expect(
      log.entries().find((entry) => entry.seq === (outcome as { readonly seq: number }).seq)
    ).toMatchObject({
      _tag: "Failed",
      path: "/Board/Tally[t]",
      in: "update"
    })
    expect(root.instance(tally)).toBeUndefined()
  }).pipe(Effect.scoped))

const Leaf = Html.component({
  name: "Leaf",
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.em("leaf")
})

const Card = Html.component({
  name: "Card",
  model: Schema.Null,
  message: Schema.Never,
  slots: ["body"]
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.section.attr("data-card", "42").children(h.span("title"), h.slots.body)
})

const InnerPart = Html.component({
  name: "InnerPart",
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  parts: (p) => ({
    trigger: p.part("button", (b) => b.attr("data-inner", ""))
  })
})

const OuterPart = Html.component({
  name: "OuterPart",
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  parts: (p) => {
    const outer = p.part("button", (b) => b.attr("data-outer", ""))
    return p.child(InnerPart, {
      key: "inner",
      parts: (inner) => ({
        trigger: View.wrapPart(
          outer,
          <B extends View.PartTarget<"button">>(element: B): ReturnType<
            B["attr"]
          > => outer(inner.trigger(element))
        )
      })
    })
  }
})

const LookupBoard = Html.component({
  name: "LookupBoard",
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.div(
      Card(h, {
        key: "42",
        slots: {
          body: [
            h.button.attr("data-slot-btn", "").children("slot"),
            Leaf(h, { key: "l" })
          ]
        }
      }),
      OuterPart(h, {
        key: "o",
        view: (parts) =>
          h.div(
            parts.trigger(h.button).children("part"),
            h.p("plain")
          )
      })
    )
})

it.effect("instanceAt resolves the instance whose view wrote a node, within its own root", () =>
  Effect.gen(function*() {
    const { app, page } = yield* place()
    const log = MessageLog.makeMemory()
    const roots: Array<BrowserHost.Controllable> = []
    yield* BrowserHost.mountEffect(LookupBoard, {}, app).pipe(
      register(roots),
      Effect.provideService(MessageLog.MessageLog, log)
    )
    const root = roots[0]!
    const paths = (nodes: ReadonlyArray<Node>) => BrowserHost.instancesAt(root, nodes).map((found) => found?.path)

    const section = app.querySelector("section[data-card='42']")!
    const span = section.querySelector("span")!
    const plain = app.querySelector("p")!
    expect(BrowserHost.instanceAt(root, section)).toMatchObject({
      instance: (log.entries().find((entry) =>
        entry._tag === "Mounted" && entry.path === "/LookupBoard/Card[42]"
      ) as MessageLog.Mounted).instance,
      component: "Card"
    })
    expect(paths([
      span.firstChild!,
      span.appendChild(document.createElement("i")),
      section.querySelector("button[data-slot-btn]")!,
      section.querySelector("em")!,
      app.querySelector("button[data-outer][data-inner]")!,
      app,
      page.appendChild(document.createElement("div"))
    ])).toEqual([
      "/LookupBoard/Card[42]",
      "/LookupBoard/Card[42]",
      "/LookupBoard",
      "/LookupBoard/Card[42]/[body]/Leaf[l]",
      "/LookupBoard/OuterPart[o]",
      undefined,
      undefined
    ])

    // A root mounted inside an element of this one owns what it renders,
    // and its painted copy belongs to neither.
    const plainText = plain.firstChild!
    yield* BrowserHost.mountEffect(Counter, {}, plain).pipe(
      register(roots),
      Effect.provideService(MessageLog.MessageLog, MessageLog.makeMemory())
    )
    const inner = plain.querySelector("button")!
    expect(paths([plain, plainText, inner])).toEqual([
      "/LookupBoard",
      "/LookupBoard",
      undefined
    ])
    expect(BrowserHost.instanceAt(roots[1]!, inner)?.component).toBe("Counter")
    yield* roots[1]!.pause(() => ({ model: 0 }))
    expect(paths([plain.nextElementSibling!.firstChild!])).toEqual([undefined])
    yield* roots[1]!.resume
  }).pipe(Effect.scoped))
