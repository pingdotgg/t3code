import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { UiSchema, View } from "effect/ui"
import { Html } from "effect/ui/html"
import { Input, type InputElement } from "effect/ui/kit"
import { Locator, Scene } from "effect/ui/testing"

const ProfileMessage = UiSchema.TaggedEnum({
  UpdatedName: { value: Schema.String }
})

// A consumer that keeps the value in its Model.
const Profile = Html.component({
  name: "Profile",
  props: Schema.Struct({ disabled: Schema.optional(Schema.Boolean) }),
  model: Schema.Struct({ name: Schema.String }),
  message: ProfileMessage
}).make({
  init: () => ({ name: "Ada" }),
  update: {
    UpdatedName: ($, { value }) => ({ ...$.model, name: value })
  },
  view: (h, model) =>
    Input(h, {
      props: { value: model.name, ...h.props },
      onUpdate: ({ value }) => ProfileMessage.UpdatedName({ value })
    })
})

const input = Locator.tag("input")
const h = View.makeHelper<never, {}, Html.Elements>({}, Html)

const build = (input: InputElement<never>) => View.build(input, [])

describe("Input", () => {
  it.effect("an edit reports the value the user left, and a disabled input reports nothing", () =>
    Effect.gen(function*() {
      const scene = yield* Scene.make(Profile, {})
      scene.fire(input, "input", { value: "Grace", checked: false })
      assert.strictEqual(scene.get(input).props?.value, "Grace")

      scene.props({ disabled: true })
      assert.throws(
        () => scene.fire(input, "input", { value: "Linus", checked: false }),
        /nothing handles/i
      )
    }))

  it("the caller's attributes stay, but the input's own win, present or absent, before the call or after it", () => {
    const element = h.input
      .attrs({
        type: "email",
        "aria-disabled": "true",
        "data-disabled": "x"
      })
      .value("caller")
    const enabled = build(
      Input(h, { props: { value: "Ada" }, element: element.disabled(true) })
    )
    assert.deepStrictEqual(enabled.attrs, { type: "email" })
    assert.strictEqual(enabled.props.value, "Ada")

    const disabled = build(
      Input(h, { props: { value: "Ada", disabled: true }, element })
        .attr("aria-label", "Name")
        .disabled(false)
        .attr("data-disabled", undefined)
        .value("after")
    )
    assert.deepStrictEqual(disabled.attrs, {
      "aria-label": "Name",
      type: "email",
      "data-disabled": "",
      disabled: ""
    })
    assert.strictEqual(disabled.props.value, "Ada")
  })

  it("the input keeps a caller's input handler without onUpdate, and refuses it with one in every state", () => {
    const handler = () => undefined
    const own = h.input.on("input", handler)
    const clash = /Input: the element already handles input/
    for (const disabled of [false, true]) {
      const props = { value: "", disabled }
      assert.strictEqual(
        build(Input(h, { props, element: own })).handlers.input,
        handler
      )
      assert.strictEqual(
        build(Input(h, { props }).on("input", handler)).handlers.input,
        handler
      )
      assert.throws(
        () => build(Input(h, { props, element: own, onUpdate: handler })),
        clash
      )
      assert.throws(
        () => build(Input(h, { props, onUpdate: handler }).on("input", handler)),
        clash
      )
    }
  })
})
