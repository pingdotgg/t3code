import { Native } from "@effect/ui-native"
import { VirtualList } from "@effect/ui-native/kit"
import { Context, Effect, Schema } from "effect"
import { Component, Mount } from "effect/ui"
import { describe, expect, it } from "tstyche"

class Clock extends Context.Service<Clock, {}>()("Clock") {}

const NeedsClock = Mount.make(
  "NeedsClock",
  { args: {} },
  () => Clock.use(() => Effect.succeed(Component.noop))
)

describe("VirtualList", () => {
  it("needs nothing provided, and a parent keeps its own requirements", () => {
    expect<Component.Headless.Requirements<typeof VirtualList>>().type.toBe<
      never
    >()
    const Rows = Native.component({
      name: "Rows",
      model: Schema.Null,
      message: Schema.Never
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) =>
        VirtualList(h, {
          props: { count: 1, itemSize: 48 },
          view: (list) =>
            list.list(h.scroll).children(
              list.item({ element: h.view.onMount(NeedsClock()), index: 0 })
            )
        })
    })
    expect<Component.Requirements<typeof Rows>>().type.toBe<Clock>()
  })
})
