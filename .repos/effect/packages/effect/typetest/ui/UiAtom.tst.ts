import { Schema } from "effect"
import { Atom, type AtomRegistry } from "effect/reactivity"
import { Component, UiAtom, UiSchema } from "effect/ui"
import { describe, expect, it } from "tstyche"

const countAtom = Atom.make(0)
const Count = UiAtom.share(countAtom, { name: "Count", schema: Schema.Number })
const Doubled = UiAtom.share(Atom.make((get) => get(countAtom) * 2), {
  name: "Doubled"
})

const Message = UiSchema.TaggedEnum({ Clicked: {} })

describe("UiAtom.share", () => {
  it("is read like an owner, and requires the AtomRegistry instead of an owner above", () => {
    const Reader = Component.define({
      name: "Reader",
      model: Schema.Null,
      message: Message,
      reads: { count: Count, doubled: Doubled }
    }).make({
      init: () => null,
      update: ($) => $.run(Count.set($.reads.count + $.reads.doubled)),
      view: (h) => h.el("p", String(h.reads.count))
    })
    expect<Component.Requirements<typeof Reader>>().type.toBe<
      AtomRegistry.AtomRegistry
    >()
    expect(Doubled).type.not.toHaveProperty("set")
  })

  it("rejects optional, report and select, since the owner is never missing and collects nothing", () => {
    expect(Component.define).type.toBeCallableWith({
      name: "Reader",
      model: Schema.Null,
      message: Message,
      reads: { count: { owner: Count } }
    })
    expect(Component.define).type.not.toBeCallableWith({
      name: "Reader",
      model: Schema.Null,
      message: Message,
      reads: { count: { owner: Count, optional: true } }
    })
    expect(Component.define).type.not.toBeCallableWith({
      name: "Reader",
      model: Schema.Null,
      message: Message,
      reads: { count: { owner: Count, report: () => 1 } }
    })
    expect(Component.define).type.not.toBeCallableWith({
      name: "Reader",
      model: Schema.Null,
      message: Message,
      reads: { count: { owner: Count, select: () => "x" } }
    })
  })
})

const todoAtom = Atom.family((id: string) => Atom.make({ title: id, done: false }))
const Todos = UiAtom.family(todoAtom, { name: "Todo" })
const Props = Schema.Struct({ id: Schema.String })

describe("UiAtom.family", () => {
  it("needs select, typed from the reader's Model and props, which returns the family's argument", () => {
    Component.define({
      name: "Reader",
      props: Props,
      model: Schema.Number,
      message: Message,
      reads: { todo: { owner: Todos, select: (_model, props) => props.id } }
    }).make({
      init: () => 0,
      update: ($) => $.run(Todos.set($.props.id, { ...$.reads.todo, done: true })),
      view: (h) => h.el("p", h.reads.todo.title)
    })
    expect(Component.define).type.not.toBeCallableWith({
      name: "Reader",
      props: Props,
      model: Schema.Number,
      message: Message,
      reads: { todo: { owner: Todos, select: (model: number) => model } }
    })
    expect(Component.define).type.not.toBeCallableWith({
      name: "Reader",
      props: Props,
      model: Schema.Number,
      message: Message,
      reads: { todo: { owner: Todos } }
    })
    expect(Component.define).type.not.toBeCallableWith({
      name: "Reader",
      props: Props,
      model: Schema.Number,
      message: Message,
      reads: { todo: Todos }
    })
  })
})
