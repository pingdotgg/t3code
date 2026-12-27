import { Effect, Schema, type Scope } from "effect"
import { Renderer } from "effect/ui"
import { BrowserHost, Html, HtmlServer } from "effect/ui/html"
import { HtmlPlay, Ssr } from "effect/ui/html/testing"
import { Play, TestHost } from "effect/ui/testing"
import { describe, expect, it } from "tstyche"

const withProps = <P>(props: Schema.Codec<P, any>) =>
  Html.component({
    name: "WithProps",
    props,
    model: Schema.String,
    message: Schema.Never
  }).make({
    init: () => "",
    update: ($) => $.model,
    view: (h) => h.p("props")
  })

const Empty = Html.component({
  name: "Empty",
  model: Schema.String,
  message: Schema.Never
}).make({
  init: () => "",
  update: ($) => $.model,
  view: (h) => h.p("empty")
})
const failing = Effect.fail("bad")
declare const container: globalThis.Element

describe("props", () => {
  it("every mount rejects a failing Effect as a no-props component's props", () => {
    expect(Renderer.mount).type.not.toBeCallableWith(Empty, failing, null)
    expect(Renderer.prerender).type.not.toBeCallableWith(Empty, failing)
    expect(TestHost.mount).type.not.toBeCallableWith(Empty, failing)
    expect(Play.make).type.not.toBeCallableWith(Empty, failing)
    expect(BrowserHost.mount).type.not.toBeCallableWith(
      Empty,
      failing,
      container
    )
    expect(BrowserHost.mountEffect).type.not.toBeCallableWith(
      Empty,
      failing,
      container
    )
    expect(HtmlServer.renderToHtml).type.not.toBeCallableWith(Empty, failing)
    expect(HtmlPlay.make).type.not.toBeCallableWith(Empty, failing)
    expect(Ssr.ssr).type.not.toBeCallableWith(Empty, failing)
  })

  it("an infallible Effect adds its requirements", () => {
    interface Config {
      readonly _: unique symbol
    }
    const config = Effect.succeed({}) as Effect.Effect<{}, never, Config>
    expect(TestHost.mount(Empty, config)).type.toBe<
      Effect.Effect<
        TestHost.TestRoot<string, never, never, {}>,
        never,
        Config | TestHost.TestHost | Scope.Scope
      >
    >()
  })

  it("plain props keep every value their type allows", () => {
    const Nullish = withProps(Schema.NullishOr(Schema.String))
    expect(Play.make(Nullish, null)).type.not.toRaiseError()
    expect(Play.make(Nullish, undefined)).type.not.toRaiseError()
    const NonNullish = withProps(
      Schema.declare<{}>((value): value is {} => value != null)
    )
    expect(Play.make(NonNullish, "text")).type.not.toRaiseError()
    const ObjectProps = withProps(Schema.ObjectKeyword)
    expect(Play.make(ObjectProps, { a: 1 })).type.not.toRaiseError()
    expect(Play.make(ObjectProps, [1])).type.not.toRaiseError()
    expect(Play.make).type.not.toBeCallableWith(ObjectProps, 1)
    const NullableStruct = withProps(
      Schema.NullOr(Schema.Struct({ a: Schema.Number }))
    )
    expect(Play.make).type.not.toBeCallableWith(NullableStruct, { a: 1, b: 2 })
  })

  it("any props take any value but a failing Effect", () => {
    const AnyProps = withProps(Schema.Any)
    expect(Play.make(AnyProps, { a: 1 })).type.not.toRaiseError()
    expect(Play.make(AnyProps, 1)).type.not.toRaiseError()
    const pad = { module: "Pad", caller: Play.custom, steps: () => ({}) }
    expect(Play.custom).type.not.toBeCallableWith({
      ...pad,
      start: { component: AnyProps, props: failing }
    })
  })
})
