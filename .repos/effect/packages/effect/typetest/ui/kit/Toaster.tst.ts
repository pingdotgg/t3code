import type { Component } from "effect/ui"
import type { Toaster, ToasterRelay } from "effect/ui/kit"
import { expect, it } from "tstyche"

it("the relay needs a Toaster and a ToastProvider above it", () => {
  expect<Component.Requirements<typeof ToasterRelay>>().type.toBe<
    Toaster | Component.Shared<"ToastProvider">
  >()
})
