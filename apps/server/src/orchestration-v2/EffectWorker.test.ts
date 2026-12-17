import { disabledLayer } from "../pstack/PstackPack.testkit.ts";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  VcsProcessExitError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

import { AssistedLearningRunner } from "../project/knowledge/assistedLearningSchedule.ts";
import * as ModelEvaluations from "../modelEvaluations/ModelEvaluations.ts";
import { modelEvaluationEffects } from "../modelEvaluations/modelEvaluationSchedule.ts";
import {
  ConversationSummaryPassError,
  ConversationSummaryRuntime,
  conversationSummaryEffect,
} from "../project/conversationSummaries/conversationSummarySchedule.ts";
import {
  DeliveryScrubRunner,
  deliveryScrubEffect,
} from "../project/knowledge/deliveryScrubSchedule.ts";

it.effect("coalesces delivery scrub roots and resumes bounded pages after process loss", () =>
  Effect.gen(function* () {
    const pages = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
    const projectId = ProjectId.make("project:scrub-pages");
    const root = deliveryScrubEffect({ projectId, removalId: "removal:1" });
    const duplicate = deliveryScrubEffect({ projectId, removalId: "removal:2" });
    const runner = Layer.succeed(DeliveryScrubRunner, {
      scrubPage: ({ afterId }) =>
        Ref.update(pages, (values) => [...values, afterId]).pipe(
          Effect.as(afterId === undefined ? "delivery:page-1" : null),
        ),
    });
    const dependencies = Layer.merge(
      EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, { execute: () => Effect.void }),
    );
    const layer = Layer.fresh(EffectWorker.layer).pipe(
      Layer.provideMerge(dependencies),
      Layer.provide(runner),
    );
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* outbox.enqueue([root, duplicate]);
      assert.isTrue(Option.isNone(yield* outbox.get(duplicate.id)));
      assert.isTrue(yield* worker.runOnce({ lane: "maintenance" }));
      assert.deepEqual(yield* Ref.get(pages), [undefined]);
      const continuation = deliveryScrubEffect({
        projectId,
        removalId: "removal:1",
        afterId: "delivery:page-1",
      });
      yield* outbox.enqueue([continuation]);
      const claimed = yield* outbox.claimNext({
        workerId: "lost-worker",
        lane: "maintenance",
      });
      assert.isTrue(Option.isSome(claimed));
      assert.deepEqual(yield* outbox.reconcileAfterProcessLoss, { requeued: 1, cancelled: 0 });
      assert.equal(yield* worker.drain(), 1);
      assert.deepEqual(yield* Ref.get(pages), [undefined, "delivery:page-1"]);
      yield* outbox.enqueue([root, continuation]);
      assert.equal(yield* worker.drain(), 0);
    }).pipe(Effect.provide(layer));
  }),
);

const threadId = ThreadId.make("thread:effect-worker-restart");

it.effect(
  "continues bounded summary passes without a new turn and resumes after process loss",
  () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);
      const root = {
        id: "effect:conversation-summary.generate:run:summary-pages",
        commandId: CommandId.make("command:effect:conversation-summary.generate:run:summary-pages"),
        threadId,
        request: {
          type: "conversation-summary.generate",
          runId: RunId.make("run:summary-pages"),
        },
      } as const;
      const runner = Layer.succeed(ConversationSummaryRuntime, {
        stalledThreads: () => Effect.succeed([]),
        hasPendingPass: () => Effect.succeed(false),
        summarizeThread: () =>
          Ref.updateAndGet(calls, (count) => count + 1).pipe(
            Effect.map((count) => ({ hasMore: count < 3 })),
          ),
        forHandoff: () => Effect.succeed([]),
      });
      const dependencies = Layer.merge(
        EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, { execute: () => Effect.void }),
      );
      const layer = Layer.fresh(EffectWorker.layer).pipe(
        Layer.provideMerge(dependencies),
        Layer.provide(runner),
      );
      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* outbox.enqueue([root, root]);
        assert.isTrue(yield* worker.runOnce({ lane: "maintenance" }));
        const continuation = yield* outbox.get(`${root.id}:pass:1`);
        assert.isTrue(Option.isSome(continuation));
        const claimed = yield* outbox.claimNext({ workerId: "lost-worker", lane: "maintenance" });
        assert.isTrue(Option.isSome(claimed));
        assert.deepEqual(yield* outbox.reconcileAfterProcessLoss, { requeued: 1, cancelled: 0 });
        assert.equal(yield* worker.drain(), 2);
        assert.equal(yield* Ref.get(calls), 3);
        assert.isTrue(Option.isNone(yield* outbox.get(`${root.id}:pass:3`)));
        yield* outbox.enqueue([root]);
        assert.equal(yield* worker.drain(), 0);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("retries a failed summary pass before scheduling its continuation", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const root = {
      id: "effect:conversation-summary.generate:run:summary-retry",
      commandId: CommandId.make("command:effect:conversation-summary.generate:run:summary-retry"),
      threadId,
      request: {
        type: "conversation-summary.generate",
        runId: RunId.make("run:summary-retry"),
      },
    } as const;
    const runner = Layer.succeed(ConversationSummaryRuntime, {
      stalledThreads: () => Effect.succeed([]),
      hasPendingPass: () => Effect.succeed(false),
      summarizeThread: ({ runId }) =>
        Ref.updateAndGet(calls, (count) => count + 1).pipe(
          Effect.flatMap((count) =>
            count === 1
              ? Effect.fail(new ConversationSummaryPassError({ runId, cause: "model unavailable" }))
              : Effect.succeed({ hasMore: count === 2 }),
          ),
        ),
      forHandoff: () => Effect.succeed([]),
    });
    const dependencies = Layer.merge(
      EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, { execute: () => Effect.void }),
    );
    const layer = Layer.fresh(EffectWorker.layer).pipe(
      Layer.provideMerge(dependencies),
      Layer.provide(runner),
    );
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* outbox.enqueue([root]);
      assert.isTrue(yield* worker.runOnce({ lane: "maintenance" }));
      const retrying = yield* outbox.get(root.id);
      assert.isTrue(Option.isSome(retrying));
      if (Option.isSome(retrying)) {
        assert.equal(retrying.value.status, "pending");
        assert.equal(retrying.value.attemptCount, 1);
      }
      assert.isTrue(Option.isNone(yield* outbox.get(`${root.id}:pass:1`)));
      assert.equal(yield* worker.drain(), 0);
      yield* TestClock.adjust(100);
      assert.equal(yield* worker.drain(), 2);
      assert.equal(yield* Ref.get(calls), 3);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a pass that recovers its model retries threads that model left stalled", () =>
  Effect.gen(function* () {
    const stalledA = ThreadId.make("thread:stalled-a");
    const stalledB = ThreadId.make("thread:stalled-b");
    let failedAt = "2026-01-01T00:00:00.000Z";
    const seen = yield* Ref.make<ReadonlyArray<unknown>>([]);
    const asked = yield* Ref.make<ReadonlyArray<string>>([]);
    const runner = Layer.succeed(ConversationSummaryRuntime, {
      hasPendingPass: () => Effect.succeed(false),
      summarizeThread: (input) =>
        Ref.update(seen, (calls) => [...calls, input]).pipe(
          Effect.as(
            input.threadId === threadId
              ? { hasMore: false, summarizedWithModelKey: "model:kimi" }
              : { hasMore: false },
          ),
        ),
      stalledThreads: ({ modelKey }) =>
        Ref.update(asked, (keys) => [...keys, modelKey]).pipe(
          Effect.as([
            { threadId, runId: RunId.make("run:self"), retry: 1, retryAt: failedAt },
            { threadId: stalledA, runId: RunId.make("run:stalled-a"), retry: 1, retryAt: failedAt },
            { threadId: stalledB, runId: RunId.make("run:stalled-b"), retry: 3, retryAt: failedAt },
          ]),
        ),
      forHandoff: () => Effect.succeed([]),
    });
    const dependencies = Layer.merge(
      EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, { execute: () => Effect.void }),
    );
    const layer = Layer.fresh(EffectWorker.layer).pipe(
      Layer.provideMerge(dependencies),
      Layer.provide(runner),
    );
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* outbox.enqueue([
        conversationSummaryEffect({ threadId, runId: RunId.make("run:recovered") }),
      ]);
      assert.equal(yield* worker.drain(), 3);
      assert.deepEqual(yield* Ref.get(asked), ["model:kimi"]);
      const retryB = conversationSummaryEffect({
        threadId: stalledB,
        runId: RunId.make("run:stalled-b"),
        retry: 3,
        retryAt: failedAt,
      });
      assert.equal(
        retryB.id,
        `effect:conversation-summary.generate:run:stalled-b:retry:3:${failedAt}`,
      );
      assert.deepEqual(
        (yield* Ref.get(seen)).map((call) => call),
        [
          { threadId, runId: RunId.make("run:recovered"), retry: undefined },
          { threadId: stalledA, runId: RunId.make("run:stalled-a"), retry: 1 },
          { threadId: stalledB, runId: RunId.make("run:stalled-b"), retry: 3 },
        ],
      );
      failedAt = "2026-01-02T00:00:00.000Z";
      yield* outbox.enqueue([
        conversationSummaryEffect({ threadId, runId: RunId.make("run:recovered-again") }),
      ]);
      assert.equal(yield* worker.drain(), 3);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps at most one pending summary pass per thread", () =>
  Effect.gen(function* () {
    const threadA = ThreadId.make("thread:summary-one-pending");
    const threadB = ThreadId.make("thread:summary-other");
    const first = conversationSummaryEffect({
      threadId: threadA,
      runId: RunId.make("run:summary-one-pending-a"),
    });
    const second = conversationSummaryEffect({
      threadId: threadA,
      runId: RunId.make("run:summary-one-pending-b"),
    });
    const other = conversationSummaryEffect({
      threadId: threadB,
      runId: RunId.make("run:summary-one-pending-c"),
    });
    const layer = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* outbox.enqueue([first, second, other]);
      assert.isTrue(Option.isSome(yield* outbox.get(first.id)));
      assert.isTrue(Option.isNone(yield* outbox.get(second.id)));
      assert.isTrue(Option.isSome(yield* outbox.get(other.id)));

      const workerId = "summary-dedupe";
      const claimed = yield* outbox.claimNext({ workerId, lane: "maintenance" });
      assert.deepEqual(
        Option.map(claimed, (effect) => effect.id),
        Option.some(first.id),
      );
      const otherClaimed = yield* outbox.claimNext({ workerId, lane: "maintenance" });
      assert.deepEqual(
        Option.map(otherClaimed, (effect) => effect.id),
        Option.some(other.id),
      );
      assert.isTrue(yield* outbox.succeed({ effectId: other.id, workerId }));

      const continuation = conversationSummaryEffect({
        threadId: threadA,
        runId: RunId.make("run:summary-one-pending-a"),
        pass: 1,
      });
      const third = conversationSummaryEffect({
        threadId: threadA,
        runId: RunId.make("run:summary-one-pending-d"),
      });
      yield* outbox.enqueue([continuation, third]);
      assert.isTrue(Option.isSome(yield* outbox.get(continuation.id)));
      assert.isTrue(Option.isNone(yield* outbox.get(third.id)));

      const retried = yield* outbox.retry({
        effectId: first.id,
        workerId,
        error: "OpenCode did not finish generating in time.",
        delayMs: 0,
      });
      assert.isTrue(retried);
      assert.equal(
        Option.map(yield* outbox.get(first.id), (row) => row.status).pipe(Option.getOrNull),
        "cancelled",
      );
      const pendingContinuation = yield* outbox.get(continuation.id);
      assert.isTrue(Option.isSome(pendingContinuation));
      if (Option.isSome(pendingContinuation))
        assert.equal(pendingContinuation.value.status, "pending");

      const resumed = yield* outbox.claimNext({ workerId, lane: "maintenance" });
      assert.deepEqual(
        Option.map(resumed, (effect) => effect.id),
        Option.some(continuation.id),
      );
      const successor = conversationSummaryEffect({
        threadId: threadA,
        runId: RunId.make("run:summary-one-pending-a"),
        pass: 2,
      });
      yield* outbox.enqueue([successor]);
      assert.deepEqual(yield* outbox.reconcileAfterProcessLoss, { requeued: 0, cancelled: 1 });
      assert.equal(
        Option.map(yield* outbox.get(continuation.id), (row) => row.status).pipe(Option.getOrNull),
        "cancelled",
      );
      const pendingSuccessor = yield* outbox.get(successor.id);
      assert.isTrue(Option.isSome(pendingSuccessor));
      if (Option.isSome(pendingSuccessor)) assert.equal(pendingSuccessor.value.status, "pending");

      yield* TestClock.adjust(
        Duration.sum(EffectOutbox.SETTLED_EFFECT_RETENTION, Duration.days(1)),
      );
      yield* outbox.pruneSettled;
      assert.isTrue(Option.isNone(yield* outbox.get(first.id)));
      assert.isTrue(Option.isNone(yield* outbox.get(continuation.id)));
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("hands a later run's summary pass to a fresh row when the queued pass is retrying", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:summary-retrying");
    const first = conversationSummaryEffect({
      threadId,
      runId: RunId.make("run:summary-retrying-a"),
    });
    const later = conversationSummaryEffect({
      threadId,
      runId: RunId.make("run:summary-retrying-b"),
    });
    const layer = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const workerId = "summary-retrying";
      yield* outbox.enqueue([first]);
      yield* outbox.claimNext({ workerId, lane: "maintenance" });
      assert.isTrue(
        yield* outbox.retry({ effectId: first.id, workerId, error: "Timed out.", delayMs: 0 }),
      );

      // The retrying row may exhaust its attempts, so it cannot stand in for this run's pass.
      yield* outbox.enqueue([later]);
      assert.isTrue(Option.isSome(yield* outbox.get(later.id)));

      const retried = yield* outbox.claimNext({ workerId, lane: "maintenance" });
      assert.deepEqual(
        Option.map(retried, (effect) => effect.id),
        Option.some(first.id),
      );
      assert.isTrue(
        yield* outbox.retry({ effectId: first.id, workerId, error: "Timed out.", delayMs: 0 }),
      );
      const next = yield* outbox.claimNext({ workerId, lane: "maintenance" });
      assert.deepEqual(
        Option.map(next, (effect) => effect.id),
        Option.some(later.id),
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["turns", "maintenance"] as const)(
  "wakes the %s lane when the other lane is waiting first",
  (lane) =>
    Effect.gen(function* () {
      const releaseTarget = yield* Deferred.make<void>();
      const executed = yield* Deferred.make<void>();
      const dependencies = Layer.merge(
        EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
          execute: () => Deferred.succeed(executed, undefined).pipe(Effect.asVoid),
        }),
      );
      const layer = Layer.fresh(EffectWorker.layer).pipe(Layer.provideMerge(dependencies));
      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const delayedProbe = Deferred.await(releaseTarget).pipe(
          Effect.andThen(worker.runOnce({ lane })),
        );
        yield* EffectWorker.runDaemonWithOptions({ lanes: { turns: { concurrency: 1 } } }).pipe(
          Effect.provideService(EffectWorker.OrchestrationEffectWorkerV2, {
            ...worker,
            runOnce: (options) => (options?.lane === lane ? delayedProbe : worker.runOnce(options)),
          }),
          Effect.forkScoped,
        );
        // Park the other lane first without advancing the liveness clock.
        yield* TestClock.adjust(0);
        yield* Deferred.succeed(releaseTarget, undefined);
        yield* TestClock.adjust(0);
        const effectId = `effect:wake:${lane}`;
        yield* outbox.enqueue([
          {
            id: effectId,
            commandId: CommandId.make(`command:wake:${lane}`),
            threadId,
            request:
              lane === "turns"
                ? { type: "provider-turn.start", runId: RunId.make("run:wake:turn") }
                : {
                    type: "project-knowledge.extract",
                    runId: RunId.make("run:wake:maintenance"),
                    runOutcome: "completed",
                  },
          },
        ]);
        yield* outbox.notifyAvailable();
        yield* TestClock.adjust(0);
        assert.isTrue(
          yield* Deferred.isDone(executed),
          `A single commit notification must wake the ${lane} lane without polling`,
        );
        yield* outbox.awaitSettled(effectId);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("admits turns while delivery scrub is held and retains the next removal", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const turns = yield* Ref.make(0);
    const projectId = ProjectId.make("project:scrub-held");
    const root = deliveryScrubEffect({ projectId, removalId: "held:1" });
    const next = deliveryScrubEffect({ projectId, removalId: "held:2" });
    const runner = Layer.succeed(DeliveryScrubRunner, {
      scrubPage: () =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(null),
        ),
    });
    const dependencies = Layer.merge(
      EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
        execute: () => Ref.update(turns, (count) => count + 1),
      }),
    );
    const layer = Layer.fresh(EffectWorker.layer).pipe(
      Layer.provideMerge(dependencies),
      Layer.provide(runner),
    );
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* outbox.enqueue([root]);
      yield* worker.runOnce({ lane: "maintenance" }).pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      yield* outbox.enqueue([
        next,
        {
          id: "effect:scrub-turn",
          commandId: CommandId.make("command:scrub-turn"),
          threadId: root.threadId,
          request: { type: "provider-turn.start", runId: RunId.make("run:scrub-turn") },
        },
      ]);
      assert.isTrue(Option.isSome(yield* outbox.get(next.id)));
      assert.isTrue(yield* worker.runOnce({ lane: "turns" }));
      assert.equal(yield* Ref.get(turns), 1);
      assert.isFalse(yield* Deferred.isDone(release));
      yield* Deferred.succeed(release, undefined);
      yield* outbox.awaitSettled(root.id);
      assert.equal(yield* worker.drain(), 1);
    }).pipe(Effect.provide(layer));
  }),
);
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");
const { layerAll: layerPersistence } = makePersistenceLayers();

it.effect(
  "replays model evaluations once on the maintenance lane without holding a later turn",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const job = modelEvaluationEffects({
        threadId,
        runId,
        runOutcome: "completed",
        settings: { ...DEFAULT_SERVER_SETTINGS, enableModelEvaluations: true },
      })[0]!;
      const executor = layerExecutorFor({
        events,
        modelEvaluations: {
          evaluateRun: (request) =>
            Ref.update(events, (value) => [
              ...value,
              `judge:${request.runId}:${request.runOutcome}`,
            ]).pipe(
              Effect.andThen(Deferred.succeed(entered, undefined)),
              Effect.andThen(Deferred.await(release)),
            ),
        },
      });
      const layer = Layer.fresh(EffectWorker.layer).pipe(
        Layer.provideMerge(
          Layer.merge(
            EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            executor,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* outbox.enqueue([job]);
        assert.isTrue(
          Option.isSome(yield* outbox.claimNext({ workerId: "lost-judge", lane: "maintenance" })),
        );
        assert.deepEqual(yield* outbox.reconcileAfterProcessLoss, { requeued: 1, cancelled: 0 });
        yield* worker.runOnce({ lane: "maintenance" }).pipe(Effect.forkScoped);
        yield* Deferred.await(entered);
        yield* outbox.enqueue([
          {
            id: "effect:after-judge",
            commandId: CommandId.make("command:after-judge"),
            threadId,
            request: { type: "provider-turn.start", runId },
          },
        ]);
        assert.isTrue(yield* worker.runOnce({ lane: "turns" }));
        assert.isFalse(yield* Deferred.isDone(release));
        yield* Deferred.succeed(release, undefined);
        yield* outbox.awaitSettled(job.id);
        yield* outbox.enqueue([job]);
        assert.equal(yield* worker.drain(), 0);
        assert.deepEqual(yield* Ref.get(events), [`judge:${runId}:completed`, "start"]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each(["project-knowledge.extract", "conversation-summary.generate"] as const)(
  "starts a follow-up turn while %s is held",
  (maintenance) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const outboxLayer = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
      const hold = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const runners = Layer.merge(
        Layer.succeed(AssistedLearningRunner, {
          extractRun: () => hold,
          enqueueRun: () => hold,
          drainDue: Effect.void,
        }),
        Layer.succeed(ConversationSummaryRuntime, {
          stalledThreads: () => Effect.succeed([]),
          hasPendingPass: () => Effect.succeed(false),
          summarizeThread: () => hold.pipe(Effect.as({ hasMore: false })),
          forHandoff: () => Effect.succeed([]),
        }),
      );
      const dependencies = Layer.merge(outboxLayer, layerExecutorFor({ events }));
      const layer = Layer.fresh(EffectWorker.layer).pipe(
        Layer.provideMerge(dependencies),
        Layer.provide(runners),
      );
      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* outbox.enqueue([
          {
            id: "effect:held-maintenance",
            commandId: CommandId.make("command:held-maintenance"),
            threadId,
            request:
              maintenance === "project-knowledge.extract"
                ? { type: maintenance, runId, runOutcome: "completed" }
                : { type: maintenance, runId },
          },
        ]);
        yield* worker.runOnce({ lane: "maintenance" }).pipe(Effect.forkScoped);
        yield* Deferred.await(entered);
        yield* outbox.enqueue([
          {
            id: "effect:follow-up",
            commandId: CommandId.make("command:follow-up"),
            threadId,
            request: { type: "provider-turn.start", runId: RunId.make("run:follow-up") },
          },
        ]);
        assert.isTrue(yield* worker.runOnce({ lane: "turns" }));
        assert.deepEqual(yield* Ref.get(events), ["start"]);
        assert.isFalse(yield* Deferred.isDone(release));
        yield* Deferred.succeed(release, undefined);
        yield* outbox.awaitSettled("effect:held-maintenance");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each(["provider-turn.start", "thread-title.generate"] as const)(
  "admits %s while heavy maintenance is held",
  (target) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const completed = yield* Deferred.make<void>();
      const executor = Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
        execute: (effect) =>
          effect.request.type === "project-knowledge.extract"
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Deferred.succeed(completed, undefined).pipe(Effect.asVoid),
      });
      const dependencies = Layer.merge(
        EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        executor,
      );
      const layer = Layer.fresh(EffectWorker.layer).pipe(Layer.provideMerge(dependencies));
      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        // Independent threads expose global pool saturation rather than per-thread ordering.
        yield* outbox.enqueue(
          Array.from({ length: target === "provider-turn.start" ? 5 : 1 }, (_, index) => ({
            id: `effect:heavy:${index}`,
            commandId: CommandId.make(`command:heavy:${index}`),
            threadId: ThreadId.make(`thread:heavy:${index}`),
            request: {
              type: "project-knowledge.extract" as const,
              runId: RunId.make(`run:heavy:${index}`),
              runOutcome: "completed" as const,
            },
          })),
        );
        yield* EffectWorker.runDaemonWithOptions({ lanes: { turns: { concurrency: 4 } } }).pipe(
          Effect.forkScoped,
        );
        yield* Deferred.await(entered);
        yield* outbox.enqueue([
          {
            id: "effect:visible",
            commandId: CommandId.make("command:visible"),
            threadId,
            request:
              target === "provider-turn.start"
                ? { type: target, runId }
                : { type: target, kind: { type: "regenerate" } },
          },
        ]);
        // Settle runnable daemon fibers through its safety wakeup on the virtual clock.
        yield* TestClock.adjust("30 seconds");
        assert.isTrue(
          yield* Deferred.isDone(completed),
          `${target} must complete while maintenance is held`,
        );
        yield* outbox.awaitSettled("effect:visible");
        assert.isFalse(yield* Deferred.isDone(release));
        yield* Deferred.succeed(release, undefined);
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      }).pipe(Effect.provide(layer));
    }),
);

function layerExecutorFor(input: {
  readonly events: Ref.Ref<ReadonlyArray<string>>;
  readonly modelEvaluations?: Partial<ModelEvaluations.ModelEvaluations["Service"]>;
}) {
  return makeExecutorLayer({ ...input, decorateThreads: (threads) => threads });
}

function makeExecutorLayer(input: {
  readonly events?: Ref.Ref<ReadonlyArray<string>>;
  readonly modelEvaluations?: Partial<ModelEvaluations.ModelEvaluations["Service"]>;
  readonly continueAfterRestart?: boolean;
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
  readonly decorateThreads: (
    threads: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
}) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "effect-worker-executor" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings:
        input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    },
  );
  const decoratedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of(input.decorateThreads(threads));
    }),
  ).pipe(Layer.provide(baseRuntime));
  const overrides = Layer.mergeAll(
    decoratedThreads,
    ProviderReplayHarness.layerTestIntelligence,
    disabledLayer,
    Layer.mock(ModelEvaluations.ModelEvaluations)({
      enqueueRun: () => Effect.void,
      ...input.modelEvaluations,
    }),
    ServerSettings.layerTest(
      input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    ),
    ProviderTurnControlService.layer.pipe(
      Layer.provide(McpAppModelContext.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provide(
        Layer.mergeAll(
          ProviderReplayHarness.layerTestIntelligence,
          disabledLayer,
          ServerSettings.layerTest(),
        ),
      ),
      Layer.provide(baseRuntime),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: () => Effect.void,
        start: () =>
          input.events ? Ref.update(input.events, (events) => [...events, "start"]) : Effect.void,
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({ respond: () => Effect.void }),
    ),
    Layer.succeed(
      CheckpointRollbackService.CheckpointRollbackServiceV2,
      CheckpointRollbackService.CheckpointRollbackServiceV2.of({
        execute: input.rollback ?? (() => Effect.void),
      }),
    ),
  );
  return Layer.fresh(EffectWorker.layerExecutor).pipe(
    Layer.provide(Layer.merge(baseRuntime, overrides)),
  );
}

it.effect(
  "a 429 delays only that provider and retries rotate parents at the configured capacity",
  () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const instance = ProviderInstanceId.make("codex");
      const context = { timedRetries: new Map<string, number>() };
      const limit = {
        id: TurnItemId.make("retry"),
        providerThreadId,
        startedAt: yield* DateTime.now,
        failure: {
          class: "transport_error",
          code: "responseStreamDisconnected",
          message: "exceeded retry limit, last status: 429 Too Many Requests",
          retryable: true,
        },
        retry: { attempt: 1, maxAttempts: null, retryDelayMs: 10_000 },
      } as const;
      yield* launches.observe(
        instance,
        {
          ...limit,
          status: "running",
          updatedAt: yield* DateTime.now,
        },
        context,
      );
      const slot = { capacity: 1, release: Effect.void };
      const started: number[] = [];
      const first = yield* Deferred.make<void>();
      const batch = yield* Effect.forEach(
        [threadId, threadId, ThreadId.make("other-parent")],
        (parent, index) =>
          Effect.gen(function* () {
            const attempt = RunAttemptId.make(String(index));
            const { valid } = yield* launches.acquire(instance, parent, attempt, slot);
            assert.isTrue(yield* valid);
            started.push(index);
            if (index === 0) yield* Deferred.await(first);
            yield* launches.finish(attempt, true);
          }).pipe(Effect.scoped),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(9_999);
      // A failed continuation emits both a failed retry item and the turn terminal.
      const failed = { ...limit, status: "failed", updatedAt: yield* DateTime.now } as const;
      yield* launches.observe(instance, failed, context);
      yield* launches.observe(
        instance,
        { ...failed, id: TurnItemId.make("continuation") },
        context,
      );
      const independent = yield* launches
        .acquire(ProviderInstanceId.make("other"), threadId, RunAttemptId.make("other"), slot)
        .pipe(
          Effect.flatMap((admission) => admission.valid),
          Effect.scoped,
        );
      assert.isTrue(independent);
      assert.deepEqual(started, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0]);
      yield* TestClock.adjust("65 seconds");
      assert.deepEqual(started, [0]);
      yield* Deferred.succeed(first, undefined);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0, 2]);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(batch);
      assert.deepEqual(started, [0, 2, 1]);
    }).pipe(
      Effect.provide(
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
    ),
);

const lockedIndexMessage =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";
const rollbackCheckpointId = CheckpointId.make("checkpoint:effect-worker-rollback");
const rollbackScopeId = CheckpointScopeId.make("checkpoint-scope:effect-worker-rollback");

it.effect("reports a rollback blocked by a held Git index lock only after the last attempt", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const timestamp = DateTime.formatIso(now);
    const failures = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = makeExecutorLayer({
      rollback: () =>
        Effect.fail(
          new CheckpointRollbackService.CheckpointRollbackExecutionError({
            reason: "unexpected-failure",
            threadId,
            providerThreadId,
            checkpointId: rollbackCheckpointId,
            cause: new CheckpointService.CheckpointRestoreError({
              scopeId: rollbackScopeId,
              checkpointId: rollbackCheckpointId,
              cause: new VcsProcessExitError({
                operation: "GitVcsDriverCore.restoreCheckpoint",
                command: "git",
                cwd: "/private/repo",
                exitCode: 128,
                detail: lockedIndexMessage,
                failureKind: "command-failed",
              }),
            }),
          }),
        ),
      decorateThreads: (threads) => ({
        ...threads,
        dispatch: (command) =>
          Ref.update(failures, (current) =>
            command.type === "checkpoint.rollback.fail" ? [...current, command.message] : current,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      }),
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const rollback: EffectOutbox.OrchestrationEffectV2 = {
        id: "effect:rollback:git-lock",
        commandId: CommandId.make("command:rollback:git-lock"),
        threadId,
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: rollbackCheckpointId,
          scopeId: rollbackScopeId,
          restoreFiles: true,
        },
        status: "running",
        attemptCount: 1,
        availableAt: timestamp,
        leaseOwner: "test-worker",
        createdAt: timestamp,
        updatedAt: timestamp,
        completedAt: null,
        lastError: null,
      };
      yield* Effect.flip(executor.execute(rollback, { willRetry: true }));
      assert.deepEqual(yield* Ref.get(failures), []);
      yield* Effect.flip(executor.execute(rollback, { willRetry: false }));
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(failures), [lockedIndexMessage]);
  }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = makeExecutorLayer({
      continueAfterRestart: true,
      decorateThreads: (threads) => ({
        ...threads,
        getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
        recoverDelegatedTask: (childThreadId) =>
          Ref.update(recovered, (ids) => [...ids, childThreadId]),
      }),
    });
    const effect: EffectOutbox.OrchestrationEffectV2 = {
      id: `effect:restart-continuation:${runId}`,
      commandId: CommandId.make("command:restart-continuation-failure"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: true }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), []);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: false }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), [threadId]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps requeueing a failed claim while the database is locked", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-requeue-lock-timeout";
    const workerId = "worker-requeue-lock-timeout";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-requeue-lock-timeout"),
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: runId },
      },
    ]);

    const lockedWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstLockTimeout = yield* Deferred.make<void>();
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        retry: (input) =>
          Effect.gen(function* () {
            if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
              yield* Deferred.succeed(firstLockTimeout, undefined);
              return yield* new EffectOutbox.EffectOutboxError({
                operation: "retry",
                effectId,
                cause: new SqlError.SqlError({
                  reason: new SqlError.LockTimeoutError({ cause: null }),
                }),
              });
            }
            const result = yield* outbox.retry(input);
            yield* Ref.set(requeued, true);
            return result;
          }),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: "provider-runtime.continue",
              cause: "simulated database is locked",
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(firstLockTimeout);
    yield* TestClock.adjust(Duration.millis(99));
    assert.isFalse(yield* Ref.get(requeued));
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.exit(Fiber.join(workerFiber));

    assert.isTrue(yield* Ref.get(requeued));
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "pending");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-cancellation-registration-race";
    const workerId = "worker-cancellation-registration-race";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-cancellation-registration-race"),
        threadId: ThreadId.make("thread:worker-cancellation-registration-race"),
        request: { type: "terminal.cleanup" },
      },
    ]);

    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        awaitCancellation: () => {
          cancellationArmed = true;
          return Deferred.await(signal);
        },
        get: (id) =>
          Effect.gen(function* () {
            if (id === effectId && cancellationArmed) {
              yield* Deferred.succeed(signal, undefined);
            }
            return yield* outbox.get(id);
          }),
        succeed: (input) =>
          outbox
            .succeed(input)
            .pipe(Effect.tap(() => Ref.update(settlementCount, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.yieldNow.pipe(Effect.andThen(Ref.update(executionCount, (count) => count + 1))),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    if (Exit.isFailure(exit)) {
      assert.fail(Cause.pretty(exit.cause));
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    assert.equal(yield* Ref.get(settlementCount), 0);
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-process-bound-settlement-failure";
    const workerId = "worker-process-bound-settlement-failure";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-process-bound-settlement-failure"),
        threadId: ThreadId.make("thread:worker-process-bound-settlement-failure"),
        request: {
          type: "provider-turn.start",
          runId: RunId.make("run:worker-process-bound-settlement-failure"),
        },
      },
    ]);

    const retries = yield* Ref.make(0);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        succeed: () =>
          Effect.fail(
            new EffectOutbox.EffectOutboxError({
              operation: "succeed",
              effectId,
              cause: "simulated success settlement failure",
            }),
          ),
        retry: (input) =>
          outbox.retry(input).pipe(Effect.tap(() => Ref.update(retries, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(executionCount), 1);
    assert.equal(yield* Ref.get(retries), 0);
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "failed");
      assert.include(stored.value.lastError ?? "", "after execution started");
      assert.include(stored.value.lastError ?? "", "simulated success settlement failure");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);
