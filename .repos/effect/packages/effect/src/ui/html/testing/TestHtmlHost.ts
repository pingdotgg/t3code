/**
 * A test `Html.Host` that tracks focus on `TestHost` and sends focus events.
 *
 * `HtmlCommand.focus` moves focus to an attached, focusable element. Its
 * target must support focus and be neither disabled, hidden nor inert. The
 * previous element receives `blur` and `focusout`; the new element receives
 * `focus` and `focusin`, with `BrowserHost` payloads. `HtmlCommand.blur`
 * clears focus only when its target has focus.
 *
 * Removing the focused element or making it unfocusable clears focus
 * without events on its tree's next commit. Restoring the element does
 * not restore focus. Other operations are no-ops: `measure` returns a
 * zero-sized box; `requestSubmit` and `showPicker` return `false`.
 *
 * `HtmlPlay` creates this host when no `Html.Host` is provided. Provide
 * `layer()` alongside `TestHost.layer()` to use it with `TestHost.mount`
 * or override operations such as `measure`.
 *
 * **Example** (Following a focus Command)
 *
 * ```ts import.meta.vitest
 * import { Component } from "effect/ui"
 * import { Html, HtmlCommand } from "effect/ui/html"
 * import { TestHtmlHost } from "effect/ui/html/testing"
 * import { TestHost } from "effect/ui/testing"
 * import { Effect, Layer, Schema } from "effect"
 *
 * const Field = Html.ref("Field", "input")
 *
 * const Search = Html.component({
 *   name: "Search",
 *   model: Schema.Null,
 *   message: Schema.Literal("open")
 * }).make({
 *   init: () => null,
 *   update: ($) => $.run(HtmlCommand.focus(Field, () => Component.noop)),
 *   view: (h) =>
 *     h.div(
 *       h.button.on("click", "open").children("Search"),
 *       h.input.ref(Field).attr("aria-label", "Query")
 *     )
 * })
 *
 * Effect.gen(function*() {
 *   const root = yield* TestHost.mount(Search, {})
 *   yield* TestHost.settle
 *   root.send("open")
 *   yield* TestHost.settle
 *   const host = yield* TestHtmlHost.TestHtmlHost
 *   host.activeElement()?.tag // => "input"
 * }).pipe(
 *   Effect.provide(Layer.merge(TestHost.layer(), TestHtmlHost.layer())),
 *   Effect.scoped,
 *   Effect.runPromise
 * )
 * ```
 *
 * @stability unstable
 * @since 4.2.0
 */
import * as Context from "../../../Context.ts"
import * as Effect from "../../../Effect.ts"
import * as Layer from "../../../Layer.ts"
import * as play from "../../internal/play.ts"
import { onCommit } from "../../internal/testCommits.ts"
import type * as TestHost from "../../testing/TestHost.ts"
import * as Html from "../Html.ts"
import * as defaults from "../internal/defaults.ts"
import { noopHost } from "../internal/noopHost.ts"
import { ownEvents } from "../internal/ownEvents.ts"
import { controls } from "../internal/testFocus.ts"

type Operations = Context.Service.Shape<typeof Html.Host>

/**
 * Provides read access to the test host's focused element.
 *
 * @stability unstable
 * @category services
 * @since 4.2.0
 */
export interface TestHtmlHost {
  /** The element with focus, or `undefined` when nothing has it. */
  readonly activeElement: () => TestHost.TestElement | undefined
}

/**
 * Accesses the focus state of the provided test host.
 *
 * @stability unstable
 * @category services
 * @since 4.2.0
 */
export const TestHtmlHost: Context.Service<TestHtmlHost, TestHtmlHost> = Context
  .Service<TestHtmlHost>("effect/ui/html/testing/TestHtmlHost")

/**
 * Host operations a test can override. Focus and blur remain tracked.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type Overrides = Partial<Omit<Operations, "focus" | "blur">>

const canFocus = (node: TestHost.TestElement): boolean => {
  const path = play.ancestors(node)
  return path[path.length - 1]?.tag === "#root" && defaults.isFocusable(path)
}

/**
 * Sends `event` to `node`, or for one that bubbles to the innermost element
 * with a handler. Returns whether the handler produced a message, or
 * `undefined` when there is none.
 */
const send = (
  node: TestHost.TestElement,
  event: string,
  payload: (at: TestHost.TestElement) => object
): boolean | undefined => {
  const target = (ownEvents.has(event) ? [node] : play.ancestors(node)).find((
    at
  ) => Object.hasOwn(at.handlers, event))
  return target === undefined ? undefined : target.dispatch?.(
    event,
    target.handlers[event]!,
    payload(target)
  ) === true
}

const contains = (
  at: TestHost.TestElement,
  node: TestHost.TestElement | undefined
): boolean => node !== undefined && play.ancestors(node).includes(at)

/**
 * Creates a test host with focus tracking and optional operation overrides.
 *
 * @stability unstable
 * @category constructors
 * @since 4.2.0
 */
export const make = (overrides?: Overrides): Operations & TestHtmlHost => {
  let active: TestHost.TestElement | undefined
  let offCommit: (() => void) | undefined
  let pointer = false
  const set = (to: TestHost.TestElement | undefined) => {
    offCommit?.()
    active = to
    // Clear stale focus on commit, even if no test reads it between renders.
    offCommit = to === undefined
      ? undefined
      : onCommit.get(play.ancestors(to).at(-1)!)?.(activeElement)
  }
  const activeElement = () => {
    if (active !== undefined && !canFocus(active)) set(undefined)
    return active
  }
  const move = (to: TestHost.TestElement | undefined): boolean | undefined => {
    const from = activeElement()
    if (from === to || (to !== undefined && !canFocus(to))) return undefined
    set(to)
    let handled: boolean | undefined
    const fire = (
      node: TestHost.TestElement,
      event: string,
      payload: (at: TestHost.TestElement) => object
    ) => {
      const sent = send(node, event, payload)
      if (sent !== undefined) handled = sent || handled === true
    }
    if (from !== undefined) {
      fire(from, "blur", () => ({ disabled: false }))
      fire(from, "focusout", (at) => ({
        within: contains(at, to),
        disabled: false
      }))
    }
    if (to !== undefined) {
      // Editable fields retain a focus ring after pointer input in Chromium.
      const focusVisible = !pointer || defaults.isEditable(play.ancestors(to))
      fire(to, "focus", () => ({ focusVisible }))
      fire(to, "focusin", (at) => ({ within: contains(at, from) }))
    }
    return handled
  }
  const host: Operations & TestHtmlHost = {
    ...noopHost,
    focus: (element) => {
      move(element as unknown as TestHost.TestElement)
    },
    blur: (element) => {
      if (activeElement() === (element as unknown)) move(undefined)
    },
    ...overrides,
    activeElement
  }
  controls.set(host, {
    active: activeElement,
    input: (next) => {
      pointer = next
    },
    move
  })
  return host
}

/**
 * Provides the same host as `Html.Host` and `TestHtmlHost`.
 *
 * @stability unstable
 * @category layers
 * @since 4.2.0
 */
export const layer = (
  overrides?: Overrides
): Layer.Layer<TestHtmlHost | Html.Host> =>
  Layer.effectContext(Effect.sync(() => {
    const host = make(overrides)
    return Context.make(TestHtmlHost, host).pipe(Context.add(Html.Host, host))
  }))
