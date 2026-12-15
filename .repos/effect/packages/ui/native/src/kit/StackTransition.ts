/**
 * Transitions for moving screens on and off a `Stack`.
 *
 * **Example** (A NativeRouter stack that slides, with swipe-back on iOS)
 *
 * ```ts
 * import { Stack, StackSwipe, StackTransition } from "@effect/ui-native/kit"
 *
 * Stack(h, {
 *   entries: model.stack,
 *   screen: (s, { route }) => Page(s, { key: "page", props: { route } }),
 *   transition: StackTransition.slide({ swipeBack: StackSwipe.swipeBack() })
 * })
 * ```
 *
 * @stability experimental
 * @since 4.2.0
 */
import { pipe } from "effect/Function"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Mount from "effect/ui/Mount"
import type * as RouterStack from "effect/ui/RouterStack"
import * as UiSchema from "effect/ui/UiSchema"
import * as Native from "../Native.ts"
import * as Animation from "./Animation.ts"
import { DrawSchema, EntrySchema, fill, Screen } from "./internal/stack.ts"

/**
 * Controls how a stack draws and moves its screens. Create one with
 * `slide()`. `R` lists the required context services.
 *
 * @stability experimental
 * @category models
 * @since 4.2.0
 */
export interface StackTransition<R = never> {
  readonly draw: (
    h: Native.H<any>,
    entries: ReadonlyArray<RouterStack.Entry<unknown>>,
    screen: (s: Native.H<never>, entry: RouterStack.Entry<unknown>) => any
  ) => Native.ViewElement<any, any, Native.ViewEvents, "view">
  readonly "~requirements"?: ((_: never) => R) | undefined
}

/**
 * What a swipe-back is given to drag the top screen.
 *
 * **Details**
 *
 * - `width`: the stack's width.
 * - `ready`: no transition is running, so a swipe can start.
 * - `started`: the message that takes the touch.
 * - `move(x)`: shows the top screen `x` points to the right, and the one
 *   under it to match, without a render. With `settle`, they animate
 *   there with the stack's transition.
 * - `key`: unique to the top screen.
 *
 * @stability experimental
 * @category models
 * @since 4.2.0
 */
export interface Swipe {
  readonly width: number
  readonly ready: boolean
  readonly started: unknown
  readonly move: (x: number, settle?: boolean) => void
  readonly key: string
}

/**
 * A gesture that drags the top screen off a sliding stack. Make one with
 * `StackSwipe.swipeBack`. `R` is what it needs from the context.
 *
 * @stability experimental
 * @category models
 * @since 4.2.0
 */
export interface SwipeBack<R = never> {
  /** Makes the top screen's element take the swipe. */
  readonly attach: (
    h: Native.H<any>,
    element: Native.ViewElement<any, any, Native.ViewEvents, "view">,
    swipe: Swipe
  ) => Native.ViewElement<any, any, Native.ViewEvents, "view">
  readonly "~requirements"?: ((_: never) => R) | undefined
}

const Message = UiSchema.TaggedEnum({
  Measured: { width: Schema.Number },
  Drew: {},
  Ended: { id: Schema.Number },
  Started: {}
})

const Drawn = Mount.makeStream(
  "StackSlide",
  { args: { ids: Schema.String } },
  (_node, _args, changes) => Stream.map(changes, () => Message.Drew())
)

// Names a stack's screens apart from another mounted copy's, whose `h.id`s
// are the same.
let scopes = 0

// How far the screen under the top one sits to the left, by the width.
const under = -0.3

// The popped screens still shown: in `shown`, and not in `entries`.
const leavingOf = (
  entries: ReadonlyArray<RouterStack.Entry<unknown>>,
  shown: ReadonlyArray<RouterStack.Entry<unknown>>
): ReadonlyArray<RouterStack.Entry<unknown>> => shown.filter((e) => !entries.some((entry) => entry.id === e.id))

const Slide = Native.component({
  name: "StackSlide",
  props: Schema.Struct({
    entries: Schema.Array(EntrySchema),
    draw: DrawSchema,
    transition: Schema.Any,
    swipe: Schema.Any
  }),
  model: Schema.Struct({
    width: Schema.Number,
    // The entries drawn at the last render, popped ones included.
    shown: Schema.Array(EntrySchema),
    // The top screen has arrived.
    settled: Schema.Boolean,
    // Unique to this mounted stack.
    scope: Schema.Number
  }),
  message: Message,
  restore: false
}).make({
  init: ($) => ({
    width: 0,
    shown: $.props.entries,
    settled: true,
    scope: scopes += 1
  }),
  update: {
    Measured: ($, { width }) => $.evolve({ width: () => width }),
    Drew: ($) => {
      const { entries } = $.props
      const top = entries[entries.length - 1]
      const fresh = !$.model.shown.some((e) => e.id === top?.id)
      // With no width, a popped screen isn't drawn, so it has no slide to end.
      return $.evolve({
        shown: () =>
          $.model.width === 0
            ? entries
            : [...entries, ...leavingOf(entries, $.model.shown)],
        settled: (settled) => $.model.width === 0 || (settled && !fresh)
      })
    },
    Ended: ($, { id }) => {
      const { entries } = $.props
      if (leavingOf(entries, $.model.shown).some((e) => e.id === id)) {
        return $.evolve({ shown: (shown) => shown.filter((e) => e.id !== id) })
      }
      return id === entries[entries.length - 1]?.id
        ? $.evolve({ settled: () => true })
        : $.model
    },
    Started: ($) => $.evolve({ settled: () => false })
  },
  view: (h, model) => {
    const { draw, entries } = h.props
    const transition = h.props.transition as Animation.Transition
    const swipe = h.props.swipe as SwipeBack | undefined
    const width = model.width
    const top = entries.length - 1
    const leaving = width === 0 ? [] : leavingOf(entries, model.shown)
    const fresh = !model.shown.some((e) => e.id === entries[top]?.id)
    const moving = !model.settled || fresh || leaving.length > 0
    const name = (entry: RouterStack.Entry<unknown> | undefined) => h.id(String(model.scope), entry?.id ?? "none")
    const screen = (
      entry: RouterStack.Entry<unknown>,
      index: number,
      gone: boolean
    ) => {
      const x = gone ? width : index === top ? 0 : under * width
      const shown = gone || index === top || (index === top - 1 && moving)
      const element = pipe(
        h.view.key(String(entry.id)).style(fill),
        Animation.named(name(entry)),
        // A top screen that mounts after the stack is measured was pushed.
        Animation.style({ transform: [{ translateX: x }] }, transition, {
          transform: [{ translateX: width }]
        }),
        Animation.style({ opacity: shown ? 1 : 0 }, Animation.immediate)
      )
        .on("animationEnd", Message.Ended({ id: entry.id }))
        .children(
          Screen(h, {
            key: String(entry.id),
            props: {
              entry,
              index,
              covered: gone || index !== top,
              fade: false,
              depth: 2,
              draw
            }
          })
        )
      if (swipe === undefined || gone || index !== top || top === 0) {
        return element
      }
      const below = name(entries[top - 1])
      const self = name(entry)
      return swipe.attach(h, element, {
        width,
        ready: !moving,
        started: Message.Started(),
        key: self,
        move: (x, settle) => {
          const then = settle ? transition : undefined
          Animation.set(self, { transform: [{ translateX: x }] }, then)
          Animation.set(
            below,
            { transform: [{ translateX: under * (width - x) }] },
            then
          )
        }
      })
    }
    const drawn = [
      ...entries.map((entry, index) => screen(entry, index, false)),
      ...leaving.map((entry) => screen(entry, top + 1, true))
    ]
    return h.view
      .style({ flex: 1, overflow: "hidden" })
      .on("layout", ({ layout }) => Message.Measured({ width: layout.width }))
      .onMount(
        Drawn({ ids: [...entries, ...leaving].map((e) => e.id).join() })
      )
      .children(drawn)
  }
})

/**
 * Creates a transition that slides pushed screens in from the right and
 * popped screens out to the right, using the native animation driver.
 *
 * **Details**
 *
 * The default animation is a spring; set `transition` to override it.
 * The screen below moves 30% as far as the top screen. Covered screens
 * become transparent when the transition ends. Popped screens stay
 * mounted, with input disabled, until their exit animation ends.
 *
 * Pass `StackSwipe.swipeBack()` as `swipeBack` to enable iOS swipe-back.
 * Without it, the slide transition bundles `Animation` but not `Pan`.
 *
 * @stability experimental
 * @category transitions
 * @since 4.2.0
 */
export const slide = <R = never>(options?: {
  readonly transition?: Animation.Transition | undefined
  readonly swipeBack?: SwipeBack<R> | undefined
}): StackTransition<R> => {
  const transition = options?.transition ?? Animation.spring({
    stiffness: 1000,
    damping: 500,
    mass: 3,
    overshootClamping: true
  })
  const swipe = options?.swipeBack
  return {
    draw: (h, entries, draw) =>
      h.view.style({ flex: 1 }).children(
        Slide(h, {
          key: "stack",
          props: { entries, draw, transition, swipe }
        })
      )
  }
}
