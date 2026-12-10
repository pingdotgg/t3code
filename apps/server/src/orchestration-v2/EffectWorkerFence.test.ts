import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type LaunchFenceHold,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { LaunchFence } from "../launchFence/LaunchFence.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";

const threadId = ThreadId.make("thread:fenced");
const runId = RunId.make("run:fenced");
const providerInstanceId = ProviderInstanceId.make("codex");
const providerSessionId = ProviderSessionId.make("session:fenced");
const providerThreadId = ProviderThreadId.make("provider-thread:fenced");
const providerTurnId = ProviderTurnId.make("provider-turn:fenced");
const attemptId = RunAttemptId.make("attempt:fenced");
const closed: LaunchFenceHold = { state: "closed" };

const start = { type: "provider-turn.start", runId } as const;
const cleanup = { type: "scheduled-tasks.cleanup" } as const;
const launchEffects = [
  { request: start, calls: [`start:${runId}`] },
  {
    request: { type: "provider-runtime.continue", sourceRunId: runId },
    calls: [`continue:${runId}`, `recover:${runId}`],
  },
  {
    request: {
      type: "provider-turn.restart",
      runId,
      providerSessionId,
      providerThreadId,
      providerTurnId,
      interruptedAttemptId: attemptId,
      sessionTransition: { type: "detach" },
    },
    calls: [`interrupt:${providerTurnId}`, `detach:${providerSessionId}`, `start:${runId}`],
  },
] as const;

function pending(
  id: string,
  request: EffectOutbox.OrchestrationEffectRequestV2,
  ownerThreadId = threadId,
): EffectOutbox.PendingOrchestrationEffectV2 {
  return { id, commandId: CommandId.make(`command:${id}`), threadId: ownerThreadId, request };
}

function workerLayer(read: Effect.Effect<LaunchFenceHold | null>, calls: string[]) {
  const record = (call: string) => Effect.sync(() => void calls.push(call));
  const time = DateTime.makeUnsafe(0);
  const source: OrchestrationV2Run = {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "model" },
    providerThreadId,
    userMessageId: MessageId.make("message:fenced"),
    rootNodeId: null,
    activeAttemptId: attemptId,
    status: "cancelled",
    requestedAt: time,
    startedAt: time,
    completedAt: time,
    checkpointId: null,
    contextHandoffId: null,
  };
  const projection = {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project:fenced"),
      providerInstanceId,
      archivedAt: null,
      deletedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null },
    },
    runs: [source],
    messages: [],
    providerTurns: [],
    runtimeRequests: [],
    turnItems: [],
    attempts: [],
  } as unknown as OrchestrationV2ThreadProjection;
  const executor = EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderTurnStartService.ProviderTurnStartServiceV2)({
          start: ({ runId }) => record(`start:${runId}`),
          failStartingRun: ({ runId }) => record(`fail:${runId}`),
        }),
        Layer.mock(ProviderTurnControlService.ProviderTurnControlServiceV2)({
          interruptAndAwaitTerminal: ({ providerTurnId }) => record(`interrupt:${providerTurnId}`),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          detach: ({ providerSessionId }) => record(`detach:${providerSessionId}`),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () => Effect.succeed(projection),
          dispatch: (command) =>
            record(
              command.type === "message.dispatch"
                ? `continue:${command.restartContinuationOfRunId}`
                : command.type,
            ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
          recoverDelegatedTask: (_threadId, input) => record(`recover:${input?.sourceRunId}`),
        }),
        Layer.mock(CheckpointRollbackService.CheckpointRollbackServiceV2)({}),
        Layer.mock(RunFinalizationService.RunFinalizationService)({}),
        Layer.mock(RuntimeRequestService.RuntimeRequestServiceV2)({
          respond: ({ decision, requestId }) => record(`approval:${requestId}:${decision}`),
        }),
        Layer.mock(ThreadTitleRegenerationService.ThreadTitleRegenerationService)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(ProjectionMaintenance.ProjectionMaintenanceV2)({
          purgeDeletedThread: (id) => record(`purge:${id}`).pipe(Effect.as(1)),
        }),
        Layer.effect(
          ResourceCleanupService.ResourceCleanupService,
          ResourceCleanupService.ResourceCleanupService.pipe(
            Effect.map((defaults) => ({
              ...defaults,
              cleanupScheduledTasks: (id: ThreadId) => record(`cleanup:${id}`),
            })),
          ),
        ),
        ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
      ),
    ),
  );
  const outbox = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
  return EffectWorker.layerWithOptions({ workerId: "fence-worker", maxAttempts: 2 }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(executor, outbox, Layer.succeed(LaunchFence, { enforced: false, read })),
    ),
  );
}

const load = Effect.fn("EffectWorkerFence.load")(function* (id: string) {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  return Option.getOrThrow(yield* outbox.get(id));
});

it.effect.each(launchEffects)(
  "defers $request.type until its deadline, then executes it once after release",
  ({ request, calls: expected }) =>
    Effect.gen(function* () {
      const fence = yield* Ref.make<LaunchFenceHold | null>(closed);
      const calls: string[] = [];
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(0);
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* outbox.enqueue([pending("launch", request)]);
        yield* TestClock.adjust(2_000);

        assert.isTrue(yield* worker.runOnce());
        const deferred = yield* load("launch");
        assert.equal(deferred.status, "pending");
        assert.equal(deferred.attemptCount, 0);
        assert.equal(deferred.availableAt, "1970-01-01T00:00:07.000Z");
        assert.isNull(deferred.leaseOwner);
        assert.isNull(deferred.completedAt);
        assert.isNull(deferred.lastError);
        assert.deepEqual(calls, []);

        yield* Ref.set(fence, null);
        yield* TestClock.adjust(4_999);
        assert.isFalse(yield* worker.runOnce());
        assert.deepEqual(calls, []);
        yield* TestClock.adjust(1);
        assert.sameMembers(
          yield* Effect.all([worker.runOnce(), worker.runOnce()], { concurrency: 2 }),
          [true, false],
        );
        assert.equal(yield* worker.drain(), 0);
        const completed = yield* load("launch");
        assert.equal(completed.status, "succeeded");
        assert.equal(completed.attemptCount, 1);
        assert.deepEqual(calls, [...expected]);
      }).pipe(Effect.provide(workerLayer(Ref.get(fence), calls)));
    }),
);

it.effect.each(["stale", "unreadable"] as const)("defers a start when the fence is %s", (state) => {
  const calls: string[] = [];
  return Effect.gen(function* () {
    yield* TestClock.setTime(0);
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* outbox.enqueue([pending("launch", start)]);
    assert.isTrue(yield* worker.runOnce());
    const deferred = yield* load("launch");
    assert.equal(deferred.status, "pending");
    assert.equal(deferred.attemptCount, 0);
    assert.equal(deferred.availableAt, "1970-01-01T00:00:05.000Z");
    assert.deepEqual(calls, []);
  }).pipe(Effect.provide(workerLayer(Effect.succeed({ state }), calls)));
});

it.effect("starts a fresh row immediately on an open fence", () => {
  const calls: string[] = [];
  return Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    assert.isFalse(yield* worker.runOnce());
    yield* outbox.enqueue([pending("launch", start)]);
    assert.isTrue(yield* worker.runOnce());
    const completed = yield* load("launch");
    assert.equal(completed.status, "succeeded");
    assert.equal(completed.attemptCount, 1);
    assert.deepEqual(calls, [`start:${runId}`]);
  }).pipe(Effect.provide(workerLayer(Effect.succeed(null), calls)));
});

it.effect("gives back only the current attempt even after repeated claims at the limit", () => {
  const calls: string[] = [];
  return Effect.gen(function* () {
    yield* TestClock.setTime(0);
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* outbox.enqueue([pending("launch", start)]);
    const firstClaim = Option.getOrThrow(yield* outbox.claimNext({ workerId: "previous-worker" }));
    assert.isTrue(
      yield* outbox.retry({
        effectId: firstClaim.id,
        workerId: "previous-worker",
        error: "failed before the fence closed",
        delayMs: 0,
      }),
    );

    for (const deadline of [
      "1970-01-01T00:00:05.000Z",
      "1970-01-01T00:00:10.000Z",
      "1970-01-01T00:00:15.000Z",
    ]) {
      assert.isTrue(yield* worker.runOnce());
      const deferred = yield* load("launch");
      assert.equal(deferred.status, "pending");
      assert.equal(deferred.attemptCount, 1);
      assert.equal(deferred.availableAt, deadline);
      assert.isNull(deferred.completedAt);
      assert.isNull(deferred.lastError);
      assert.deepEqual(calls, []);
      yield* TestClock.adjust(5_000);
    }
  }).pipe(Effect.provide(workerLayer(Effect.succeed(closed), calls)));
});

it.effect(
  "runs cleanup, projection maintenance and approvals while a different thread is fenced",
  () => {
    const calls: string[] = [];
    const otherThread = ThreadId.make("thread:unrelated");
    const requestId = RuntimeRequestId.make("approval:fenced");
    return Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* outbox.enqueue([
        pending("a-launch", start),
        pending("b-cleanup", cleanup, otherThread),
        pending("c-purge", { type: "thread-content.purge" }, otherThread),
        pending(
          "d-approval",
          { type: "runtime-request.respond", providerSessionId, requestId, decision: "accept" },
          otherThread,
        ),
      ]);
      assert.equal(yield* worker.drain(), 4);
      assert.deepEqual(calls, [
        `cleanup:${otherThread}`,
        `purge:${otherThread}`,
        `approval:${requestId}:accept`,
      ]);
      assert.equal((yield* load("a-launch")).status, "pending");
      for (const id of ["b-cleanup", "c-purge", "d-approval"]) {
        assert.equal((yield* load(id)).status, "succeeded");
      }
    }).pipe(Effect.provide(workerLayer(Effect.succeed(closed), calls)));
  },
);

it.effect("keeps later effects on the same thread behind a deferred start", () =>
  Effect.gen(function* () {
    const fence = yield* Ref.make<LaunchFenceHold | null>(closed);
    const calls: string[] = [];
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* outbox.enqueue([pending("a-launch", start), pending("b-cleanup", cleanup)]);
      assert.isTrue(yield* worker.runOnce());
      assert.isFalse(yield* worker.runOnce());
      assert.equal((yield* load("b-cleanup")).attemptCount, 0);
      assert.deepEqual(calls, []);

      yield* Ref.set(fence, null);
      yield* TestClock.adjust(5_000);
      assert.equal(yield* worker.drain(), 2);
      assert.deepEqual(calls, [`start:${runId}`, `cleanup:${threadId}`]);
      assert.equal((yield* load("b-cleanup")).status, "succeeded");
    }).pipe(Effect.provide(workerLayer(Ref.get(fence), calls)));
  }),
);

it.effect("does not resurrect a claimed start cancelled during the fence read", () =>
  Effect.gen(function* () {
    const reading = yield* Deferred.make<void>();
    const finishRead = yield* Deferred.make<void>();
    const calls: string[] = [];
    const read = Deferred.succeed(reading, undefined).pipe(
      Effect.andThen(Deferred.await(finishRead)),
      Effect.as(closed),
    );
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* outbox.enqueue([pending("launch", start)]);
      const claim = yield* Effect.forkChild(worker.runOnce());
      assert.equal(
        yield* Effect.raceFirst(
          Deferred.await(reading).pipe(Effect.as("reading")),
          Fiber.join(claim).pipe(Effect.as("completed")),
        ),
        "reading",
      );
      const cancelled = yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "Stopped by user",
      });
      assert.deepEqual(cancelled, ["launch"]);
      yield* outbox.signalCancellations(cancelled);
      yield* Deferred.succeed(finishRead, undefined);
      assert.isTrue(yield* Fiber.join(claim));
      yield* TestClock.adjust(5_000);
      assert.isFalse(yield* worker.runOnce());
      const effect = yield* load("launch");
      assert.equal(effect.status, "cancelled");
      assert.equal(effect.lastError, "Stopped by user");
      assert.deepEqual(calls, []);
    }).pipe(Effect.provide(workerLayer(read, calls)));
  }),
);
