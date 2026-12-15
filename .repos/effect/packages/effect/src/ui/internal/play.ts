/** @internal */
import * as Effect from "../../Effect.ts"
import * as Exit from "../../Exit.ts"
import * as Layer from "../../Layer.ts"
import type * as Mount from "../Mount.ts"
import * as Locator from "../testing/Locator.ts"
import type * as Play from "../testing/Play.ts"
import * as TestHost from "../testing/TestHost.ts"
import * as caseRun from "./caseRun.ts"
import * as scene from "./scene.ts"
import { atSite, callSite } from "./steps.ts"
import * as engine from "./story.ts"

/** @internal */
export const ancestors = (
  node: TestHost.TestNode
): ReadonlyArray<TestHost.TestElement> => {
  const out: Array<TestHost.TestElement> = []
  for (
    let at = node._tag === "Element" ? node : node.parent;
    at !== undefined;
    at = at.parent
  ) out.push(at)
  return out
}

type Options = Pick<
  Play.CustomOptions<object>,
  "module" | "bubbles" | "refuse"
>

/** @internal */
export class PlayCursor {
  interaction: "handled" | "ignored" | undefined
  ignored: string | undefined
  readonly root: TestHost.TestRoot<any, any, any, any>
  readonly settle: Effect.Effect<void, Play.StepError>

  /** The public Play. A failure points at the caller of its method. */
  play!: PlaySteps
  private readonly options: Options
  private readonly mounts: () => ReadonlyArray<TestHost.TestMount>

  constructor(
    options: Options,
    root: TestHost.TestRoot<any, any, any, any>,
    testHost: TestHost.TestHost
  ) {
    this.options = options
    this.root = root
    this.mounts = testHost.host.mounts
    this.settle = Effect.provideService(
      TestHost.settle,
      TestHost.TestHost,
      testHost
    )
  }

  name(step: string): string {
    return `${this.options.module}.${step}`
  }

  private listed(): Locator.Node {
    return { children: this.root.container.children }
  }

  findOne(
    locator: Locator.Locator,
    step: string
  ): TestHost.TestElement {
    const node = engine.findOne(
      { all: this.root.all, root: this.listed() },
      locator,
      this.name(step)
    ) as TestHost.TestElement
    const reason = this.options.refuse?.(node, step)
    if (reason !== undefined) {
      throw new Error(`${this.name(step)}: ${locator.description} ${reason}`)
    }
    return node
  }

  private send(
    node: TestHost.TestNode,
    event: string,
    payload: unknown
  ): Play.Sent | undefined {
    const path = ancestors(node)
    const target = (this.options.bubbles?.(event) === false
      ? path.slice(0, 1)
      : path).find((at) => Object.hasOwn(at.handlers, event))
    if (target === undefined) return undefined
    let prevented = event === "submit" ||
      target.eventOptions[event]?.preventDefault === "always"
    let captured: TestHost.TestElement | undefined
    const handled = target.dispatch!(
      event,
      target.handlers[event]!,
      payload,
      (
        options: {
          readonly preventDefault?: unknown
          readonly capturePointer?: unknown
        }
      ) => {
        if (options.preventDefault === true) prevented = true
        if (options.capturePointer === true && event === "pointerdown") {
          captured = target
        }
      }
    )
    return { handled, prevented, captured }
  }

  checkReady(name: string): void {
    if (this.ignored !== undefined) {
      throw new Error(
        `${name}: the ${this.ignored} before it produced no message: acknowledge it with expectIgnored()`
      )
    }
  }

  step(
    step: string,
    body: (action: Play.Action) => void | Iterable<void>
  ): Effect.Effect<void, Play.StepError> {
    const site = callSite((this.play as any)[step])
    const name = this.name(step)
    const run = <A>(f: () => A) => Effect.sync(() => atSite(site, f))
    return Effect.gen({ self: this }, function*() {
      let reached = false
      let handled = false
      let event: string | undefined
      let description: string | undefined
      const action: Play.Action = {
        find: (locator) => {
          description ??= locator.description
          return this.findOne(locator, step)
        },
        send: (node, sent, payload) => {
          event ??= sent
          const out = this.send(node, sent, payload)
          if (out !== undefined) {
            reached = true
            handled ||= out.handled
          }
          return out
        },
        heard: (produced) => {
          reached = true
          handled ||= produced
        }
      }
      yield* this.settle
      const parts = yield* run(() => {
        this.checkReady(name)
        return body(action)?.[Symbol.iterator]()
      })
      if (parts !== undefined) {
        while (!(yield* run(() => parts.next().done))) yield* this.settle
      }
      yield* run(() => {
        if (!reached) {
          throw new Error(
            `${name}: nothing handles "${event}" at ${description}`
          )
        }
        this.interaction = handled ? "handled" : "ignored"
        this.ignored = handled ? undefined : step
      })
      yield* this.settle
    })
  }

  findMount(
    target: Mount.Definition.Any | Mount.Any,
    locator: Locator.Locator | undefined,
    step: string
  ): TestHost.TestMount {
    const element = locator && this.findOne(locator, step)
    const live = this.mounts().filter((mount) => ancestors(mount.node).includes(this.root.container))
    return scene.pickMount(
      this.name(step),
      "live",
      target,
      live,
      locator && { where: locator.description, has: (mount) => mount.node === element },
      (mount) =>
        `${engine.describeMount(mount.mount as never)} at ${mount.path} on <${
          (mount.node as TestHost.TestElement).tag
        }>`
    )
  }

  expectation(
    locator: Locator.Locator,
    matchers: {
      readonly [name: string]: (...args: Array<any>) => Play.Matcher
    }
  ): object {
    return scene.makeExpectation(
      this.name("expect"),
      locator,
      matchers,
      (check, method) => {
        const site = callSite(method)
        return Effect.andThen(
          this.settle,
          Effect.sync(() =>
            atSite(
              site,
              () =>
                check(
                  this.root.all(locator),
                  this.root.container,
                  this.listed()
                )
            )
          )
        )
      }
    )
  }

  finish(site: Error): Effect.Effect<void> {
    return Effect.andThen(
      Effect.orDie(this.settle),
      Effect.sync(() =>
        atSite(site, () => {
          if (this.ignored !== undefined) {
            throw new Error(
              `${this.name("make")}: the last ${this.ignored} produced no message: acknowledge it with expectIgnored()`
            )
          }
        })
      )
    )
  }
}

/** The Play's own steps. The host's are set on top, never on the cursor. */
class PlaySteps {
  readonly #cursor: PlayCursor
  readonly root: TestHost.TestRoot<any, any, any, any>
  constructor(cursor: PlayCursor) {
    this.#cursor = cursor
    this.root = cursor.root
    cursor.play = this
  }

  click(target: string | Locator.Locator): Effect.Effect<void, Play.StepError> {
    const locator = typeof target === "string" ? Locator.text(target) : target
    return this.#cursor.step("click", (action) => {
      action.send(action.find(locator), "click", scene.pointer)
    })
  }
  fire(
    locator: Locator.Locator,
    event: string,
    payload: unknown = {}
  ): Effect.Effect<void, Play.StepError> {
    return this.#cursor.step("fire", (action) => {
      action.send(action.find(locator), event, payload)
    })
  }

  mounted(
    ...args: ReadonlyArray<unknown>
  ): Effect.Effect<void, Play.StepError> {
    const site = callSite(this.mounted)
    const { locator, result, target } = scene.splitMountArgs(args)
    return Effect.gen({ self: this }, function*() {
      yield* this.#cursor.settle
      yield* Effect.sync(() =>
        atSite(site, () => {
          this.#cursor.checkReady(this.#cursor.name("mounted"))
          this.#cursor.findMount(target, locator, "mounted").answer(result)
        })
      )
      yield* this.#cursor.settle
    })
  }

  expectMount(
    ...args: ReadonlyArray<unknown>
  ): Effect.Effect<void, Play.StepError> {
    const site = callSite(this.expectMount)
    const { locator, target } = scene.splitMountArgs(args)
    return Effect.andThen(
      this.#cursor.settle,
      Effect.sync(() =>
        atSite(site, () => {
          this.#cursor.findMount(target, locator, "expectMount")
        })
      )
    )
  }

  expect(locator: Locator.Locator): object {
    return this.#cursor.expectation(locator, scene.matchers)
  }
  expectIgnored(): Effect.Effect<void> {
    const site = callSite(this.expectIgnored)
    return Effect.sync(() =>
      atSite(site, () => {
        if (this.#cursor.interaction !== "ignored") {
          throw new Error(
            `${this.#cursor.name("expectIgnored")}: ${
              this.#cursor.interaction === undefined
                ? "no interaction has run"
                : "the last interaction produced a message"
            }`
          )
        }
        this.#cursor.ignored = undefined
      })
    )
  }
}

/** @internal */
export const custom = <Steps extends object>(
  options: Play.CustomOptions<Steps, any, any> & {
    readonly around?: Play.AroundOptions<Steps, any, any, any>["around"]
  }
): Effect.Effect<any, Play.StepError, any> => {
  const site = callSite(options.caller)
  const { layer, ...c } = options.start as caseRun.Start
  const run = Effect.gen(function*() {
    const testHost = yield* TestHost.TestHost
    const root: TestHost.TestRoot<any, any, any, any> = yield* caseRun.mount(
      c,
      TestHost.mount(c.component as any, c.props as any, {
        hot: caseRun.session(c)
      } as {})
    )
    const cursor = new PlayCursor(options, root, testHost)
    const play = new PlaySteps(cursor)
    const steps = options.steps({
      root,
      settle: cursor.settle,
      step: (step, body) => cursor.step(step, body),
      expect: (locator, matchers) => cursor.expectation(locator, { ...scene.matchers, ...matchers }) as any
    })
    Object.defineProperties(
      play,
      Object.getOwnPropertyDescriptors(
        Effect.isEffect(steps) ? yield* steps : steps
      )
    )
    yield* cursor.settle
    yield* Effect.addFinalizer((exit) => Exit.isSuccess(exit) ? cursor.finish(site) : Effect.void)
    return play as any
  })
  const wrap = options.around
  // Suspended, so each run gets what the wrapper makes.
  const around = wrap === undefined ? run : Effect.suspend(() => wrap(run))
  // The layer wraps the host's part too, so the host and the mount see one set of services.
  return layer === undefined ? around : Effect.flatMap(
    Layer.build(layer),
    (context) => Effect.provide(around, context)
  )
}
