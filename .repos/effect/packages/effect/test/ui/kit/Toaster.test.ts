import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { Html } from "effect/ui/html"
import { Toaster, ToasterRelay, ToastProvider } from "effect/ui/kit"
import { Locator, TestHost } from "effect/ui/testing"

const App = Html.component({
  name: "App",
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    ToastProvider(h, {
      view: (toastProvider) =>
        h.div(
          ToasterRelay(h, {}),
          toastProvider.viewport(h.div).children(
            ...toastProvider.toasts.map((toast) =>
              toastProvider.root({ element: h.div, toast }).children(
                toast.title
              )
            )
          )
        )
    })
})

describe("Toaster", () => {
  it.effect("a service's toasts show, including one posted before the app mounts", () =>
    Effect.gen(function*() {
      const toaster = yield* Toaster
      yield* toaster.add({ id: "offline", title: "Working offline" })
      const root = yield* TestHost.mount(App, {})
      yield* TestHost.settle
      yield* toaster.update({ id: "offline", title: "Back online" })
      yield* toaster.add({ id: "synced", title: "Synced" })
      yield* TestHost.settle
      assert.strictEqual(
        Locator.textOf(root.get(Locator.attr("role", "region"))),
        "SyncedBack online"
      )
    }).pipe(Effect.provide([TestHost.layer(), Toaster.layer])))
})
