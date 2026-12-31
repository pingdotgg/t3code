import { assert, describe, it } from "@effect/vitest"
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Latch,
  Layer,
  Option,
  Random,
  Ref,
  Schedule,
  Schema,
  Scope
} from "effect"
import { TestClock } from "effect/testing"
import { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import { collectGarbage } from "../utils/gc.ts"

describe("deferred self-completion", () => {
  for (const failure of [false, true]) {
    it.live(failure ? "failure" : "success", () =>
      Effect.gen(function*() {
        const signal = DurableDeferred.make("signal", { success: Schema.String, error: Schema.String })
        const read = yield* Latch.make()
        const cleanup = yield* Latch.make()
        const release = yield* Latch.make()
        const events: Array<string> = []
        let runs = 0
        const workflow = Workflow.make("SelfCompletion", {
          payload: {},
          success: Schema.String,
          error: Schema.String,
          idempotencyKey: () => "one"
        })
        const layer = workflow.toLayer(() =>
          Effect.gen(function*() {
            const run = ++runs
            events.push(`start-${run}`)
            const engine = yield* WorkflowEngine.WorkflowEngine
            return yield* DurableDeferred.raceAll({
              name: "race",
              success: Schema.String,
              error: Schema.String,
              effects: [
                DurableDeferred.await(signal),
                read.await.pipe(
                  Effect.andThen(Effect.yieldNow),
                  Effect.andThen(failure ? Effect.fail("boom") : Effect.succeed("ok")),
                  DurableDeferred.into(signal),
                  // Successful completion must preempt this producer and replay the run.
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() =>
                    run === 1
                      ? Effect.gen(function*() {
                        events.push("cleanup-start")
                        yield* cleanup.open
                        yield* release.await
                        events.push("cleanup-end")
                      })
                      : Effect.void
                  )
                )
              ]
            }).pipe(
              Effect.provideService(WorkflowEngine.WorkflowEngine, {
                ...engine,
                deferredResult: (deferred) =>
                  engine.deferredResult(deferred).pipe(
                    Effect.tap(() => deferred.name === signal.name ? read.open : Effect.void)
                  )
              }),
              Effect.ensuring(Effect.sync(() => events.push(`end-${run}`)))
            )
          })
        ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

        yield* Effect.gen(function*() {
          const execution = yield* workflow.execute({}).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
          if (!failure) {
            yield* cleanup.await
            for (let i = 0; i < 20; i++) yield* Effect.yieldNow
            assert.deepStrictEqual(events, ["start-1", "cleanup-start"], "replay must wait for cleanup")
            yield* release.open
          }
          const result = yield* Fiber.join(execution)
          if (failure) {
            assert.ok(Exit.isFailure(result))
            assert.ok(result.cause.reasons.length > 0)
            assert.ok(result.cause.reasons.every((reason) => Cause.isFailReason(reason) && reason.error === "boom"))
          } else {
            assert.deepStrictEqual(result, Exit.succeed("ok"))
            assert.deepStrictEqual(events, ["start-1", "cleanup-start", "cleanup-end", "end-1", "start-2", "end-2"])
          }
        }).pipe(Effect.provide(layer))
      }), 5_000)
  }
})

describe("WorkflowEngine", () => {
  it.effect("layerMemory retains finalizers through an active timer wake", () =>
    Effect.gen(function*() {
      const workflow = Workflow.make("TimerWakeFinalizers", { payload: {}, idempotencyKey: () => "one" })
      const started = yield* Latch.make()
      const woke = yield* Latch.make()
      let finalized = false
      const layer = workflow.toLayer(() =>
        Effect.gen(function*() {
          yield* Workflow.addFinalizer(() =>
            Effect.sync(() => {
              finalized = true
            })
          )
          yield* Effect.all([
            Activity.make({ name: "waiting", execute: started.open.pipe(Effect.andThen(Effect.never)) }),
            started.await.pipe(
              Effect.andThen(DurableClock.sleep({ name: "wake", duration: 20, inMemoryThreshold: 0 })),
              Effect.andThen(woke.open)
            )
          ], { concurrency: "unbounded", discard: true })
        })
      ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
      yield* Effect.gen(function*() {
        yield* workflow.execute({}, { discard: true })
        for (let i = 0; i < 1000 && !woke.isOpen(); i++) yield* TestClock.adjust(1)
        assert.isTrue(woke.isOpen(), "timer must resume the workflow")
        assert.isFalse(finalized, "timer wake must not finalize the workflow")
      }).pipe(Effect.provide(layer))
    }))

  const IncrementWorkflow = Workflow.make("WorkflowEngine/IncrementWorkflow", {
    payload: { value: Schema.Number },
    success: Schema.Number,
    idempotencyKey: ({ value }) => String(value)
  })

  const IncrementWorkflowLayer = IncrementWorkflow.toLayer(({ value }) => Effect.succeed(value + 1))

  class ClassWorkflow extends Workflow.make("WorkflowEngine/ClassWorkflow", {
    payload: { value: Schema.Number },
    success: Schema.Number,
    idempotencyKey: ({ value }) => String(value)
  }) {}

  const ClassWorkflowLayer = ClassWorkflow.toLayer(({ value }) => Effect.succeed(value + 1))

  const DeferredRaceWorkflow = Workflow.make("WorkflowEngine/DeferredRaceWorkflow", {
    payload: { id: Schema.String },
    success: Schema.String,
    idempotencyKey: ({ id }) => id
  })

  const DeferredRaceGate = DurableDeferred.make("WorkflowEngine/DeferredRaceGate", {
    success: Schema.String
  })

  let deferredRaceRuns = 0
  const DeferredRaceWorkflowLayer = DeferredRaceWorkflow.toLayer(() =>
    Effect.suspend(() => {
      deferredRaceRuns++
      return DurableDeferred.raceAll({
        name: "memory-deferred-race",
        success: Schema.String,
        error: Schema.Never,
        effects: [
          DurableDeferred.await(DeferredRaceGate),
          Effect.sleep("10 seconds").pipe(Effect.as("activity"))
        ]
      })
    })
  )

  it.effect("layer executes and polls workflows", () =>
    Effect.gen(function*() {
      const executionId = yield* IncrementWorkflow.execute({ value: 1 }, { discard: true })
      const result = yield* IncrementWorkflow.execute({ value: 1 })
      const polled = yield* IncrementWorkflow.poll(executionId)

      assert.strictEqual(result, 2)
      assert(Option.isSome(polled) && polled.value._tag === "Complete" && Exit.isSuccess(polled.value.exit))
      assert.strictEqual(polled.value.exit.value, 2)
    }).pipe(
      Effect.provide(IncrementWorkflowLayer.pipe(
        Layer.provideMerge(WorkflowEngine.layerMemory)
      ))
    ))

  for (
    const { childCount, concurrency, waves } of [
      { childCount: 3, concurrency: "unbounded" as const, waves: [3] },
      { childCount: 5, concurrency: 2, waves: [2, 4, 5] }
    ]
  ) {
    it.effect(`layerMemory replays suspended activity fan-out with concurrency ${concurrency}`, () =>
      Effect.gen(function*() {
        const Parent = Workflow.make("WorkflowEngine/FanOutParent", {
          payload: {},
          success: Schema.Array(Schema.Number),
          idempotencyKey: () => "parent"
        })
        const Child = Workflow.make("WorkflowEngine/FanOutChild", {
          payload: { index: Schema.Number },
          success: Schema.Number,
          idempotencyKey: ({ index }) => String(index)
        })
        const started = new Set<number>()
        let parentRuns = 0
        let activityRuns = 0
        let released = 0
        const ParentLayer = Parent.toLayer(() =>
          Effect.suspend(() => {
            parentRuns++
            return Activity.make({
              name: "fan-out",
              success: Schema.Array(Schema.Number),
              execute: Effect.suspend(() => {
                activityRuns++
                return Effect.forEach(
                  Array.from({ length: childCount }, (_, index) => index),
                  (index) => Child.execute({ index }),
                  { concurrency }
                )
              }).pipe(Effect.ensuring(Effect.sync(() => {
                released++
              })))
            })
          })
        )
        const ChildLayer = Child.toLayer(Effect.fnUntraced(function*({ index }) {
          started.add(index)
          yield* DurableClock.sleep({ name: "child", duration: "2 seconds", inMemoryThreshold: Duration.zero })
          return index
        }))
        yield* Effect.gen(function*() {
          const executionId = yield* Parent.execute({}, { discard: true })
          // Execution-ID digests use real promises, so wait for state rather than clock ticks.
          for (const expected of waves) {
            let result = yield* Parent.poll(executionId)
            while (Option.isNone(result) || result.value._tag !== "Suspended" || started.size !== expected) {
              yield* Effect.yieldNow
              result = yield* Parent.poll(executionId)
            }
            assert.deepStrictEqual([...started].sort(), Array.from({ length: expected }, (_, index) => index))
            assert.strictEqual(released, activityRuns)
            assert.isAtMost(activityRuns, parentRuns)
            if (expected === waves[0]) assert.strictEqual(parentRuns, 1)
            yield* TestClock.adjust("2 seconds")
          }
          let result = yield* Parent.poll(executionId)
          while (Option.isNone(result) || result.value._tag !== "Complete") {
            yield* Effect.yieldNow
            result = yield* Parent.poll(executionId)
          }
          assert.deepStrictEqual(
            result.value,
            new Workflow.Complete({ exit: Exit.succeed(Array.from({ length: childCount }, (_, index) => index)) })
          )
          assert.isAtLeast(parentRuns, waves.length + 1)
          assert.isAtMost(activityRuns, parentRuns)
        }).pipe(
          Effect.provide(Layer.mergeAll(ParentLayer, ChildLayer).pipe(Layer.provideMerge(WorkflowEngine.layerMemory)))
        )
      }))
  }

  it.effect("layerMemory reruns an activity interrupted by replay preemption", () =>
    Effect.gen(function*() {
      const Probe = Workflow.make("WorkflowEngine/PreemptedActivity", {
        payload: { id: Schema.String },
        success: Schema.String,
        idempotencyKey: ({ id }) => id
      })
      let executions = 0
      let writes = 0
      const writing = yield* Deferred.make<void>()
      const written = yield* Deferred.make<void>()
      const layer = Probe.toLayer(Effect.fnUntraced(function*() {
        executions++
        if (executions === 2) {
          // Advance once the clock result is stored, but before its wake-up preempts this replay.
          const engine = yield* WorkflowEngine.WorkflowEngine
          const room = DurableDeferred.make("DurableClock/room")
          while (Option.isNone(yield* engine.deferredResult(room))) yield* Effect.yieldNow
        }
        yield* DurableClock.sleep({ name: "room", duration: "5 seconds", inMemoryThreshold: 0 })
        yield* Activity.make({
          name: "write",
          execute: Effect.gen(function*() {
            writes++
            yield* Deferred.succeed(writing, undefined)
            yield* Deferred.await(written)
          })
        })
        return "ended"
      })).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

      yield* Effect.gen(function*() {
        const executionId = yield* Probe.execute({ id: "probe" }, { discard: true })
        let polled = yield* Probe.poll(executionId)
        while (Option.isNone(polled) || polled.value._tag !== "Suspended") {
          yield* Effect.yieldNow
          polled = yield* Probe.poll(executionId)
        }
        // Start a replay as the clock comes due; its delayed wake-up interrupts the activity.
        yield* Probe.resume(executionId)
        yield* TestClock.adjust("5 seconds")
        yield* Deferred.await(writing)
        // The workflow fiber increments executions.
        // eslint-disable-next-line no-unmodified-loop-condition
        while (executions < 3) yield* Effect.yieldNow
        yield* Deferred.succeed(written, undefined)
        polled = yield* Probe.poll(executionId)
        while (Option.isNone(polled) || polled.value._tag !== "Complete") {
          yield* Effect.yieldNow
          polled = yield* Probe.poll(executionId)
        }
        assert.deepStrictEqual(polled.value.exit, Exit.succeed("ended"))
        assert.strictEqual(executions, 3)
        assert.strictEqual(writes, 2)
      }).pipe(Effect.provide(layer))
    }))

  it.effect("layerMemory resumes when children complete during activity cleanup", () =>
    Effect.gen(function*() {
      const cleaningUp = yield* Latch.make()
      const release = yield* Latch.make()
      const Parent = Workflow.make("WorkflowEngine/CleanupParent", {
        payload: {},
        success: Schema.Array(Schema.Number),
        idempotencyKey: () => "parent"
      })
      const Child = Workflow.make("WorkflowEngine/CleanupChild", {
        payload: { index: Schema.Number },
        success: Schema.Number,
        idempotencyKey: ({ index }) => String(index)
      })
      const ParentLayer = Parent.toLayer(() =>
        Activity.make({
          name: "children",
          success: Schema.Array(Schema.Number),
          execute: Effect.forEach([0, 1], (index) => Child.execute({ index }), { concurrency: "unbounded" }).pipe(
            Effect.ensuring(Effect.andThen(cleaningUp.open, release.await))
          )
        })
      )
      const ChildLayer = Child.toLayer(({ index }) =>
        DurableClock.sleep({ name: "wait", duration: "2 seconds", inMemoryThreshold: Duration.zero }).pipe(
          Effect.as(index)
        )
      )
      yield* Effect.gen(function*() {
        const executionId = yield* Parent.execute({}, { discard: true })
        yield* cleaningUp.await
        yield* TestClock.adjust("2 seconds")
        yield* release.open
        let result = yield* Parent.poll(executionId)
        while (Option.isNone(result) || result.value._tag !== "Complete") {
          yield* Effect.yieldNow
          result = yield* Parent.poll(executionId)
        }
        assert.deepStrictEqual(
          result.value,
          new Workflow.Complete({ exit: Exit.succeed([0, 1]) })
        )
      }).pipe(
        Effect.provide(Layer.mergeAll(ParentLayer, ChildLayer).pipe(Layer.provideMerge(WorkflowEngine.layerMemory)))
      )
    }))

  it.effect("layerMemory keeps a failure-suspended workflow parked when a discarded child completes", () =>
    Effect.gen(function*() {
      let failures = 0
      const ChildGate = DurableDeferred.make("WorkflowEngine/FailureParkedChildGate")
      const Parent = Workflow.make("WorkflowEngine/FailureParked", {
        payload: {},
        idempotencyKey: () => "parent"
      }).annotate(Workflow.SuspendOnFailure, true)
      const Child = Workflow.make("WorkflowEngine/FailureParkedChild", {
        payload: {},
        idempotencyKey: () => "child"
      })
      const ParentLayer = Parent.toLayer(Effect.fnUntraced(function*() {
        yield* Child.execute({}, { discard: true })
        yield* Activity.make({
          name: "fail",
          execute: Effect.suspend(() => {
            failures++
            return Effect.die("boom")
          })
        })
      }))
      const ChildLayer = Child.toLayer(() => DurableDeferred.await(ChildGate))
      yield* Effect.gen(function*() {
        const executionId = yield* Parent.execute({}, { discard: true })
        const childId = yield* Child.executionId({})
        let result = yield* Parent.poll(executionId)
        while (Option.isNone(result) || result.value._tag !== "Suspended") {
          yield* Effect.yieldNow
          result = yield* Parent.poll(executionId)
        }

        yield* DurableDeferred.succeed(ChildGate, {
          token: DurableDeferred.tokenFromExecutionId(ChildGate, { workflow: Child, executionId: childId }),
          value: void 0
        })
        let child = yield* Child.poll(childId)
        while (Option.isNone(child) || child.value._tag !== "Complete") {
          yield* Effect.yieldNow
          child = yield* Child.poll(childId)
        }
        assert.deepStrictEqual(child.value, new Workflow.Complete({ exit: Exit.void }))
        for (let i = 0; i < 100; i++) yield* Effect.yieldNow
        assert.strictEqual(failures, 1, "only an explicit resume may replay the failed activity")

        yield* Parent.resume(executionId)
        // eslint-disable-next-line no-unmodified-loop-condition
        while (failures < 2) yield* Effect.yieldNow
        assert.strictEqual(failures, 2)
      }).pipe(
        Effect.provide(Layer.mergeAll(ParentLayer, ChildLayer).pipe(Layer.provideMerge(WorkflowEngine.layerMemory)))
      )
    }))

  it.effect("layerMemory wakes a parent when its failure-suspended child is resumed", () =>
    Effect.gen(function*() {
      let attempts = 0
      const Parent = Workflow.make("WorkflowEngine/InheritedCauseParent", {
        payload: {},
        success: Schema.Number,
        idempotencyKey: () => "parent"
      })
      const Child = Workflow.make("WorkflowEngine/InheritedCauseChild", {
        payload: {},
        success: Schema.Number,
        idempotencyKey: () => "child"
      }).annotate(Workflow.SuspendOnFailure, true)
      // Await from an activity, so its own result must not inherit the failure.
      const ParentLayer = Parent.toLayer(() =>
        Activity.make({ name: "child", success: Schema.Number, execute: Child.execute({}) })
      )
      const ChildLayer = Child.toLayer(() =>
        Activity.make({
          name: "flaky",
          success: Schema.Number,
          execute: Effect.suspend(() => ++attempts === 1 ? Effect.die("boom") : Effect.succeed(attempts))
        })
      )
      yield* Effect.gen(function*() {
        const executionId = yield* Parent.execute({}, { discard: true })
        let result = yield* Parent.poll(executionId)
        while (Option.isNone(result) || result.value._tag !== "Suspended") {
          yield* Effect.yieldNow
          result = yield* Parent.poll(executionId)
        }

        // The parent carries the child's cause but did not fail itself.
        yield* Child.resume(yield* Child.executionId({}))
        while (Option.isNone(result) || result.value._tag !== "Complete") {
          yield* Effect.yieldNow
          result = yield* Parent.poll(executionId)
        }
        assert.deepStrictEqual(result.value, new Workflow.Complete({ exit: Exit.succeed(2) }))
      }).pipe(
        Effect.provide(Layer.mergeAll(ParentLayer, ChildLayer).pipe(Layer.provideMerge(WorkflowEngine.layerMemory)))
      )
    }))

  it.effect("layerMemory keeps an explicit resume queued behind an automatic wake", () =>
    Effect.gen(function*() {
      let failures = 0
      const cleaningUp = yield* Latch.make()
      const release = yield* Latch.make()
      const Gate = DurableDeferred.make("WorkflowEngine/QueuedWakeGate")
      const Failing = Workflow.make("WorkflowEngine/QueuedWake", {
        payload: {},
        idempotencyKey: () => "failing"
      }).annotate(Workflow.SuspendOnFailure, true)
      const FailingLayer = Failing.toLayer(() =>
        Activity.make({
          name: "fail",
          execute: Effect.suspend(() => {
            failures++
            return Effect.die("boom")
          })
        }).pipe(Effect.ensuring(Effect.andThen(cleaningUp.open, release.await)))
      )
      yield* Effect.gen(function*() {
        const executionId = yield* Failing.execute({}, { discard: true })
        yield* cleaningUp.await
        // The run is still cleaning up, so both wakes wait for it to finish.
        yield* DurableDeferred.succeed(Gate, {
          token: DurableDeferred.tokenFromExecutionId(Gate, { workflow: Failing, executionId }),
          value: void 0
        })
        yield* Failing.resume(executionId)
        yield* release.open
        // eslint-disable-next-line no-unmodified-loop-condition
        while (failures < 2) yield* Effect.yieldNow
        assert.strictEqual(failures, 2, "the explicit resume must replay the failed activity")
      }).pipe(Effect.provide(FailingLayer.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))))
    }))

  it.effect("layerMemory does not interrupt a detached child with its parent", () =>
    Effect.gen(function*() {
      const ParentGate = DurableDeferred.make("WorkflowEngine/DetachedParentGate")
      const ChildGate = DurableDeferred.make("WorkflowEngine/DetachedChildGate")
      const Parent = Workflow.make("WorkflowEngine/DetachedParent", {
        payload: {},
        idempotencyKey: () => "parent"
      })
      const Child = Workflow.make("WorkflowEngine/DetachedChild", {
        payload: {},
        idempotencyKey: () => "child"
      })
      const ParentLayer = Parent.toLayer(Effect.fnUntraced(function*() {
        yield* Child.execute({}, { discard: true, detached: true })
        yield* DurableDeferred.await(ParentGate)
      }))
      const ChildLayer = Child.toLayer(() => DurableDeferred.await(ChildGate))
      yield* Effect.gen(function*() {
        const executionId = yield* Parent.execute({}, { discard: true })
        let result = yield* Parent.poll(executionId)
        while (Option.isNone(result) || result.value._tag !== "Suspended") {
          yield* Effect.yieldNow
          result = yield* Parent.poll(executionId)
        }
        yield* Parent.interrupt(executionId)
        while (Option.isNone(result) || result.value._tag !== "Complete") {
          yield* Effect.yieldNow
          result = yield* Parent.poll(executionId)
        }

        const childId = yield* Child.executionId({})
        yield* DurableDeferred.succeed(ChildGate, {
          token: DurableDeferred.tokenFromExecutionId(ChildGate, { workflow: Child, executionId: childId }),
          value: void 0
        })
        let child = yield* Child.poll(childId)
        while (Option.isNone(child) || child.value._tag !== "Complete") {
          yield* Effect.yieldNow
          child = yield* Child.poll(childId)
        }
        assert.deepStrictEqual(child.value, new Workflow.Complete({ exit: Exit.void }))
      }).pipe(
        Effect.provide(Layer.mergeAll(ParentLayer, ChildLayer).pipe(Layer.provideMerge(WorkflowEngine.layerMemory)))
      )
    }))

  const pollUntil = Effect.fnUntraced(function*(
    workflow: Workflow.Workflow<string, any, any, any>,
    executionId: string,
    tag: "Suspended" | "Complete"
  ) {
    let result = yield* workflow.poll(executionId)
    for (let i = 0; i < 1000 && !(Option.isSome(result) && result.value._tag === tag); i++) {
      yield* Effect.yieldNow
      result = yield* workflow.poll(executionId)
    }
    assert(
      Option.isSome(result) && result.value._tag === tag,
      `workflow must reach ${tag}, got ${Option.isSome(result) ? result.value._tag : "None"}`
    )
    return result.value
  })

  for (const recover of [false, true]) {
    it.effect(
      `layerMemory ${
        recover ? "lets a parent recover from" : "fails a parent with a defect for"
      } an interrupted child without interrupting its sibling`,
      () =>
        Effect.gen(function*() {
          const Gate = DurableDeferred.make("WorkflowEngine/InterruptedChildGate")
          const Parent = Workflow.make(`WorkflowEngine/InterruptedChildParent/${recover}`, {
            payload: {},
            idempotencyKey: () => "parent"
          })
          const Child = Workflow.make(`WorkflowEngine/InterruptedChild/${recover}`, {
            payload: { id: Schema.String },
            idempotencyKey: ({ id }) => id
          })
          const ParentLayer = Parent.toLayer(Effect.fnUntraced(function*() {
            yield* Child.execute({ id: "sibling" }, { discard: true })
            const child = Child.execute({ id: "child" })
            yield* recover ? Effect.exit(child) : child
          }))
          const ChildLayer = Child.toLayer(() => DurableDeferred.await(Gate))
          yield* Effect.gen(function*() {
            const parentId = yield* Parent.execute({}, { discard: true })
            const childId = yield* Child.executionId({ id: "child" })
            const siblingId = yield* Child.executionId({ id: "sibling" })
            yield* pollUntil(Parent, parentId, "Suspended")
            yield* Child.interrupt(childId)
            const parent = yield* pollUntil(Parent, parentId, "Complete")
            assert(parent._tag === "Complete")
            if (recover) {
              assert.deepStrictEqual(parent.exit, Exit.void)
            } else {
              assert(Exit.hasDies(parent.exit) && !Exit.hasInterrupts(parent.exit))
            }
            yield* pollUntil(Child, siblingId, "Suspended")
          }).pipe(
            Effect.provide(
              Layer.mergeAll(ParentLayer, ChildLayer).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
            )
          )
        })
    )
  }

  for (const mode of ["failure", "interruption"] as const) {
    it.effect(`layerMemory releases a pending child registration on ${mode}`, () =>
      Effect.gen(function*() {
        const computingId = yield* Latch.make()
        const started = new Set<number>()
        const Parent = Workflow.make(`WorkflowEngine/PendingParent/${mode}`, {
          payload: {},
          success: Schema.Array(Schema.Number),
          idempotencyKey: () => "parent"
        })
        const Child = Workflow.make(`WorkflowEngine/PendingChild/${mode}`, {
          payload: { index: Schema.Number },
          success: Schema.Number,
          idempotencyKey: ({ index }) => {
            if (index === 1) {
              if (mode === "failure") throw new Error("cannot compute the execution id")
              computingId.openUnsafe()
            }
            return String(index)
          }
        })
        const ParentLayer = Parent.toLayer(() =>
          Activity.make({
            name: "children",
            success: Schema.Array(Schema.Number),
            execute: Effect.forEach([0, 1], (index) => {
              const execute = Child.execute({ index })
              if (index === 0) return execute
              return mode === "failure"
                ? Effect.catchDefect(execute, () => Effect.succeed(-1))
                : Effect.raceFirst(execute, Effect.as(computingId.await, -1))
            }, { concurrency: "unbounded" })
          })
        )
        const ChildLayer = Child.toLayer(Effect.fnUntraced(function*({ index }) {
          started.add(index)
          yield* DurableClock.sleep({ name: "wait", duration: "2 seconds", inMemoryThreshold: Duration.zero })
          return index
        }))
        yield* Effect.gen(function*() {
          const executionId = yield* Parent.execute({}, { discard: true })
          let result = yield* Parent.poll(executionId)
          while (Option.isNone(result) || result.value._tag !== "Suspended") {
            yield* Effect.yieldNow
            result = yield* Parent.poll(executionId)
          }
          assert.deepStrictEqual([...started], [0])
          yield* TestClock.adjust("2 seconds")
          result = yield* Parent.poll(executionId)
          while (Option.isNone(result) || result.value._tag !== "Complete") {
            yield* Effect.yieldNow
            result = yield* Parent.poll(executionId)
          }
          assert.deepStrictEqual(
            result.value,
            new Workflow.Complete({ exit: Exit.succeed([0, -1]) })
          )
        }).pipe(
          Effect.provide(Layer.mergeAll(ParentLayer, ChildLayer).pipe(Layer.provideMerge(WorkflowEngine.layerMemory)))
        )
      }))
  }

  it.effect("layerMemory dispatches a discarded child forked beside a durable wait before suspending", () =>
    Effect.gen(function*() {
      const Gate = DurableDeferred.make("WorkflowEngine/BesideWaitGate")
      let childStarted = false
      const Parent = Workflow.make("WorkflowEngine/BesideWaitParent", {
        payload: {},
        idempotencyKey: () => "parent"
      })
      const Child = Workflow.make("WorkflowEngine/BesideWaitChild", {
        payload: {},
        idempotencyKey: () => "child"
      })
      const ParentLayer = Parent.toLayer(() =>
        Effect.all([
          Child.execute({}, { discard: true }),
          DurableDeferred.await(Gate)
        ], { concurrency: "unbounded", discard: true })
      )
      const ChildLayer = Child.toLayer(() => {
        childStarted = true
        return Effect.never
      })
      yield* Effect.gen(function*() {
        const executionId = yield* Parent.execute({}, { discard: true })
        yield* pollUntil(Parent, executionId, "Suspended")
        assert.isTrue(childStarted, "the discarded child must be dispatched")
      }).pipe(
        Effect.provide(Layer.mergeAll(ParentLayer, ChildLayer).pipe(Layer.provideMerge(WorkflowEngine.layerMemory)))
      )
    }))

  for (const discard of [false, true]) {
    it.effect(
      `layerMemory dispatches ${discard ? "discarded children before" : "a child after"} a suspending durable wait`,
      () =>
        Effect.gen(function*() {
          let started = 0
          const indexes = discard ? [0, 1, 2, 3] : [0]
          const Gate = DurableDeferred.make("WorkflowEngine/SiblingDispatchGate")
          const Parent = Workflow.make(`WorkflowEngine/SiblingDispatchParent/${discard}`, {
            payload: {},
            idempotencyKey: () => "parent"
          })
          const Child = Workflow.make(`WorkflowEngine/SiblingDispatchChild/${discard}`, {
            payload: { index: Schema.Number },
            idempotencyKey: ({ index }) => String(index)
          })
          const ParentLayer = Parent.toLayer(() => {
            const children = indexes.map((index) => Child.execute({ index }, { discard }))
            const wait = DurableDeferred.await(Gate)
            return Effect.all(discard ? [...children, wait] : [wait, ...children], {
              concurrency: "unbounded",
              discard: true
            })
          })
          const ChildLayer = Child.toLayer(() =>
            Effect.sync(() => {
              started++
            })
          )
          yield* Effect.gen(function*() {
            const executionId = yield* Parent.execute({}, { discard: true })
            yield* pollUntil(Parent, executionId, "Suspended")
            assert.strictEqual(started, indexes.length)
            yield* DurableDeferred.succeed(Gate, {
              token: DurableDeferred.tokenFromExecutionId(Gate, { workflow: Parent, executionId }),
              value: void 0
            })
            const result = yield* pollUntil(Parent, executionId, "Complete")
            assert.deepStrictEqual(result, new Workflow.Complete({ exit: Exit.void }))
            assert.strictEqual(started, indexes.length)
          }).pipe(
            Effect.provide(Layer.mergeAll(ParentLayer, ChildLayer).pipe(Layer.provideMerge(WorkflowEngine.layerMemory)))
          )
        })
    )
  }

  it.effect(
    "layerMemory cancels a losing DurableDeferred.await race arm while a sibling activity is running",
    () =>
      Effect.gen(function*() {
        const Gate = DurableDeferred.make("WorkflowEngine/RaceCancelGate")
        const Parent = Workflow.make("WorkflowEngine/RaceCancelParent", {
          payload: {},
          idempotencyKey: () => "parent"
        })
        const ParentLayer = Parent.toLayer(Effect.fnUntraced(function*() {
          const started = yield* Latch.make()
          const released = yield* Latch.make()
          yield* Effect.all([
            Effect.race(DurableDeferred.await(Gate), started.await).pipe(Effect.andThen(released.open)),
            Activity.make({ name: "work", execute: started.open.pipe(Effect.andThen(released.await)) })
          ], { concurrency: "unbounded", discard: true })
        }))
        yield* Effect.gen(function*() {
          const result = yield* Parent.execute({})
          assert.strictEqual(result, undefined)
        }).pipe(
          Effect.provide(ParentLayer.pipe(Layer.provideMerge(WorkflowEngine.layerMemory)))
        )
      }),
    5_000
  )

  it.effect("discard returns the deterministic execution ID", () =>
    Effect.gen(function*() {
      const executionId = yield* IncrementWorkflow.executionId({ value: 1 })
      const discardedExecutionId = yield* IncrementWorkflow.execute({ value: 1 }, { discard: true })

      assert.strictEqual(discardedExecutionId, executionId)
    }).pipe(
      Effect.provide(IncrementWorkflowLayer.pipe(
        Layer.provideMerge(WorkflowEngine.layerMemory)
      ))
    ))

  it.effect("distinguishes workflow tags and idempotency keys at string boundaries", () =>
    Effect.gen(function*() {
      const makeWorkflow = (tag: string) =>
        Workflow.make(tag, {
          payload: { key: Schema.String, value: Schema.Number },
          idempotencyKey: ({ key }) => key
        })

      for (
        const [leftTag, leftKey, rightTag, rightKey] of [
          ["Order", "Pay-42", "Order-Pay", "42"],
          ["Order", "Pay:42", "Order:Pay", "42"],
          ["", "-", "-", ""],
          ["A\"", "B\\", "A\"-B", "\\"]
        ]
      ) {
        const left = makeWorkflow(leftTag)
        const right = makeWorkflow(rightTag)
        const leftId = yield* left.executionId({ key: leftKey, value: 1 })
        const rightId = yield* right.executionId({ key: rightKey, value: 1 })

        assert.notStrictEqual(leftId, rightId)
        assert.strictEqual(yield* left.executionId({ key: leftKey, value: 1 }), leftId)
        assert.strictEqual(yield* left.executionId({ key: leftKey, value: 2 }), leftId)
      }
    }))

  it.effect("supports class extension", () =>
    Effect.gen(function*() {
      const result = yield* ClassWorkflow.execute({ value: 1 })

      assert.strictEqual(ClassWorkflow._tag, "WorkflowEngine/ClassWorkflow")
      assert.strictEqual(result, 2)
    }).pipe(
      Effect.provide(ClassWorkflowLayer.pipe(
        Layer.provideMerge(WorkflowEngine.layerMemory)
      ))
    ))

  it.effect("layerMemory wakes an active workflow when a durable deferred completes", () =>
    Effect.gen(function*() {
      const payload = { id: "memory-deferred-race" }
      const executionId = yield* DeferredRaceWorkflow.executionId(payload)
      const fiber = yield* DeferredRaceWorkflow.execute(payload).pipe(
        Effect.forkChild({ startImmediately: true })
      )

      // Park the deferred branch before completing it.
      yield* TestClock.adjust(1)
      yield* TestClock.adjust(1)
      const token = DurableDeferred.tokenFromExecutionId(DeferredRaceGate, {
        workflow: DeferredRaceWorkflow,
        executionId
      })
      yield* DurableDeferred.succeed(DeferredRaceGate, { token, value: "signal" })
      // Require the wake to settle before the sleeper.
      let polled = yield* DeferredRaceWorkflow.poll(executionId)
      while (Option.isNone(polled) || polled.value._tag !== "Complete") {
        yield* Effect.yieldNow
        polled = yield* DeferredRaceWorkflow.poll(executionId)
      }

      // Let the caller's suspended-retry loop pick up a replayed result.
      yield* TestClock.adjust("1 second")
      assert.strictEqual(yield* Fiber.join(fiber), "signal")
      // Usually the completion preempts the parked run (2 runs); under load
      // it can land before the branch parks and is read directly (1 run).
      assert(deferredRaceRuns === 1 || deferredRaceRuns === 2)
    }).pipe(
      Effect.provide(DeferredRaceWorkflowLayer.pipe(
        Layer.provideMerge(WorkflowEngine.layerMemory)
      ))
    ))

  it.effect("layerMemory wakes a suspended caller when its workflow completes", () =>
    Effect.gen(function*() {
      const retrying = yield* Latch.make()
      const gate = DurableDeferred.make("WorkflowEngine/CompletionWakeGate", { success: Schema.String })
      const workflow = Workflow.make("WorkflowEngine/CompletionWake", {
        payload: {},
        success: Schema.String,
        idempotencyKey: () => "one",
        // The retry stays the fallback, but is too slow to deliver within the test.
        suspendedRetrySchedule: Schedule.spaced("1 hour").pipe(Schedule.tap(() => retrying.open))
      })
      yield* Effect.gen(function*() {
        const executionId = yield* workflow.executionId({})
        const fiber = yield* workflow.execute({}).pipe(Effect.forkChild({ startImmediately: true }))
        for (let i = 0; i < 1000 && !retrying.isOpen(); i++) yield* TestClock.adjust(1)
        assert(retrying.isOpen(), "caller must wait on its retry schedule")
        yield* DurableDeferred.succeed(gate, {
          token: DurableDeferred.tokenFromExecutionId(gate, { workflow, executionId }),
          value: "done"
        })
        let polled = yield* workflow.poll(executionId)
        for (let i = 0; i < 1000 && !(Option.isSome(polled) && polled.value._tag === "Complete"); i++) {
          yield* Effect.yieldNow
          polled = yield* workflow.poll(executionId)
        }
        assert(Option.isSome(polled) && polled.value._tag === "Complete", "workflow must complete")
        for (let i = 0; i < 1000 && fiber.pollUnsafe() === undefined; i++) yield* TestClock.adjust(1)
        assert(fiber.pollUnsafe() !== undefined, "completion must wake the caller")
        assert.strictEqual(yield* Fiber.join(fiber), "done")
      }).pipe(
        Effect.provide(
          workflow.toLayer(() => DurableDeferred.await(gate)).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
        )
      )
    }))

  it.effect("layerMemory does not spend a retry when a replay suspends again", () =>
    Effect.gen(function*() {
      const retrying = yield* Latch.make()
      let runs = 0
      const first = DurableDeferred.make("WorkflowEngine/ResuspendFirst", { success: Schema.String })
      const second = DurableDeferred.make("WorkflowEngine/ResuspendSecond", { success: Schema.String })
      const workflow = Workflow.make("WorkflowEngine/Resuspend", {
        payload: {},
        success: Schema.String,
        idempotencyKey: () => "one",
        // A single retry: only completion can deliver the result.
        suspendedRetrySchedule: Schedule.spaced("1 hour").pipe(
          Schedule.upTo({ times: 1 }),
          Schedule.tap(() => retrying.open)
        )
      })
      const complete = (deferred: typeof first, executionId: string, value: string) =>
        DurableDeferred.succeed(deferred, {
          token: DurableDeferred.tokenFromExecutionId(deferred, { workflow, executionId }),
          value
        })
      yield* Effect.gen(function*() {
        const executionId = yield* workflow.executionId({})
        const fiber = yield* workflow.execute({}).pipe(Effect.forkChild({ startImmediately: true }))
        for (let i = 0; i < 1000 && !retrying.isOpen(); i++) yield* TestClock.adjust(1)
        assert(retrying.isOpen(), "caller must wait on its retry schedule")
        yield* complete(first, executionId, "first")
        const replayed = () => runs === 2
        let polled = yield* workflow.poll(executionId)
        for (let i = 0; i < 1000 && !(replayed() && Option.isSome(polled)); i++) {
          yield* Effect.yieldNow
          polled = yield* workflow.poll(executionId)
        }
        assert(replayed() && Option.isSome(polled) && polled.value._tag === "Suspended", "replay must suspend again")
        yield* complete(second, executionId, "second")
        for (let i = 0; i < 1000 && fiber.pollUnsafe() === undefined; i++) yield* TestClock.adjust(1)
        assert(fiber.pollUnsafe() !== undefined, "completion must wake the caller")
        assert.strictEqual(yield* Fiber.join(fiber), "first/second")
      }).pipe(
        Effect.provide(
          workflow.toLayer(() =>
            Effect.gen(function*() {
              runs++
              const a = yield* DurableDeferred.await(first)
              const b = yield* DurableDeferred.await(second)
              return `${a}/${b}`
            })
          ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
        )
      )
    }))

  it.effect("layerMemory does not wake a caller from a run that died before a resume", () =>
    Effect.gen(function*() {
      const retrying = yield* Latch.make()
      let runs = 0
      const gate = DurableDeferred.make("WorkflowEngine/DiedGate", { success: Schema.String })
      const workflow = Workflow.make("WorkflowEngine/Died", {
        payload: {},
        success: Schema.String,
        idempotencyKey: () => "one",
        // A single retry: only completion can deliver the result.
        suspendedRetrySchedule: Schedule.spaced("1 hour").pipe(
          Schedule.upTo({ times: 1 }),
          Schedule.tap(() => retrying.open)
        )
      }).annotate(Workflow.CaptureDefects, false)
      yield* Effect.gen(function*() {
        const executionId = yield* workflow.executionId({})
        assert(Exit.isFailure(yield* Effect.exit(workflow.execute({}))), "first run must die")
        yield* workflow.resume(executionId)
        const fiber = yield* workflow.execute({}).pipe(Effect.forkChild({ startImmediately: true }))
        for (let i = 0; i < 1000 && !retrying.isOpen(); i++) yield* TestClock.adjust(1)
        assert(retrying.isOpen(), "caller must wait on its retry schedule")
        assert.isUndefined(fiber.pollUnsafe(), "the died run must not wake the caller")
        yield* DurableDeferred.succeed(gate, {
          token: DurableDeferred.tokenFromExecutionId(gate, { workflow, executionId }),
          value: "done"
        })
        for (let i = 0; i < 1000 && fiber.pollUnsafe() === undefined; i++) yield* TestClock.adjust(1)
        assert(fiber.pollUnsafe() !== undefined, "completion must wake the caller")
        assert.strictEqual(yield* Fiber.join(fiber), "done")
      }).pipe(
        Effect.provide(
          workflow.toLayer(() => Effect.suspend(() => ++runs === 1 ? Effect.die("boom") : DurableDeferred.await(gate)))
            .pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
        )
      )
    }))

  it.effect("layerMemory propagates interruption when the engine is shut down", () =>
    Effect.gen(function*() {
      const Stuck = Workflow.make("WorkflowEngine/ShutdownWorkflow", {
        payload: { id: Schema.String },
        idempotencyKey: ({ id }) => id
      })
      const layer = Stuck.toLayer(() => Effect.never).pipe(
        Layer.provideMerge(WorkflowEngine.layerMemory)
      )
      const scope = yield* Scope.make()
      const context = yield* Scope.provide(Layer.build(layer), scope)
      const fiber = yield* Stuck.execute({ id: "one" }).pipe(
        Effect.provideContext(context),
        Effect.forkChild({ startImmediately: true })
      )
      yield* Effect.yieldNow
      yield* Effect.yieldNow

      // Shutting down must interrupt the caller, not report a suspension.
      yield* Scope.close(scope, Exit.void)
      const exit = yield* Fiber.await(fiber)
      assert(Exit.hasInterrupts(exit))
    }))

  it.effect("layerMemory runs compensations when the engine is shut down", () =>
    Effect.gen(function*() {
      const ready = Latch.makeUnsafe()
      const compensated: Array<string> = []
      const Stuck = Workflow.make("WorkflowEngine/ShutdownCompensation", {
        payload: { id: Schema.String },
        idempotencyKey: ({ id }) => id
      })
      const layer = Stuck.toLayer(() =>
        Effect.gen(function*() {
          yield* Effect.succeed("a").pipe(
            Stuck.withCompensation((value) => Effect.sync(() => compensated.push(value)))
          )
          ready.openUnsafe()
          return yield* Effect.never
        })
      ).pipe(
        Layer.provideMerge(WorkflowEngine.layerMemory)
      )
      const scope = yield* Scope.make()
      const context = yield* Scope.provide(Layer.build(layer), scope)
      const fiber = yield* Stuck.execute({ id: "one" }).pipe(
        Effect.provideContext(context),
        Effect.forkChild({ startImmediately: true })
      )
      yield* ready.await

      yield* Scope.close(scope, Exit.void)
      const exit = yield* Fiber.await(fiber)

      assert(Exit.hasInterrupts(exit))
      assert.deepStrictEqual(compensated, ["a"])
    }))

  it.effect("layerMemory compensates a completed activity only once after replay", () =>
    Effect.gen(function*() {
      const gate = DurableDeferred.make("WorkflowEngine/CompensationReplay/Gate", { error: Schema.String })
      const events: Array<string> = []
      let runs = 0
      const Order = Workflow.make("WorkflowEngine/CompensationReplay", {
        payload: { id: Schema.String },
        error: Schema.String,
        idempotencyKey: ({ id }) => id
      })
      const layer = Order.toLayer(() =>
        Effect.gen(function*() {
          runs++
          yield* Activity.make({
            name: "charge",
            success: Schema.String,
            execute: Effect.sync(() => {
              events.push("charge")
              return "ch_1"
            })
          }).pipe(
            Order.withCompensation((id) => Effect.sync(() => events.push(`refund ${id}`)))
          )
          yield* DurableDeferred.await(gate)
        })
      ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

      yield* Effect.gen(function*() {
        const executionId = yield* Order.execute({ id: "one" }, { discard: true })
        let result = yield* Order.poll(executionId)
        while (Option.isNone(result) || result.value._tag !== "Suspended") {
          yield* Effect.yieldNow
          result = yield* Order.poll(executionId)
        }
        assert.deepStrictEqual(events, ["charge"])

        yield* Order.resume(executionId)
        result = yield* Order.poll(executionId)
        while (Option.isNone(result) || result.value._tag !== "Suspended") {
          yield* Effect.yieldNow
          result = yield* Order.poll(executionId)
        }
        assert.strictEqual(runs, 2)
        assert.deepStrictEqual(events, ["charge"])

        const token = DurableDeferred.tokenFromExecutionId(gate, { workflow: Order, executionId })
        yield* DurableDeferred.fail(gate, { token, error: "rejected" })
        while (Option.isNone(result) || result.value._tag !== "Complete") {
          yield* Effect.yieldNow
          result = yield* Order.poll(executionId)
        }

        assert(Exit.isFailure(result.value.exit))
        assert.strictEqual(result.value.exit.cause.reasons.length, 1)
        const reason = result.value.exit.cause.reasons[0]
        assert(Cause.isFailReason(reason))
        assert.strictEqual(reason.error, "rejected")
        assert.strictEqual(runs, 3)
        assert.deepStrictEqual(events, ["charge", "refund ch_1"])
      }).pipe(Effect.provide(layer))
    }))

  it.effect("layerMemory closes finalizers registered before suspension", () =>
    Effect.gen(function*() {
      const gate = DurableDeferred.make("WorkflowEngine/SuspendedScope/Gate")
      const finalized: Array<number> = []
      let runs = 0
      const Suspends = Workflow.make("WorkflowEngine/SuspendedScope", {
        payload: { id: Schema.String },
        idempotencyKey: ({ id }) => id
      })
      const layer = Suspends.toLayer(() =>
        Effect.gen(function*() {
          const run = ++runs
          yield* Workflow.addFinalizer(() => Effect.sync(() => finalized.push(run)))
          yield* DurableDeferred.await(gate)
        })
      ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

      yield* Effect.gen(function*() {
        const payload = { id: "one" }
        const executionId = yield* Suspends.execute(payload, { discard: true })
        let result = yield* Suspends.poll(executionId)
        while (Option.isNone(result) || result.value._tag !== "Suspended") {
          yield* Effect.yieldNow
          result = yield* Suspends.poll(executionId)
        }

        const token = DurableDeferred.tokenFromExecutionId(gate, { workflow: Suspends, executionId })
        yield* DurableDeferred.succeed(gate, { token, value: void 0 })
        yield* Suspends.execute(payload)

        assert.deepStrictEqual(finalized, [2, 1])
      }).pipe(Effect.provide(layer))
    }))

  it.effect("layerMemory closes every suspended run scope and wakes its parent when a finalizer dies", () =>
    Effect.gen(function*() {
      const gate = DurableDeferred.make("WorkflowEngine/SuspendedScopeDefect/Gate")
      const finalized: Array<number> = []
      let runs = 0
      const Suspends = Workflow.make("WorkflowEngine/SuspendedScopeDefect", {
        payload: {},
        idempotencyKey: () => "one"
      })
      const Parent = Workflow.make("WorkflowEngine/SuspendedScopeDefect/Parent", {
        payload: {},
        idempotencyKey: () => "parent"
      })
      const layer = Layer.mergeAll(
        Suspends.toLayer(() =>
          Effect.gen(function*() {
            const run = ++runs
            yield* Workflow.addFinalizer(() =>
              Effect.gen(function*() {
                finalized.push(run)
                if (run === 2) return yield* Effect.die("finalizer defect")
              })
            )
            yield* DurableDeferred.await(gate)
          })
        ),
        Parent.toLayer(() => Suspends.execute({}))
      ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

      yield* Effect.gen(function*() {
        const executionId = yield* Suspends.execute({}, { discard: true })
        let result = yield* Suspends.poll(executionId)
        while (Option.isNone(result) || result.value._tag !== "Suspended") {
          yield* Effect.yieldNow
          result = yield* Suspends.poll(executionId)
        }
        const parentId = yield* Parent.execute({}, { discard: true })
        let parent = yield* Parent.poll(parentId)
        while (Option.isNone(parent) || parent.value._tag !== "Suspended") {
          yield* Effect.yieldNow
          parent = yield* Parent.poll(parentId)
        }

        yield* Suspends.resume(executionId)
        result = yield* Suspends.poll(executionId)
        while (Option.isNone(result) || result.value._tag !== "Suspended") {
          yield* Effect.yieldNow
          result = yield* Suspends.poll(executionId)
        }
        assert.strictEqual(runs, 2)

        const token = DurableDeferred.tokenFromExecutionId(gate, { workflow: Suspends, executionId })
        yield* DurableDeferred.succeed(gate, { token, value: void 0 })
        let exit = yield* Effect.exit(Suspends.poll(executionId))
        while (Exit.isSuccess(exit) && (Option.isNone(exit.value) || exit.value.value._tag !== "Complete")) {
          yield* Effect.yieldNow
          exit = yield* Effect.exit(Suspends.poll(executionId))
        }

        assert.strictEqual(runs, 3)
        assert(Exit.hasDies(exit))
        assert.deepStrictEqual(finalized, [3, 2, 1])

        // The parent is woken despite the dying finalizer and observes the defect.
        parent = yield* Parent.poll(parentId)
        for (let i = 0; i < 100 && (Option.isNone(parent) || parent.value._tag !== "Complete"); i++) {
          yield* Effect.yieldNow
          parent = yield* Parent.poll(parentId)
        }
        assert(Option.isSome(parent) && parent.value._tag === "Complete", "the parent must be woken")
        assert(Exit.hasDies(parent.value.exit))
      }).pipe(Effect.provide(layer))
    }))

  it.effect("layerMemory defers finalizers of a replay after a defect until completion", () =>
    Effect.gen(function*() {
      const gate = DurableDeferred.make("WorkflowEngine/ReplayAfterDefect/Gate")
      const finalized: Array<number> = []
      let runs = 0
      const Replays = Workflow.make("WorkflowEngine/ReplayAfterDefect", {
        payload: {},
        idempotencyKey: () => "one"
      }).annotate(Workflow.CaptureDefects, false)
      const layer = Replays.toLayer(() =>
        Effect.gen(function*() {
          const run = ++runs
          if (run === 1) return yield* Effect.die("boom")
          yield* Workflow.addFinalizer(() => Effect.sync(() => finalized.push(run)))
          yield* DurableDeferred.await(gate)
        })
      ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

      yield* Effect.gen(function*() {
        const executionId = yield* Replays.executionId({})
        assert(Exit.isFailure(yield* Effect.exit(Replays.execute({}))), "first run must die")

        yield* Replays.resume(executionId)
        let result = yield* Replays.poll(executionId)
        while (Option.isNone(result) || result.value._tag !== "Suspended") {
          yield* Effect.yieldNow
          result = yield* Replays.poll(executionId)
        }
        assert.deepStrictEqual(finalized, [], "a suspended replay must keep its finalizers")

        const token = DurableDeferred.tokenFromExecutionId(gate, { workflow: Replays, executionId })
        yield* DurableDeferred.succeed(gate, { token, value: void 0 })
        yield* Replays.execute({})
        assert.deepStrictEqual(finalized, [3, 2])
      }).pipe(Effect.provide(layer))
    }))

  it.effect("layerMemory hides deposited interrupts from body finalizers", () =>
    Effect.gen(function*() {
      const gate = DurableDeferred.make("WorkflowEngine/InterruptBodyFinalizer/Gate")
      const observed = yield* Ref.make<ReadonlyArray<boolean>>([])
      const Suspends = Workflow.make("WorkflowEngine/InterruptBodyFinalizer", {
        payload: { id: Schema.String },
        idempotencyKey: ({ id }) => id
      })
      const layer = Suspends.toLayer(Effect.fnUntraced(function*() {
        const instance = yield* WorkflowEngine.WorkflowInstance
        return yield* DurableDeferred.await(gate).pipe(
          Effect.onExit(() => Ref.update(observed, (values) => [...values, instance.interrupted]))
        )
      })).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

      yield* Effect.gen(function*() {
        const payload = { id: "one" }
        const executionId = yield* Suspends.execute(payload, { discard: true })
        let result = yield* Suspends.poll(executionId)
        while (Option.isNone(result) || result.value._tag !== "Suspended") {
          yield* Effect.yieldNow
          result = yield* Suspends.poll(executionId)
        }

        yield* Suspends.interrupt(executionId)
        while (Option.isNone(result) || result.value._tag !== "Complete") {
          yield* Effect.yieldNow
          result = yield* Suspends.poll(executionId)
        }

        assert.deepStrictEqual(yield* Ref.get(observed), [false, false])
      }).pipe(Effect.provide(layer))
    }))

  it.effect("layerMemory exposes deposited interrupts to workflow finalizers", () =>
    Effect.gen(function*() {
      const gate = DurableDeferred.make("WorkflowEngine/InterruptWorkflowFinalizer/Gate")
      const observed = yield* Ref.make<ReadonlyArray<boolean>>([])
      const runs = yield* Ref.make(0)
      const Suspends = Workflow.make("WorkflowEngine/InterruptWorkflowFinalizer", {
        payload: { id: Schema.String },
        idempotencyKey: ({ id }) => id
      })
      const layer = Suspends.toLayer(Effect.fnUntraced(function*() {
        const run = yield* Ref.getAndUpdate(runs, (run) => run + 1)
        const instance = yield* WorkflowEngine.WorkflowInstance
        if (run === 1) {
          yield* Workflow.addFinalizer(() => Ref.update(observed, (values) => [...values, instance.interrupted]))
        }
        return yield* DurableDeferred.await(gate)
      })).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

      yield* Effect.gen(function*() {
        const payload = { id: "one" }
        const executionId = yield* Suspends.execute(payload, { discard: true })
        let result = yield* Suspends.poll(executionId)
        while (Option.isNone(result) || result.value._tag !== "Suspended") {
          yield* Effect.yieldNow
          result = yield* Suspends.poll(executionId)
        }

        yield* Suspends.interrupt(executionId)
        while (Option.isNone(result) || result.value._tag !== "Complete") {
          yield* Effect.yieldNow
          result = yield* Suspends.poll(executionId)
        }

        assert.deepStrictEqual(yield* Ref.get(observed), [true])
      }).pipe(Effect.provide(layer))
    }))

  for (const lastStep of [true, false]) {
    it.effect(
      `layerMemory applies safe interruption during ${
        lastStep ? "the last activity" : "an activity before another step"
      } only on suspension`,
      () =>
        Effect.gen(function*() {
          const started = yield* Latch.make()
          const release = yield* Latch.make()
          const events: Array<string> = []
          const Running = Workflow.make(`WorkflowEngine/InterruptRunningActivity/${lastStep}`, {
            payload: {},
            success: Schema.String,
            idempotencyKey: () => "one"
          })
          const layer = Running.toLayer(Effect.fnUntraced(function*() {
            yield* Activity.make({
              name: "running",
              execute: started.open.pipe(Effect.andThen(release.await))
            }).pipe(Running.withCompensation(() => Effect.sync(() => events.push("compensated"))))
            if (!lastStep) {
              yield* Activity.make({ name: "next", execute: Effect.sync(() => events.push("next")) })
            }
            return "done"
          })).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

          yield* Effect.gen(function*() {
            const executionId = yield* Running.execute({}, { discard: true })
            yield* started.await
            yield* Running.interrupt(executionId)
            yield* release.open
            let result = yield* Running.poll(executionId)
            while (Option.isNone(result) || result.value._tag !== "Complete") {
              yield* Effect.yieldNow
              result = yield* Running.poll(executionId)
            }

            // Safe interruption takes effect at the next suspension, not at normal completion.
            assert.deepStrictEqual(
              { interrupted: Exit.hasInterrupts(result.value.exit), events },
              lastStep ? { interrupted: false, events: [] } : { interrupted: true, events: ["compensated"] }
            )
            if (lastStep) assert.deepStrictEqual(result.value.exit, Exit.succeed("done"))
          }).pipe(Effect.provide(layer))
        })
    )
  }

  for (const state of ["running", "suspended"] as const) {
    it.effect(`layerMemory interruptUnsafe completes a ${state} workflow without an external wake`, () =>
      Effect.gen(function*() {
        const started = yield* Deferred.make<void>()
        const gate = DurableDeferred.make("WorkflowEngine/InterruptUnsafeNoWake/Gate")
        const workflow = Workflow.make("WorkflowEngine/InterruptUnsafeNoWake", {
          payload: {},
          idempotencyKey: () => "one"
        })
        const layer = workflow.toLayer(() =>
          state === "running"
            ? Activity.make({
              name: "blocked",
              execute: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
            })
            : DurableDeferred.await(gate)
        ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

        yield* Effect.gen(function*() {
          const engine = yield* WorkflowEngine.WorkflowEngine
          const executionId = yield* workflow.execute({}, { discard: true })
          if (state === "running") {
            yield* Deferred.await(started)
          } else {
            let result = yield* workflow.poll(executionId)
            for (let i = 0; i < 1000 && !(Option.isSome(result) && result.value._tag === "Suspended"); i++) {
              yield* Effect.yieldNow
              result = yield* workflow.poll(executionId)
            }
            assert(Option.isSome(result) && result.value._tag === "Suspended", "workflow must suspend first")
          }

          yield* engine.interruptUnsafe(workflow, executionId)
          // Do not complete the gate or explicitly resume: interruption must supply its own wake.
          let result = yield* workflow.poll(executionId)
          for (let i = 0; i < 1000 && !(Option.isSome(result) && result.value._tag === "Complete"); i++) {
            yield* Effect.yieldNow
            result = yield* workflow.poll(executionId)
          }
          assert(Option.isSome(result) && result.value._tag === "Complete", "interruption must complete the workflow")
          assert(Exit.hasInterrupts(result.value.exit))
        }).pipe(Effect.provide(layer))
      }))
  }

  it.effect("layerMemory preserves interruptUnsafe across a suspended replay", () =>
    Effect.gen(function*() {
      const gate = DurableDeferred.make("WorkflowEngine/InterruptUnsafeReplay/Gate")
      const Suspends = Workflow.make("WorkflowEngine/InterruptUnsafeReplay", {
        payload: { id: Schema.String },
        idempotencyKey: ({ id }) => id
      })
      const layer = Suspends.toLayer(() => DurableDeferred.await(gate)).pipe(
        Layer.provideMerge(WorkflowEngine.layerMemory)
      )

      yield* Effect.gen(function*() {
        const engine = yield* WorkflowEngine.WorkflowEngine
        const payload = { id: "one" }
        const executionId = yield* Suspends.execute(payload, { discard: true })
        let result = yield* Suspends.poll(executionId)
        while (Option.isNone(result) || result.value._tag !== "Suspended") {
          yield* Effect.yieldNow
          result = yield* Suspends.poll(executionId)
        }

        yield* engine.interruptUnsafe(Suspends, executionId)
        const token = DurableDeferred.tokenFromExecutionId(gate, { workflow: Suspends, executionId })
        yield* DurableDeferred.succeed(gate, { token, value: void 0 })
        while (Option.isNone(result) || result.value._tag !== "Complete") {
          yield* Effect.yieldNow
          result = yield* Suspends.poll(executionId)
        }

        assert(Option.isSome(result) && result.value._tag === "Complete")
        assert(Exit.hasInterrupts(result.value.exit))
      }).pipe(Effect.provide(layer))
    }))

  it.effect("layerMemory resumes a waiting parent when a child's compensation defects", () =>
    Effect.gen(function*() {
      const gate = DurableDeferred.make("WorkflowEngine/CompensationDefectParent/Gate")
      const Parent = Workflow.make("WorkflowEngine/CompensationDefectParent", {
        payload: {},
        error: Schema.String,
        idempotencyKey: () => "parent"
      })
      const Child = Workflow.make("WorkflowEngine/CompensationDefectChild", {
        payload: {},
        error: Schema.String,
        idempotencyKey: () => "child"
      })
      const ParentLayer = Parent.toLayer(() => Child.execute({}))
      const ChildLayer = Child.toLayer(() =>
        Effect.gen(function*() {
          yield* DurableDeferred.await(gate)
          yield* Workflow.addFinalizer(() => Effect.die("compensation failed"))
          return yield* Effect.fail("refused")
        })
      )

      yield* Effect.gen(function*() {
        const parentId = yield* Parent.execute({}, { discard: true })
        const childId = yield* Child.executionId({})
        let parent = yield* Parent.poll(parentId)
        for (let i = 0; i < 1000 && !(Option.isSome(parent) && parent.value._tag === "Suspended"); i++) {
          yield* Effect.yieldNow
          parent = yield* Parent.poll(parentId)
        }
        assert(Option.isSome(parent) && parent.value._tag === "Suspended", "parent must suspend first")

        const token = DurableDeferred.tokenFromExecutionId(gate, { workflow: Child, executionId: childId })
        yield* DurableDeferred.succeed(gate, { token, value: void 0 })

        for (let i = 0; i < 1000 && !(Option.isSome(parent) && parent.value._tag === "Complete"); i++) {
          yield* Effect.yieldNow
          parent = yield* Parent.poll(parentId)
        }
        assert(Option.isSome(parent) && parent.value._tag === "Complete", "parent must complete")
        assert(Exit.isFailure(parent.value.exit))
        assert.deepStrictEqual(
          parent.value.exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error),
          ["refused"]
        )
        assert.deepStrictEqual(
          parent.value.exit.cause.reasons.filter(Cause.isDieReason).map((reason) => reason.defect),
          ["compensation failed"]
        )
      }).pipe(
        Effect.provide(Layer.mergeAll(ParentLayer, ChildLayer).pipe(Layer.provideMerge(WorkflowEngine.layerMemory)))
      )
    }))

  it.effect("layerMemory retries a failing activity under SuspendOnFailure", () =>
    Effect.gen(function*() {
      class Failed extends Schema.TaggedError<Failed>()("Failed", {}) {}
      const attempts: Array<number> = []
      const workflow = Workflow.make("WorkflowEngine/SuspendOnFailureRetry", {
        payload: { id: Schema.String },
        error: Failed,
        idempotencyKey: ({ id }) => id
      }).annotate(Workflow.SuspendOnFailure, true)
      const layer = workflow.toLayer(() =>
        Activity.make({
          name: "step",
          error: Failed,
          execute: Effect.gen(function*() {
            const attempt = yield* Activity.CurrentAttempt
            attempts.push(attempt)
            if (attempts.length <= 2) {
              return yield* new Failed()
            }
          })
        }).pipe(Activity.retry({ times: 3 }))
      ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

      yield* Effect.gen(function*() {
        const executionId = yield* workflow.execute({ id: "a" }, { discard: true })
        const result = yield* pollUntil(workflow, executionId, "Complete")
        assert.deepStrictEqual(result, new Workflow.Complete({ exit: Exit.void }))
        assert.deepStrictEqual(attempts, [1, 2, 3])
      }).pipe(Effect.provide(layer))
    }))

  it.effect("layerMemory parks an exhausted Activity.retry under SuspendOnFailure and replays stored failures on resume", () =>
    Effect.gen(function*() {
      class Failed extends Schema.TaggedError<Failed>()("Failed", {}) {}
      const replayedRun = yield* Latch.make()
      let runs = 0
      const attempts: Array<number> = []
      const workflow = Workflow.make("WorkflowEngine/SuspendOnFailureRetryExhausted", {
        payload: { id: Schema.String },
        error: Failed,
        idempotencyKey: ({ id }) => id
      }).annotate(Workflow.SuspendOnFailure, true)
      const layer = workflow.toLayer(() => {
        if (++runs === 2) replayedRun.openUnsafe()
        return Activity.make({
          name: "step",
          error: Failed,
          execute: Effect.gen(function*() {
            const attempt = yield* Activity.CurrentAttempt
            attempts.push(attempt)
            return yield* new Failed()
          })
        }).pipe(Activity.retry({ times: 2 }))
      }).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

      yield* Effect.gen(function*() {
        const executionId = yield* workflow.execute({ id: "a" }, { discard: true })
        const suspended = yield* pollUntil(workflow, executionId, "Suspended")
        assert.isTrue(suspended._tag === "Suspended" && suspended.failed)
        assert.strictEqual(runs, 1)
        assert.deepStrictEqual(attempts, [1, 2, 3])

        yield* workflow.resume(executionId)
        yield* replayedRun.await
        const replayed = yield* pollUntil(workflow, executionId, "Suspended")
        assert.isTrue(replayed._tag === "Suspended" && replayed.failed)
        assert.strictEqual(runs, 2)
        assert.deepStrictEqual(attempts, [1, 2, 3])
      }).pipe(Effect.provide(layer))
    }))

  it.effect("layerMemory isolates RetryingExecution when a child started inside Activity.retry wakes its parent", () =>
    Effect.gen(function*() {
      const gate = DurableDeferred.make("WorkflowEngine/ChildWakeRetryIsolationGate")
      const releaseChild = yield* Latch.make()
      const secondParentRun = yield* Latch.make()
      let parentRuns = 0
      const Child = Workflow.make("WorkflowEngine/ChildWakeRetryIsolationChild", {
        payload: { parentId: Schema.String },
        idempotencyKey: ({ parentId }) => parentId
      })
      const Parent = Workflow.make("WorkflowEngine/ChildWakeRetryIsolationParent", {
        payload: { id: Schema.String },
        error: Schema.String,
        idempotencyKey: ({ id }) => id
      }).annotate(Workflow.SuspendOnFailure, true)
      const layer = Layer.mergeAll(
        Child.toLayer(({ parentId }) =>
          releaseChild.await.pipe(
            Effect.andThen(
              DurableDeferred.succeed(gate, {
                token: DurableDeferred.tokenFromExecutionId(gate, { workflow: Parent, executionId: parentId }),
                value: undefined
              })
            )
          )
        ),
        Parent.toLayer((_, parentId) => {
          if (++parentRuns === 2) secondParentRun.openUnsafe()
          return Child.execute({ parentId }, { discard: true }).pipe(
            Activity.retry({ times: 1 }),
            Effect.andThen(DurableDeferred.await(gate)),
            Effect.andThen(Effect.fail("outside-retry"))
          )
        })
      ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

      yield* Effect.gen(function*() {
        const parentId = yield* Parent.execute({ id: "a" }, { discard: true })
        const parkedOnGate = yield* pollUntil(Parent, parentId, "Suspended")
        assert(parkedOnGate._tag === "Suspended")
        assert.notStrictEqual(parkedOnGate.failed, true)

        yield* releaseChild.open
        yield* secondParentRun.await
        const parkedOnFailure = yield* pollUntil(Parent, parentId, "Suspended")
        assert.isTrue(parkedOnFailure._tag === "Suspended" && parkedOnFailure.failed)
      }).pipe(Effect.provide(layer))
    }))

  it.effect.skipIf(process.versions.bun !== undefined || process.versions.deno !== undefined)(
    "layerMemory releases empty scopes, superseded instances, and wait sets across suspended replays",
    () =>
      Effect.gen(function*() {
        const gates = [
          DurableDeferred.make("WorkflowEngine/SuspendedReplayRetention/First"),
          DurableDeferred.make("WorkflowEngine/SuspendedReplayRetention/Second")
        ]
        const workflow = Workflow.make("WorkflowEngine/SuspendedReplayRetention", {
          payload: {},
          idempotencyKey: () => "one"
        })
        let runs = 0
        const run2Started = yield* Latch.make()
        const control = new WeakRef({})
        let firstInstance: WeakRef<object> | undefined
        let firstAwaits: Map<string, number> | undefined
        let secondParent: Scope.Scope | undefined
        const layer = workflow.toLayer(() =>
          Effect.gen(function*() {
            const run = ++runs
            if (run === 1) {
              const instance = yield* WorkflowEngine.WorkflowInstance
              firstInstance = new WeakRef(instance)
              firstAwaits = instance.awaitedDeferreds
            } else if (run === 2) {
              run2Started.openUnsafe()
              secondParent = (yield* WorkflowEngine.WorkflowInstance).scope.parent
            }
            for (const gate of gates) yield* DurableDeferred.await(gate)
          })
        ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

        yield* Effect.gen(function*() {
          const executionId = yield* workflow.execute({}, { discard: true })
          yield* pollUntil(workflow, executionId, "Suspended")
          assert.strictEqual(firstAwaits?.size, 1)

          yield* DurableDeferred.succeed(gates[0], {
            token: DurableDeferred.tokenFromExecutionId(gates[0], { workflow, executionId }),
            value: undefined
          })
          yield* run2Started.await
          yield* pollUntil(workflow, executionId, "Suspended")
          assert.strictEqual(firstAwaits?.size, 0)

          yield* collectGarbage
          assert.isUndefined(control.deref())
          assert.isUndefined(firstInstance?.deref())
          assert.isDefined(secondParent)
          assert.strictEqual(secondParent.state._tag === "Open" ? secondParent.state.finalizers?.size ?? 1 : 0, 1)

          yield* DurableDeferred.succeed(gates[1], {
            token: DurableDeferred.tokenFromExecutionId(gates[1], { workflow, executionId }),
            value: undefined
          })
          assert.deepStrictEqual(
            yield* pollUntil(workflow, executionId, "Complete"),
            new Workflow.Complete({ exit: Exit.void })
          )
        }).pipe(Effect.provide(layer))
      }),
    20_000
  )

  it.effect("layerMemory wakes every parent awaiting a shared child workflow", () =>
    Effect.gen(function*() {
      const gate = DurableDeferred.make("WorkflowEngine/SharedChildGate", { success: Schema.String })
      const Child = Workflow.make("WorkflowEngine/SharedChild", {
        payload: { key: Schema.String },
        success: Schema.String,
        idempotencyKey: ({ key }) => key
      })
      const Parent = Workflow.make("WorkflowEngine/SharedChildParent", {
        payload: { name: Schema.String },
        success: Schema.String,
        idempotencyKey: ({ name }) => name
      })
      const layer = Layer.merge(
        Child.toLayer(() => DurableDeferred.await(gate)),
        Parent.toLayer(Effect.fnUntraced(function*({ name }) {
          const value = yield* Child.execute({ key: "shared" })
          return `${name}:${value}`
        }))
      ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

      yield* Effect.gen(function*() {
        const childId = yield* Child.execute({ key: "shared" }, { discard: true })
        yield* pollUntil(Child, childId, "Suspended")

        const parentA = yield* Parent.execute({ name: "A" }, { discard: true })
        yield* pollUntil(Parent, parentA, "Suspended")

        const parentB = yield* Parent.execute({ name: "B" }, { discard: true })
        yield* pollUntil(Parent, parentB, "Suspended")

        yield* DurableDeferred.succeed(gate, {
          token: DurableDeferred.tokenFromExecutionId(gate, { workflow: Child, executionId: childId }),
          value: "done"
        })

        assert.deepStrictEqual(
          yield* pollUntil(Child, childId, "Complete"),
          new Workflow.Complete({ exit: Exit.succeed("done") })
        )
        assert.deepStrictEqual(
          yield* pollUntil(Parent, parentA, "Complete"),
          new Workflow.Complete({ exit: Exit.succeed("A:done") })
        )
        assert.deepStrictEqual(
          yield* pollUntil(Parent, parentB, "Complete"),
          new Workflow.Complete({ exit: Exit.succeed("B:done") })
        )
      }).pipe(Effect.provide(layer))
    }))

  it.effect("layerMemory retries an activity on a durable schedule across suspensions", () =>
    Effect.gen(function*() {
      const attempts: Array<[attempt: number, minute: number]> = []
      let runs = 0
      const workflow = Workflow.make("WorkflowEngine/DurableRetry", {
        payload: { id: Schema.String },
        error: Schema.String,
        idempotencyKey: ({ id }) => id
      })
      const layer = workflow.toLayer(() => {
        runs++
        return Activity.make({
          name: "CallExternalApi",
          error: Schema.String,
          execute: Effect.gen(function*() {
            attempts.push([yield* Activity.CurrentAttempt, (yield* Clock.currentTimeMillis) / 60_000])
            return yield* Effect.fail("temporarily unavailable")
          })
        }).pipe(
          // Recorded times keep `upTo` from restarting on replay.
          Activity.retry({
            schedule: Schedule.exponential("10 minutes").pipe(Schedule.upTo({ duration: "25 minutes" }))
          })
        )
      }).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

      yield* Effect.gen(function*() {
        const executionId = yield* workflow.execute({ id: "a" }, { discard: true })
        let result = yield* workflow.poll(executionId)
        for (let i = 0; i < 60 && !(Option.isSome(result) && result.value._tag === "Complete"); i++) {
          yield* TestClock.adjust("1 minute")
          result = yield* workflow.poll(executionId)
        }
        assert.deepStrictEqual(attempts, [[1, 0], [2, 10], [3, 30]])
        assert.strictEqual(runs, 3)
        assert(Option.isSome(result) && result.value._tag === "Complete" && Exit.isFailure(result.value.exit))
        assert.deepStrictEqual(Cause.findErrorOption(result.value.exit.cause), Option.some("temporarily unavailable"))
      }).pipe(Effect.provide(layer))
    }))

  it.effect("layerMemory durable retry replays the schedule's random draws", () =>
    Effect.gen(function*() {
      const setupDraws: Array<number> = []
      const stepDraws: Array<number> = []
      const workflow = Workflow.make("WorkflowEngine/DurableRetrySeeded", {
        payload: { id: Schema.String },
        error: Schema.String,
        idempotencyKey: ({ id }) => id
      })
      // Replay skips the activity's draw, but must preserve the step's draw.
      const schedule = Schedule.fromStep(Effect.gen(function*() {
        setupDraws.push(yield* Random.next)
        yield* Activity.make({ name: "SetupDraw", success: Schema.Number, execute: Random.next })
        return (_now: number, _input: string) =>
          Effect.map(Random.next, (draw) => {
            stepDraws.push(draw)
            return [draw, Duration.minutes(10)] as [number, Duration.Duration]
          })
      }))
      const layer = workflow.toLayer(() =>
        Activity.make({
          name: "CallExternalApi",
          error: Schema.String,
          execute: Effect.gen(function*() {
            if ((yield* Activity.CurrentAttempt) === 1) return yield* Effect.fail("temporarily unavailable")
          })
        }).pipe(Activity.retry({ schedule }))
      ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

      yield* Effect.gen(function*() {
        const executionId = yield* workflow.execute({ id: "a" }, { discard: true })
        yield* pollUntil(workflow, executionId, "Suspended")
        yield* TestClock.adjust("10 minutes")
        yield* pollUntil(workflow, executionId, "Complete")
        assert.strictEqual(setupDraws.length, 2)
        assert.strictEqual(setupDraws[0], setupDraws[1])
        assert.strictEqual(stepDraws.length, 2)
        assert.strictEqual(stepDraws[0], stepDraws[1])
      }).pipe(Effect.provide(layer))
    }))

  it.effect("layerMemory durable retry propagates mixed causes like Effect.retry", () =>
    Effect.gen(function*() {
      const workflow = Workflow.make("WorkflowEngine/DurableRetryMixedCause", {
        payload: { id: Schema.String },
        success: Schema.String,
        idempotencyKey: ({ id }) => id
      })
      const layer = workflow.toLayer(() =>
        Effect.failCause(Cause.combine(Cause.fail("typed"), Cause.die("defect"))).pipe(
          Activity.retry({ name: "Mixed", schedule: Schedule.spaced("1 minute") }),
          Effect.exit,
          Effect.map((exit) => Exit.isFailure(exit) ? exit.cause.reasons.map((reason) => reason._tag).join(",") : "ok")
        )
      ).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))

      const result = yield* workflow.execute({ id: "a" }).pipe(Effect.provide(layer))
      assert.strictEqual(result, "Die,Die")
    }))
})
