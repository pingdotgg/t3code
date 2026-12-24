import { assert, describe, it } from "@effect/vitest"
import { Context, Effect, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Story } from "effect/ui/testing"

const Action = Schema.Union([
  Schema.TaggedStruct("Charge", {}),
  Schema.TaggedStruct("Notify", {})
])

class Actions extends Command.Service<Actions>()("~machine/checkout/actions", {
  args: { action: Action },
  mode: "queue"
}) {}

class Invoke extends Context.Service<Invoke, (key: string) => Effect.Effect<string>>()("test/Invoke") {}

const Message = UiSchema.TaggedEnum({
  Paid: {},
  Invoked: { result: Schema.String }
})

const Checkout = Component.define({
  name: "Checkout",
  model: Schema.Struct({ key: Schema.String, result: Schema.NullOr(Schema.String) }),
  message: Message
}).make({
  init: ($) => $.set({ key: "k1", result: null }).run(Actions.make({ action: { _tag: "Notify" } })),
  update: ($, message) =>
    Message.match(message, {
      Paid: () => $.run(Actions.make({ action: { _tag: "Charge" } })),
      Invoked: ({ result }) => $.evolve({ result })
    }),
  subscriptions: ({ model }) => [
    model.result === null &&
    Subscription.make(
      "~machine/checkout",
      model.key,
      (key) =>
        Stream.fromEffect(Effect.gen(function*() {
          const invoke = yield* Invoke
          return Message.Invoked({ result: yield* invoke(key) })
        }))
    )
  ],
  view: (h, model) => h.text(model.result ?? "")
})

describe("machine host", () => {
  it.effect("runs a silent queued Service lane and a keyed invocation built from public exports", () =>
    Effect.gen(function*() {
      const story = yield* Story.make(Checkout, {})
      story.send(Message.Paid())
      assert.deepStrictEqual(story.pending.map((pending) => pending.status), ["running", "queued"])
      story.resolve(Actions, Component.noop).resolve(Actions, Component.noop)
        .subscription(Subscription.keyOf("~machine/checkout", "k1"), Message.Invoked({ result: "ok" }))
      assert.strictEqual(story.model.result, "ok")
    }))
})
