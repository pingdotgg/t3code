import { Native, NativeApp } from "@effect/ui-native"
import { Effect, Schema } from "effect"
import { describe, expect, it } from "tstyche"

const Empty = Native.component({
  name: "Empty",
  model: Schema.String,
  message: Schema.Never
}).make({
  init: () => "",
  update: ($) => $.model,
  view: (h) => h.text("empty")
})

const failing = Effect.fail("bad")

describe("every mount rejects a failing Effect as a no-props component's props", () => {
  it("NativeApp", () => {
    expect(NativeApp.mountEffect).type.not.toBeCallableWith(Empty, failing)
    expect(NativeApp.mount).type.not.toBeCallableWith(Empty, failing)
  })
})
