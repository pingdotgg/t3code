import { Native } from "@effect/ui-native"
import { Css, Image } from "@effect/ui-native/kit"
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { Locator, Play, Scene, TestHost } from "effect/ui/testing"
import * as UiSchema from "effect/ui/UiSchema"
import { registerAsset } from "react-native/asset-registry"

const logo = registerAsset({
  httpServerLocation: "/assets",
  width: 24,
  height: 16,
  scales: [1],
  hash: "logo",
  name: "logo",
  type: "png"
})

const Logo = Native.component({
  name: "Logo",
  model: Schema.Null,
  message: UiSchema.TaggedEnum({})
}).make({
  init: () => null,
  update: {},
  view: (h) => Image(h, { source: logo })
})

// Loads the barrels with React Native's own modules, unmocked.
describe("the kit in Node", () => {
  it.effect("processes colours and renders a registered image in a Scene", () =>
    Effect.gen(function*() {
      // iOS's processColor, as NativeVitest loads React Native's iOS files.
      assert.deepStrictEqual<unknown>(Css.color("red"), Option.some(0xffff0000))
      assert.deepStrictEqual<unknown>(Css.color("transparent"), Option.some(0))
      assert.deepStrictEqual(Css.color("oklch(0.6 0.1 250)"), Option.none())
      const scene = yield* Scene.make(Logo, {})
      assert.deepInclude(scene.get(Locator.tag("image")).props, {
        width: 24,
        height: 16
      })
    }))
})

const Saved = Native.component({
  name: "Saved",
  model: Schema.Null,
  message: UiSchema.TaggedEnum({})
}).make({
  init: () => null,
  update: {},
  view: (h) => h.view.prop("testID", "save-button").children(h.text.children("Saved 0"))
})

describe("Locator.testId", () => {
  it.effect("finds a view by its testID in a Scene and a Play", () =>
    Effect.gen(function*() {
      const scene = yield* Scene.make(Saved, {})
      assert.strictEqual(
        Locator.textOf(scene.get(Locator.testId("save-button"))),
        "Saved 0"
      )
      const play = yield* Play.make(Saved, {})
      yield* play.expect(Locator.testId("save-button")).toHaveText("Saved 0")
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer())))
})
