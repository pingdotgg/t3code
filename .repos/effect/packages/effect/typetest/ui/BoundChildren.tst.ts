import { Context, Schema } from "effect"
import type { AsyncResult } from "effect/reactivity"
import { Component, Feature, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { describe, expect, it } from "tstyche"

class Clock extends Context.Service<Clock, { readonly now: number }>()(
  "typetest/bound/Clock"
) {}
class Store extends Context.Service<Store, { readonly draft: string }>()(
  "typetest/bound/Store"
) {}

const EditorEvents = UiSchema.TaggedEnum({ Saved: {}, Closed: {} })

// Needs Store to run.
declare const NoteEditor: Component.Component<
  "NoteEditor",
  { readonly note: string },
  string,
  never,
  typeof EditorEvents.Type,
  Store
>

// Needs Clock to run.
declare const Ticker: Component.Component<"Ticker", {}, null, never, never, Clock>

const Panel = Html.component({
  name: "Panel",
  model: Schema.Null,
  message: Schema.Never,
  slots: ["body"]
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => h.section(h.slots.body)
})

const Headless = Component.define({
  name: "Headless",
  model: Schema.Null,
  message: Schema.Never
}).make({ init: () => null, update: ($) => $.model, parts: () => ({}) })

const LazyEditor = Component.lazy("LazyEditor", () => Promise.resolve(NoteEditor))

class Todos extends Feature.Service<Todos>()("typetest/bound/Todos", {
  props: Schema.Struct({ filter: Schema.String })
}) {}

const Message = UiSchema.TaggedEnum({
  Saved: { id: Schema.String },
  ClosedPreview: {}
})
type Message = typeof Message.Type

const Model = Schema.Struct({
  scratchpad: Schema.String,
  previewing: Schema.Boolean,
  open: Schema.Record(Schema.String, Schema.String)
})
type Model = typeof Model.Type

const TabsDef = Html.component({
  name: "Tabs",
  props: Schema.Struct({ project: Schema.String }),
  model: Model,
  message: Message,
  children: ($) => ({
    scratchpad: Component.child(NoteEditor, { key: "scratchpad", props: { note: $.model.scratchpad } }),
    preview: $.model.previewing
      ? Component.child(NoteEditor, {
        props: { note: $.props.project },
        onEmit: { Closed: () => Message.ClosedPreview(), Saved: () => undefined }
      })
      : undefined,
    editors: Component.childMany(NoteEditor, {
      keys: Object.keys($.model.open),
      props: (key) => ({ note: $.model.open[key]! }),
      onEmit: (_event, key) => Message.Saved({ id: key })
    }),
    ticker: Component.child(Ticker),
    panel: Component.child(Panel)
  })
})

describe("bound children", () => {
  it("asks children with the Model, props and queries", () => {
    Html.component({
      name: "Probe",
      props: Schema.Struct({ project: Schema.String }),
      model: Model,
      message: Message,
      children: ($) => {
        expect($.model).type.toBe<Model>()
        expect($.props).type.toBe<{ readonly project: string }>()
        expect($.queries).type.toBe<{}>()
        return {}
      }
    })
  })

  it("checks props against the component", () => {
    expect(Component.child).type.toBeCallableWith(NoteEditor, { props: { note: "" } })
    expect(Component.child).type.not.toBeCallableWith(NoteEditor, { props: { note: 1 } })
    expect(Component.child).type.not.toBeCallableWith(NoteEditor, {})
    expect(Component.child).type.toBeCallableWith(Ticker)
    expect(Component.childMany).type.not.toBeCallableWith(NoteEditor, {
      keys: ["a"],
      props: (key: string) => ({ note: key.length })
    })
  })

  it("checks onEmit and onFailure against the parent's messages", () => {
    expect(Html.component).type.not.toBeCallableWith({
      name: "Bad",
      model: Model,
      message: Message,
      children: () => ({
        editor: Component.child(NoteEditor, { props: { note: "" }, onEmit: () => ({ _tag: "Other" as const }) })
      })
    })
    expect(Html.component).type.not.toBeCallableWith({
      name: "BadFailure",
      model: Model,
      message: Message,
      children: () => ({ ticker: Component.child(Ticker, { onFailure: () => "no" }) })
    })
    Html.component({
      name: "BadTag",
      model: Model,
      message: Message,
      children: () => ({
        editor: Component.child(NoteEditor, {
          props: { note: "" },
          // @ts-expect-error 'Missing' does not exist in type
          onEmit: { Missing: () => Message.ClosedPreview() }
        })
      })
    })
  })

  it("infers the parent's message from tag handlers", () => {
    expect(Component.child(NoteEditor, {
      props: { note: "" },
      onEmit: {
        Saved: (event) => {
          expect(event).type.toBe<{ readonly _tag: "Saved" }>()
          return Message.Saved({ id: "" })
        },
        Closed: () => undefined
      }
    })).type.toBe<Component.Bound<{ readonly _tag: "Saved"; readonly id: string }, Store>>()
    expect(Component.child).type.not.toBeCallableWith(NoteEditor, {
      props: { note: "" },
      onEmit: { Saved: () => undefined }
    })
    expect(Component.child).type.not.toBeCallableWith(Ticker, { onEmit: {} })
    expect(Component.child).type.not.toBeCallableWith(Ticker, { onEmit: () => undefined, other: 1 })
  })

  it("gives childMany's props, onEmit and onFailure the key", () => {
    Component.childMany(NoteEditor, {
      keys: ["a"],
      props: (key) => {
        expect(key).type.toBe<string>()
        return { note: key }
      },
      onEmit: {
        Saved: (event, key) => {
          expect(event).type.toBe<{ readonly _tag: "Saved" }>()
          expect(key).type.toBe<string>()
          return Message.Saved({ id: key })
        },
        Closed: () => undefined
      },
      onFailure: (failure, key) => {
        expect(failure).type.toBe<AsyncResult.Failure<never, unknown>>()
        expect(key).type.toBe<string>()
        return undefined
      }
    })
  })

  it("places each entry with h.children", () => {
    TabsDef.make({
      init: () => ({ scratchpad: "", previewing: false, open: {} }),
      update: ($) => $.model,
      view: (h) => {
        expect(h.children.scratchpad()).type.toBe<View.Child<Message, Store>>()
        expect(h.children.preview()).type.toBe<View.Child<Message, Store> | null>()
        expect(h.children.editors("a")).type.toBe<View.Child<Message, Store> | null>()
        expect(h.children.editors).type.not.toBeCallableWith()
        expect(h.children.scratchpad).type.not.toBeCallableWith("a")
        expect(h.children.ticker({ fallback: () => h.p("failed") })).type.toBe<View.Child<Message, Clock>>()
        h.children.scratchpad({
          fallback: (result) => {
            expect(result).type.toBe<AsyncResult.Failure<never, unknown>>()
            return h.p("failed")
          }
        })
        // Element content in a slot is too deep for `Definition.view`, as in a component call.
        expect(h.children.panel({ slots: { body: "body" } })).type.toBe<View.Child<Message, never>>()
        expect(h.children.panel).type.not.toBeCallableWith({ slots: { header: "x" } })
        expect(h.children.scratchpad).type.not.toBeCallableWith({ slots: { body: "x" } })
        expect(h.children.scratchpad).type.not.toBeCallableWith({ key: "x" })
        return h.div(h.children.scratchpad())
      }
    })
  })

  it("has no h.children without children", () => {
    Html.component({ name: "None", model: Schema.Null, message: Schema.Never }).view((h) => {
      expect(h).type.not.toHaveProperty("children")
      return h.p()
    })
  })

  it("joins the bound children's requirements, placed or not", () => {
    const Tabs = TabsDef.make({
      init: () => ({ scratchpad: "", previewing: false, open: {} }),
      update: ($) => $.model,
      view: (h) => h.div()
    })
    expect<Component.Requirements<typeof Tabs>>().type.toBe<Store | Clock>()
  })

  it("carries children through logic to the host", () => {
    const Logic = Component.define({
      name: "Logic",
      model: Schema.Null,
      message: Schema.Never,
      children: () => ({ ticker: Component.child(Ticker) })
    }).logic({ init: () => null, update: ($) => $.model })
    expect<Component.Requirements<typeof Logic>>().type.toBe<Clock>()
    const Hosted = Html.component(Logic).make({
      view: (h) => {
        expect(h.children.ticker()).type.toBe<View.Child<never, Clock>>()
        return h.div(h.children.ticker())
      }
    })
    expect<Component.Requirements<typeof Hosted>>().type.toBe<Clock>()
  })

  it("takes no headless component", () => {
    expect(Component.child).type.not.toBeCallableWith(Headless)
    expect(Component.child).type.not.toBeCallableWith(Headless, {})
    expect(Component.childMany).type.not.toBeCallableWith(Headless, { keys: [] })
  })

  it("takes a lazy component and a feature", () => {
    Html.component({
      name: "Shell",
      model: Schema.Null,
      message: Message,
      children: () => ({
        lazy: Component.child(LazyEditor, { props: { note: "" }, onEmit: () => Message.ClosedPreview() }),
        todos: Component.child(Todos, { props: { filter: "all" } })
      })
    }).view((h) => {
      expect(h.children.lazy({
        fallback: (result) => {
          expect(result).type.toBe<Component.Lazy.Result>()
          return h.p("loading")
        }
      })).type.toBe<View.Child<Message, Store>>()
      expect(h.children.todos({
        fallback: (result) => {
          expect(result).type.toBe<AsyncResult.Initial<never, unknown> | AsyncResult.Failure<never, unknown>>()
          return h.p("loading")
        }
      })).type.toBe<View.Child<Message, Todos>>()
      return h.div()
    })
    expect(Component.child).type.not.toBeCallableWith(Todos, { props: { filter: 1 } })
  })
})
