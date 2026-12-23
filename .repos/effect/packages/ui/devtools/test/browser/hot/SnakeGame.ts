/**
 * A small snake for check-hot: a clock moves the head, a Command places the
 * apple at random, SPACE starts and pauses. The title edit and the mixed
 * import edit in check-hot rewrite this file and `main.ts`.
 */
import { Array, Duration, Effect, Random, Schema, Stream } from "effect"
import { Command, Head, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"

const SIZE = 10

export const SnakeGameModel = Schema.Struct({
  head: Schema.Number,
  apple: Schema.Number,
  state: Schema.Literals(["NotStarted", "Playing", "Paused"])
})

const Message = UiSchema.TaggedEnum({
  TickedClock: {},
  RequestedToggle: {},
  CompletedPlaceApple: { at: Schema.Number }
})

const PlaceApple = Command.make(
  "PlaceApple",
  {},
  () =>
    Random.nextIntBetween(0, SIZE * SIZE - 1).pipe(
      Effect.map((at) => Message.CompletedPlaceApple({ at }))
    )
)

const STATE_TEXT = {
  NotStarted: "Press SPACE to start",
  Playing: "Playing",
  Paused: "Paused"
} as const

export const SnakeGame = Html.component({
  name: "SnakeGame",
  model: SnakeGameModel,
  message: Message
}).make({
  init: ($) => $.set({ head: 0, apple: 0, state: "NotStarted" }).run(PlaceApple.make({})),
  update: {
    TickedClock: ($) =>
      $.model.state === "Playing" ? $.evolve({ head: (head) => (head + 1) % (SIZE * SIZE) }) : $.model,
    RequestedToggle: ($) => $.evolve({ state: (state) => state === "Playing" ? "Paused" : "Playing" }),
    CompletedPlaceApple: ($, { at }) => $.evolve({ apple: at })
  },
  subscriptions: ({ model }) => [
    HtmlSubscription.shortcuts([{ key: " ", message: Message.RequestedToggle() }]),
    model.state === "Playing" &&
    Subscription.make("clock", 0, () =>
      Stream.tick(Duration.millis(50)).pipe(
        Stream.drop(1),
        Stream.as(Message.TickedClock())
      ))
  ],
  head: () => [Head.title("Snake")],
  view: (h, model) =>
    h.div(
      h.h1("Snake Game"),
      h.p(STATE_TEXT[model.state]),
      Array.makeBy(SIZE, (y) =>
        h.div(
          Array.makeBy(SIZE, (x) => {
            const cell = y * SIZE + x
            return h.div.class(
              "w-6",
              cell === model.head ? "head" : cell === model.apple ? "apple" : "empty"
            )
          })
        ))
    )
})
