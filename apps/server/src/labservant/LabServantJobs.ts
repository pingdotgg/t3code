import {
  LABSERVANT_SUMMARY_ERROR_LIMIT,
  type LabServantJobDetail,
  type LabServantJobSummary,
  type LabServantOutputEvent,
  LabServantRefusal,
  type LabServantCommandError,
  isLabServantCommandError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantStore from "./LabServantStore.ts";
import { shorten, stripAnsi } from "./lib/redaction.ts";

/** A stop the user asked for, seen at the next checkpoint between steps. */
export class LabServantJobStopped extends Schema.TaggedError<LabServantJobStopped>()(
  "LabServantJobStopped",
  {},
) {
  override get message(): string {
    return "Stopped after the previous step. Setup can be resumed.";
  }
}

export type LabServantJobError =
  | LabServantRefusal
  | LabServantCommandError
  | LabServantJobStopped
  | LabServantStore.LabServantStoreError;

export interface JobMeta {
  readonly kind: string;
  readonly title: string;
  /** Can stop between steps (setup); resumes later. */
  readonly cancellable?: boolean;
  /** Can be interrupted mid-command (tests, tools). */
  readonly interruptible?: boolean;
}

export interface StepHandle {
  /** Appends live command output to the step; it is redacted here. */
  readonly output: (chunk: string) => Effect.Effect<void>;
  /** A short status line such as copy progress; kept in memory only. */
  readonly detail: (text: string) => Effect.Effect<void>;
}

export interface StepOptions {
  /**
   * Setup step key for the job's environment. Completed keys are skipped when setup
   * resumes, and each completion is on disk before the next step starts.
   */
  readonly setupKey?: string;
  /** A failure is recorded on the step but does not fail the job. */
  readonly optional?: boolean;
  /**
   * Runs even after a stop and cannot be interrupted, for cleanup such as returning a
   * checkout to master. Put it in `Effect.ensuring` so it also runs after an interruption.
   */
  readonly always?: boolean;
}

export interface JobContext {
  readonly jobId: string;
  readonly target: string;
  readonly step: <A, E, R>(
    message: string,
    run: (handle: StepHandle) => Effect.Effect<A, E, R>,
    options?: StepOptions,
  ) => Effect.Effect<
    A | undefined,
    E | LabServantJobStopped | LabServantRefusal | LabServantStore.LabServantStoreError,
    R
  >;
  /** Runs independent work at the same time; fails with the first failure after all settle. */
  readonly parallel: <E, R>(
    effects: Iterable<Effect.Effect<unknown, E, R>>,
  ) => Effect.Effect<void, E, R>;
  readonly summary: (text: string) => Effect.Effect<void>;
  /** Fails when a stop was requested, so the job ends between steps. */
  readonly checkpoint: Effect.Effect<void, LabServantJobStopped>;
}

const OUTPUT_LIMIT = 200_000;
const REPLAY_LIMIT = 64 * 1024;
const APPEND_LIMIT = 16 * 1024;
const APPEND_EVERY = "100 millis";
const JOB_ERROR_LIMIT = 6000;

type OutputSignal =
  | { readonly step: number; readonly text: string }
  | { readonly step: number; readonly end: true };

interface LiveJob {
  readonly outputs: string[];
  readonly signals: PubSub.PubSub<OutputSignal>;
  readonly done: Deferred.Deferred<void>;
}

const isActive = (job: LabServantStore.StoredJob) =>
  job.status === "running" || job.status === "queued";

/** A job as clients list it: no step output, a bounded error. */
export function toJobSummary(job: LabServantStore.StoredJob): LabServantJobSummary {
  const index = job.steps.findLastIndex((step) => step.status === "running");
  const current = index === -1 ? undefined : job.steps[index]!;
  return {
    id: job.id,
    target: job.environmentId,
    kind: job.kind ?? "job",
    title: job.title,
    status: job.status,
    createdAt: job.createdAt,
    ...(job.startedAt === undefined ? {} : { startedAt: job.startedAt }),
    ...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
    ...(job.summary === undefined ? {} : { summary: job.summary }),
    ...(job.error === undefined
      ? {}
      : {
          error:
            job.error.length <= LABSERVANT_SUMMARY_ERROR_LIMIT
              ? job.error
              : `${job.error.slice(0, LABSERVANT_SUMMARY_ERROR_LIMIT - 1)}…`,
        }),
    ...(current === undefined
      ? {}
      : {
          currentStep: {
            index,
            message: current.message,
            ...(current.detail === undefined ? {} : { detail: current.detail }),
          },
        }),
    stepCount: job.steps.length,
    cancellable: job.cancellable === true,
    interruptible: job.interruptible === true,
  };
}

const tail = (text: string, limit: number) => (text.length > limit ? text.slice(-limit) : text);

function splitText(text: string, size: number): ReadonlyArray<string> {
  const parts: string[] = [];
  for (let index = 0; index < text.length; index += size)
    parts.push(text.slice(index, index + size));
  return parts;
}

export class LabServantJobs extends Context.Service<
  LabServantJobs,
  {
    /** Starts a job; refuses `busy` while the target already has one. */
    readonly enqueue: <R>(
      target: string,
      meta: JobMeta,
      program: (ctx: JobContext) => Effect.Effect<void, LabServantJobError, R>,
    ) => Effect.Effect<LabServantJobSummary, LabServantRefusal, R>;
    readonly stop: (jobId: string) => Effect.Effect<LabServantJobSummary, LabServantRefusal>;
    readonly active: (
      target: string,
    ) => Effect.Effect<Option.Option<LabServantJobSummary>, LabServantRefusal>;
    /** Waits until the job ends or the timeout passes, then returns its summary. */
    readonly wait: (
      jobId: string,
      timeout: Duration.Input,
    ) => Effect.Effect<LabServantJobSummary, LabServantRefusal>;
    /** Accepts a full id or a prefix of at least six characters. */
    readonly detail: (
      jobId: string,
      options?: { readonly output?: boolean },
    ) => Effect.Effect<LabServantJobDetail, LabServantRefusal>;
    /** Limits work that shares a resource (the source checkout, heavy copies) across targets. */
    readonly lock: <A, E, R>(
      name: string,
      limit: number,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** A step's output: the last 64 KB, then appends every 100 ms (≤16 KB each) until it ends. */
    readonly output: (
      jobId: string,
      step: number,
    ) => Stream.Stream<LabServantOutputEvent, LabServantRefusal>;
    /** Every job as it finishes. */
    readonly subscribeFinished: Effect.Effect<
      Stream.Stream<LabServantJobSummary>,
      never,
      Scope.Scope
    >;
    readonly hasActive: Effect.Effect<boolean>;
    /** Waits until no job is running. */
    readonly awaitIdle: Effect.Effect<void>;
  }
>()("t3/labservant/LabServantJobs") {}

const make = Effect.gen(function* () {
  const store = yield* LabServantStore.LabServantStore;
  const exec = yield* LabServantExec.LabServantExec;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const fibers = yield* FiberMap.make<string, void, never>();
  const finished = yield* PubSub.unbounded<LabServantJobSummary>();
  const live = new Map<string, LiveJob>();
  const locks = new Map<string, Semaphore.Semaphore>();

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const scrub = (text: string) => exec.redactor.scrub(text);
  const touch = (job: LabServantStore.StoredJob, environments: ReadonlyArray<string> = []) =>
    store.update({ jobs: [job.id], environments }, () => undefined).pipe(Effect.ignore);

  const findJob = (jobId: string) =>
    store.read.pipe(
      Effect.flatMap((state) => {
        const job =
          state.jobs.find((candidate) => candidate.id === jobId) ??
          (jobId.length >= 6
            ? state.jobs.find((candidate) => candidate.id.startsWith(jobId))
            : undefined);
        return job === undefined
          ? Effect.fail(new LabServantRefusal({ reason: "not-found" }))
          : Effect.succeed(job);
      }),
    );

  const errorText = (cause: Cause.Cause<LabServantJobError>): string => {
    const error = Cause.findErrorOption(cause);
    if (Option.isSome(error)) {
      const value = error.value;
      return value._tag === "LabServantCommandError" && value.output !== ""
        ? `${value.message}: ${value.output}`
        : value.message;
    }
    return Cause.hasInterruptsOnly(cause) ? "Stopped." : `Unexpected error: ${Cause.pretty(cause)}`;
  };

  const makeContext = (job: LabServantStore.StoredJob, entry: LiveJob): JobContext => {
    const checkpoint = Effect.suspend(() =>
      job.cancelRequested === true ? Effect.fail(new LabServantJobStopped()) : Effect.void,
    );

    const step = Effect.fn("LabServantJobs.step")(function* <A, E, R>(
      message: string,
      run: (handle: StepHandle) => Effect.Effect<A, E, R>,
      options: StepOptions = {},
    ): Effect.fn.Return<
      A | undefined,
      E | LabServantJobStopped | LabServantRefusal | LabServantStore.LabServantStoreError,
      R
    > {
      const state = yield* store.read;
      const env = state.environments.find((candidate) => candidate.id === job.environmentId);
      if (options.setupKey !== undefined && env?.setup?.completed.includes(options.setupKey))
        return undefined;
      if (options.always !== true) yield* checkpoint;
      const record: LabServantStore.StoredStep = {
        message,
        time: yield* nowIso,
        status: "running",
      };
      const index = job.steps.push(record) - 1;
      entry.outputs[index] = "";
      yield* touch(job);
      const handle: StepHandle = {
        output: (chunk) =>
          Effect.suspend(() => {
            const clean = scrub(chunk);
            entry.outputs[index] = tail((entry.outputs[index] ?? "") + clean, OUTPUT_LIMIT);
            return PubSub.publish(entry.signals, { step: index, text: clean });
          }),
        detail: (text) =>
          Effect.suspend(() => {
            record.detail = text;
            return touch(job);
          }),
      };
      // Shares the step's span.
      const finish = Effect.fnUntraced(function* (
        status: LabServantStore.StoredStepStatus,
        extra = "",
      ) {
        const output = entry.outputs[index] ?? "";
        const combined = extra === "" ? output : `${output}${output ? "\n" : ""}${extra}`;
        entry.outputs[index] = tail(combined, OUTPUT_LIMIT);
        record.status = status;
        record.finishedAt = yield* nowIso;
        delete record.detail;
        if (entry.outputs[index] !== "") record.output = entry.outputs[index];
        yield* PubSub.publish(entry.signals, { step: index, end: true });
        yield* touch(job);
      });
      const body = options.always === true ? Effect.uninterruptible(run(handle)) : run(handle);
      // An interruption ends this generator too, so the step is closed on the way out.
      const exit = yield* body.pipe(
        Effect.onInterrupt(() => finish("failed")),
        Effect.exit,
      );
      if (Exit.isSuccess(exit)) {
        const result = exit.value;
        if (typeof result === "string" && result.trim() !== "" && entry.outputs[index] === "")
          entry.outputs[index] = tail(scrub(result), OUTPUT_LIMIT);
        yield* finish("done");
        if (options.setupKey !== undefined && env !== undefined) {
          const key = options.setupKey;
          yield* store.commit({ environments: [env.id] }, () => {
            env.setup ??= { completed: [] };
            env.setup.completed.push(key);
          });
        }
        return result;
      }
      const failure = Cause.findErrorOption(exit.cause);
      const commandOutput =
        Option.isSome(failure) &&
        isLabServantCommandError(failure.value) &&
        entry.outputs[index] === ""
          ? failure.value.output
          : "";
      if (options.optional === true && Option.isSome(failure) && !Cause.hasInterrupts(exit.cause)) {
        const reason = scrub(
          stripAnsi(failure.value instanceof Error ? failure.value.message : String(failure.value)),
        );
        yield* finish("failed", [commandOutput, reason].filter(Boolean).join("\n"));
        return undefined;
      }
      yield* finish("failed", commandOutput);
      return yield* Effect.failCause(exit.cause);
    });

    return {
      jobId: job.id,
      target: job.environmentId,
      step,
      parallel: (effects) =>
        Effect.forEach(effects, Effect.exit, { concurrency: "unbounded" }).pipe(
          Effect.flatMap((exits) => {
            const failed = exits.find(Exit.isFailure);
            return failed === undefined ? Effect.void : failed;
          }),
          Effect.asVoid,
        ),
      summary: (text) =>
        Effect.sync(() => {
          job.summary = text;
        }),
      checkpoint,
    };
  };

  const settle = Effect.fn("LabServantJobs.settle")(function* (
    job: LabServantStore.StoredJob,
    entry: LiveJob,
    exit: Exit.Exit<void, LabServantJobError>,
  ) {
    const now = yield* nowIso;
    let environments: ReadonlyArray<string> = [];
    if (Exit.isSuccess(exit)) job.status = "done";
    else {
      const stopped =
        Cause.hasInterruptsOnly(exit.cause) ||
        Option.exists(
          Cause.findErrorOption(exit.cause),
          (error) => error._tag === "LabServantJobStopped",
        );
      if (stopped && job.cancelRequested !== true) {
        // Interrupted without a stop request: the server is shutting down.
        const state = yield* store.read.pipe(Effect.option);
        if (Option.isSome(state))
          environments =
            LabServantStore.recoverInterruptedJobs(
              state.value,
              now,
              (candidate) => candidate === job,
            ).environments ?? [];
      } else {
        job.status = stopped ? "cancelled" : "failed";
        job.error = shorten(scrub(stripAnsi(errorText(exit.cause))).trim(), JOB_ERROR_LIMIT);
      }
    }
    job.finishedAt ??= now;
    for (const step of job.steps)
      if (step.status === "running") {
        step.status = "failed";
        step.finishedAt = now;
        delete step.detail;
      }
    for (const [index, output] of entry.outputs.entries()) {
      const record = job.steps[index];
      if (record !== undefined && output !== "") record.output = output;
      yield* PubSub.publish(entry.signals, { step: index, end: true });
    }
    live.delete(job.id);
    yield* store.update({ jobs: [job.id], environments }, () => undefined).pipe(Effect.ignore);
    yield* store.flush.pipe(
      Effect.catchTags({
        LabServantStoreError: (error) => Effect.logWarning(error.message, error.cause),
      }),
    );
    yield* Deferred.succeed(entry.done, undefined);
    yield* PubSub.publish(finished, toJobSummary(job));
  });

  const enqueue = Effect.fn("LabServantJobs.enqueue")(function* <R>(
    target: string,
    meta: JobMeta,
    program: (ctx: JobContext) => Effect.Effect<void, LabServantJobError, R>,
  ) {
    yield* Effect.annotateCurrentSpan("labservant.job_kind", meta.kind);
    const state = yield* store.read;
    if (state.jobs.some((job) => job.environmentId === target && isActive(job)))
      return yield* new LabServantRefusal({ reason: "busy" });
    const job: LabServantStore.StoredJob = {
      id: yield* random.uuidV4(),
      environmentId: target,
      kind: meta.kind,
      title: meta.title,
      status: "queued",
      createdAt: yield* nowIso,
      steps: [],
      ...(meta.cancellable === undefined ? {} : { cancellable: meta.cancellable }),
      ...(meta.interruptible === undefined ? {} : { interruptible: meta.interruptible }),
    };
    const entry: LiveJob = {
      outputs: [],
      signals: yield* PubSub.unbounded<OutputSignal>(),
      done: yield* Deferred.make<void>(),
    };
    live.set(job.id, entry);
    yield* store.update({ jobs: [job.id] }, (value) => {
      value.jobs.push(job);
    });
    const run = Effect.gen(function* () {
      job.status = "running";
      job.startedAt = yield* nowIso;
      yield* touch(job);
      return yield* program(makeContext(job, entry));
    }).pipe(
      Effect.onExit((exit) => settle(job, entry, exit)),
      Effect.ignore,
    );
    yield* FiberMap.run(fibers, job.id, run, { startImmediately: true });
    return toJobSummary(job);
  });

  const stop = Effect.fn("LabServantJobs.stop")(function* (jobId: string) {
    const job = yield* findJob(jobId);
    if (!isActive(job) || !(job.cancellable === true || job.interruptible === true))
      return yield* new LabServantRefusal({ reason: "cannot-stop" });
    job.cancelRequested = true;
    yield* touch(job);
    if (job.interruptible === true || job.status === "queued") {
      const fiber = yield* FiberMap.get(fibers, job.id);
      // Interrupting waits for `always` steps; the caller gets its answer now.
      if (Option.isSome(fiber)) yield* Fiber.interrupt(fiber.value).pipe(Effect.forkIn(scope));
    }
    return toJobSummary(job);
  });

  const active = Effect.fn("LabServantJobs.active")(function* (target: string) {
    const state = yield* store.read;
    const job = state.jobs.find(
      (candidate) => candidate.environmentId === target && isActive(candidate),
    );
    return job === undefined ? Option.none() : Option.some(toJobSummary(job));
  });

  const wait = Effect.fn("LabServantJobs.wait")(function* (jobId: string, timeout: Duration.Input) {
    const job = yield* findJob(jobId);
    const entry = live.get(job.id);
    if (entry !== undefined) yield* Deferred.await(entry.done).pipe(Effect.timeoutOption(timeout));
    return toJobSummary(job);
  });

  const detail = Effect.fn("LabServantJobs.detail")(function* (
    jobId: string,
    options: { readonly output?: boolean } = {},
  ) {
    const job = yield* findJob(jobId);
    const entry = live.get(job.id);
    return {
      ...toJobSummary(job),
      ...(job.error === undefined ? {} : { error: job.error }),
      steps: job.steps.map((step, index) => {
        const output = entry?.outputs[index] ?? step.output ?? "";
        return {
          message: step.message,
          status: step.status ?? "done",
          time: step.time,
          ...(step.finishedAt === undefined ? {} : { finishedAt: step.finishedAt }),
          outputSize: output.length,
          ...(options.output === true ? { output: tail(output, REPLAY_LIMIT) } : {}),
        };
      }),
    } satisfies LabServantJobDetail;
  });

  const lock = <A, E, R>(name: string, limit: number, effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      let semaphore = locks.get(name);
      if (semaphore === undefined) {
        semaphore = Semaphore.makeUnsafe(limit);
        locks.set(name, semaphore);
      }
      return semaphore.withPermits(1)(effect);
    });

  const output = (
    jobId: string,
    step: number,
  ): Stream.Stream<LabServantOutputEvent, LabServantRefusal> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const job = yield* findJob(jobId);
        const entry = live.get(job.id);
        const record = job.steps[step];
        if (entry === undefined || (record !== undefined && record.status !== "running")) {
          const text = entry?.outputs[step] ?? record?.output ?? "";
          const replay: LabServantOutputEvent = { _tag: "replay", text: tail(text, REPLAY_LIMIT) };
          return Stream.make(replay);
        }
        // Subscribe before reading the buffer so nothing falls between the two.
        const subscription = yield* PubSub.subscribe(entry.signals);
        const replay: LabServantOutputEvent = {
          _tag: "replay",
          text: tail(entry.outputs[step] ?? "", REPLAY_LIMIT),
        };
        const appends = Stream.fromSubscription(subscription).pipe(
          Stream.filter((signal) => signal.step === step),
          Stream.takeUntil((signal) => "end" in signal),
          Stream.map((signal) => ("text" in signal ? signal.text : "")),
          Stream.filter((text) => text !== ""),
          Stream.groupedWithin(Number.MAX_SAFE_INTEGER, APPEND_EVERY),
          Stream.map((texts) => splitText(texts.join(""), APPEND_LIMIT)),
          Stream.flattenIterable,
          Stream.map((text): LabServantOutputEvent => ({ _tag: "append", text })),
        );
        return Stream.concat(Stream.make(replay), appends);
      }),
    );

  return LabServantJobs.of({
    enqueue,
    stop,
    active,
    wait,
    detail,
    lock,
    output,
    subscribeFinished: PubSub.subscribe(finished).pipe(Effect.map(Stream.fromSubscription)),
    hasActive: FiberMap.size(fibers).pipe(Effect.map((size) => size > 0)),
    awaitIdle: FiberMap.awaitEmpty(fibers),
  });
});

export const layer = Layer.effect(LabServantJobs, make);
