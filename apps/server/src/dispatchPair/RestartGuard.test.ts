import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DispatchPairState from "./DispatchPairState.ts";
import * as RestartGuard from "./RestartGuard.ts";

const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const driver = ProviderDriverKind.make("codex");

const layerProjections = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const addThread = Effect.fnUntraced(function* (
  name: string,
  statuses: ReadonlyArray<OrchestrationV2Run["status"]>,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* store.apply({
    id: EventId.make(`event:${name}:thread`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:guard"),
      title: name,
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  for (const [index, status] of statuses.entries()) {
    const runId = RunId.make(`run:${name}:${index}`);
    const nodeId = NodeId.make(`node:${name}:${index}`);
    yield* store.apply({
      id: EventId.make(`event:${name}:run:${index}`),
      type: "run.created",
      threadId,
      runId,
      nodeId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal: index + 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${name}:${index}`),
        rootNodeId: nodeId,
        activeAttemptId: null,
        status,
        requestedAt: now,
        startedAt: status === "completed" ? now : null,
        completedAt: status === "completed" ? now : null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
  }
  return threadId;
});

const putBackgroundItem = Effect.fnUntraced(function* (
  name: string,
  runIndex: number,
  kind: "shell" | "subagent",
  status: "running" | "completed" = "running",
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${name}`);
  const runId = RunId.make(`run:${name}:${runIndex}`);
  const nodeId = NodeId.make(`node:${name}:${runIndex}`);
  yield* store.apply({
    id: EventId.make(`event:${name}:${kind}:${status}`),
    type: "turn-item.updated",
    threadId,
    runId,
    nodeId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`item:${name}:${kind}`),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: kind === "shell" ? 1 : 2,
      title: kind,
      status,
      startedAt: now,
      completedAt: status === "completed" ? now : null,
      updatedAt: now,
      ...(kind === "shell"
        ? { type: "command_execution", input: "sleep 60" }
        : {
            type: "subagent",
            subagentId: NodeId.make(`node:${name}:subagent`),
            origin: "app_owned",
            driver,
            providerInstanceId,
            childThreadId: ThreadId.make(`thread:${name}:subagent`),
            prompt: "Review",
            result: null,
          }),
    },
  });
});

const addProviderThread = Effect.fnUntraced(function* (
  threadId: ThreadId,
  pendingBackgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  yield* store.apply({
    id: EventId.make(`event:${threadId}:provider`),
    type: "provider-thread.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: ProviderThreadId.make(`provider-${threadId}`),
      driver,
      providerInstanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      pendingBackgroundTasks,
    },
  });
});

const pair = (environmentId: string | null, partsRunning: number) => ({
  environmentId: environmentId === null ? null : EnvironmentId.make(environmentId),
  progress: { partsRunning },
});

const guardWith = (pairs: ReadonlyArray<ReturnType<typeof pair>> | null) =>
  RestartGuard.RestartGuard.pipe(
    Effect.provide(
      RestartGuard.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(DispatchPairState.DispatchPairState)({
              latest: Effect.succeed(
                pairs === null ? null : ({ snapshot: { status: "ready", pairs } } as never),
              ),
            }),
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
            }),
          ),
        ),
      ),
    ),
  );

const workWith = (pairs: ReadonlyArray<ReturnType<typeof pair>> | null) =>
  guardWith(pairs).pipe(Effect.flatMap((guard) => guard.workInProgress));

it.effect.each(["preparing", "starting", "running", "waiting"] as const)(
  "counts a thread with a %s run",
  (status) =>
    Effect.gen(function* () {
      yield* addThread("busy", [status]);
      expect(yield* workWith([])).toEqual({ workingThreads: 1, runningParts: 0 });
    }).pipe(Effect.provide(layerProjections)),
);

it.effect.each(["queued", "completed", "interrupted", "failed", "cancelled"] as const)(
  "does not count a thread whose only run is %s",
  (status) =>
    Effect.gen(function* () {
      yield* addThread("quiet", [status]);
      expect(yield* workWith([])).toEqual({ workingThreads: 0, runningParts: 0 });
    }).pipe(Effect.provide(layerProjections)),
);

it.effect("counts working threads, not their runs", () =>
  Effect.gen(function* () {
    yield* addThread("two-runs", ["running", "waiting"]);
    yield* addThread("second", ["completed", "running"]);
    yield* addThread("done", ["completed"]);
    expect(yield* workWith([])).toEqual({ workingThreads: 2, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect.each(["shell", "subagent"] as const)("counts a completed run's pending %s item", (kind) =>
  Effect.gen(function* () {
    yield* addThread(kind, ["queued", "completed"]);
    yield* putBackgroundItem(kind, 1, kind);
    expect(yield* workWith([])).toEqual({ workingThreads: 1, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("counts a completed run's pending provider monitor", () =>
  Effect.gen(function* () {
    const threadId = yield* addThread("monitor", ["completed"]);
    yield* addProviderThread(threadId, [{ kind: "monitor", taskId: "monitor" }]);
    expect(yield* workWith([])).toEqual({ workingThreads: 1, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect.each([
  { active: "waiting", statuses: ["waiting"] },
  { active: "running", statuses: ["running", "completed"] },
] as const)(
  "counts a thread whose runs include $active only once even with pending work",
  ({ statuses }) =>
    Effect.gen(function* () {
      const threadId = yield* addThread("busy", statuses);
      yield* addProviderThread(threadId, [{ kind: "monitor", taskId: "monitor" }]);
      yield* putBackgroundItem("busy", 0, "shell");
      expect(yield* workWith([])).toEqual({ workingThreads: 1, runningParts: 0 });
    }).pipe(Effect.provide(layerProjections)),
);

it.effect("counts multiple background items on one completed thread once across reads", () =>
  Effect.gen(function* () {
    yield* addThread("busy", ["completed"]);
    yield* putBackgroundItem("busy", 0, "shell");
    yield* putBackgroundItem("busy", 0, "subagent");
    yield* addThread("active", ["running"]);
    const monitorThreadId = yield* addThread("monitor", ["completed"]);
    yield* addProviderThread(monitorThreadId, [{ kind: "monitor", taskId: "monitor" }]);
    const guard = yield* guardWith([]);
    expect(yield* guard.workInProgress).toEqual({ workingThreads: 3, runningParts: 0 });
    expect(yield* guard.workInProgress).toEqual({ workingThreads: 3, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("stops counting a completed thread when its last background item finishes", () =>
  Effect.gen(function* () {
    const threadId = yield* addThread("finishing", ["queued", "completed"]);
    yield* addProviderThread(threadId, []);
    yield* putBackgroundItem("finishing", 1, "shell");
    const guard = yield* guardWith([]);
    expect(yield* guard.workInProgress).toEqual({ workingThreads: 1, runningParts: 0 });
    yield* putBackgroundItem("finishing", 1, "shell", "completed");
    expect(yield* guard.workInProgress).toEqual({ workingThreads: 0, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("uses the greatest run ordinal even when that run is queued", () =>
  Effect.gen(function* () {
    yield* addThread("queued", ["completed", "queued"]);
    yield* putBackgroundItem("queued", 0, "shell");
    expect(yield* workWith([])).toEqual({ workingThreads: 0, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("does not count a pending item from a rolled-back run", () =>
  Effect.gen(function* () {
    yield* addThread("rollback", ["queued", "rolled_back", "completed"]);
    yield* putBackgroundItem("rollback", 1, "shell");
    expect(yield* workWith([])).toEqual({ workingThreads: 0, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("does not count a provider roster when there is no latest run", () =>
  Effect.gen(function* () {
    const threadId = yield* addThread("no-run", []);
    yield* addProviderThread(threadId, [{ kind: "monitor", taskId: "monitor" }]);
    expect(yield* workWith([])).toEqual({ workingThreads: 0, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("does not count a completed thread that only has a pull request watch", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addThread("watch", ["queued", "completed"]);
    const { thread } = yield* store.getThreadProjection(threadId);
    const now = yield* DateTime.now;
    const timestamp = DateTime.formatIso(now);
    yield* store.apply({
      id: EventId.make("event:watch:linked"),
      type: "thread.pull-request-synced",
      threadId,
      occurredAt: now,
      payload: {
        ...thread,
        pullRequests: [
          {
            host: "github.com",
            repository: "owner/repository",
            number: 42,
            url: "https://github.com/owner/repository/pull/42",
            source: "manual",
            linkedAt: timestamp,
            snapshot: null,
            stack: null,
            watch: {
              startedAt: timestamp,
              headSha: null,
              failedChecks: [],
              passedChecks: [],
              passed: false,
              remarksThrough: timestamp,
              remarkIds: [],
              conflicting: false,
              wakes: 0,
              checksPending: true,
            },
          },
        ],
      },
    });
    expect(yield* workWith([])).toEqual({ workingThreads: 0, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("sums the running parts of this environment's pairs only", () =>
  Effect.gen(function* () {
    const work = yield* workWith([
      pair("env-1", 2),
      pair("env-2", 5),
      pair(null, 7),
      pair("env-1", 1),
    ]);
    expect(work).toEqual({ workingThreads: 0, runningParts: 3 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("counts no parts before the first dp read, and still counts threads", () =>
  Effect.gen(function* () {
    yield* addThread("busy", ["running"]);
    expect(yield* workWith(null)).toEqual({ workingThreads: 1, runningParts: 0 });
  }).pipe(Effect.provide(layerProjections)),
);

it.effect("still counts running parts when the threads cannot be read", () =>
  Effect.gen(function* () {
    expect(yield* workWith([pair("env-1", 2)])).toEqual({ workingThreads: 0, runningParts: 2 });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () =>
            Effect.fail(new ProjectionStore.ProjectionStoreSetupError({ cause: "unreadable" })),
        }),
        SqlitePersistence.layerMemory,
      ),
    ),
  ),
);

it.effect("discards the thread count when one recovery projection cannot be read", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addThread("busy", ["running"]);
    const missingThreadId = ThreadId.make("thread:missing");
    const work = yield* workWith([pair("env-1", 2)]).pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        ...store,
        getRecoveryThreadIds: () => Effect.succeed([threadId, missingThreadId]),
      }),
    );
    expect(work).toEqual({ workingThreads: 0, runningParts: 2 });
  }).pipe(Effect.provide(layerProjections)),
);
