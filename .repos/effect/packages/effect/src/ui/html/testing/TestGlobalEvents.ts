/**
 * A fake `HtmlSubscription.GlobalEvents` for whole-app tests, so a test fires
 * document and window events without a document, in Node too.
 *
 * Provide `layer` next to `TestHost.layer()`, and fire an event with
 * `fire`, or a custom one with `fireCustomEvent`. Every listener the mounted
 * components' `HtmlSubscription.onDocument`, `onCustomEvent` and `onWindow`
 * added runs, as the browser would run them. Both return whether one
 * cancelled the default. Run `TestHost.settle` after it to see the update.
 *
 * **Example** (Pressing Escape in a whole-app test)
 *
 * ```ts import.meta.vitest
 * import { UiSchema } from "effect/ui"
 * import { Html, HtmlSubscription } from "effect/ui/html"
 * import { TestGlobalEvents } from "effect/ui/html/testing"
 * import { TestHost } from "effect/ui/testing"
 * import { Effect, Layer, Schema } from "effect"
 *
 * const Message = UiSchema.TaggedEnum({ PressedEscape: {} })
 *
 * const Menu = Html.component({
 *   name: "Menu",
 *   model: Schema.Boolean,
 *   message: Message
 * }).make({
 *   init: () => true,
 *   update: { PressedEscape: () => false },
 *   view: (h, open) => h.p(open ? "open" : "closed"),
 *   subscriptions: ({ model: open }) => [
 *     open && HtmlSubscription.onDocument("keydown", ({ key }) =>
 *       key === "Escape" ? Message.PressedEscape() : undefined
 *     )
 *   ]
 * })
 *
 * Effect.gen(function*() {
 *   const root = yield* TestHost.mount(Menu, {})
 *   yield* TestHost.settle
 *   yield* TestGlobalEvents.fire("document", "keydown", { key: "Escape" })
 *   yield* TestHost.settle
 *   root.model() // => false
 * }).pipe(Effect.provide(Layer.merge(TestHost.layer(), TestGlobalEvents.layer)), Effect.scoped, Effect.runPromise)
 * ```
 *
 * @stability unstable
 * @since 4.2.0
 */
import * as Context from "../../../Context.ts"
import * as Effect from "../../../Effect.ts"
import * as Layer from "../../../Layer.ts"
import * as HtmlSubscription from "../HtmlSubscription.ts"
import * as fireGlobal from "../internal/fireGlobal.ts"
import * as globalEvents from "../internal/globalEvents.ts"

/**
 * The events `fire` takes for each target, with their payloads.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Targets {
  readonly document: HtmlSubscription.DocumentEvents
  readonly window: HtmlSubscription.WindowEvents
}

/**
 * The `TestGlobalEvents` service: the fake's control.
 *
 * @stability unstable
 * @category services
 * @since 4.2.0
 */
export interface TestGlobalEvents {
  /**
   * Fires `event` on `target`: the capture listeners, then the bubble
   * ones, each in the order it was added. A phase runs the listeners
   * listening as it starts, as in a browser, but for one an earlier
   * listener's message removed. Missing payload fields default as
   * `HtmlScene`'s `fireDocument` defaults them. Returns whether a
   * listener cancelled the default.
   */
  readonly fire: <T extends keyof Targets, K extends keyof Targets[T]>(
    target: T,
    event: K,
    payload?: Partial<HtmlSubscription.GlobalPayload<Targets[T][K]>>
  ) => boolean
  /**
   * Fires a custom `event` on the document, as `fire` does for built-in
   * document events. `detail` defaults to `null` and `defaultPrevented` to
   * `false`.
   */
  readonly fireCustomEvent: (
    event: string,
    payload?: Partial<
      HtmlSubscription.GlobalPayload<HtmlSubscription.CustomEventPayload>
    >
  ) => boolean
}

/**
 * The `TestGlobalEvents` service.
 *
 * @stability unstable
 * @category services
 * @since 4.2.0
 */
export const TestGlobalEvents: Context.Service<
  TestGlobalEvents,
  TestGlobalEvents
> = Context.Service<
  TestGlobalEvents
>("effect/ui/html/testing/TestGlobalEvents")

interface Entry {
  readonly target: string
  readonly event: string
  readonly capture: boolean
  readonly listener: fireGlobal.Listener
}

/**
 * Makes a fake source and its control. `layer` provides a new one per
 * build.
 *
 * @stability unstable
 * @category constructors
 * @since 4.2.0
 */
export const make = (): HtmlSubscription.GlobalEvents & TestGlobalEvents => {
  const entries = new Set<Entry>()
  const fire = (
    target: "document" | "window",
    event: string,
    payload: object | undefined,
    atTarget?: () => boolean
  ) =>
    globalEvents.dispatch((heard) =>
      fireGlobal.fire(target, event, payload, function*(capture) {
        if (!capture && atTarget !== undefined) {
          yield (_, preventDefault) => {
            if (atTarget()) preventDefault()
          }
        }
        // Copied as the phase starts. A listener an earlier one's message removed is skipped.
        for (const entry of Array.from(entries)) {
          if (
            entry.target === target && entry.event === event &&
            entry.capture === capture && entries.has(entry)
          ) {
            heard()
            yield entry.listener
          }
        }
      })
    )
  const events: HtmlSubscription.GlobalEvents & TestGlobalEvents = {
    listen: (target, event, { capture }, listener) => {
      const entry: Entry = { target, event, capture, listener }
      entries.add(entry)
      return () => {
        entries.delete(entry)
      }
    },
    fire: (target, event, payload) => fire(target, event as string, payload),
    fireCustomEvent: (event, payload) => fire("document", event, fireGlobal.custom(payload))
  }
  fireGlobal.documents.set(
    events,
    (event, payload, atTarget) => fire("document", event, payload, atTarget)
  )
  return events
}

/**
 * Provides a fake `HtmlSubscription.GlobalEvents` with its control,
 * `TestGlobalEvents`.
 *
 * @stability unstable
 * @category layers
 * @since 4.2.0
 */
export const layer: Layer.Layer<TestGlobalEvents> = Layer.effectContext(
  Effect.sync(() => {
    const events = make()
    return Context.make(TestGlobalEvents, events).pipe(
      Context.add(HtmlSubscription.GlobalEvents, events)
    )
  })
)

/**
 * Fires `event` on `target` through the fake, and returns whether a
 * listener cancelled the default.
 *
 * @stability unstable
 * @category testing
 * @since 4.2.0
 */
export const fire = <T extends keyof Targets, K extends keyof Targets[T]>(
  target: T,
  event: K,
  payload?: Partial<HtmlSubscription.GlobalPayload<Targets[T][K]>>
): Effect.Effect<boolean, never, TestGlobalEvents> =>
  TestGlobalEvents.useSync((events) => events.fire(target, event, payload))

/**
 * Fires a custom `event` on the document through the fake, and returns
 * whether a listener cancelled the default.
 *
 * @stability unstable
 * @category testing
 * @since 4.2.0
 */
export const fireCustomEvent = (
  event: string,
  payload?: Partial<
    HtmlSubscription.GlobalPayload<HtmlSubscription.CustomEventPayload>
  >
): Effect.Effect<boolean, never, TestGlobalEvents> =>
  TestGlobalEvents.useSync((events) => events.fireCustomEvent(event, payload))
