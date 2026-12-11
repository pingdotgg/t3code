import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { withoutParentSpan } from "../serverActivation.ts";

const MAX_EVENTS = 64;
const MAX_BYTES = 1024 * 1024;
// While another write waits, a shared transaction stops taking jobs after this long.
const MAX_HOLD_NANOS = 100_000_000n;
// A stream waiting this long ranks like a main thread, so subagents cannot starve.
const STARVATION_MILLIS = 30_000;
// Bounds snapshots held across stream queues; a full backlog makes streams wait to read more.
const MAX_QUEUED = MAX_EVENTS * 2;
// Coalesce back-to-back streaming updates across threads before opening the next commit.
const COALESCE_WINDOW_MS = 30;
const encodeQueue = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const enabled = Config.Boolean("T3CODE_PROVIDER_COMMIT_BATCHING").pipe(
  Config.withDefault(true),
  Effect.orDie,
);

type Snapshot =
  | {
      readonly type: "node.updated";
      readonly node: { readonly id: string; readonly threadId: string };
    }
  | {
      readonly type: "message.updated";
      readonly message: {
        readonly id: string;
        readonly threadId: string;
        readonly role?: unknown;
        readonly text?: unknown;
        readonly streaming?: boolean;
      };
    }
  | {
      readonly type: "turn_item.updated";
      readonly turnItem: {
        readonly id: string;
        readonly threadId: string;
        readonly type?: unknown;
        readonly text?: unknown;
        readonly streaming?: boolean;
      };
    }
  | {
      readonly type: "plan.updated";
      readonly plan: { readonly id: string; readonly threadId: string };
    };
const isSnapshot = (event: { readonly type: string }): event is Snapshot =>
  event.type === "node.updated" ||
  event.type === "message.updated" ||
  event.type === "turn_item.updated" ||
  event.type === "plan.updated";
const isFinalSnapshot = (event: Snapshot): boolean =>
  (event.type === "message.updated" && event.message.streaming === false) ||
  (event.type === "turn_item.updated" && event.turnItem.streaming === false);
const isLeadingRootAssistantText = (
  event: Snapshot,
  priority: StreamPriority | undefined,
): boolean => {
  if (priority === undefined || priority.delegated) return false;
  if (event.type === "message.updated") {
    return (
      event.message.threadId === priority.threadId &&
      event.message.role === "assistant" &&
      typeof event.message.text === "string" &&
      event.message.text.trim().length > 0
    );
  }
  if (event.type === "turn_item.updated") {
    return (
      event.turnItem.threadId === priority.threadId &&
      event.turnItem.type === "assistant_message" &&
      typeof event.turnItem.text === "string" &&
      event.turnItem.text.trim().length > 0
    );
  }
  return false;
};
const snapshotEntity = (event: Snapshot) => {
  const entity =
    event.type === "node.updated"
      ? event.node
      : event.type === "message.updated"
        ? event.message
        : event.type === "turn_item.updated"
          ? event.turnItem
          : event.plan;
  return { key: `${event.type}:${entity.id}`, threadId: entity.threadId };
};

/** Who a provider stream writes for; ranks its snapshots against other streams'. */
export interface StreamPriority {
  readonly threadId: string;
  /** A subagent or delegated task, which yields to main threads. */
  readonly delegated: boolean;
}

export class CommitBatchError extends Schema.TaggedError<CommitBatchError>()("CommitBatchError", {
  cause: Schema.Defect(),
}) {}
export const isCommitBatchError = Schema.is(CommitBatchError);

interface StreamState {
  readonly owner: { active: boolean };
  readonly priority: StreamPriority | undefined;
  /** Queued snapshots not yet taken into a batch, in stream order (already coalesced in-place). */
  readonly jobs: Array<Job>;
  /** Monotonic per-stream enqueue sequence used for O(1) first-appearance-preserving coalescing. */
  nextSeq: number;
  /** Highest sequence number at which a new entity key first appeared in the current queued window. */
  lastNewKeySeq: number;
  /** Keys currently or previously seen in the active queued window; cleared when `jobs` drains. */
  readonly firstSeenKeys: Set<string>;
  /** Latest queued job per entity key in `jobs`; cleared when `jobs` drains. */
  readonly latestByKey: Map<string, Job>;
  unsettled: number;
  servedAt: number;
  /** A control, failure or EOF of this stream waits for its queued snapshots. */
  finishing: boolean;
}
interface Job {
  readonly stream: StreamState;
  /** Still in its stream's queue, holding one of the backlog's `MAX_QUEUED` slots. */
  queued: boolean;
  readonly seq: number;
  readonly key: string;
  readonly threadId: string;
  queuedAt: number;
  readonly bytes: number;
  urgent: boolean;
  /** Cleared once superseded in-place so older snapshot closures and caller contexts can be GC'd. */
  execute: Effect.Effect<void, CommitBatchError> | undefined;
  readonly superseded: Array<Job>;
  readonly settle: (
    exit: Exit.Exit<void, CommitBatchError>,
    preserveFailure: boolean,
  ) => Effect.Effect<void>;
  /** Settles a job a later snapshot of the same entity replaced, with that snapshot's outcome. */
  readonly skip: (exit: Exit.Exit<void, CommitBatchError>) => Effect.Effect<void>;
  readonly cancel: Effect.Effect<void>;
  readonly settled: Effect.Effect<void>;
}
interface Unit {
  readonly job: Job;
  readonly superseded: ReadonlyArray<Job>;
}
interface Batch {
  readonly units: ReadonlyArray<Unit>;
  readonly reason: "ready" | "limit";
  readonly dequeued: number;
}

function resetStreamCoalesceIndex(stream: StreamState): void {
  stream.lastNewKeySeq = -1;
  stream.firstSeenKeys.clear();
  stream.latestByKey.clear();
}

const CurrentWorker = Context.Reference<number | undefined>(
  "t3/ProviderCommitBatch/CurrentWorker",
  {
    defaultValue: () => undefined,
  },
);

export const make = Effect.fn("ProviderCommitBatch.make")(function* (
  commit: (work: Effect.Effect<void, CommitBatchError>) => Effect.Effect<void, CommitBatchError>,
  enabled: boolean,
  isolate: (
    work: Effect.Effect<void, CommitBatchError>,
  ) => Effect.Effect<void, CommitBatchError> = (work) => work,
  /** Whether a client has the thread open; its streams rank first. */
  isViewed: (threadId: string) => boolean = () => false,
) {
  const wake = yield* Queue.sliding<void>(1);
  const backlog = yield* Semaphore.make(MAX_QUEUED);
  const streams = new Set<StreamState>();
  const pending = new Set<Job>();
  let closed = false;
  let servings = 0;
  let queuedCount = 0;
  let queuedBytes = 0;
  let urgentCount = 0;
  let lastCommitFinishedAt = -COALESCE_WINDOW_MS;
  let wakeCoalesce: (() => void) | undefined;
  // Tracks message/turn-item keys whose leading-edge update already bypassed coalescing.
  const seenLeadingSnapshotKeys = new Set<string>();
  const flushCoalesceNow = () => {
    const notify = wakeCoalesce;
    wakeCoalesce = undefined;
    notify?.();
  };
  // The snapshots each unfinished `barrier` write waits on.
  const waitingWrites = new Set<ReadonlySet<Job>>();
  const shouldFlushImmediately = () => {
    if (
      closed ||
      waitingWrites.size > 0 ||
      urgentCount > 0 ||
      queuedCount >= MAX_EVENTS ||
      queuedBytes >= MAX_BYTES
    ) {
      return true;
    }
    for (const stream of streams) {
      if (stream.finishing && stream.jobs.length > 0) return true;
    }
    return false;
  };
  const waitCoalesceWindow = Effect.fnUntraced(function* (delayMs: number) {
    if (shouldFlushImmediately()) return;
    const signal = yield* Deferred.make<void>();
    const finish = () => {
      if (wakeCoalesce === finish) wakeCoalesce = undefined;
      Deferred.doneUnsafe(signal, Exit.void);
    };
    wakeCoalesce = finish;
    yield* Effect.raceFirst(Deferred.await(signal), Effect.sleep(Duration.millis(delayMs))).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (wakeCoalesce === finish) wakeCoalesce = undefined;
        }),
      ),
    );
  });
  const shutdown = Effect.gen(function* () {
    closed = true;
    seenLeadingSnapshotKeys.clear();
    flushCoalesceNow();
    yield* Queue.shutdown(wake);
    for (const job of pending) yield* job.cancel;
    yield* backlog.releaseAll;
  });
  yield* Effect.addFinalizer(() => shutdown);
  // These helpers run once per raw event; the shared transaction owns the tracing span.
  const enqueue = Effect.fnUntraced(function* <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    stream: StreamState,
    entity: { readonly key: string; readonly threadId: string },
    bytes: number,
    urgent: boolean,
    skipped: A,
  ) {
    const caller = yield* Effect.context<R>();
    const reply = yield* Deferred.make<A, E | CommitBatchError>();
    let ownFailure: Cause.Cause<E> | undefined;
    let result: A;
    const release = () => {
      if (pending.delete(job)) stream.unsettled--;
    };
    const job: Job = {
      stream,
      queued: false,
      seq: -1,
      key: entity.key,
      threadId: entity.threadId,
      queuedAt: yield* Clock.currentTimeMillis,
      bytes,
      urgent,
      execute: effect.pipe(
        Effect.tapCause((cause) =>
          Effect.sync(() => {
            ownFailure = cause;
          }),
        ),
        Effect.mapError((cause) => new CommitBatchError({ cause })),
        Effect.provideContext(caller),
        Effect.tap((value) =>
          Effect.sync(() => {
            result = value;
          }),
        ),
        Effect.asVoid,
      ),
      superseded: [],
      settle: Effect.fnUntraced(function* (
        exit: Exit.Exit<void, CommitBatchError>,
        preserveFailure: boolean,
      ) {
        release();
        job.execute = undefined;
        if (Exit.isFailure(exit)) {
          stream.owner.active = false;
          yield* Deferred.failCause(
            reply,
            preserveFailure && ownFailure !== undefined ? ownFailure : exit.cause,
          );
        } else yield* Deferred.succeed(reply, result);
      }),
      skip: (exit) =>
        Exit.isFailure(exit)
          ? job.settle(exit, false)
          : Effect.suspend(() => {
              release();
              job.execute = undefined;
              return Deferred.succeed(reply, skipped);
            }),
      cancel: Effect.suspend(() => {
        release();
        job.execute = undefined;
        const dequeued = job.queued;
        job.queued = false;
        if (dequeued) {
          queuedCount -= 1;
          queuedBytes -= job.bytes;
          if (job.urgent) urgentCount -= 1;
        }
        return Deferred.interrupt(reply).pipe(
          Effect.andThen(dequeued ? backlog.release(1) : Effect.void),
        );
      }),
      settled: Deferred.await(reply).pipe(Effect.exit, Effect.asVoid),
    };
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        if (closed) return yield* Deferred.interrupt(reply);
        // Snapshots carry an entity's full state: if an earlier queued snapshot for this entity has
        // no new entity's first appearance after it, replace it in-place and reuse its backlog slot
        // so repeated streaming deltas never retain older snapshot closures or stall the backlog.
        const existing = stream.latestByKey.get(entity.key);
        if (existing !== undefined && existing.queued && stream.lastNewKeySeq <= existing.seq) {
          const existingIndex = stream.jobs.indexOf(existing);
          if (existingIndex >= 0) {
            const seq = stream.nextSeq++;
            (job as { seq: number }).seq = seq;
            job.queuedAt = Math.min(existing.queuedAt, job.queuedAt);
            existing.queued = false;
            existing.execute = undefined;
            queuedBytes += job.bytes - existing.bytes;
            if (existing.urgent && !job.urgent) {
              job.urgent = true;
            } else if (!existing.urgent && job.urgent) {
              urgentCount += 1;
            }
            if (existing.superseded.length > 0) {
              job.superseded.push(...existing.superseded);
              existing.superseded.length = 0;
            }
            job.superseded.push(existing);
            job.queued = true;
            pending.add(job);
            stream.unsettled++;
            stream.jobs.splice(existingIndex, 1);
            stream.jobs.push(job);
            stream.latestByKey.set(entity.key, job);
            if (shouldFlushImmediately()) flushCoalesceNow();
            yield* Queue.offer(wake, undefined);
            return;
          }
        }
        yield* restore(backlog.take(1));
        if (closed) {
          yield* backlog.release(1);
          return yield* Deferred.interrupt(reply);
        }
        const seq = stream.nextSeq++;
        (job as { seq: number }).seq = seq;
        job.queued = true;
        queuedCount += 1;
        queuedBytes += job.bytes;
        if (job.urgent) urgentCount += 1;
        pending.add(job);
        stream.unsettled++;
        if (!stream.firstSeenKeys.has(entity.key)) {
          stream.firstSeenKeys.add(entity.key);
          stream.lastNewKeySeq = seq;
        }
        stream.latestByKey.set(entity.key, job);
        stream.jobs.push(job);
        if (shouldFlushImmediately()) flushCoalesceNow();
        yield* Queue.offer(wake, undefined);
      }),
    );
    return Deferred.await(reply);
  });
  const rank = (stream: StreamState, now: number) => {
    const tier =
      stream.priority === undefined
        ? 1
        : isViewed(stream.priority.threadId)
          ? 0
          : stream.priority.delegated
            ? 2
            : 1;
    const starved = now - stream.jobs[0]!.queuedAt >= STARVATION_MILLIS;
    return [starved ? Math.min(tier, 1) : tier, stream.finishing ? 0 : 1, stream.servedAt];
  };
  // Viewed streams first, then main threads, then subagents; within a tier, streams finishing a
  // control first, then the stream served longest ago.
  const nextBatch = (now: number): Batch | undefined => {
    const ready = Array.from(streams, (stream) =>
      stream.jobs.length === 0 ? [] : [{ stream, rank: rank(stream, now) }],
    )
      .flat()
      .sort((left, right) => {
        for (let index = 0; index < left.rank.length; index++) {
          const order = left.rank[index]! - right.rank[index]!;
          if (order !== 0) return order;
        }
        return 0;
      });
    if (ready.length === 0) return undefined;
    const units: Array<Unit> = [];
    let bytes = 0;
    let dequeued = 0;
    let reason: Batch["reason"] = "ready";
    for (const { stream } of ready) {
      let take = 0;
      while (take < stream.jobs.length && take < MAX_EVENTS - units.length) {
        const next = stream.jobs[take]!.bytes;
        if (units.length + take > 0 && bytes + next > MAX_BYTES) break;
        bytes += next;
        take++;
      }
      if (take < stream.jobs.length) reason = "limit";
      if (take === 0) break;
      const taken = stream.jobs.splice(0, take);
      for (const job of taken) {
        job.queued = false;
        queuedCount -= 1;
        queuedBytes -= job.bytes;
        if (job.urgent) urgentCount -= 1;
        if (stream.latestByKey.get(job.key) === job) {
          stream.latestByKey.delete(job.key);
        }
      }
      if (stream.jobs.length === 0) {
        resetStreamCoalesceIndex(stream);
      }
      dequeued += take;
      for (const job of taken) {
        units.push({ job, superseded: job.superseded });
      }
      stream.servedAt = ++servings;
      if (units.length >= MAX_EVENTS || bytes >= MAX_BYTES) break;
    }
    return { units, reason, dequeued };
  };
  // Commits a prefix of `units` in one transaction and returns how many it took.
  const commitPrefix = (units: ReadonlyArray<Unit>, reason: Batch["reason"]) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const outcomes = new Map<Job, Exit.Exit<void, CommitBatchError>>();
        let taken = 0;
        const work = Effect.gen(function* () {
          // A retried transaction runs this again from the first unit.
          outcomes.clear();
          taken = 0;
          const startedAt = yield* Clock.monotonicTimeNanos;
          for (const { job, superseded } of units) {
            // Cutting only helps a write that needs none of the units still to run.
            if (
              taken > 0 &&
              waitingWrites.size > 0 &&
              (yield* Clock.monotonicTimeNanos) - startedAt >= MAX_HOLD_NANOS &&
              Array.from(waitingWrites).some((jobs) =>
                units
                  .slice(taken)
                  .every(
                    (unit) => !jobs.has(unit.job) && !unit.superseded.some((j) => jobs.has(j)),
                  ),
              )
            )
              return;
            taken++;
            if (!job.stream.owner.active) {
              yield* job.cancel;
              for (const replaced of superseded) yield* replaced.cancel;
              continue;
            }
            const execute = job.execute;
            const outcome =
              execute === undefined
                ? Exit.void
                : yield* (units.length > 1 ? isolate(execute) : execute).pipe(Effect.exit);
            outcomes.set(job, outcome);
            if (Exit.isFailure(outcome)) {
              job.stream.owner.active = false;
              if (units.length === 1) return yield* Effect.failCause(outcome.cause);
            }
          }
        });
        const exit = yield* restore(
          commit(work).pipe(Effect.provideService(CurrentWorker, yield* Effect.fiberId)),
        ).pipe(Effect.exit);
        const committed = taken === 0 ? units : units.slice(0, taken);
        const jobs = committed.flatMap((unit) => [unit.job, ...unit.superseded]);
        yield* Effect.annotateCurrentSpan({
          "orchestration_v2.work_item_count": committed.length,
          "orchestration_v2.coalesced_work_item_count": jobs.length - committed.length,
          "orchestration_v2.deferred_work_item_count": units.length - committed.length,
          "orchestration_v2.consumer_count": new Set(jobs.map((job) => job.stream)).size,
          "orchestration_v2.raw_json_bytes": jobs.reduce((bytes, job) => bytes + job.bytes, 0),
          "orchestration_v2.batch_flush_reason": reason,
          "orchestration_v2.backlog_batching": true,
          "orchestration_v2.batch_wait_ms":
            (yield* Clock.currentTimeMillis) - Math.min(...jobs.map((job) => job.queuedAt)),
        });
        for (const { job, superseded } of committed) {
          const outcome = outcomes.get(job) ?? Exit.void;
          const final = Exit.isSuccess(exit) ? outcome : exit;
          yield* job.settle(
            final,
            Exit.isSuccess(exit) ||
              (Exit.isFailure(exit) &&
                Exit.isFailure(outcome) &&
                Cause.squash(exit.cause) === Cause.squash(outcome.cause)),
          );
          for (const replaced of superseded) yield* replaced.skip(final);
        }
        return committed.length;
      }),
    ).pipe(Effect.withSpan("orchestrationV2.ProviderCommitBatch.flush"));
  if (enabled) {
    yield* Effect.forever(
      Effect.gen(function* () {
        if (queuedCount === 0) {
          yield* Queue.take(wake);
          if (queuedCount === 0) return;
        }
        const clockNow = yield* Clock.currentTimeMillis;
        // Skip wall-clock coalescing sleep under TestClock (epoch < 2001) so deterministic unit tests flush immediately.
        if (clockNow >= 1_000_000_000_000) {
          const elapsedMs = performance.now() - lastCommitFinishedAt;
          if (elapsedMs < COALESCE_WINDOW_MS && !shouldFlushImmediately()) {
            yield* waitCoalesceWindow(Math.ceil(COALESCE_WINDOW_MS - elapsedMs));
          }
        }
        const batch = nextBatch(yield* Clock.currentTimeMillis);
        if (batch === undefined) return;
        yield* backlog.release(batch.dequeued);
        let units = batch.units;
        while (units.length > 0) units = units.slice(yield* commitPrefix(units, batch.reason));
        lastCommitFinishedAt = performance.now();
      }),
    ).pipe(Effect.ensuring(shutdown), withoutParentSpan, Effect.forkScoped);
  }
  /**
   * Runs `effect` after queued snapshots for `threadIds` commit; omitted, after every queued
   * snapshot. Other threads' snapshots never delay it.
   */
  const barrier = Effect.fnUntraced(function* <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    threadIds?: ReadonlyArray<string>,
  ) {
    if (closed) return yield* Effect.interrupt;
    if (!enabled || (yield* CurrentWorker) === (yield* Effect.fiberId)) return yield* effect;
    const jobs: ReadonlySet<Job> = new Set(
      Array.from(pending).filter(
        (job) => threadIds === undefined || threadIds.includes(job.threadId),
      ),
    );
    return yield* Effect.uninterruptibleMask((restore) => {
      waitingWrites.add(jobs);
      flushCoalesceNow();
      return restore(
        Effect.gen(function* () {
          for (const job of jobs) yield* job.settled;
          if (closed) return yield* Effect.interrupt;
          return yield* effect;
        }),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            waitingWrites.delete(jobs);
          }),
        ),
      );
    });
  });
  const consume = Effect.fnUntraced(function* <A extends { readonly type: string }, E, R, E2, R2>(
    source: Stream.Stream<A, E, R>,
    process: (event: A) => Effect.Effect<void, E2, R2>,
    after: Effect.Effect<boolean, E2, R2>,
    /** A snapshot that does not batch runs in order like a control, outside the shared commit. */
    canBatch:
      | Effect.Effect<boolean, never, R2>
      | ((event: A) => Effect.Effect<boolean, never, R2>) = Effect.succeed(true),
    priority?: StreamPriority,
  ) {
    const batches = Effect.isEffect(canBatch) ? () => canBatch : canBatch;
    if (!enabled)
      return yield* source.pipe(
        Stream.mapEffect((event) => process(event).pipe(Effect.andThen(after))),
        Stream.takeUntil(Boolean),
        Stream.runDrain,
      );
    const stream: StreamState = {
      owner: { active: true },
      priority,
      jobs: [],
      nextSeq: 0,
      lastNewKeySeq: -1,
      firstSeenKeys: new Set(),
      latestByKey: new Map(),
      unsettled: 0,
      servedAt: 0,
      finishing: false,
    };
    streams.add(stream);
    const signals = source.pipe(
      Stream.map((event) => ({ _tag: "Event" as const, event })),
      Stream.catchCause((cause) => Stream.succeed({ _tag: "Failure" as const, cause })),
      Stream.concat(Stream.succeed({ _tag: "End" as const })),
    );
    let resume: Effect.Effect<void> = Effect.void;
    // Replies run in order, so EOF, failures and controls follow this stream's earlier snapshots
    // without waiting for other streams' work.
    yield* signals.pipe(
      Stream.mapEffect((signal) =>
        Effect.gen(function* () {
          yield* resume;
          const processed = yield* Deferred.make<void>();
          let reply: Effect.Effect<boolean, E | E2 | CommitBatchError, R2>;
          let check = false;
          const snapshot =
            signal._tag === "Event" && isSnapshot(signal.event) && (yield* batches(signal.event))
              ? signal.event
              : undefined;
          if (snapshot !== undefined) {
            const bytes = Buffer.byteLength(yield* encodeQueue(snapshot));
            const entity = snapshotEntity(snapshot);
            let urgent = isFinalSnapshot(snapshot);
            if (urgent) {
              seenLeadingSnapshotKeys.delete(entity.key);
            } else if (
              (snapshot.type === "message.updated" || snapshot.type === "turn_item.updated") &&
              !seenLeadingSnapshotKeys.has(entity.key) &&
              (isViewed(entity.threadId) || isLeadingRootAssistantText(snapshot, priority))
            ) {
              urgent = true;
              seenLeadingSnapshotKeys.add(entity.key);
              if (seenLeadingSnapshotKeys.size > 512) {
                const oldest = seenLeadingSnapshotKeys.values().next().value;
                if (oldest !== undefined) seenLeadingSnapshotKeys.delete(oldest);
              }
            }
            reply = yield* enqueue(
              process(snapshot).pipe(Effect.as(false)),
              stream,
              entity,
              bytes,
              urgent,
              false,
            );
          } else {
            if (stream.unsettled > 0) {
              stream.finishing = true;
              flushCoalesceNow();
            }
            if (signal._tag === "End") reply = Effect.succeed(true);
            else if (signal._tag === "Failure") reply = Effect.failCause(signal.cause);
            else {
              const event = signal.event;
              reply = Effect.sync(() => {
                stream.finishing = false;
              }).pipe(Effect.andThen(process(event)), Effect.as(false));
              check = true;
              resume = Deferred.await(processed);
            }
          }
          return { reply, processed, check };
        }),
      ),
      Stream.buffer({ capacity: MAX_EVENTS }),
      Stream.mapEffect(({ reply, processed, check }) =>
        reply.pipe(
          Effect.flatMap((end) =>
            end ? Effect.succeed(true) : check ? after : Effect.succeed(false),
          ),
          Effect.tap((stop) =>
            Effect.sync(() => {
              if (stop) stream.owner.active = false;
            }),
          ),
          Effect.ensuring(Deferred.succeed(processed, undefined)),
        ),
      ),
      Stream.takeUntil(Boolean),
      Stream.runDrain,
      Effect.ensuring(
        Effect.gen(function* () {
          stream.owner.active = false;
          streams.delete(stream);
          resetStreamCoalesceIndex(stream);
          for (const job of stream.jobs.splice(0)) {
            yield* job.cancel;
            for (const replaced of job.superseded) yield* replaced.cancel;
            job.superseded.length = 0;
          }
        }),
      ),
    );
  });
  return { barrier, consume };
});
