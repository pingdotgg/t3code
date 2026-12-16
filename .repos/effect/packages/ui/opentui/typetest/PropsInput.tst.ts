import { OpenTui, OpenTuiHost } from "@effect/ui-opentui"
import { OpenTuiPlay, OpenTuiTest } from "@effect/ui-opentui/testing"
import { Effect, Schema } from "effect"
import { describe, expect, it } from "tstyche"

const Empty = OpenTui.component({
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
  it("OpenTuiHost", () => {
    expect(OpenTuiHost.mountEffect).type.not.toBeCallableWith(Empty, failing)
    expect(OpenTuiHost.mount).type.not.toBeCallableWith(Empty, failing)
    expect(OpenTuiHost.run).type.not.toBeCallableWith(Empty, failing)
  })

  it("OpenTuiTest and OpenTuiPlay", () => {
    expect(OpenTuiTest.mount).type.not.toBeCallableWith(Empty, failing)
    expect(OpenTuiPlay.make).type.not.toBeCallableWith(Empty, failing)
  })
})
