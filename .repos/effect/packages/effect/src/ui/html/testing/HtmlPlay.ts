/**
 * `Play` with the HTML vocabulary: steps that send what the browser host
 * sends for each user action, and assertions on fields.
 *
 * **Details**
 *
 * `HtmlPlay.HtmlPlay` extends `Play.Play`, so every Play step works here.
 * Each step is the `HtmlScene` step of the same name, sent to the tree on
 * `TestHost`. `click` sends `pointerdown`, `mousedown`, `pointerup`, `mouseup` and `click`,
 * then runs the browser's defaults as `HtmlScene.click` does: it throws on a
 * disabled control, a submit button submits its form with the fields read from
 * the tree, a checkbox or radio button fires `input` and `change`, a
 * `popovertarget` button toggles its popover, and a label clicks its control.
 *
 * Some things differ from a Scene, as they do in a browser. `type` and
 * `change` write the field's `value`, and a click on a checkbox or radio
 * button its `checked`, unchecking the rest of a radio group, before the
 * event, so an uncontrolled field keeps what the user entered. A controlled
 * field goes back to what the view set once the step settles, unless the
 * Model took the edit. A `popovertarget` click opens or closes the popover,
 * so the next click sees it. `click` settles between the press (`pointerdown`,
 * `mousedown`) and the release (`pointerup`, `mouseup`, `click`, defaults), while the
 * release events run with no render between them, so a submit reads the fields
 * as they were before the click's own message. And `focus`, `blur` and the
 * browser's other events that don't bubble go to the matched element only.
 *
 * **Example** (Signing in)
 *
 * ```ts import.meta.vitest
 * import { UiSchema } from "effect/ui"
 * import { Html } from "effect/ui/html"
 * import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing"
 * import { Locator, TestHost } from "effect/ui/testing"
 * import { Effect, Schema } from "effect"
 *
 * const Message = UiSchema.TaggedEnum({
 *   ChangedEmail: { value: Schema.String },
 *   SubmittedForm: {}
 * })
 *
 * const SignIn = Html.component({
 *   name: "SignIn",
 *   model: Schema.Struct({ email: Schema.String, signedIn: Schema.Boolean }),
 *   message: Message
 * }).make({
 *   init: () => ({ email: "", signedIn: false }),
 *   update: ($, message) =>
 *     Message.match(message, {
 *       ChangedEmail: ({ value }) => $.evolve({ email: value }),
 *       SubmittedForm: () => $.evolve({ signedIn: true })
 *     }),
 *   view: (h, model) =>
 *     model.signedIn
 *       ? h.p(`Welcome, ${model.email}`)
 *       : h.form.on("submit", Message.SubmittedForm()).children(
 *         h.label.attr("for", "email").children("Email"),
 *         h.input.attr("id", "email").value(model.email).on("input", ({ value }) => Message.ChangedEmail({ value })),
 *         h.button.children("Sign In")
 *       )
 * })
 *
 * Effect.gen(function*() {
 *   const play = yield* HtmlPlay.make(SignIn, {})
 *   yield* play.type(HtmlLocator.label("Email"), "alice@example.com")
 *   yield* play.click(HtmlLocator.role("button", { name: "Sign In" }))
 *   yield* play.expect(Locator.text("Welcome, alice@example.com")).toExist()
 * }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
 * ```
 *
 * @stability unstable
 * @since 4.2.0
 */
import * as Context from "../../../Context.ts"
import * as Effect from "../../../Effect.ts"
import * as Option from "../../../Option.ts"
import type * as Schema from "../../../Schema.ts"
import type * as Scope from "../../../Scope.ts"
import type * as Component from "../../Component.ts"
import * as controlled from "../../internal/controlled.ts"
import * as internal from "../../internal/play.ts"
import * as scene from "../../internal/scene.ts"
import * as Renderer from "../../Renderer.ts"
import type * as Case from "../../testing/Case.ts"
import * as Locator from "../../testing/Locator.ts"
import * as Play from "../../testing/Play.ts"
import * as TestHost from "../../testing/TestHost.ts"
import type * as View from "../../View.ts"
import * as Html from "../Html.ts"
import * as HtmlSubscription from "../HtmlSubscription.ts"
import * as defaults from "../internal/defaults.ts"
import { isCustomTag } from "../internal/elements.ts"
import * as fireGlobal from "../internal/fireGlobal.ts"
import * as globalEvents from "../internal/globalEvents.ts"
import { ownEvents } from "../internal/ownEvents.ts"
import { type Control, controls } from "../internal/testFocus.ts"
import * as HtmlLocator from "./HtmlLocator.ts"
import type * as HtmlScene from "./HtmlScene.ts"
import * as TestGlobalEvents from "./TestGlobalEvents.ts"
import * as TestHtmlHost from "./TestHtmlHost.ts"

/**
 * The assertions `expect(locator)` offers in an `HtmlPlay`: the Play's,
 * plus checks on fields. The checks on fields want exactly one match.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface Expect extends HtmlScene.Expect<Effect.Effect<void, Play.StepError>> {
  /** Asserts that the element has focus, or doesn't with `false`. */
  toBeFocused(focused?: boolean): Effect.Effect<void, Play.StepError>
}

type KeyDetails = Partial<Omit<Html.KeyPayload, "key">>

type PressDetails = Partial<
  Omit<
    HtmlSubscription.GlobalPayload<Html.KeyPayload>,
    "key" | "defaultPrevented"
  >
>

/**
 * A cursor over an HTML tree on `TestHost`: the Play's steps, plus a step
 * per user action the browser host turns into an event. Each one is an
 * interaction.
 *
 * **Details**
 *
 * Simulated user actions (`click`, `type`, `change`, `keydown`, `submit`,
 * `focus` and `drop`) throw on inert targets, regardless of how they were
 * found. Raw events (`fire`, `fireElement`) and `blur` still reach inert
 * targets.
 *
 * Focus is tracked by the `TestHtmlHost` provided, or one the Play makes
 * when no `Html.Host` is provided. With another `Html.Host`, `focus`, `blur`
 * and `toBeFocused` fail and `press` goes to the document.
 *
 * @stability unstable
 * @category models
 * @since 4.2.0
 */
export interface HtmlPlay<Model, Msg, Events, Props = never> extends Play.Play<Model, Msg, Events, Props> {
  /**
   * Clicks the one element `target` matches, as a browser does: `pointerdown`
   * and `mousedown` run, the tree settles, then `pointerup`, `mouseup`,
   * `click` and the defaults run unless the press removed the element,
   * disabled it or made it inert. A `pointerdown` handler set with
   * `capturePointer: true` that sends a message takes the release, the click
   * and the defaults. Cancelling
   * `pointerdown` skips `mousedown` and `mouseup` (not `pointerup` or `click`); cancelling
   * `mousedown` or `mouseup` skips nothing; only a cancelled `click` skips the
   * defaults. After `mousedown`, focus moves to the element or the nearest
   * ancestor that can take it, or away when there is none, unless
   * `pointerdown` or `mousedown` was cancelled. A label's click focuses its
   * control before clicking it. The step focuses a clicked button as Chromium
   * and Firefox do, though Safari on macOS doesn't. A string means `Locator.text(target)`.
   * Throws on a disabled control or an inert element, and when nothing
   * handles any event of the click.
   */
  click(target: string | Locator.Locator): Effect.Effect<void, Play.StepError>
  /**
   * Sets a field's value as typing does: writes `value` to the field, then
   * sends `input` with it. An `input` also sends its current `checked`.
   */
  type(
    locator: Locator.Locator,
    value: string
  ): Effect.Effect<void, Play.StepError>
  /**
   * Sends `change`, as a field does once its edit is committed. A string is
   * the new value; an object also sets `checked` on an `input`, and `files`
   * on a file input. `change(locator, { files })` chooses files in a file
   * input.
   */
  change(
    locator: Locator.Locator,
    value: string | Partial<Html.InputPayload>
  ): Effect.Effect<void, Play.StepError>
  /**
   * Sends `keydown` for `key` to the element `locator` matches only, with
   * `code`, the modifier keys, `composing`, `repeat` and selection given,
   * defaulting to `""`, `false` or `null`. `editable` defaults from the
   * matched element unless given. Use `press` to include document listeners.
   */
  keydown(
    locator: Locator.Locator,
    key: string,
    details?: KeyDetails
  ): Effect.Effect<void, Play.StepError>
  /**
   * Sends `keydown` to document capture listeners, the focused element,
   * then document bubble listeners. With nothing focused, only document
   * listeners receive it. Cancelling the element's event sets
   * `defaultPrevented` for subsequent document listeners.
   *
   * **Details**
   *
   * Details default as for `keydown`; `timeStamp` defaults to `0` and
   * `modal` defaults to whether a modal dialog is open in the tree.
   * Roots sharing `TestGlobalEvents` receive the document event.
   * Fails when no listener receives the key. Custom event sources cannot
   * report missing document listeners and dispatch after the element.
   */
  press(
    key: string,
    details?: PressDetails
  ): Effect.Effect<void, Play.StepError>
  /**
   * Submits the form `locator` matches, or the one the matched element is
   * in, as pressing Enter in it would: `submit` goes to the form with the
   * fields read from the tree. No button counts as the submitter.
   */
  submit(locator: Locator.Locator): Effect.Effect<void, Play.StepError>
  /**
   * Moves focus to the element `locator` matches, as `HtmlCommand.focus`
   * does, with `focusVisible` true. Throws when it can't take focus.
   */
  focus(locator: Locator.Locator): Effect.Effect<void, Play.StepError>
  /**
   * Takes focus away from the element `locator` matches, as
   * `HtmlCommand.blur` does. Throws when it doesn't have focus.
   */
  blur(locator: Locator.Locator): Effect.Effect<void, Play.StepError>
  /**
   * Drops `payload` on the element `locator` matches, as `HtmlScene.drop`
   * does: to the innermost element, the matched one or an ancestor, whose
   * `dropTarget` accepts one of the drag's types. Throws when none does.
   */
  drop(
    locator: Locator.Locator,
    payload?: Partial<Html.DropPayload>
  ): Effect.Effect<void, Play.StepError>
  /**
   * Sends an event `element` declares, from the element `locator` matches,
   * with `detail` as the element would send it, to the innermost element
   * with a handler for it, as `HtmlScene.fireElement` does. Throws when
   * nothing handles `event` there or above.
   */
  fireElement<
    E extends { readonly [event: string]: Schema.Decoder<unknown> },
    K extends keyof E & string
  >(
    element: Html.CustomElementBinding<any, any, E>,
    locator: Locator.Locator,
    event: K,
    detail: E[K]["Encoded"]
  ): Effect.Effect<void, Play.StepError>

  /** Asserts on the elements `locator` matches, once the tree has settled. */
  expect(locator: Locator.Locator): Expect
}

const htmlSteps = (
  driver: Play.Driver,
  { focus, keys }: Services
) => {
  const tracked = (step: string): Control => {
    if (focus === undefined) {
      throw new Error(
        `HtmlPlay.${step}: focus isn't tracked, as the Html.Host provided isn't a TestHtmlHost`
      )
    }
    return focus
  }
  const input = (pointer: boolean) => focus?.input(pointer)
  const focusFrom = (
    path: ReadonlyArray<TestHost.TestElement>
  ): boolean | undefined => {
    if (focus === undefined) return undefined
    input(true)
    const index = path.findIndex((_, i) => defaults.isFocusable(path.slice(i)))
    return focus.move(index === -1 ? undefined : path[index])
  }
  return {
    click(
      target: string | Locator.Locator
    ): Effect.Effect<void, Play.StepError> {
      const locator = typeof target === "string" ? Locator.text(target) : target
      return driver.step("click", function*(action) {
        let reached = false
        let handled = false
        let captured: TestHost.TestElement | undefined
        // Focus events can handle a click even without a click listener.
        const focused = (heard: boolean | undefined) => {
          if (heard === undefined) return
          reached = true
          handled ||= heard
          action.heard(heard)
        }
        const send = (
          node: TestHost.TestElement,
          event: string,
          payload: unknown = scene.pointer
        ): boolean => {
          const fired = action.send(node, event, payload)
          if (fired === undefined) return false
          reached = true
          handled ||= fired.handled
          captured ??= fired.captured
          return fired.prevented
        }
        const found = action.find(locator)
        if (defaults.isClickDisabled(internal.ancestors(found))) {
          throw new Error(`HtmlPlay.click: ${locator.description} is disabled`)
        }
        const skipMouse = send(found, "pointerdown")
        if (!skipMouse && !send(found, "mousedown", scene.mouse)) {
          focused(focusFrom(internal.ancestors(found)))
        }
        const node = captured ?? found
        if (handled) yield
        const container = driver.root.container
        const path = internal.ancestors(node)
        if (
          path.includes(container) && !defaults.isClickDisabled(path) &&
          !HtmlLocator.isInert(path)
        ) {
          const label = defaults.activatedLabel(container, path)
          const plan = label === undefined
            ? defaults.planClickDefaults(
              container,
              node,
              path,
              locator.description
            )
            : []
          send(node, "pointerup")
          if (!skipMouse) send(node, "mouseup", scene.mouse)
          const apply = (plan: ReadonlyArray<defaults.ClickEvent>) => {
            for (const { checks, event, node, payload } of plan) {
              const element = node as TestHost.TestElement
              if (checks !== undefined) {
                for (const [other, checked] of checks()) {
                  const control = other as TestHost.TestElement
                  control.props.checked = checked
                }
              }
              // After the checks, so a form's fields read the new state.
              const sent = payload(container, (node) => node)
              if (event === "toggle") {
                element.props.popoverOpen = (sent as Html.PopoverTogglePayload).open
              }
              send(element, event, sent)
            }
          }
          if (!send(node, "click")) {
            apply(plan)
            const forwarded = label !== undefined &&
                internal.ancestors(label as TestHost.TestElement).includes(
                  container
                )
              ? defaults.labelledClick(container, label, locator.description)
              : undefined
            if (forwarded !== undefined) {
              const control = forwarded.node as TestHost.TestElement
              focused(focus?.move(control))
              if (!send(control, "click")) apply(forwarded.plan)
            }
          }
        }
        if (!reached) {
          throw new Error(
            `HtmlPlay.click: nothing handles "click" at ${locator.description}`
          )
        }
      })
    },
    type(
      locator: Locator.Locator,
      value: string
    ): Effect.Effect<void, Play.StepError> {
      return driver.step("type", (action) => {
        const node = action.find(locator)
        input(false)
        const payload = defaults.inputPayload(node, value)
        node.props.value = value
        action.send(node, "input", payload)
      })
    },
    change(
      locator: Locator.Locator,
      value: string | Partial<Html.InputPayload>
    ): Effect.Effect<void, Play.StepError> {
      return driver.step("change", (action) => {
        const node = action.find(locator)
        const payload = defaults.changePayload(node, value)
        node.props.value = payload.value
        if ("checked" in payload) node.props.checked = payload.checked
        action.send(node, "change", payload)
      })
    },
    keydown(
      locator: Locator.Locator,
      key: string,
      details?: KeyDetails
    ): Effect.Effect<void, Play.StepError> {
      return driver.step("keydown", (action) => {
        const node = action.find(locator)
        input(false)
        action.send(
          node,
          "keydown",
          defaults.keyPayload(key, details, internal.ancestors(node))
        )
      })
    },
    press(
      key: string,
      details?: PressDetails
    ): Effect.Effect<void, Play.StepError> {
      return driver.step("press", (action) => {
        input(false)
        const node = focus?.active()
        const { modal, timeStamp, ...rest } = details ?? {}
        const payload = defaults.keyPayload(
          key,
          rest,
          node === undefined ? [] : internal.ancestors(node)
        )
        let sent: Play.Sent | undefined
        const handled = keys.down({
          ...payload,
          timeStamp: timeStamp ?? 0,
          modal: modal ??
            HtmlLocator.isInert([], driver.root.container)
        }, () => {
          if (node !== undefined) sent = action.send(node, "keydown", payload)
          return sent?.prevented === true
        })
        if (handled !== undefined) action.heard(handled)
        else if (sent === undefined) {
          throw new Error(`HtmlPlay.press: nothing listens for "keydown"`)
        }
      })
    },
    submit(locator: Locator.Locator): Effect.Effect<void, Play.StepError> {
      return driver.step("submit", (action) => {
        const node = action.find(locator)
        const container = driver.root.container
        const form = defaults.formOf(internal.ancestors(node), container) as
          | TestHost.TestElement
          | undefined
        if (form === undefined) {
          throw new Error(
            `HtmlPlay.submit: ${locator.description} isn't in a form`
          )
        }
        action.send(
          form,
          "submit",
          defaults.formFields(container, form, undefined)
        )
      })
    },
    focus(locator: Locator.Locator): Effect.Effect<void, Play.StepError> {
      return driver.step("focus", (action) => {
        const node = action.find(locator)
        const control = tracked("focus")
        if (!defaults.isFocusable(internal.ancestors(node))) {
          throw new Error(
            `HtmlPlay.focus: ${locator.description} can't take focus: it isn't focusable, or it is disabled or hidden`
          )
        }
        input(false)
        control.move(node)
        action.heard(true)
      })
    },
    blur(locator: Locator.Locator): Effect.Effect<void, Play.StepError> {
      return driver.step("blur", (action) => {
        const node = action.find(locator)
        const host = tracked("blur")
        if (host.active() !== node) {
          throw new Error(
            `HtmlPlay.blur: ${locator.description} doesn't have focus`
          )
        }
        host.move(undefined)
        action.heard(true)
      })
    },
    fireElement(
      _element: unknown,
      locator: Locator.Locator,
      event: string,
      detail: unknown
    ): Effect.Effect<void, Play.StepError> {
      return driver.step("fireElement", (action) => {
        action.send(action.find(locator), event, { detail })
      })
    },
    drop(
      locator: Locator.Locator,
      payload?: Partial<Html.DropPayload>
    ): Effect.Effect<void, Play.StepError> {
      const drop = defaults.drop(payload)
      return driver.step("drop", (action) => {
        const target = internal.ancestors(action.find(locator)).find((at) =>
          Object.hasOwn(at.handlers, "drop") &&
          drop.accepts(at.eventOptions.drop)
        )
        if (target === undefined) {
          throw drop.noTarget("HtmlPlay.drop", locator.description)
        }
        action.send(target, "drop", drop.payload)
      })
    },
    expect(locator: Locator.Locator): Expect {
      return driver.expect(locator, {
        ...defaults.matchers,
        toBeFocused: (expected = true) =>
          scene.single((node) => {
            const active = tracked("expect").active()
            if ((active === node) === expected) return undefined
            return active === undefined
              ? "nothing has focus"
              : active === node
              ? "it has focus"
              : `focus is on ${describe(active)}`
          })
      })
    }
  }
}

const describe = (node: TestHost.TestElement): string => {
  const path = internal.ancestors(node)
  const name = HtmlLocator.nameOf(path[path.length - 1]!, node)
  return `<${node.tag}>${name === "" ? "" : ` ${JSON.stringify(name)}`}`
}

interface Services {
  readonly keys: DocumentKeys
  readonly focus: Control | undefined
}

interface DocumentKeys {
  readonly source: HtmlSubscription.GlobalEvents
  /**
   * Fires `keydown` on the shared `TestGlobalEvents` document if there is
   * one, else at the listeners added through `source`, with `atTarget`
   * between the capture and bubble listeners. Returns whether a
   * listener produced a message, or `undefined` when the source reports that
   * none heard it. A custom source that doesn't report counts as heard.
   */
  readonly down: (
    payload: Partial<HtmlSubscription.GlobalPayload<Html.KeyPayload>>,
    atTarget: () => boolean
  ) => boolean | undefined
}

// A listener is added to `upstream` too, so the events a test fires there still arrive.
const documentKeys = (
  upstream: HtmlSubscription.GlobalEvents,
  shared: TestGlobalEvents.TestGlobalEvents | undefined
): DocumentKeys => {
  const own = TestGlobalEvents.make()
  const document = shared ?? own
  return {
    source: {
      listen: (target, event, options, listener) => {
        const offUpstream = upstream.listen(target, event, options, listener)
        const offOwn = own.listen(target, event, options, listener)
        return () => {
          offOwn()
          offUpstream()
        }
      }
    },
    down: (payload, atTarget) => {
      const phased = fireGlobal.documents.get(document)
      const result = globalEvents.observe(() => {
        if (phased !== undefined) phased("keydown", payload, atTarget)
        else {
          // Custom sources do not expose separate capture and bubble phases.
          const prevented = atTarget()
          document.fire("document", "keydown", {
            ...payload,
            defaultPrevented: prevented
          })
        }
      })
      return result.heard === false ? undefined : result.handled
    }
  }
}

const htmlHost = (
  base: Renderer.Host<TestHost.TestNode>
): Renderer.Host<TestHost.TestNode> => {
  const plain = new WeakMap<TestHost.TestElement, Map<string, unknown>>()
  return {
    ...base,
    setProp(node, name, value) {
      const element = node as TestHost.TestElement
      if (
        base.controlled.has(name) && name !== "popoverOpen" &&
        isCustomTag(element.tag)
      ) {
        let values = plain.get(element)
        if (values === undefined) plain.set(element, values = new Map())
        if (values.has(name) && values.get(name) === value) return
        values.set(name, value)
        base.setProp(node, name, value)
        controlled.want(element, name, undefined)
        return
      }
      base.setProp(node, name, value)
    }
  }
}

/**
 * Mounts `component` on `TestHost` with `props`, settles, and returns an
 * HTML cursor over it. It takes what `Play.make` takes, and runs the same
 * end check when the scope closes.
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
  HtmlPlay<Model, Msg, Events, Props>,
  Play.StepError,
  R | RP | TestHost.TestHost | Scope.Scope
> => start({ component, props }, make) as any

/**
 * Mounts a `Case` on `TestHost`, sends its messages, settles, and returns
 * an `HtmlPlay` cursor over it, as `Play.fromCase` does.
 *
 * @stability unstable
 * @category constructors
 * @since 4.2.0
 */
export const fromCase = <C extends Case.AnyComponent, R>(
  c: Case.Case<C, R>
): Effect.Effect<
  HtmlPlay<Component.Model<C>, Component.Message<C>, Component.Events<C>>,
  Play.StepError,
  R | TestHost.TestHost | Scope.Scope
> => start(c, fromCase) as any

const Services = Context.Service<Services>(
  "effect/ui/html/testing/HtmlPlay/Services"
)

const start = (start: Play.Start, caller: Function) =>
  Play.custom({
    module: "HtmlPlay",
    caller,
    start,
    bubbles: (event) => !ownEvents.has(event),
    refuse: (element, step) => defaults.refusal(step, internal.ancestors(element)),
    steps: (driver) =>
      Effect.map(
        Effect.service(Services),
        (services) => htmlSteps(driver, services)
      ),
    around: Effect.fnUntraced(function*<A, R>(
      run: Effect.Effect<A, Play.StepError, R>
    ) {
      const { host } = yield* TestHost.TestHost
      const keys = documentKeys(
        yield* HtmlSubscription.GlobalEvents,
        Option.getOrUndefined(
          yield* Effect.serviceOption(TestGlobalEvents.TestGlobalEvents)
        )
      )
      const html = Option.getOrElse(
        yield* Effect.serviceOption(Html.Host),
        () => TestHtmlHost.make()
      )
      const focus = controls.get(html)
      const provided = run.pipe(
        Effect.provideService(Services, { keys, focus }),
        Effect.provideService(Renderer.Renderer, { host: htmlHost(host) }),
        Effect.provideService(HtmlSubscription.GlobalEvents, keys.source),
        Effect.provideService(Html.Host, html)
      )
      return yield* focus === undefined ? provided : provided.pipe(
        Effect.provideService(
          TestHtmlHost.TestHtmlHost,
          html as typeof html & TestHtmlHost.TestHtmlHost
        )
      )
    })
  })
