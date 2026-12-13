import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerDatabase = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect("counts and orders run slots across threads", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const instanceId = ProviderInstanceId.make("codex");
    const thread = (
      id: string,
      relationshipToParent: "subagent" | null,
      delegated = false,
    ): OrchestrationV2AppThread => ({
      id: ThreadId.make(id),
      projectId: ProjectId.make("project:slots"),
      title: id,
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "test" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent,
        rootThreadId: ThreadId.make(id),
      },
      ...(delegated
        ? {
            delegatedFrom: {
              environmentId: EnvironmentId.make("environment:parent"),
              threadId: ThreadId.make("thread:parent"),
              title: "Parent",
            },
          }
        : {}),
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
    });
    const putThread = (value: OrchestrationV2AppThread) =>
      store.apply({
        id: EventId.make(`event:thread:${value.id}`),
        type: "thread.created",
        threadId: value.id,
        occurredAt: now,
        payload: value,
      });
    const putRun = (
      owner: OrchestrationV2AppThread,
      status: OrchestrationV2Run["status"],
      ordinal: number,
      queueHeld = false,
    ) =>
      store.apply({
        id: EventId.make(`event:run:${owner.id}:${ordinal}:${status}`),
        type: "run.updated",
        threadId: owner.id,
        runId: RunId.make(`run:${owner.id}:${ordinal}`),
        occurredAt: now,
        payload: {
          id: RunId.make(`run:${owner.id}:${ordinal}`),
          threadId: owner.id,
          ordinal,
          providerInstanceId: instanceId,
          modelSelection: owner.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`message:${owner.id}:${ordinal}`),
          rootNodeId: null,
          activeAttemptId: null,
          status,
          ...(queueHeld ? { queueHeld: true } : {}),
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });

    const normal = thread("thread:normal", null);
    const child = thread("thread:child", "subagent");
    const remote = thread("thread:remote", null, true);
    for (const owner of [normal, child, remote]) yield* putThread(owner);
    yield* putRun(normal, "running", 1);
    yield* putRun(child, "queued", 1);
    yield* putRun(remote, "queued", 1);
    yield* putRun(remote, "queued", 2, true);

    assert.deepEqual(yield* store.countRunSlots({ scope: "all" }), { active: 1, queued: 2 });
    assert.deepEqual(yield* store.countRunSlots({ scope: "subagents" }), {
      active: 0,
      queued: 2,
    });

    const oldest = yield* store.oldestQueuedRuns({ scope: "subagents", limit: 5 });
    assert.deepEqual(
      oldest.map((entry) => entry.runId),
      [RunId.make(`run:${child.id}:1`), RunId.make(`run:${remote.id}:1`)],
    );
    assert.deepEqual(
      (yield* store.oldestQueuedRuns({
        scope: "subagents",
        excludeRunIds: [RunId.make(`run:${child.id}:1`)],
        limit: 5,
      })).map((entry) => entry.threadId),
      [remote.id],
    );

    // A thread with an active run cannot start its queued one, so it is not offered.
    yield* putRun(child, "running", 2);
    assert.deepEqual(
      (yield* store.oldestQueuedRuns({ scope: "subagents", limit: 5 })).map(
        (entry) => entry.threadId,
      ),
      [remote.id],
    );
    // Archived threads leave the environment's slots entirely; child's queued run remains.
    yield* store.apply({
      id: EventId.make("event:archive-remote"),
      type: "thread.archived",
      threadId: remote.id,
      occurredAt: now,
      payload: { ...remote, archivedAt: now },
    });
    assert.deepEqual(yield* store.countRunSlots({ scope: "all" }), { active: 2, queued: 1 });
  }).pipe(Effect.provide(layerDatabase)),
);
