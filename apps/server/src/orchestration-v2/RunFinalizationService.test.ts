import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  CommandId,
  EventId,
  NodeId,
  ProjectId,
  ProviderThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichment from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as CheckpointCapture from "./CheckpointCaptureService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as RunFinalization from "./RunFinalizationService.ts";

const threadId = ThreadId.make("thread:finalization");
const runId = RunId.make("run:finalization");
const scopeId = CheckpointScopeId.make("scope:finalization");

const captureEffect = {
  id: "effect:finalization:capture",
  commandId: CommandId.make("command:finalization:capture"),
  threadId,
  request: { type: "checkpoint.capture" as const, runId, scopeId },
};

const startEffect = {
  id: "effect:finalization:start",
  commandId: CommandId.make("command:finalization:start"),
  threadId,
  request: { type: "provider-turn.start" as const, runId: RunId.make("run:next") },
};

const rollbackEffect = (restoreFiles: boolean | undefined) => ({
  id: `effect:finalization:rollback:${String(restoreFiles)}`,
  commandId: CommandId.make("command:finalization:rollback"),
  threadId,
  request: {
    type: "provider-thread.rollback" as const,
    ...(restoreFiles === undefined ? {} : { restoreFiles }),
    providerThreadId: ProviderThreadId.make("provider-thread:finalization"),
    checkpointId: CheckpointId.make("checkpoint:finalization"),
    scopeId,
  },
});

it.effect("refreshes workspace after checkpoint capture, then records finalization", () => {
  const threadId = ThreadId.make("thread_finalize");
  const runId = RunId.make("run_finalize");
  const scopeId = CheckpointScopeId.make("scope_finalize");
  const steps: Array<string> = [];
  const capture = vi.fn(() => Effect.sync(() => steps.push("capture")));
  const refresh = vi.fn(() => Effect.sync(() => steps.push("refresh")));
  const write = vi.fn(() => Effect.sync(() => (steps.push("record"), [])));
  const checkpointContext = {
    runs: [],
    checkpointScopes: [{ id: scopeId, runId, kind: "root_run" as const, cwd: "/repo" }],
    checkpoints: [],
  };
  const layer = RunFinalization.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(CheckpointCapture.CheckpointCaptureServiceV2)({ execute: capture }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadProjection: () =>
            Effect.die("workspace refresh must not load transcript history"),
          getCheckpointContext: () => Effect.succeed(checkpointContext),
          getCheckpointRefresh: () =>
            Effect.succeed({
              scopes: [{ id: scopeId, cwd: "/repo", hasCheckpointForRun: false }],
            }),
          getCheckpointCaptureContext: () =>
            Effect.succeed({
              run: {
                id: runId,
                threadId,
                rootNodeId: null,
                providerInstanceId: ProviderInstanceId.make("codex"),
                status: "completed",
                checkpointId: null,
              } as OrchestrationV2Run,
              rootNode: undefined,
              scope: undefined,
              providerThread: undefined,
              preservedCheckpointOrdinals: [],
              sideChat: false,
              thread: undefined,
              repositoryScopes: [],
              repositoryScopesWithBaseline: [],
            }),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          write,
          hasRunFinalization: () => Effect.succeed(false),
        }),
        Layer.succeed(RunFinalization.RunFinalizationObserver, {
          refresh,
          refreshAfterTurn: () => Effect.void,
          refreshRepositories: () => Effect.void,
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const service = yield* RunFinalization.RunFinalizationService;
    yield* service.finalize({ threadId, runId, scopeId });
    assert.equal(capture.mock.calls.length, 1);
    assert.deepEqual(refresh.mock.calls[0], [{ cwd: "/repo", threadId, runId }]);
    assert.deepEqual(steps, ["capture", "refresh", "record"]);
  }).pipe(Effect.provide(layer));
});
// Without a project the observer never touches enrichment, so its methods stay unimplemented.
const layerNoProject = Layer.mergeAll(
  Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
  Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
);

const finalizationLayer = (
  threadId: ThreadId,
  scopeId: CheckpointScopeId,
  _runId: RunId,
  steps: string[],
  refresh: (typeof RunFinalization.RunFinalizationObserver)["Service"]["refresh"],
) => {
  const usedRepositoryScopeId = CheckpointScopeId.make(`${scopeId}_api`);
  const idleRepositoryScopeId = CheckpointScopeId.make(`${scopeId}_docs`);
  return RunFinalization.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(EventSink.EventSinkV2)({
          hasRunFinalization: () => Effect.succeed(false),
          write: () => Effect.sync(() => (steps.push("finalized"), [])),
        }),
        Layer.mock(CheckpointCapture.CheckpointCaptureServiceV2)({
          execute: () =>
            Effect.sync(() => {
              steps.push("checkpoint");
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getCheckpointContext: () =>
            Effect.succeed({
              runs: [],
              checkpointScopes: [
                { id: scopeId, runId: _runId, kind: "root_run" as const, cwd: "/repo" },
              ],
              checkpoints: [],
            }),
          getCheckpointRefresh: () =>
            Effect.succeed({
              scopes: [
                { id: scopeId, cwd: "/repo", hasCheckpointForRun: false },
                { id: usedRepositoryScopeId, cwd: "/api", hasCheckpointForRun: true },
                { id: idleRepositoryScopeId, cwd: "/docs", hasCheckpointForRun: false },
              ],
            }),
          getCheckpointCaptureContext: () =>
            Effect.succeed({
              run: {
                id: _runId,
                threadId,
                rootNodeId: null,
                providerInstanceId: ProviderInstanceId.make("codex"),
                status: "completed",
                checkpointId: null,
              } as OrchestrationV2Run,
              rootNode: undefined,
              scope: undefined,
              providerThread: undefined,
              preservedCheckpointOrdinals: [],
              sideChat: false,
              thread: undefined,
              repositoryScopes: [],
              repositoryScopesWithBaseline: [],
            }),
        }),
        Layer.succeed(RunFinalization.RunFinalizationObserver, {
          refresh,
          refreshAfterTurn: () => Effect.void,
          refreshRepositories: ({ cwds }) =>
            Effect.sync(() => {
              steps.push(`repositories:${cwds.join(",")}`);
            }),
        }),
      ),
    ),
  );
};

it.effect("completes finalization when the post-checkpoint workspace refresh fails", () => {
  const threadId = ThreadId.make("thread_refresh_failure");
  const runId = RunId.make("run_refresh_failure");
  const scopeId = CheckpointScopeId.make("scope_refresh_failure");
  const captured: string[] = [];
  const layer = finalizationLayer(threadId, scopeId, runId, captured, () =>
    Effect.gen(function* () {
      captured.push("refresh");
      return yield* new RunFinalization.RunFinalizationRefreshError({
        cwd: "/repo",
        cause: new Error("Git command timed out"),
      });
    }),
  );
  return Effect.gen(function* () {
    const service = yield* RunFinalization.RunFinalizationService;
    yield* service.finalize({ threadId, runId, scopeId });
    // Only the tracked repository this run checkpointed is refreshed.
    assert.deepEqual(captured, ["checkpoint", "refresh", "repositories:/api", "finalized"]);
  }).pipe(Effect.provide(layer));
});

it.effect("preserves checkpoint failures without refreshing the workspace", () => {
  const threadId = ThreadId.make("thread_capture_failure");
  const runId = RunId.make("run_capture_failure");
  const scopeId = CheckpointScopeId.make("scope_capture_failure");
  const captureError = new CheckpointCapture.CheckpointCaptureExecutionError({
    threadId,
    runId,
    scopeId,
    cause: new Error("Checkpoint capture failed"),
  });
  const refresh = vi.fn(() => Effect.void);
  const layer = RunFinalization.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(EventSink.EventSinkV2)({
          hasRunFinalization: () => Effect.succeed(false),
        }),
        Layer.mock(CheckpointCapture.CheckpointCaptureServiceV2)({
          execute: () => Effect.fail(captureError),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getCheckpointRefresh: () => Effect.die("capture failed before context lookup"),
        }),
        Layer.succeed(RunFinalization.RunFinalizationObserver, {
          refresh,
          refreshAfterTurn: () => Effect.void,
          refreshRepositories: () => Effect.void,
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const service = yield* RunFinalization.RunFinalizationService;
    const error = yield* service.finalize({ threadId, runId, scopeId }).pipe(Effect.flip);
    assert.equal(error.operation, "capture-checkpoint");
    assert.strictEqual(error.cause, captureError);
    assert.equal(refresh.mock.calls.length, 0);
  }).pipe(Effect.provide(layer));
});

it.effect("preserves checkpoint context read failures without refreshing the workspace", () => {
  const threadId = ThreadId.make("thread_context_failure");
  const runId = RunId.make("run_context_failure");
  const scopeId = CheckpointScopeId.make("scope_context_failure");
  const contextError = new ProjectionStore.ProjectionStoreReadError({
    threadId,
    cause: new Error("Checkpoint context read failed"),
  });
  const refresh = vi.fn(() => Effect.void);
  const layer = RunFinalization.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(EventSink.EventSinkV2)({
          hasRunFinalization: () => Effect.succeed(false),
        }),
        Layer.mock(CheckpointCapture.CheckpointCaptureServiceV2)({ execute: () => Effect.void }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getCheckpointRefresh: () => Effect.fail(contextError),
          getCheckpointContext: () => Effect.fail(contextError),
        }),
        Layer.succeed(RunFinalization.RunFinalizationObserver, {
          refresh,
          refreshAfterTurn: () => Effect.void,
          refreshRepositories: () => Effect.void,
        }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const service = yield* RunFinalization.RunFinalizationService;
    const error = yield* service.finalize({ threadId, runId, scopeId }).pipe(Effect.flip);
    assert.equal(error.operation, "refresh-workspace");
    assert.strictEqual(error.cause, contextError);
    assert.equal(refresh.mock.calls.length, 0);
  }).pipe(Effect.provide(layer));
});

it.effect("completes finalization without waiting for the display refresh", () => {
  const threadId = ThreadId.make("thread_slow_refresh");
  const runId = RunId.make("run_slow_refresh");
  const scopeId = CheckpointScopeId.make("scope_slow_refresh");
  const steps: string[] = [];
  const release = Deferred.makeUnsafe<void>();
  const refreshed = Deferred.makeUnsafe<void>();
  const layer = finalizationLayer(threadId, scopeId, runId, steps, () =>
    Deferred.await(release).pipe(Effect.andThen(Deferred.succeed(refreshed, undefined))),
  );
  return Effect.gen(function* () {
    const service = yield* RunFinalization.RunFinalizationService;
    const finalize = yield* service
      .finalize({ threadId, runId, scopeId })
      .pipe(Effect.timeoutOption("1 minute"), Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 minute");
    assert.isTrue(
      Option.isSome(yield* Fiber.join(finalize)),
      "finalization waited on the display refresh, blocking the thread's next turn",
    );
    yield* Deferred.succeed(release, undefined);
    yield* Deferred.await(refreshed);
  }).pipe(Effect.provide(layer));
});

const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));

it.effect(
  "blocks next-turn starts and file-restoring rollbacks during capture, but not conversation-only rollbacks",
  () =>
    Effect.gen(function* () {
      const queue = yield* EffectOutbox.EffectOutboxV2;

      // Conversation-only rollback (restoreFiles: false) does not touch files, so it runs alongside capture.
      yield* queue.enqueue([captureEffect, rollbackEffect(false)]);
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-1" })).id,
        captureEffect.id,
      );
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-2" })).id,
        rollbackEffect(false).id,
      );
      yield* queue.succeed({ effectId: rollbackEffect(false).id, workerId: "slot-2" });

      // Next-turn start and file-restoring rollback stay blocked until capture succeeds.
      yield* queue.enqueue([startEffect, rollbackEffect(undefined)]);
      assert.isTrue(Option.isNone(yield* queue.claimNext({ workerId: "slot-3" })));

      yield* queue.succeed({ effectId: captureEffect.id, workerId: "slot-1" });
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-1" })).id,
        startEffect.id,
      );
      yield* queue.succeed({ effectId: startEffect.id, workerId: "slot-1" });
      assert.equal(
        Option.getOrThrow(yield* queue.claimNext({ workerId: "slot-1" })).id,
        rollbackEffect(undefined).id,
      );
    }).pipe(Effect.provide(layerOutbox)),
);

const layerFinalize = (input: {
  readonly capture: Effect.Effect<void, CheckpointCapture.CheckpointCaptureExecutionError>;
  readonly refresh: (typeof RunFinalization.RunFinalizationObserver)["Service"]["refresh"];
}) => {
  const db = SqlitePersistence.layerMemory;
  const stores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
    Layer.provide(Layer.merge(db, NodeCrypto.layer)),
  );
  const sink = EventSink.layer.pipe(Layer.provide(Layer.merge(stores, db)));
  const finalization = RunFinalization.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        stores,
        sink,
        Layer.succeed(CheckpointCapture.CheckpointCaptureServiceV2, {
          execute: () => input.capture,
        }),
        Layer.succeed(RunFinalization.RunFinalizationObserver, {
          refresh: input.refresh,
          refreshAfterTurn: () => Effect.void,
          refreshRepositories: () => Effect.void,
        }),
      ),
    ),
  );
  return Layer.mergeAll(sink, finalization);
};

const seedCheckpointScope = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: EventId.make("evt:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          id: threadId,
          projectId: ProjectId.make("project:finalization"),
          title: "Finalization",
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: "/repo",
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdBy: "user",
          creationSource: "web",
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      },
      {
        id: EventId.make("evt:scope"),
        type: "checkpoint-scope.created",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: scopeId,
          threadId,
          runId,
          nodeId: NodeId.make("node:finalization"),
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: "/repo",
          createdAt: now,
        },
      },
    ],
  });
});

it.effect(
  "completes finalization without waiting for the display refresh and swallows refresh errors",
  () => {
    const release = Deferred.makeUnsafe<void>();
    const refreshed = Deferred.makeUnsafe<void>();
    const layer = layerFinalize({
      capture: Effect.void,
      refresh: () =>
        Deferred.await(release).pipe(
          Effect.andThen(Deferred.succeed(refreshed, undefined)),
          Effect.andThen(
            Effect.fail(
              new RunFinalization.RunFinalizationRefreshError({
                cwd: "/repo",
                cause: "VCS process timed out",
              }),
            ),
          ),
        ),
    });
    return Effect.gen(function* () {
      yield* seedCheckpointScope;
      const service = yield* RunFinalization.RunFinalizationService;
      const finalize = yield* service
        .finalize({ threadId, runId, scopeId })
        .pipe(Effect.timeoutOption("1 minute"), Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 minute");
      assert.isTrue(
        Option.isSome(yield* Fiber.join(finalize)),
        "finalization waited on the display refresh, blocking the thread's next turn",
      );
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(refreshed);
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  {
    label: "discovers a new PR for the completed run's branch",
    refName: "feature",
    isDefaultRef: false,
    threadBranch: "feature",
    activeRunId: null,
    expected: true,
  },
  {
    label: "leaves the default branch's PR cache alone",
    refName: "main",
    isDefaultRef: true,
    threadBranch: "main",
    activeRunId: null,
    expected: false,
  },
  {
    label: "does not refresh another thread's checkout",
    refName: "other",
    isDefaultRef: false,
    threadBranch: "feature",
    activeRunId: null,
    expected: false,
  },
  {
    label: "does not refresh during a newer active run",
    refName: "feature",
    isDefaultRef: false,
    threadBranch: "feature",
    activeRunId: RunId.make("newer-run"),
    expected: false,
  },
] as const)("$label", (scenario) =>
  Effect.sync(() => {
    assert.equal(
      RunFinalization.shouldRefreshPullRequestStatus({
        refName: scenario.refName,
        isDefaultRef: scenario.isDefaultRef,
        threadBranch: scenario.threadBranch,
        activeRunId: scenario.activeRunId,
        completedRunId: runId,
      }),
      scenario.expected,
    );
  }),
);
