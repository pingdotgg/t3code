import { Effect, Schema, type Scope } from "effect"
import { Component, type Head, Mount, Renderer, Route, Router, UiSchema, type View } from "effect/ui"
import { TestHost } from "effect/ui/testing"
import { describe, expect, it } from "tstyche"
import { Counter } from "../../test/ui/fixtures/components.ts"
import { Tiny, type TinyField, type TinyHost } from "../../test/ui/fixtures/vocabulary.ts"

const Msg = UiSchema.TaggedEnum({
  Typed: { value: Schema.String },
  Mounted: {}
})
const Field = Renderer.ref<TinyField>("Field")

describe("Renderer", () => {
  it("mount requires the root vocabulary's host marker", () => {
    const Form = Component.define({
      name: "Form",
      model: Schema.String,
      message: Msg,
      elements: Tiny
    }).make({
      init: () => "",
      update: ($) => $.model,
      view: (h) => h.box(h.field)
    })
    expect(Renderer.mount(Form, {}, null)).type.toBe<
      Effect.Effect<
        Renderer.Root<string, typeof Msg.Type, {}>,
        never,
        TinyHost | Renderer.Renderer | Scope.Scope
      >
    >()
  })

  it("a host-neutral root needs no marker", () => {
    expect(Renderer.mount(Counter, { initial: 0 }, null)).type.toBe<
      Effect.Effect<
        Renderer.Root<
          { readonly count: number },
          typeof Counter.message.Type,
          { readonly initial: number }
        >,
        never,
        Renderer.Renderer | Scope.Scope
      >
    >()
  })

  it("TestHost mounts any vocabulary", () => {
    const Form = Component.define({
      name: "Form",
      model: Schema.String,
      message: Msg,
      elements: Tiny
    }).make({
      init: () => "",
      update: ($) => $.model,
      view: (h) => h.box(h.field)
    })
    expect(TestHost.mount(Form, {})).type.toBe<
      Effect.Effect<
        TestHost.TestRoot<string, typeof Msg.Type, never, {}>,
        never,
        TestHost.TestHost | Scope.Scope
      >
    >()
  })
})

describe("Effect props", () => {
  const AppRoute = Route.union({
    Home: Route.make("/"),
    NotFound: Route.make("/*")
  })
  type AppRoute = typeof AppRoute.Type
  const App = Component.define({
    name: "App",
    props: Schema.Struct({ route: AppRoute }),
    model: AppRoute,
    message: Schema.Never
  }).make({
    init: ($) => $.props.route,
    update: ($) => $.model,
    view: (h, route) => h.text(route._tag)
  })

  it("Router.props reads the route props from the Router", () => {
    expect(Router.props(AppRoute)).type.toBe<
      Effect.Effect<{ readonly route: AppRoute }, never, Router.Router>
    >()
  })

  it("mount and prerender add the props' requirements", () => {
    expect(Renderer.mount(App, Router.props(AppRoute), null)).type.toBe<
      Effect.Effect<
        Renderer.Root<AppRoute, never, { readonly route: AppRoute }>,
        never,
        Router.Router | Renderer.Renderer | Scope.Scope
      >
    >()
    expect(Renderer.prerender(App, Router.props(AppRoute))).type.toBe<
      Effect.Effect<
        Renderer.Prerendered<AppRoute, Head.Head>,
        never,
        Router.Router
      >
    >()
    expect(TestHost.mount(App, Router.props(AppRoute))).type.toBe<
      Effect.Effect<
        TestHost.TestRoot<AppRoute, never, never, { readonly route: AppRoute }>,
        never,
        Router.Router | TestHost.TestHost | Scope.Scope
      >
    >()
  })

  it("plain props still infer and add nothing", () => {
    expect(Renderer.mount(App, { route: AppRoute.Home() }, null)).type.toBe<
      Effect.Effect<
        Renderer.Root<AppRoute, never, { readonly route: AppRoute }>,
        never,
        Renderer.Renderer | Scope.Scope
      >
    >()
    expect(TestHost.mount(App, { route: AppRoute.Home() })).type.toBe<
      Effect.Effect<
        TestHost.TestRoot<AppRoute, never, never, { readonly route: AppRoute }>,
        never,
        TestHost.TestHost | Scope.Scope
      >
    >()
  })

  it("rejects props, plain or as an Effect, of the wrong shape", () => {
    expect(TestHost.mount).type.not.toBeCallableWith(App, { route: "/" })
    expect(TestHost.mount).type.not.toBeCallableWith(
      App,
      Effect.succeed({ route: "/" })
    )
  })
})

describe("View elements", () => {
  it("refs are typed by the node they reach", () => {
    Component.define({
      name: "Refs",
      model: Schema.String,
      message: Msg,
      elements: Tiny
    }).make({
      init: () => "",
      update: ($) => $.model,
      view: (h) => {
        expect(h.field.ref(Field)).type.not.toRaiseError()
        expect(h.box.ref).type.not.toBeCallableWith(Field)
        return h.box()
      }
    })
  })

  it("onMount takes a mount whose body needs the element's node, and rejects one for another node", () => {
    const ForField = Mount.make("ForField", { args: {} }, (node: TinyField) => {
      expect(node).type.toBe<TinyField>()
      return Effect.succeed(Msg.Mounted())
    })
    const ForOther = Mount.make(
      "ForOther",
      { args: {} },
      (_node: { readonly other: true }) => Effect.succeed(Msg.Mounted())
    )
    // A body that doesn't annotate its node takes any.
    const ForAny = Mount.make("ForAny", { args: {} }, (node) => {
      expect(node).type.toBe<unknown>()
      return Effect.succeed(Msg.Mounted())
    })
    Component.define({
      name: "Mounts",
      model: Schema.String,
      message: Msg,
      elements: Tiny
    }).make({
      init: () => "",
      update: ($) => $.model,
      view: (h) => {
        expect(h.field.onMount).type.toBeCallableWith(ForAny())
        expect(h.field.onMount).type.not.toBeCallableWith(ForOther())
        return h.field.onMount(ForField())
      }
    })
  })

  it("handlers get the vocabulary's payload and return the component's messages", () => {
    Component.define({
      name: "Events",
      model: Schema.String,
      message: Msg,
      elements: Tiny
    }).make({
      init: () => "",
      update: ($) => $.model,
      view: (h) => {
        expect(h.field.on).type.toBeCallableWith(
          "input",
          ({ value }: { readonly value: string }) => Msg.Typed({ value })
        )
        expect(h.field.on).type.not.toBeCallableWith("click", Msg.Mounted())
        expect(h.field.on).type.not.toBeCallableWith("input", "not a message")
        return h.box()
      }
    })
  })

  it("h.el takes attributes first, with children as a terminal call or shorthand", () => {
    Component.define({
      name: "El",
      model: Schema.String,
      message: Msg
    }).make({
      init: () => "",
      update: ($) => $.model,
      view: (h) => {
        expect(h.el("x-foo")).type.toBe<
          View.ContainerBuilder<typeof Msg.Type>
        >()
        // The shorthand and `children` return the builder, so the chain goes on.
        expect(h.el("x-foo", "a")).type.toBe<
          View.ContainerBuilder<typeof Msg.Type>
        >()
        expect(h.el("x-foo").attr("a", "b").children("c").attr("d", "e")).type
          .toBe<
            View.ContainerBuilder<typeof Msg.Type>
          >()
        // The shorthand takes at least one child, so a spread of an array goes through children.
        const items: Array<string> = []
        expect(h.el).type.not.toBeCallableWith("x-foo", ...items)
        expect(h.el("x-foo").children).type.toBeCallableWith(...items)
        return h.el("x-foo")
      }
    })
  })

  it("a vocabulary's void element has no children", () => {
    Component.define({
      name: "Void",
      model: Schema.String,
      message: Msg,
      elements: Tiny
    }).make({
      init: () => "",
      update: ($) => $.model,
      view: (h) => {
        expect(h.field).type.not.toHaveProperty("children")
        expect(h.field.value("a")).type.not.toHaveProperty("children")
        expect(h.box.on("click", Msg.Mounted()).children).type.toBeCallableWith(
          h.field
        )
        return h.box(h.field)
      }
    })
  })

  it("refs are invariant in their node", () => {
    expect(Field.at("row-1")).type.toBe<Renderer.Ref<TinyField>>()
    expect<Renderer.Ref<unknown>>().type.not.toBeAssignableFrom(Field)
  })
})

describe("Root.setProps", () => {
  it("takes the root's Props and keeps Root<Model, Msg> assignable", () => {
    void ((el: Element) =>
      Effect.gen(function*() {
        const root = yield* Renderer.mount(Counter, { initial: 0 }, el)
        expect(root.setProps).type.toBeCallableWith({ initial: 1 })
        expect(root.setProps).type.not.toBeCallableWith({ initial: "x" })
        expect<
          Renderer.Root<{ readonly count: number }, typeof Counter.message.Type>
        >().type.toBeAssignableFrom(root)
      }))
  })
})

describe("Renderer.instanceAt", () => {
  it("takes a root with no messages and no props", () => {
    expect(Renderer.instanceAt).type.toBeCallableWith(
      {} as Renderer.Root<number, never>,
      null
    )
  })
})
