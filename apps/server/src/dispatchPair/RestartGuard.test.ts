import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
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
  Layer.provide(SqlitePersistence.layerMemory),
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
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
  }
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
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getRecoveryThreadIds: () =>
          Effect.fail(new ProjectionStore.ProjectionStoreSetupError({ cause: "unreadable" })),
      }),
    ),
  ),
);
