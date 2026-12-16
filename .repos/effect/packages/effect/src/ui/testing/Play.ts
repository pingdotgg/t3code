/**
 * Play tests mount a component on `TestHost` and drive it as a user does,
 * with the Scene's steps, while the runtime runs: children are real,
 * Commands and Subscriptions run against the Layers the test provides, and
 * the test resolves nothing by hand.
 *
 * **Details**
 *
 * A Play is any test where effects run and aren't resolved by the test,
 * one component included. Write one for how components work together: a
 * child's real view, a Command's real implementation, a Subscription on the
 * clock, the Router, a Layer. Its file is `X.play.test.ts`. One instance on
 * its own is a `Story` or a `Scene`, which fail closer to the cause.
 *
 * Every step is an Effect, one `yield*` per step. A step settles before it
 * acts, so it picks up a `TestClock.adjust`, a navigation or a
 * `TestHost.setOnline` the test made since the last one, and settles again
 * after, so the work it caused has run before the test moves on. `expect`
 * settles, then checks. A failed check is a defect, with the stack of the
 * step's call site. A crashed root, an unhandled child failure or query
 * problem fails the step with `settle`'s typed error. Take an expected one
 * with `TestHost.expectFailure` or `TestHost.expectProblem`.
 *
 * Of the Scene's acknowledgement rule only one part carries over: an
 * interaction no handler turned into a message must be followed by
 * `expectIgnored()`. Commands, events and sends need no acknowledgement,
 * since Layers and real components answered them.
 *
 * `TestHost` never runs a mount's body, so `mounted` sends what it would
 * have, to any mount in the tree, a child's included. A mount nothing
 * answers doesn't fail the test.
 *
 * **Example** (Saving through a real Command)
 *
 * ```ts import.meta.vitest
 * import { Command, Component, UiSchema } from "effect/ui"
 * import { Locator, Play, TestHost } from "effect/ui/testing"
 * import { Effect, Schema } from "effect"
 *
 * const Message = UiSchema.TaggedEnum({ ClickedSave: {}, CompletedSave: {} })
 *
 * class Save extends Command.Service<Save>()(
 *   "todos/Save",
 *   { args: {}, success: Message }
 * ) {
 *   static readonly layer = this.toLayer(() => Effect.succeed(Message.CompletedSave()))
 * }
 *
 * const Todo = Component.define({
 *   name: "Todo",
 *   model: Schema.Boolean,
 *   message: Message
 * }).make({
 *   init: () => false,
 *   update: ($, message) =>
 *     Message.match(message, {
 *       ClickedSave: () => $.run(Save.make({})),
 *       CompletedSave: () => true
 *     }),
 *   view: (h, saved) => h.el("button").on("click", Message.ClickedSave()).children(saved ? "saved" : "save")
 * }).pipe(Component.provide(Save.layer))
 *
 * Effect.gen(function*() {
 *   const play = yield* Play.make(Todo, {})
 *   yield* play.click("save")
 *   yield* play.expect(Locator.tag("button")).toHaveText("saved")
 * }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
 * ```
 *
 * @stability unstable
 * @since 4.2.0
 */
import type * as Effect from "../../Effect.ts"
import type * as Scope from "../../Scope.ts"
import type * as Component from "../Component.ts"
import * as internal from "../internal/play.ts"
import type * as Mount from "../Mount.ts"
import type * as View from "../View.ts"
import type * as Case from "./Case.ts"
import type * as Locator from "./Locator.ts"
import type * as Scene from "./Scene.ts"
import type * as TestHost from "./TestHost.ts"
import type * as TestQuery from "./TestQuery.ts"

/**
 * How a step fails: `TestHost.settle`'s errors, from the settle before or
 * after it.
 *
 * @stability unstable
 * @category errors
 * @since 4.2.0
 */
export type StepError =
  | TestHost.SettleError
  | TestHost.RootCrashed
  | TestHost.ChildFailed
  | TestQuery.ProblemsError

/**
 * The assertions `expect(locator)` offers: the Scene's, each an Effect that
 * settles, then checks the elements `locator` matches on the tree. A
 * failure lists the tree's elements.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type Expect = Scene.Expect<Effect.Effect<void, StepError>>

/**
 * A cursor over a tree mounted on `TestHost`.
 *
 * **Details**
 *
 * An interaction settles, sends its events to the live tree as the host
 * would, then settles again. It throws when its locator matches nothing or
 * several elements, or when nothing handles its event, and fails when the
 * interaction before it produced no message and nothing acknowledged that.
 *
 * `root` is the `TestRoot` under the cursor, for `model()`, `log()`,
 * `head()`, `emitted` and the rest. `TestHost.settle`, `setOnline` and
 * `expectProblem` work beside a Play, since it's the same host.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Play<Model, Msg, Events, Props = never> {
  readonly root: TestHost.TestRoot<Model, Msg, Events, Props>
  /**
   * Clicks the one element `target` matches: the innermost element with a
   * `click` handler, that element or an ancestor, gets it. A string means
   * `Locator.text(target)`. The payload is a mouse's primary button at the
   * origin with no modifier keys.
   */
  click(target: string | Locator.Locator): Effect.Effect<void, StepError>
  /**
   * Sends `event` with `payload`, `{}` by default, to the one element
   * `locator` matches: the innermost element with a handler for it, that
   * element or an ancestor, gets it.
   */
  fire(
    locator: Locator.Locator,
    event: string,
    payload?: unknown
  ): Effect.Effect<void, StepError>
  /**
   * Settles, sends `result` to the one live mount in the tree matching
   * `target`, as its body would, then settles again. The message goes to
   * the mount's own instance, and the log records it as in an app.
   *
   * **Details**
   *
   * A definition matches by name; an issued mount also matches the args. A
   * mount that ends with `Component.noop` takes no result. A mount ends
   * after one result, except one from `Mount.makeStream`, which takes one
   * per step. Throws when no mount matches, or several do, listing each with
   * its path and element.
   */
  mounted<D extends Scene.MountTarget>(
    target: D,
    ...result: Scene.MountedResult<D>
  ): Effect.Effect<void, StepError>
  /**
   * Like `mounted(target, ...result)`, restricted to mounts on the element selected
   * by `locator`. The locator must match exactly one element.
   */
  mounted<D extends Scene.MountTarget>(
    locator: Locator.Locator,
    target: D,
    ...result: Scene.MountedResult<D>
  ): Effect.Effect<void, StepError>
  /**
   * Asserts, once the tree has settled, that exactly one live mount is
   * `mount`: the same definition, with the args the view last rendered
   * equal to its args.
   */
  expectMount(mount: Mount.Any): Effect.Effect<void, StepError>
  /**
   * Like `expectMount(mount)`, restricted to mounts on the element selected
   * by `locator`. The locator must match exactly one element.
   */
  expectMount(
    locator: Locator.Locator,
    mount: Mount.Any
  ): Effect.Effect<void, StepError>
  /** Asserts on the elements `locator` matches, once the tree has settled. */
  expect(locator: Locator.Locator): Expect
  /**
   * Acknowledges that the last interaction produced no message. Fails when
   * it produced one, or when no interaction has run.
   */
  expectIgnored(): Effect.Effect<void>
}

/**
 * Mounts `component` on `TestHost` with `props`, settles, and returns a
 * cursor over it, for the life of the current Scope.
 *
 * **Details**
 *
 * `props` may be an Effect, such as `Router.props(AppRoute)` under
 * `Router.memory`, as with `TestHost.mount`. The Layers come from the
 * test's environment, `TestHost.layer()` included.
 *
 * When the scope closes with a success, the end check settles once more, so
 * a crash, an unhandled child failure or a query problem after the last step
 * still fails the test, and so does an ignored interaction nothing
 * acknowledged. Work still asleep on
 * the clock or waiting outside the app doesn't fail it: read
 * `play.root.pending()` to assert on that. When the scope closes with a
 * failure the end check doesn't run.
 *
 * **Gotchas**
 *
 * Provide `TestHost.layer()` beneath the app's Layers, or a step can settle
 * before their fibers have run: see `TestHost.layer`.
 *
 * @stability unstable
 * @category constructors
 * @since 4.2.0
 */
export const make = <
  Name extends string,
  Props,
  Model,
  Msg,
  Events,
  R,
  V extends View.Elements,
  RP = never
>(
  component: Component.Members<Name, Props, Model, Msg, Events, R, V, any>,
  props: Component.PropsInput<Props, never, RP>
): Effect.Effect<
  Play<Model, Msg, Events, Props>,
  StepError,
  R | RP | TestHost.TestHost | Scope.Scope
> =>
  internal.custom({
    module: "Play",
    caller: make,
    start: { component, props },
    steps: () => ({})
  }) as any

/**
 * Mounts a `Case` on `TestHost`, sends its messages, settles, and returns
 * a cursor over it, for the life of the current Scope.
 *
 * **Details**
 *
 * The root starts from the case's `model` when it has one, and the case's
 * `layer` is built in the current Scope and provided around the mount.
 * What the case still needs comes from the test's environment. Otherwise it
 * is `make`, end check included.
 *
 * @stability unstable
 * @category constructors
 * @since 4.2.0
 */
export const fromCase = <C extends Case.AnyComponent, R>(
  c: Case.Case<C, R>
): Effect.Effect<
  Play<Component.Model<C>, Component.Message<C>, Component.Events<C>>,
  StepError,
  R | TestHost.TestHost | Scope.Scope
> =>
  internal.custom({
    module: "Play",
    caller: fromCase,
    start: c,
    steps: () => ({})
  }) as any

/**
 * Checks matched elements and returns a failure reason or `undefined` on
 * success. `root` gives access to the whole tree.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type Matcher = (
  nodes: ReadonlyArray<Locator.Node>,
  root: Locator.Node
) => string | undefined

/**
 * What `Action.send` did: whether a handler produced a message, whether the
 * event's default was cancelled, and the element a `pointerdown` handler
 * captured the pointer on.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Sent {
  readonly handled: boolean
  readonly prevented: boolean
  readonly captured: TestHost.TestElement | undefined
}

/**
 * What a step's body uses to act on the tree. The step counts as reached
 * once a `send` finds a handler or `heard` is called, and as handled once
 * one of them produced a message.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Action {
  /**
   * The one element `locator` matches. Throws, naming the step, when it
   * matches none or several, or when the Play's `refuse` rejects it.
   */
  find(locator: Locator.Locator): TestHost.TestElement
  /**
   * Sends `event` with `payload` to the innermost element with a handler
   * for it: `node`, or an ancestor when the event bubbles. Returns
   * `undefined` when none has one.
   */
  send(
    node: TestHost.TestNode,
    event: string,
    payload: unknown
  ): Sent | undefined
  /** Counts a listener outside the tree, such as a global key listener, as having heard the step. */
  heard(handled: boolean): void
}

/**
 * Tree access, settling and assertion builders for custom host steps.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Driver {
  readonly root: TestHost.TestRoot<any, any, any, any>
  /** `TestHost.settle` on the Play's host. */
  readonly settle: Effect.Effect<void, StepError>
  /**
   * Creates an interaction that settles before and after `body`. `name`
   * must match the calling Play method so failures point to the test.
   * A bare `yield` in a generator body also settles, for example between
   * a press and release.
   *
   * **Details**
   *
   * Fails if no handler receives an event and `heard` is never called.
   * If the interaction produces no message, the test must acknowledge it
   * with `expectIgnored()` before the next interaction or scope closure.
   */
  step(
    name: string,
    body: (action: Action) => void | Iterable<void>
  ): Effect.Effect<void, StepError>
  /** `expect(locator)` with the Play's matchers and `matchers`, each made from a matcher's arguments. */
  expect<
    Matchers extends {
      readonly [name: string]: (...args: Array<any>) => Matcher
    }
  >(
    locator: Locator.Locator,
    matchers: Matchers
  ): Expect & Assertions<Matchers>
}

/**
 * The assertions `Driver.expect` makes from a host's matchers: one per
 * matcher, taking its arguments.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type Assertions<
  Matchers extends { readonly [name: string]: (...args: Array<any>) => Matcher }
> = {
  readonly [K in keyof Matchers]: (
    ...args: Parameters<Matchers[K]>
  ) => Effect.Effect<void, StepError>
}

/**
 * What {@link custom} mounts: a `Case`, or a component and its props, as
 * `make` takes them. A starting Model, messages or a layer come with a
 * `Case`.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export type Start =
  | Case.Case<Case.AnyComponent, any>
  | PlainStart<Case.AnyComponent, any>

/**
 * A component with props supplied directly or by an Effect that cannot fail.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface PlainStart<C extends Case.AnyComponent, RP = never> {
  readonly component: C
  readonly props: Component.PropsInput<Component.Props<C>, never, RP>
}

/**
 * The services mounting `S` needs: a `Case`'s, or the component's and
 * those of an Effect for its props.
 *
 * @stability unstable
 * @category utility types
 * @since 4.2.0
 */
export type StartRequirements<S> = S extends Case.Case<any, infer R> ? R
  : S extends { readonly component: infer C; readonly props: infer P } ?
      | Component.Requirements<C>
      | (P extends Effect.Effect<any, any, infer RP> ? RP : never)
  : never

type CheckStart<S> = S extends Case.Case<any, any> ? unknown
  : S extends { readonly component: infer C extends Case.AnyComponent } ? {
      readonly component: C
      readonly props: Component.PropsInput<Component.Props<C>, never, any>
      readonly model?: never
      readonly messages?: never
      readonly layer?: never
    }
  : never

/**
 * The options of {@link custom}.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface CustomOptions<
  Steps extends object,
  S extends Start = Start,
  RS = never
> {
  /** Names the steps in failures, as in `"HtmlPlay.click: ..."`. */
  readonly module: string
  /** The function the test called, such as the module's `make`. The end check's failure points at its caller. */
  readonly caller: Function
  /** What to mount: a `Case`, or a component and its props. */
  readonly start: S & CheckStart<S>
  /** Whether an ancestor gets `event` when the element has no handler. Every event bubbles by default. */
  readonly bubbles?: ((event: string) => boolean) | undefined
  /**
   * Returns a reason to reject an interaction, such as `"is inert"`, or
   * `undefined` to allow it. Applies to step lookups, including `mounted`
   * and `expectMount` when called with a locator.
   */
  readonly refuse?:
    | ((element: TestHost.TestElement, step: string) => string | undefined)
    | undefined
  /**
   * The host's steps, made once per run after the mount. One with the name
   * of a Play step replaces it. An Effect can read state the host provides
   * around the run, such as the event source it gave the mount.
   */
  readonly steps: (driver: Driver) => Steps | Effect.Effect<Steps, never, RS>
}

/**
 * Options for wrapping each execution of {@link custom}. The wrapper
 * replaces step requirements `RS` with its own requirements `RA`.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface AroundOptions<
  Steps extends object,
  S extends Start = Start,
  RS = never,
  RA = never
> extends CustomOptions<Steps, S, RS> {
  /**
   * Wraps each run, mount and steps, inside a `Case`'s layer: the host
   * reads that layer's services and provides what its mount and steps need.
   * It's called once per run.
   */
  readonly around: (
    run: Effect.Effect<
      Omit<Play<any, any, any, any>, keyof Steps> & Steps,
      StepError,
      RS
    >
  ) => Effect.Effect<
    Omit<Play<any, any, any, any>, keyof Steps> & Steps,
    StepError,
    RA
  >
}

/**
 * Returns an Effect that mounts `start` on `TestHost` and creates a Play
 * with custom host steps. Methods returned by `steps` replace any built-in
 * methods with the same name and should not rely on `this`.
 *
 * **Details**
 *
 * Build interactions with `driver.step` to settle between events, track
 * ignored interactions and report failures at the test's call site.
 * Call `custom` directly in the host module's constructor so the scope's
 * final ignored-interaction check also points to the test.
 *
 * Use `around` to allocate state and provide host services for each run.
 * It wraps mounting and step creation inside the `Case`'s layer, so both
 * see that layer's services. Have `steps` read state from those services
 * to keep repeated executions independent.
 *
 * @stability unstable
 * @category constructors
 * @since 4.2.0
 */
export const custom: {
  <Steps extends object, S extends Start, RS = never, RA = never>(
    options: AroundOptions<Steps, S, RS, RA>
  ): Effect.Effect<
    Omit<Play<any, any, any, any>, keyof Steps> & Steps,
    StepError,
    StartRequirements<S> | RA | TestHost.TestHost | Scope.Scope
  >
  <Steps extends object, S extends Start, RS = never>(
    options: CustomOptions<Steps, S, RS> & { readonly around?: never }
  ): Effect.Effect<
    Omit<Play<any, any, any, any>, keyof Steps> & Steps,
    StepError,
    StartRequirements<S> | RS | TestHost.TestHost | Scope.Scope
  >
} = internal.custom
