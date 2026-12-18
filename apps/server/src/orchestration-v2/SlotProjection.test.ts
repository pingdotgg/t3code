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
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerDatabase = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(SqlitePersistence.layerMemory),
  ),
);

const instanceId = ProviderInstanceId.make("codex");

const makeThread = (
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
  createdAt: DateTime.nowUnsafe(),
  updatedAt: DateTime.nowUnsafe(),
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const putThread =
  (store: ProjectionStore.ProjectionStoreV2Shape) => (value: OrchestrationV2AppThread) =>
    store.apply({
      id: EventId.make(`event:thread:${value.id}`),
      type: "thread.created",
      threadId: value.id,
      occurredAt: DateTime.nowUnsafe(),
      payload: value,
    });

const putRun =
  (store: ProjectionStore.ProjectionStoreV2Shape) =>
  (
    owner: OrchestrationV2AppThread,
    run: Partial<OrchestrationV2Run> & {
      status: OrchestrationV2Run["status"];
      ordinal: number;
    },
  ) =>
    store.apply({
      id: EventId.make(`event:run:${owner.id}:${run.ordinal}:${run.status}`),
      type: "run.updated",
      threadId: owner.id,
      runId: RunId.make(`run:${owner.id}:${run.ordinal}`),
      occurredAt: DateTime.nowUnsafe(),
      payload: {
        id: RunId.make(`run:${owner.id}:${run.ordinal}`),
        threadId: owner.id,
        providerInstanceId: instanceId,
        modelSelection: owner.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${owner.id}:${run.ordinal}`),
        rootNodeId: null,
        activeAttemptId: null,
        requestedAt: DateTime.nowUnsafe(),
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
        ...run,
        ordinal: run.ordinal,
      },
    });

it.effect("counts and orders run slots across threads", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const put = putThread(store);
    const run = putRun(store);
    const normal = makeThread("thread:normal", null);
    const child = makeThread("thread:child", "subagent");
    const remote = makeThread("thread:remote", null, true);
    for (const owner of [normal, child, remote]) yield* put(owner);
    yield* run(normal, { status: "running", ordinal: 1 });
    yield* run(child, { status: "queued", ordinal: 1 });
    yield* run(remote, { status: "queued", ordinal: 1 });
    yield* run(remote, { status: "queued", ordinal: 2, queueHeld: true });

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
    yield* run(child, { status: "running", ordinal: 2 });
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
      occurredAt: DateTime.nowUnsafe(),
      payload: { ...remote, archivedAt: DateTime.nowUnsafe() },
    });
    assert.deepEqual(yield* store.countRunSlots({ scope: "all" }), { active: 2, queued: 1 });
  }).pipe(Effect.provide(layerDatabase)),
);

it.effect("stops counting a dead run's slot after the grace period", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const thread = makeThread("thread:stale", null);
    const providerThreadId = "provider-thread:stale";
    const sessionId = "provider-session:stale";
    yield* putThread(store)(thread);
    yield* putRun(store)(thread, {
      status: "running",
      ordinal: 1,
      providerThreadId: providerThreadId as OrchestrationV2Run["providerThreadId"],
      startedAt: DateTime.subtract(now, { minutes: 45 }),
    });
    // The slot count reads only these rows' status column, so the payload stays empty.
    yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
      (provider_thread_id, thread_id, owner_node_id, provider, provider_session_id, status,
        first_run_ordinal, last_run_ordinal, updated_at, payload_json)
      VALUES (${providerThreadId}, ${thread.id}, NULL, 'codex', ${sessionId}, 'active', 1, 1,
        ${DateTime.formatIso(now)}, '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions
      (provider_session_id, thread_id, provider, status, model, updated_at, payload_json)
      VALUES (${sessionId}, ${thread.id}, 'codex', 'running', NULL,
        ${DateTime.formatIso(now)}, '{}')`;

    const staleBefore = (minutes: number) =>
      DateTime.formatIso(DateTime.subtract(now, { minutes }));
    // A live session keeps its slot however old the run is.
    assert.deepEqual(yield* store.countRunSlots({ scope: "all", staleBefore: staleBefore(30) }), {
      active: 1,
      queued: 0,
    });
    yield* sql`UPDATE orchestration_v2_projection_provider_sessions
      SET status = 'stopped' WHERE provider_session_id = ${sessionId}`;
    // Stopped, but the run is not past the grace period yet.
    assert.deepEqual(yield* store.countRunSlots({ scope: "all", staleBefore: staleBefore(60) }), {
      active: 1,
      queued: 0,
    });
    // Past it, a dead run stops holding the environment's slot.
    assert.deepEqual(yield* store.countRunSlots({ scope: "all", staleBefore: staleBefore(30) }), {
      active: 0,
      queued: 0,
    });
    // Without a cutoff, every active run counts.
    assert.deepEqual(yield* store.countRunSlots({ scope: "all" }), { active: 1, queued: 0 });
  }).pipe(Effect.provide(layerDatabase)),
);
