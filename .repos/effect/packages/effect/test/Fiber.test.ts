import { assert, describe, it } from "@effect/vitest"
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Latch,
  References,
  Result,
  Scheduler,
  Scope,
  Tracer
} from "effect"

describe("Fiber", () => {
  describe("cache", () => {
    const cachedAndReferenced = Effect.withFiber((fiber) =>
      Effect.succeed({
        cache: fiber.cache,
        references: {
          scheduler: fiber.getRef(Scheduler.Scheduler),
          tracerEnabled: fiber.getRef(References.TracerEnabled),
          logLevel: fiber.getRef(References.CurrentLogLevel),
          minimumLogLevel: fiber.getRef(References.MinimumLogLevel),
          stackFrame: fiber.getRef(References.CurrentStackFrame),
          maxOpsBeforeYield: fiber.getRef(Scheduler.MaxOpsBeforeYield),
          preventYield: fiber.getRef(Scheduler.PreventSchedulerYield)
        }
      })
    )

    it("holds the reference defaults when the context provides none", () => {
      const { cache, references } = Effect.runSync(cachedAndReferenced)
      for (const [name, value] of Object.entries(references)) {
        assert.strictEqual(cache[name as keyof typeof references], value, name)
      }
      assert.instanceOf(cache.scheduler, Scheduler.MixedScheduler)
    })

    it("holds the runFork scheduler option after a fiber ran on the same context", () => {
      Effect.runSync(Effect.void)
      const scheduler = new Scheduler.MixedScheduler("sync")
      const fiber = Effect.runFork(cachedAndReferenced, { scheduler })
      const exit = fiber.pollUnsafe()
      assert.isTrue(exit !== undefined && Exit.isSuccess(exit))
      const { cache, references } = (exit as Exit.Success<Effect.Success<typeof cachedAndReferenced>>).value
      assert.strictEqual(cache.scheduler, scheduler)
      assert.strictEqual(references.scheduler, scheduler)
    })

    it("preserves context maxDepth under runForkWith with a scheduler override", () => {
      const base = Context.makeUnsafe<never>(new Map(), { maxDepth: 2 })
      const scheduler = new Scheduler.MixedScheduler("sync")
      const fiber = Effect.runForkWith(base)(
        Effect.withFiber((f) => Effect.succeed(f.context)),
        { scheduler }
      )
      const exit = fiber.pollUnsafe()
      assert.isTrue(exit !== undefined && Exit.isSuccess(exit))
      const ctx = (exit as Exit.Success<Context.Context<never>>).value
      assert.strictEqual((ctx as unknown as { readonly maxDepth: number }).maxDepth, 2)
      assert.strictEqual(Context.get(ctx, Scheduler.Scheduler), scheduler)
    })

    it("follows nested spans and stack frames, then restores the outer cache", () => {
      const read = Effect.withFiber((fiber) => Effect.succeed(fiber.cache))
      const inner = Effect.fn("inner")(function*() {
        return yield* read
      })
      const outer = Effect.fn("outer")(function*() {
        return [yield* read, yield* inner(), yield* read] as const
      })
      const [before, nested, after] = Effect.runSync(
        outer().pipe(Effect.provideService(References.CurrentLogLevel, "Debug"))
      )
      for (const [cache, name] of [[before, "outer"], [nested, "inner"]] as const) {
        assert.strictEqual((cache.span as Tracer.Span).name, name)
        assert.strictEqual(cache.stackFrame?.name, name)
        assert.strictEqual(cache.logLevel, "Debug")
      }
      assert.strictEqual(after, before)
    })

    it("reads every cached service when one changes together with a span", () => {
      const span = Tracer.externalSpan({ spanId: "span", traceId: "trace" })
      const read = Effect.withFiber((fiber) => Effect.succeed(fiber.cache))
      for (
        const context of [
          Context.add(Context.empty(), References.CurrentLogLevel, "Error"),
          Context.make(References.CurrentLogLevel, "Error")
        ]
      ) {
        const cache = Effect.runSync(read.pipe(
          Effect.setContext(Context.add(context, Tracer.ParentSpan, span)),
          Effect.setContext(Context.empty())
        ))
        assert.strictEqual(cache.span, span)
        assert.strictEqual(cache.logLevel, "Error")
      }
    })

    it("refreshes when a cached service is added by key", () => {
      // Complete on purpose: a new cache field has to name the key it reads
      const cached: {
        readonly [Field in Exclude<keyof Fiber.Fiber.Cache, "tracerContext">]: readonly [
          key: string,
          value: Fiber.Fiber.Cache[Field]
        ]
      } = {
        scheduler: ["effect/Scheduler", new Scheduler.MixedScheduler("sync")],
        maxOpsBeforeYield: ["effect/Scheduler/MaxOpsBeforeYield", 4096],
        preventYield: ["effect/Scheduler/PreventSchedulerYield", true],
        tracer: ["effect/Tracer", Tracer.make({ span: () => assert.fail("no span is created") })],
        span: ["effect/Tracer/ParentSpan", Tracer.externalSpan({ spanId: "span", traceId: "trace" })],
        tracerEnabled: ["effect/References/TracerEnabled", false],
        stackFrame: ["effect/References/CurrentStackFrame", {
          name: "frame",
          stack: () => undefined,
          parent: undefined
        }],
        logLevel: ["effect/References/CurrentLogLevel", "Debug"],
        minimumLogLevel: ["effect/References/MinimumLogLevel", "Debug"],
        runtimeMetrics: ["effect/Metric/FiberRuntimeMetrics", { recordFiberStart() {}, recordFiberEnd() {} }],
        supervisor: ["effect/Supervisor", { onStart() {}, onEnd() {}, onBlock() {}, onUnblock() {} }]
      }
      for (const [field, [key, value]] of Object.entries(cached)) {
        const read = Effect.withFiber((fiber) => Effect.succeed(fiber.cache[field as keyof typeof cached]))
        const added = read.pipe(
          Effect.updateContext((context: Context.Context<never>): Context.Context<never> =>
            Context.addUnsafe(context, key, value)
          )
        )
        assert.strictEqual(Effect.runSync(added), value, field)
      }
    })
  })

  for (const name of ["await", "join", "awaitAll"] as const) {
    it.effect(`${name} cancellation does not interrupt an independently owned fiber`, () =>
      Effect.gen(function*() {
        const release = yield* Deferred.make<number>()
        const observed = yield* Effect.forkChild(Deferred.await(release))
        const wait = name === "await" ?
          Fiber.await(observed)
          : name === "join" ?
          Fiber.join(observed)
          : Fiber.awaitAll([observed])
        const waiter = yield* Effect.forkChild(wait, { startImmediately: true })
        yield* Fiber.interrupt(waiter)
        assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(waiter)))
        assert.isUndefined(observed.pollUnsafe())
        yield* Deferred.succeed(release, 42)
        assert.deepStrictEqual(yield* Fiber.await(observed), Exit.succeed(42))
      }))
  }

  // Primitives built by another version of effect call these on the fiber
  // running them
  it.effect("keeps the members that primitives from other versions call", () =>
    Effect.gen(function*() {
      const child = yield* Effect.forkChild(Effect.never)
      const result = yield* Effect.withFiber((fiber: any) =>
        fiber.succeedWith([fiber.children().has(child), fiber.currentSpanLocal?.name])
      ).pipe(Effect.withSpan("span"))
      assert.deepStrictEqual(result, [true, "span"])
    }))

  it("is a fiber", async () => {
    const result = Effect.runFork(Effect.succeed(1))
    assert.isTrue(Fiber.isFiber(result))
  })

  it("runIn closes the latest registration first when a fiber is registered twice", async () => {
    const events: Array<string> = []
    const scope = Scope.makeUnsafe("sequential")
    const fiber = Effect.runFork(Effect.never.pipe(Effect.ensuring(Effect.sync(() => events.push("interrupted")))))
    Fiber.runIn(fiber, scope)
    Effect.runSync(Scope.addFinalizer(scope, Effect.sync(() => events.push("finalizer"))))
    Fiber.runIn(fiber, scope)

    await Effect.runPromise(Scope.close(scope, Exit.void))
    assert.deepStrictEqual(events, ["interrupted", "finalizer"])
  })

  it.effect("runIn does not wait for the fiber that closes the scope", () =>
    Effect.gen(function*() {
      const scope = yield* Scope.make()
      const fiber = yield* Scope.close(scope, Exit.void).pipe(Effect.as("closed"), Effect.forkDetach)
      Fiber.runIn(fiber, scope)
      assert.deepStrictEqual(yield* Fiber.await(fiber), Exit.succeed("closed"))
    }))

  it("notifies all observers when an observer cancels during exit", () => {
    const fiber = Effect.runFork(Effect.never)
    const observed: Array<number> = []
    let cancel = () => {}
    cancel = fiber.addObserver(() => {
      observed.push(1)
      cancel()
    })
    fiber.addObserver(() => {
      observed.push(2)
    })

    fiber.interruptUnsafe()

    assert.deepStrictEqual(observed, [1, 2])
  })

  it("stops notifying an observer once it is removed", () => {
    const fiber = Effect.runFork(Effect.never)
    const observed: Array<number> = []
    const cancels = [0, 1, 2].map((index) => fiber.addObserver(() => observed.push(index)))
    cancels[1]()
    cancels[1]()

    fiber.interruptUnsafe()

    assert.deepStrictEqual(observed, [0, 2])
  })

  describe("joinAll", () => {
    it.effect("leaves other joins running when one is interrupted", () =>
      Effect.gen(function*() {
        const latch = Latch.makeUnsafe()
        const fibers = yield* Effect.forEach(
          [1, 2],
          (n) => Effect.forkChild(Effect.as(latch.await, n), { startImmediately: true })
        )
        const interrupted = yield* Fiber.joinAll(fibers).pipe(Effect.forkChild({ startImmediately: true }))
        const kept = yield* Fiber.joinAll(fibers).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Fiber.interrupt(interrupted)
        yield* latch.open
        assert.deepStrictEqual(yield* Fiber.join(kept), [1, 2])
      }))

    it.effect("cleans up observers on interruption", () =>
      Effect.gen(function*() {
        const fibers = yield* Effect.forEach([0, 1], () => Effect.forkChild(Effect.never))
        const observerCounts = () =>
          fibers.map((fiber) =>
            (fiber as unknown as { readonly _observers: ReadonlyArray<unknown> | undefined })._observers?.length ?? 0
          )
        const before = observerCounts()
        const joinFiber = yield* Fiber.joinAll(fibers).pipe(Effect.forkChild({ startImmediately: true }))
        assert.deepStrictEqual(observerCounts(), before.map((count) => count + 1))
        yield* Fiber.interrupt(joinFiber)
        assert.deepStrictEqual(observerCounts(), before)
      }))
  })

  describe("interruptAll", () => {
    it.effect("awaits fibers passed as a one-shot iterable", () =>
      Effect.gen(function*() {
        let cleaned = false
        const latch = Latch.makeUnsafe()
        const fiber = yield* Effect.never.pipe(
          Effect.onInterrupt(() =>
            latch.whenOpen(Effect.sync(() => {
              cleaned = true
            }))
          ),
          Effect.forkChild({ startImmediately: true })
        )
        yield* Effect.forkChild(latch.open)
        yield* Fiber.interruptAll(
          (function*() {
            yield fiber
          })()
        )
        assert.isTrue(cleaned)
      }))
  })

  describe("interruptAllAs", () => {
    it.effect("awaits fibers passed as a one-shot iterable", () =>
      Effect.gen(function*() {
        const latch = Latch.makeUnsafe()
        let cleaned = false
        const fiber = yield* Effect.never.pipe(
          Effect.onInterrupt(() =>
            latch.whenOpen(Effect.sync(() => {
              cleaned = true
            }))
          ),
          Effect.forkChild({ startImmediately: true })
        )
        yield* Effect.forkChild(latch.open)
        yield* Fiber.interruptAllAs(
          (function*() {
            yield fiber
          })(),
          0
        )
        assert.isTrue(cleaned)
      }))
  })

  it.effect("keeps a finalizer's defect when an interrupted fiber waits for a child", () =>
    Effect.gen(function*() {
      const finalizer = Effect.forkChild(Effect.void, { uninterruptible: true }).pipe(
        Effect.andThen(Effect.die("boom"))
      )
      const fiber = yield* Effect.never.pipe(
        Effect.ensuring(finalizer),
        Effect.forkChild({ startImmediately: true })
      )
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      assert.isTrue(Exit.hasInterrupts(exit))
      assert.deepStrictEqual(Exit.findDefect(exit), Result.succeed("boom"))
    }))

  it.effect(
    "delivers a synchronous self-interrupt instead of completing to success",
    () =>
      Effect.gen(function*() {
        const child = yield* Effect.gen(function*() {
          const self = Fiber.getCurrent()!
          self.interruptUnsafe()
          return 42
        }).pipe(Effect.forkChild({ startImmediately: true }))

        const exit = yield* Fiber.await(child)
        assert.isTrue(Exit.hasInterrupts(exit))
      })
  )

  it.effect("retains distinct target and interruptor stack frames", () =>
    Effect.gen(function*() {
      const targetFrame: References.StackFrame = {
        name: "target-frame",
        stack: () => "at target-call-site.ts:1:1",
        parent: undefined
      }
      const interruptorFrame: References.StackFrame = {
        name: "interruptor-frame",
        stack: () => "at interruptor-call-site.ts:2:2",
        parent: undefined
      }
      const target = yield* Effect.never.pipe(
        Effect.provideService(References.CurrentStackFrame, targetFrame),
        Effect.forkChild({ startImmediately: true })
      )

      yield* Fiber.interrupt(target).pipe(
        Effect.provideService(References.CurrentStackFrame, interruptorFrame)
      )

      const exit = yield* Fiber.await(target)
      if (exit._tag !== "Failure") {
        return assert.fail("expected interrupted fiber to exit with failure")
      }
      const annotations = Cause.reasonAnnotations(exit.cause.reasons[0])
      assert.strictEqual(Context.getUnsafe(annotations, Cause.StackTrace), targetFrame)
      assert.strictEqual(Context.getUnsafe(annotations, Cause.InterruptorStackTrace), interruptorFrame)
      assert.isTrue(Cause.pretty(exit.cause).includes("interruptor-call-site.ts:2:2"))
    }))

  it.effect("delivers a pending interrupt when interruptibleMask restores interruptibility", () =>
    Effect.gen(function*() {
      class Note extends Context.Service<Note, string>()("InterruptNote") {}
      const masked = yield* Latch.make()
      const resume = yield* Latch.make()
      const events: Array<string> = []

      const child = yield* Effect.uninterruptible(
        Effect.gen(function*() {
          yield* masked.open
          yield* resume.await
          return yield* Effect.interruptibleMask(() => {
            events.push("interruptibleMask")
            return Effect.never
          })
        })
      ).pipe(Effect.forkChild({ startImmediately: true }))

      yield* masked.await
      events.push("masked")

      yield* Effect.sync(() => {
        child.interruptUnsafe(123, Context.make(Note, "cancelled"))
        events.push("interrupted")
      })
      assert.isUndefined(child.pollUnsafe())

      yield* resume.open
      events.push("resumed")
      yield* Effect.yieldNow
      yield* Effect.yieldNow

      const exit = child.pollUnsafe()
      if (exit === undefined) {
        assert.fail("fiber did not exit after interruptibleMask restored interruptibility")
      }
      assert.isTrue(Exit.hasInterrupts(exit))
      if (exit._tag !== "Failure") {
        assert.fail("expected interrupted fiber to exit with failure")
      }
      assert.deepStrictEqual(Cause.interruptors(exit.cause), new Set([123]))
      assert.strictEqual(Context.getUnsafe(Cause.annotations(exit.cause), Note), "cancelled")
      assert.deepStrictEqual(events, ["masked", "interrupted", "resumed", "interruptibleMask"])
    }))

  it.effect("runs an async interrupt finalizer exactly once, in order", () =>
    Effect.gen(function*() {
      const events: Array<string> = []

      const child = yield* Effect.gen(function*() {
        const self = Fiber.getCurrent()!
        yield* Effect.suspend(() => {
          self.interruptUnsafe()
          events.push("acquired")
          return Effect.void
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              events.push("finalizer-start")
            }).pipe(
              Effect.tap(Effect.yieldNow),
              Effect.tap(Effect.sync(() => {
                events.push("finalizer-end")
              }))
            )
          )
        )
        events.push("unreachable")
      }).pipe(Effect.forkChild({ startImmediately: true }))

      const exit = yield* Fiber.await(child)
      events.push("awaited")
      assert.isTrue(Exit.hasInterrupts(exit))
      assert.deepStrictEqual(events, ["acquired", "finalizer-start", "finalizer-end", "awaited"])
    }))

  it("does not lose interruption on a deferred fiber when interrupt evaluation yields", () => {
    const tasks: Array<() => void> = []
    const scheduler: Scheduler.Scheduler = {
      executionMode: "sync",
      shouldYield: (fiber) => fiber.currentOpCount === 1,
      makeDispatcher: () => ({
        scheduleTask: (task) => {
          tasks.push(task)
        },
        flush() {}
      })
    }

    let childRan = false
    let child!: Fiber.Fiber<void>
    const main = Effect.runFork(
      Effect.gen(function*() {
        child = yield* Effect.forkChild(Effect.sync(() => {
          childRan = true
        }))
        yield* Fiber.interrupt(child)
      }),
      { scheduler }
    )

    while (tasks.length > 0) tasks.shift()!()

    assert.isFalse(childRan)
    assert.isTrue(Exit.hasInterrupts(child.pollUnsafe()!))
    assert.deepStrictEqual(main.pollUnsafe(), Exit.void)
  })
})
