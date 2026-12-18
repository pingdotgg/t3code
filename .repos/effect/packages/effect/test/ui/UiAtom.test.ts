import { assert, it } from "@effect/vitest"
import { Deferred, Effect, Layer, Schema } from "effect"
import { Atom, AtomRegistry } from "effect/reactivity"
import { Component, MessageLog, UiAtom, UiSchema } from "effect/ui"
import { Locator, Story, TestHost } from "effect/ui/testing"

const countAtom = Atom.make(0).pipe(Atom.keepAlive)
const Count = UiAtom.share(countAtom, { name: "Count", schema: Schema.Number })

const Message = UiSchema.TaggedEnum({
  Clicked: {},
  Changed: { count: Schema.Number }
})

// Its Model is the last value `onChange` delivered.
const Counter = Component.define({
  name: "Counter",
  props: Schema.Struct({ label: Schema.String }),
  model: Schema.Number,
  message: Message,
  reads: {
    count: {
      owner: Count,
      onChange: (count) => Message.Changed({ count })
    }
  }
}).make({
  init: () => -1,
  update: {
    Clicked: ($) => $.run(Count.set($.reads.count + 1)),
    Changed: (_, { count }) => count
  },
  view: (h, seen) =>
    h.el("button").on("click", Message.Clicked()).children(
      `${h.props.label}:${h.reads.count}:${seen};`
    )
})

const listeners = (registry: AtomRegistry.AtomRegistry) => registry.getNodes().get(countAtom)?.listeners.size ?? 0

it.effect("an Atom shared with UiAtom.share is read and written in the reader's registry", () =>
  Effect.gen(function*() {
    const outer = AtomRegistry.make({ initialValues: [[countAtom, 5]] })
    const inner = AtomRegistry.make({ initialValues: [[countAtom, 1]] })
    const Inner = Component.provide(
      Component.define({
        name: "Inner",
        model: Schema.Null,
        message: Schema.Never
      }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) => Counter(h, { key: "b", props: { label: "b" } })
      }),
      Layer.succeed(AtomRegistry.AtomRegistry, inner)
    )
    const App = Component.define({
      name: "App",
      model: Schema.Null,
      message: Schema.Never
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) =>
        h.el("div", [
          Counter(h, { key: "a", props: { label: "a" } }),
          Inner(h, { key: "inner" })
        ])
    })
    yield* Effect.gen(function*() {
      const root = yield* TestHost.mount(App, {})
      assert.strictEqual(root.text(), "a:5:-1;b:1:-1;")

      Locator.fire(root.get(Locator.text("b:1:-1;")), "click")
      yield* TestHost.settle
      assert.strictEqual(inner.get(countAtom), 2)
      assert.strictEqual(outer.get(countAtom), 5)
      assert.strictEqual(root.text(), "a:5:-1;b:2:2;")

      outer.set(countAtom, 9)
      yield* TestHost.settle
      assert.strictEqual(root.text(), "a:9:9;b:2:2;")
      assert.deepStrictEqual([listeners(outer), listeners(inner)], [1, 1])

      // Each reader's `Update` records the value it read, so a replay needs no registry.
      const log = root.log()
      for (const entries of [log, log.map(MessageLog.makeEncoder().encode)]) {
        const replay = Story.fromLog(Counter, entries, {
          path: "/App/Counter[a]"
        })
        assert.isUndefined(replay.divergence)
        assert.strictEqual(replay.model, 9)
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(TestHost.layer()),
      Effect.provide(Layer.succeed(AtomRegistry.AtomRegistry, outer))
    )
    assert.deepStrictEqual([listeners(outer), listeners(inner)], [0, 0])
  }))

it.effect("a reader under a pending Layer reads the registry above until the Layer's own is ready", () =>
  Effect.gen(function*() {
    const outer = AtomRegistry.make({ initialValues: [[countAtom, 5]] })
    const inner = AtomRegistry.make({ initialValues: [[countAtom, 1]] })
    const ready = yield* Deferred.make<void>()
    const App = Component.provide(
      Component.define({
        name: "App",
        model: Schema.Null,
        message: Schema.Never
      }).make({
        init: () => null,
        update: ($) => $.model,
        view: (h) => Counter(h, { key: "b", props: { label: "b" } })
      }),
      Layer.effect(
        AtomRegistry.AtomRegistry,
        Effect.as(Deferred.await(ready), inner)
      )
    )
    yield* Effect.gen(function*() {
      const root = yield* TestHost.mount(App, {})
      assert.strictEqual(root.text(), "b:5:-1;")
      Locator.fire(root.get(Locator.text("b:5:-1;")), "click")
      yield* Deferred.succeed(ready, undefined)
      yield* TestHost.settle
      // The read moved to the Layer's registry, where the write went.
      assert.deepStrictEqual([outer.get(countAtom), inner.get(countAtom)], [
        5,
        6
      ])
      assert.strictEqual(root.text(), "b:6:6;")
      assert.deepStrictEqual([listeners(outer), listeners(inner)], [0, 1])
    }).pipe(
      Effect.scoped,
      Effect.provide(TestHost.layer()),
      Effect.provide(Layer.succeed(AtomRegistry.AtomRegistry, outer))
    )
  }))

it.effect("a reader that fails to bind shows its fallback and leaves no subscription", () =>
  Effect.gen(function*() {
    const boomAtom = Atom.make((): number => {
      throw new Error("boom")
    })
    const Boom = UiAtom.share(boomAtom, { name: "Boom" })
    assert.notProperty(Boom, "set")
    const Throws = Component.define({
      name: "Throws",
      model: Schema.Null,
      message: Schema.Never,
      reads: { boom: Boom }
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) => h.el("p", String(h.reads.boom))
    })
    const Unowned = Component.define({
      name: "Unowned",
      model: Schema.Null,
      message: Schema.Never,
      reads: {
        count: Count,
        missing: Component.sharedKey({ name: "Missing", schema: Schema.Number })
      }
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) => h.el("p", String(h.reads.count))
    })
    const App = Component.define({
      name: "App",
      model: Schema.Null,
      message: Schema.Never
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) =>
        h.el("div", [
          Throws(h, { key: "t", fallback: () => h.el("p", "throws;") }),
          Unowned(h, { key: "u", fallback: () => h.el("p", "unowned;") })
        ])
    })
    const registry = AtomRegistry.make()
    yield* Effect.gen(function*() {
      const root = yield* TestHost.mount(App, {})
      assert.strictEqual(root.text(), "throws;unowned;")
      assert.strictEqual(listeners(registry), 0)
      assert.strictEqual(
        registry.getNodes().get(boomAtom)?.listeners.size ?? 0,
        0
      )
    }).pipe(
      Effect.scoped,
      Effect.provide(TestHost.layer()),
      Effect.provide(Layer.succeed(AtomRegistry.AtomRegistry, registry))
    ) as Effect.Effect<void> // Nothing owns Missing, which the types catch.
  }))

it.effect("a reader whose own keyed Layer changes registry reads and writes the new one", () =>
  Effect.gen(function*() {
    const registries = {
      a: AtomRegistry.make({ initialValues: [[countAtom, 1]] }),
      b: AtomRegistry.make({ initialValues: [[countAtom, 5]] })
    }
    const SwitchMessage = UiSchema.TaggedEnum({ Switched: {}, Clicked: {} })
    const Reader = Component.provide(
      Component.define({
        name: "Reader",
        model: Schema.Literals(["a", "b"]),
        message: SwitchMessage,
        reads: { count: Count }
      }).make({
        init: () => "a" as const,
        update: {
          Switched: () => "b" as const,
          Clicked: ($) => $.run(Count.set(99))
        },
        view: (h, at) =>
          h.el("div", [
            h.el("button").on("click", SwitchMessage.Switched()).children(
              "switch"
            ),
            h.el("button").on("click", SwitchMessage.Clicked()).children(
              `${at}:${h.reads.count}`
            )
          ])
      }),
      {
        key: (_, at) => at,
        layer: (at) => Layer.succeed(AtomRegistry.AtomRegistry, registries[at])
      }
    )
    yield* Effect.gen(function*() {
      const root = yield* TestHost.mount(Reader, {})
      assert.strictEqual(root.text(), "switcha:1")
      Locator.fire(root.get(Locator.text("switch")), "click")
      yield* TestHost.settle
      assert.strictEqual(root.text(), "switchb:5")
      Locator.fire(root.get(Locator.text("b:5")), "click")
      yield* TestHost.settle
      assert.strictEqual(root.text(), "switchb:99")
      assert.deepStrictEqual(
        [listeners(registries.a), listeners(registries.b)],
        [0, 1]
      )
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()))
  }))

const Todo = Schema.Struct({ title: Schema.String, done: Schema.Boolean })
const todoAtom = Atom.family((id: string) => Atom.make({ title: id, done: false }).pipe(Atom.keepAlive))
const Todos = UiAtom.family(todoAtom, { name: "Todo", schema: Todo })

const TodoMessage = UiSchema.TaggedEnum({
  Toggled: {},
  Pinned: { id: Schema.String }
})

const renders: Record<string, number> = {}

// It reads the member its Model pins, else the one its props name. `toggles` shows its Model survives a switch.
const TodoView = Component.define({
  name: "TodoView",
  props: Schema.Struct({ id: Schema.String }),
  model: Schema.Struct({
    pinned: Schema.NullOr(Schema.String),
    toggles: Schema.Number
  }),
  message: TodoMessage,
  reads: {
    todo: { owner: Todos, select: (model, props) => model.pinned ?? props.id }
  }
}).make({
  init: () => ({ pinned: null, toggles: 0 }),
  update: {
    Toggled: ($) =>
      $.set({ ...$.model, toggles: $.model.toggles + 1 }).run(
        Todos.set($.model.pinned ?? $.props.id, {
          ...$.reads.todo,
          done: !$.reads.todo.done
        })
      ),
    Pinned: ($, { id }) => ({ ...$.model, pinned: id })
  },
  view: (h, model) => {
    renders[h.props.id] = (renders[h.props.id] ?? 0) + 1
    const { title, done } = h.reads.todo
    return h.el("div", [
      h.el("button").on("click", TodoMessage.Toggled()).children(
        `${title}:${done ? "done" : "open"}:${model.toggles};`
      ),
      h.el("button").on("click", TodoMessage.Pinned({ id: "d" })).children(
        `pin ${h.props.id}`
      )
    ])
  }
})

const memberListeners = (registry: AtomRegistry.AtomRegistry) =>
  ["a", "b", "c", "d"].map((id) => registry.getNodes().get(todoAtom(id))?.listeners.size ?? 0)

it.effect("a reader of UiAtom.family moves to the member its props or Model pick, without remounting", () =>
  Effect.gen(function*() {
    const AppMessage = UiSchema.TaggedEnum({ Moved: {} })
    const App = Component.define({
      name: "App",
      model: Schema.String,
      message: AppMessage
    }).make({
      init: () => "a",
      update: () => "c",
      view: (h, id) =>
        h.el("div", [
          h.el("button").on("click", AppMessage.Moved()).children("move"),
          TodoView(h, { key: "A", props: { id } }),
          TodoView(h, { key: "B", props: { id: "b" } })
        ])
    })
    const registry = AtomRegistry.make()
    yield* Effect.gen(function*() {
      const root = yield* TestHost.mount(App, {})
      const click = (text: string) => Locator.fire(root.get(Locator.text(text)), "click")
      assert.deepStrictEqual(memberListeners(registry), [1, 1, 0, 0])
      const rendersB = renders.b

      // The parent passes another id.
      click("move")
      yield* TestHost.settle
      assert.strictEqual(root.text(), "movec:open:0;pin cb:open:0;pin b")
      assert.deepStrictEqual(memberListeners(registry), [0, 1, 1, 0])
      assert.strictEqual(renders.b, rendersB)
      click("c:open:0;")
      click("b:open:0;")
      yield* TestHost.settle

      // One of its own messages pins another id in its Model.
      click("pin c")
      yield* TestHost.settle
      assert.strictEqual(root.text(), "moved:open:1;pin cb:done:1;pin b")
      assert.deepStrictEqual(memberListeners(registry), [0, 1, 0, 1])
      click("d:open:1;")
      yield* TestHost.settle
      // A's writes followed its member and left `a` alone.
      assert.deepStrictEqual(
        ["a", "b", "c", "d"].map((id) => registry.get(todoAtom(id)).done),
        [false, true, true, true]
      )

      const log = root.log()
      assert.strictEqual(
        log.filter((entry) => entry._tag === "Mounted" && entry.path === "/App/TodoView[A]").length,
        1
      )
      for (const entries of [log, log.map(MessageLog.makeEncoder().encode)]) {
        const replay = Story.fromLog(TodoView, entries, {
          path: "/App/TodoView[A]"
        })
        assert.isUndefined(replay.divergence)
        assert.deepStrictEqual(replay.model, { pinned: "d", toggles: 2 })
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(TestHost.layer()),
      Effect.provide(Layer.succeed(AtomRegistry.AtomRegistry, registry))
    )
    assert.deepStrictEqual(memberListeners(registry), [0, 0, 0, 0])
  }))
