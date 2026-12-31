/**
 * Defines named effects whose results can be stored by a workflow engine.
 *
 * An `Activity` is an `Effect` with a stable name and schemas for its success
 * and error values. `make` wraps an effect so the `WorkflowEngine` can execute
 * it, store its result, or replay that result during a workflow run. This module
 * also includes helpers for retry attempts, idempotency keys, and durable races.
 *
 * @stability unstable
 * @since 4.0.0
 */
import type { NonEmptyReadonlyArray } from "../Array.ts"
import type * as Cause from "../Cause.ts"
import * as Clock from "../Clock.ts"
import * as Context from "../Context.ts"
import * as Effect from "../Effect.ts"
import * as Exit from "../Exit.ts"
import { dual } from "../Function.ts"
import * as Hash from "../Hash.ts"
import { findRecoverableError } from "../internal/effect.ts"
import { Random } from "../internal/random.ts"
import { buildFromOptions } from "../internal/schedule.ts"
import * as Pull from "../Pull.ts"
import type * as RandomService from "../Random.ts"
import * as Result from "../Result.ts"
import * as Schedule from "../Schedule.ts"
import * as Schema from "../Schema.ts"
import type { Scope } from "../Scope.ts"
import type * as Types from "../Types.ts"
import * as DurableClock from "./DurableClock.ts"
import * as DurableDeferred from "./DurableDeferred.ts"
import * as internal from "./internal/activity.ts"
import { makeHashDigest } from "./internal/crypto.ts"
import { RetryingExecution } from "./internal/retry.ts"
import type { WorkflowEngine, WorkflowInstance } from "./WorkflowEngine.ts"

const TypeId = internal.TypeId

/**
 * Durable workflow activity that behaves as an `Effect` and records its name,
 * result schemas, annotations, and encoded execution form for the workflow
 * engine.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface Activity<
  Success extends Schema.Constraint = Schema.Void,
  Error extends Schema.Constraint = Schema.Never,
  R = never
> extends
  Effect.Effect<
    Success["Type"],
    Error["Type"],
    Success["DecodingServices"] | Error["DecodingServices"] | R | WorkflowEngine | WorkflowInstance
  >
{
  readonly [TypeId]: typeof TypeId
  readonly name: string
  readonly successSchema: Success
  readonly errorSchema: Error
  readonly exitSchema: Schema.Exit<Success, Error, Schema.Defect>
  readonly exitSchemaPartial: Schema.Exit<Success, Error, Schema.Unknown>
  readonly annotations: Context.Context<never>
  annotate<I, S>(
    key: Context.Key<I, S>,
    value: S
  ): Activity<Success, Error, R>
  annotateMerge<I>(
    annotations: Context.Context<I>
  ): Activity<Success, Error, R>
  readonly execute: Effect.Effect<
    Success["Type"],
    Error["Type"],
    | Success["DecodingServices"]
    | Success["EncodingServices"]
    | Error["DecodingServices"]
    | Error["EncodingServices"]
    | R
    | Scope
    | WorkflowEngine
    | WorkflowInstance
  >
  readonly executeEncoded: Effect.Effect<
    unknown,
    unknown,
    | Success["DecodingServices"]
    | Success["EncodingServices"]
    | Error["DecodingServices"]
    | Error["EncodingServices"]
    | R
    | Scope
    | WorkflowEngine
    | WorkflowInstance
  >
}

/**
 * Type-erased activity shape for APIs that only need the activity identity,
 * name, annotations, and encoded execution.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface Any {
  readonly [TypeId]: typeof TypeId
  readonly name: string
  readonly executeEncoded: Effect.Effect<any, any, any>
  readonly annotations: Context.Context<never>
}

/**
 * Type-erased activity shape that also exposes success and error schemas for
 * derived workflow APIs.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface AnyWithProps {
  readonly [TypeId]: typeof TypeId
  readonly name: string
  readonly successSchema: Schema.Top
  readonly errorSchema: Schema.Top
  readonly executeEncoded: Effect.Effect<any, any, any>
}

/**
 * Creates a workflow activity from an effect, using the provided schemas to
 * encode successes and failures for durable execution.
 *
 * **Gotchas**
 *
 * Only completed activity results are memoized. If the activity suspends while
 * awaiting child workflows or a durable clock, its body runs again when the
 * parent workflow replays. Side effects before the suspension can repeat;
 * make those side effects idempotent.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const make: <
  R,
  Success extends Schema.Constraint = Schema.Void,
  Error extends Schema.Constraint = Schema.Never
>(options: {
  readonly name: string
  readonly success?: Success | undefined
  readonly error?: Error | undefined
  readonly execute: Effect.Effect<Success["Type"], Error["Type"], R>
  readonly interruptRetryPolicy?: Schedule.Schedule<any, Cause.Cause<unknown>> | undefined
  readonly annotations?: Context.Context<never> | undefined
}) => Activity<Success, Error, Exclude<R, WorkflowInstance | WorkflowEngine | Scope>> = internal.make

/**
 * Retries an effect while updating `CurrentAttempt` for each attempt.
 *
 * **Details**
 *
 * Without `schedule`, retries run immediately through `Effect.retry`.
 *
 * With `schedule`, delays use `DurableClock.sleep`, so long waits suspend the
 * workflow. `name` must identify the retry uniquely within the workflow and
 * defaults to a bare activity's name. Wrapped or plain effects must supply it.
 * Replay steps the schedule with recorded attempt times and seeded randomness.
 *
 * Under `Workflow.SuspendOnFailure`, failed attempts reach the retry policy
 * instead of suspending immediately. If the policy is exhausted and the error
 * escapes, the workflow suspends and `resume` replays the stored failures.
 *
 * **Gotchas**
 *
 * - Effects in a schedule (including `while`, `until`, `modifyDelay` and taps)
 *   rerun on replay. Keep them deterministic; read time from schedule metadata,
 *   not `Clock`.
 * - Replay skips random draws inside memoized activities, shifting later draws
 *   in the same schedule step.
 * - Changing a running workflow's policy can stop replay early or repeat
 *   completed waits.
 *
 * @stability unstable
 * @category error handling
 * @since 4.0.0
 */
export const retry: {
  <E, O extends Types.NoExcessProperties<Omit<Effect.Retry.Options<E>, "schedule">, O>>(
    options: O
  ): <A, R>(self: Effect.Effect<A, E, R>) => Effect.Retry.Return<R, E, A, O>
  <
    E,
    O extends Types.NoExcessProperties<
      Effect.Retry.Options<E> & {
        readonly schedule: Schedule.Schedule<any, E, any, any>
        readonly name?: string | undefined
      },
      O
    >
  >(
    options: O
  ): <A, R>(
    self: Effect.Effect<A, E, R> & (O extends { readonly name: string } ? unknown : Any)
  ) => Effect.Retry.Return<R | WorkflowEngine | WorkflowInstance, E, A, O>
  <A, E, R, O extends Types.NoExcessProperties<Omit<Effect.Retry.Options<E>, "schedule">, O>>(
    self: Effect.Effect<A, E, R>,
    options: O
  ): Effect.Retry.Return<R, E, A, O>
  <
    A,
    E,
    R,
    O extends Types.NoExcessProperties<
      Effect.Retry.Options<E> & {
        readonly schedule: Schedule.Schedule<any, E, any, any>
        readonly name?: string | undefined
      },
      O
    >
  >(
    self: Effect.Effect<A, E, R> & (O extends { readonly name: string } ? unknown : Any),
    options: O
  ): Effect.Retry.Return<R | WorkflowEngine | WorkflowInstance, E, A, O>
} = dual(
  2,
  (effect: Effect.Effect<any, any, any>, options: Effect.Retry.Options<any> & { readonly name?: string | undefined }) =>
    options.schedule ?
      retryDurable(effect, options, options.name ?? (effect as any as Any).name) :
      Effect.contextWith((context: Context.Context<never>) => {
        let attempt = 1
        return Effect.suspend(() => Effect.provideService(effect, CurrentAttempt, attempt++)).pipe(
          Effect.provideService(RetryingExecution, Context.getOrUndefined(context, internal.InstanceTag)?.executionId),
          Effect.retry(options)
        )
      })
)

const retryDurable = Effect.fnUntraced(function*(
  effect: Effect.Effect<any, any, any>,
  options: Effect.Retry.Options<any>,
  name: string
) {
  const instance = yield* internal.InstanceTag
  // Separate seeds prevent skipped draws on replay from shifting later steps.
  const step = yield* Effect.provideService(
    Schedule.toStep(buildFromOptions(options)),
    Random,
    seededRandom(`${instance.executionId}/Activity.retry/${name}`)
  )
  let meta = Schedule.CurrentMetadata.defaultValue()
  for (let attempt = 1;; attempt++) {
    const exit = yield* effect.pipe(
      Effect.provideService(CurrentAttempt, attempt),
      Effect.provideService(Schedule.CurrentMetadata, meta),
      Effect.provideService(RetryingExecution, instance.executionId),
      Effect.exit
    )
    if (Exit.isSuccess(exit)) return exit.value
    const error = findRecoverableError(exit.cause)
    if (Result.isFailure(error)) return yield* Effect.failCause(error.failure)
    const key = `Activity.retry/${name}/${attempt}`
    const now = yield* make({ name: key, success: Schema.Number, execute: Clock.currentTimeMillis })
    const next = yield* step(now, error.success).pipe(
      Effect.provideService(Random, seededRandom(`${instance.executionId}/${key}`)),
      Pull.catchDone(() => Effect.succeed(undefined))
    )
    if (next === undefined) return yield* exit
    const start = meta.attempt === 0 ? now : meta.start
    meta = {
      input: error.success,
      output: next[0],
      duration: next[1],
      attempt,
      start,
      now,
      elapsed: now - start,
      elapsedSincePrevious: meta.attempt === 0 ? 0 : now - meta.now
    }
    yield* DurableClock.sleep({ name: key, duration: next[1] })
  }
})

// Mulberry32 seeded with a hash of `seed`.
const seededRandom = (seed: string): RandomService.Random => {
  let state = Hash.string(seed)
  const nextDoubleUnsafe = () => {
    state = (state + 0x6D2B79F5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    nextDoubleUnsafe,
    nextIntUnsafe: () =>
      Math.floor(nextDoubleUnsafe() * (Number.MAX_SAFE_INTEGER - Number.MIN_SAFE_INTEGER + 1)) +
      Number.MIN_SAFE_INTEGER
  }
}

/**
 * Context reference containing the current activity retry attempt, defaulting
 * to `1`.
 *
 * @stability unstable
 * @category services
 * @since 4.0.0
 */
export const CurrentAttempt: Context.Reference<number> = internal.CurrentAttempt

/**
 * Computes a deterministic activity idempotency key from the current workflow
 * execution ID, the supplied name, and optionally the current attempt.
 *
 * @stability unstable
 * @category idempotency
 * @since 4.0.0
 */
export const idempotencyKey: (
  name: string,
  options?: {
    readonly includeAttempt?: boolean | undefined
  } | undefined
) => Effect.Effect<string, never, WorkflowInstance> = Effect.fnUntraced(function*(name: string, options?: {
  readonly includeAttempt?: boolean | undefined
}) {
  const instance = yield* internal.InstanceTag
  let key = `${instance.executionId}`
  if (options?.includeAttempt) {
    const attempt = yield* CurrentAttempt
    key += `-${attempt}`
  }
  key += `-${name}`
  return yield* makeHashDigest(key)
})

/**
 * Runs a non-empty collection of activities as a durable race and returns the
 * first completed success or failure using unioned success and error schemas.
 *
 * @stability unstable
 * @category racing
 * @since 4.0.0
 */
export const raceAll = <const Activities extends NonEmptyReadonlyArray<Any>>(
  name: string,
  activities: Activities
): Effect.Effect<
  Activities[number] extends Activity<infer _A, infer _E, infer _R> ? _A["Type"] : never,
  Activities[number] extends Activity<infer _A, infer _E, infer _R> ? _E["Type"] : never,
  | (Activities[number] extends Activity<infer Success, infer Error, infer R>
    ? Success["DecodingServices"] | Error["DecodingServices"] | R
    : never)
  | WorkflowEngine
  | WorkflowInstance
> =>
  DurableDeferred.raceAll({
    name: `Activity/${name}`,
    success: Schema.Union(
      activities.map((activity) => (activity as any).successSchema)
    ),
    error: Schema.Union(
      activities.map((activity) => (activity as any).errorSchema)
    ),
    effects: activities.map((activity) => (activity as any)) as any
  }) as any
