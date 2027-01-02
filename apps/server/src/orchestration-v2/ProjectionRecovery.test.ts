import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Option from "effect/Option";
import * as Deferred from "effect/Deferred";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Statement from "effect/sql/Statement";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import { restartContinuationRun } from "./RestartContinuation.ts";
import { makeStepRetention } from "./StepRetention.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  EffectOutbox.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const layerRecoveryTest = ProviderRuntimeRecovery.layer.pipe(
  Layer.provideMerge(
    EventSink.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          EventStore.layer,
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
          EffectOutbox.layer,
          IdAllocator.layer,
        ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
  ),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(NodeCrypto.layerSecureRandom),
);
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const driver = ProviderDriverKind.make("codex");

const createThread = Effect.fn(function* (
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:recovery:${name}`);
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:recovery"),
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
    ...overrides,
  };
  yield* projections.apply({
    id: EventId.make(`event:${threadId}:created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: thread,
  });
  return threadId;
});

const createRun = Effect.fn(function* (
  threadId: ThreadId,
  status: OrchestrationV2Run["status"],
  overrides: Partial<OrchestrationV2Run> = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const ordinal = overrides.ordinal ?? 1;
  const runId = RunId.make(`run:${threadId}:${ordinal}`);
  yield* projections.apply({
    id: EventId.make(`event:${runId}:created`),
    type: "run.created",
    threadId,
    runId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: now,
      startedAt: now,
      completedAt: status === "completed" ? now : null,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    },
  });
  return runId;
});

it.effect.each(["startup", "shutdown"] as const)(
  "%s cancels queued buffered wakes and holds durable messages",
  (trigger) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const now = yield* DateTime.now;
      const bufferedThreads = [] as ThreadId[];
      const durableThreads = [] as ThreadId[];
      for (const kind of ["buffered", "user", "notification", "delegated"] as const) {
        const threadId = yield* createThread(`wake:${trigger}:${kind}`);
        const buffered = kind === "buffered";
        (buffered ? bufferedThreads : durableThreads).push(threadId);
        const messageId = MessageId.make(`message:${threadId}`);
        const runId = yield* createRun(threadId, "queued", {
          userMessageId: messageId,
          startedAt: null,
          queuePosition: 1,
        });
        yield* createRun(threadId, "completed", { ordinal: 2 });
        yield* projections.apply({
          id: EventId.make(`message:${threadId}`),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId,
            runId,
            nodeId: null,
            role: "user",
            text: "Queued work",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
            createdBy: kind === "user" ? "user" : "agent",
            creationSource: buffered ? "provider" : "server",
            ...(kind === "user" || kind === "delegated"
              ? {}
              : {
                  notification: {
                    source: { kind: "background_task" as const },
                    outcome: "updated" as const,
                    summary: "Background activity updated",
                  },
                }),
            ...(kind === "delegated"
              ? { delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [] } }
              : {}),
          },
        });
      }
      assert.deepEqual(
        new Set(yield* projections.getRecoveryThreadIds("runtime")),
        new Set([...bufferedThreads, ...durableThreads]),
      );
      const summary = yield* recovery.reconcile(trigger);
      assert.equal(summary.terminalizedRuns, 1);
      for (const threadId of bufferedThreads) {
        const projection = yield* projections.getThreadProjection(threadId);
        assert.equal(projection.runs[0]?.status, "cancelled");
        assert.isNotNull(projection.runs[0]?.completedAt);
        assert.isNull(projection.runs[0]?.queuePosition);
        assert.equal(projection.runs[1]?.status, "completed");
      }
      for (const threadId of durableThreads) {
        const projection = yield* projections.getThreadProjection(threadId);
        assert.equal(projection.runs[0]?.status, "queued");
        assert.isTrue(projection.runs[0]?.queueHeld);
      }
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), []);
    }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect.each(["startup", "shutdown"] as const)(
  "%s recovers the other threads when some hold a row this build cannot decode",
  (trigger) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const unreadable = yield* createThread("a-unreadable");
      const unreadableMessage = yield* createThread("b-unreadable-message");
      const readable = yield* createThread("c-readable");
      const unreadableRunId = yield* createRun(unreadable, "running");
      const queuedRunId = yield* createRun(unreadableMessage, "queued", {
        startedAt: null,
        queuePosition: 1,
      });
      const messageId = MessageId.make(`message:${queuedRunId}`);
      yield* projections.apply({
        id: EventId.make(`event:${messageId}`),
        type: "message.updated",
        threadId: unreadableMessage,
        runId: queuedRunId,
        occurredAt: now,
        payload: {
          id: messageId,
          threadId: unreadableMessage,
          runId: queuedRunId,
          nodeId: null,
          role: "user",
          text: "Queued work",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* createRun(readable, "running");
      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = json_set(payload_json, '$.status', 'from-a-newer-build')
        WHERE run_id = ${unreadableRunId}
      `;
      // Read only after the thread's recovery projection decoded.
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.role', 'from-a-newer-build')
        WHERE message_id = ${messageId}
      `;
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), [
        unreadable,
        unreadableMessage,
        readable,
      ]);

      const summary = yield* recovery.reconcile(trigger);

      assert.equal(summary.terminalizedRuns, 1);
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), [
        unreadable,
        unreadableMessage,
      ]);
    }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect.each([
  ["cut off", '{"id":"item'],
  ["blank", ""],
] as const)(
  "startup recovers the other threads when a running subagent's item JSON is %s",
  ([, damagedJson]) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const damaged = yield* createThread("a-damaged-item");
      const readable = yield* createThread("b-readable");
      const settledRunId = yield* createRun(damaged, "completed");
      yield* createRun(readable, "running");
      const subagentId = NodeId.make(`node:${damaged}:subagent`);
      const subagent = {
        threadId: damaged,
        runId: settledRunId,
        origin: "app_owned",
        driver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        prompt: "audit src",
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      } as const;
      yield* projections.apply({
        id: EventId.make(`event:${damaged}:subagent`),
        type: "subagent.updated",
        threadId: damaged,
        occurredAt: now,
        payload: {
          ...subagent,
          id: subagentId,
          parentNodeId: NodeId.make(`node:${damaged}:root`),
          createdBy: "agent",
          nativeTaskRef: null,
          title: null,
          model: null,
        },
      });
      const itemId = TurnItemId.make(`item:${damaged}:subagent`);
      yield* projections.apply({
        id: EventId.make(`event:${damaged}:subagent-item`),
        type: "turn-item.updated",
        threadId: damaged,
        occurredAt: now,
        payload: {
          ...subagent,
          id: itemId,
          nodeId: subagentId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "subagent",
          title: "audit",
          subagentId,
        },
      });
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = ${damagedJson}
        WHERE turn_item_id = ${itemId}
      `;

      const summary = yield* recovery.reconcile("startup");

      assert.equal(summary.terminalizedRuns, 1);
      assert.equal((yield* projections.getThreadProjection(readable)).runs[0]?.status, "cancelled");
    }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("startup keeps other usage limits when one limited thread cannot be decoded", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const launches = yield* DelegateLaunches.DelegateLaunches;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const createLimitedThread = Effect.fnUntraced(function* (name: string, model: string) {
      const threadId = yield* createThread(name);
      const runId = yield* createRun(threadId, "failed", {
        ordinal: 2,
        completedAt: now,
        modelSelection: { ...modelSelection, model },
      });
      yield* projections.apply({
        id: EventId.make(`event:${runId}:limit`),
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`${runId}:limit`),
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "failed",
          title: "Usage limit reached",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "error",
          failure: {
            class: "usage_limit",
            message: "Plan limit reached.",
            resetAt: "2099-01-01T00:00:00.000Z",
            code: "usageLimitExceeded",
            retryable: null,
          },
        },
      });
      return threadId;
    });
    const unreadable = yield* createLimitedThread("a-unreadable-limit", "unreadable-model");
    const readable = yield* createLimitedThread("b-readable-limit", "readable-model");
    const malformed = yield* createLimitedThread("c-malformed-run", "malformed-model");
    const malformedError = yield* createLimitedThread("e-malformed-error", "malformed-error-model");
    const source = yield* createRun(readable, "failed", { completedAt: now });
    const held = yield* createThread("d-malformed-below-held");
    const presented = yield* createRun(held, "completed");
    yield* createRun(held, "queued", { ordinal: 2, queueHeld: true });
    yield* sql`
      UPDATE orchestration_v2_projection_runs
      SET payload_json = json_set(payload_json, '$.usageLimitContinuationOfRunId', ${source})
      WHERE thread_id = ${readable} AND ordinal = 2
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_runs SET payload_json = '{'
      WHERE thread_id = ${malformed} OR run_id IN (${source}, ${presented})
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_turn_items SET payload_json = '{'
      WHERE thread_id = ${malformedError}
    `;
    // The thread list and the settlement sweep read the same rows once startup is done.
    const listed = (yield* projections.getShellSnapshot()).threads.map((thread) => thread.id);
    const swept = (yield* projections.getSettlementCandidates()).map((thread) => thread.id);
    assert.sameMembers(listed, [unreadable, readable, malformed, malformedError, held]);
    assert.sameMembers(swept, [unreadable, readable, malformed, malformedError, held]);
    // Resuming would fail on the damaged source run, so only the intact thread is planned.
    const resumable = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: true,
      snooze: false,
    });
    assert.deepEqual(
      resumable.map((thread) => thread.id),
      [unreadable],
    );
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.settledOverride', 'from-a-newer-build')
      WHERE thread_id = ${unreadable}
    `;
    const restored = [] as Array<string | undefined>;
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provideService(DelegateLaunches.DelegateLaunches, {
        ...launches,
        observe: (_instanceId, item) =>
          Effect.sync(() => {
            restored.push("model" in item ? item.model : undefined);
          }),
      }),
      Effect.provide(ServerSettings.layerTest()),
    );

    yield* recovery.reconcile("startup");

    assert.deepEqual(restored, ["readable-model"]);
  }).pipe(
    Effect.provide(
      Layer.merge(
        layerRecoveryTest,
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
    ),
  ),
);

it.effect("a database failure in a later read still stops startup recovery", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = yield* createThread("database-failure");
    yield* createRun(threadId, "running", {
      activeAttemptId: RunAttemptId.make("attempt:database-failure"),
    });
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, {
        ...projections,
        getThreadRecords: (...args) =>
          sql`DROP TABLE orchestration_v2_projection_provider_turns`.pipe(
            Effect.orDie,
            Effect.andThen(projections.getThreadRecords(...args)),
          ),
      }),
      Effect.provide(ServerSettings.layerTest()),
    );

    const error = yield* recovery.reconcile("startup").pipe(Effect.flip);

    assert.equal(error.operation, "read-projections");
    assert.equal(error.threadId, threadId);
  }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect.each(["startup", "shutdown"] as const)(
  "stops a detached session and its orphaned active provider thread on %s",
  (trigger) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const now = yield* DateTime.now;
      const threadId = yield* createThread("detached-session", { settledAt: now });
      yield* createRun(threadId, "completed");
      const providerSessionId = ProviderSessionId.make("session:recovery:detached");
      yield* projections.apply({
        id: EventId.make("event:recovery:detached-session:attached"),
        type: "provider-session.attached",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:recovery:detached-session:detached"),
        type: "provider-session.detached",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { providerSessionId, detachedAt: now, reason: "Thread settled." },
      });
      const providerThreadId = ProviderThreadId.make("provider-thread:recovery:detached");
      yield* projections.apply({
        id: EventId.make("event:recovery:detached-provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          appThreadId: threadId,
          ownerNodeId: null,
          driver,
          providerInstanceId,
          providerSessionId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), [threadId]);

      yield* TestClock.adjust("60 days");
      const summary = yield* recovery.reconcile(trigger);

      assert.equal(summary.stoppedSessions, 1);
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly status: string }>`
      SELECT status FROM orchestration_v2_projection_provider_sessions
      WHERE provider_session_id = ${providerSessionId}
    `;
      assert.deepEqual(rows, [{ status: "stopped" }]);
      const projection = yield* projections.getThreadProjection(threadId);
      assert.equal(projection.providerThreads[0]?.status, "idle");
      assert.deepEqual(projection.providerThreads[0]?.updatedAt, DateTime.add(now, { days: 60 }));
      // Nothing ran, so the settled thread keeps its place in recency order.
      assert.deepEqual(projection.thread.updatedAt, now);
      assert.deepEqual(projection.updatedAt, now);
      assert.deepEqual((yield* projections.getThreadShell(threadId))?.updatedAt, now);
      const eventStore = yield* EventStore.EventStoreV2;
      const sequence = yield* eventStore.latestSequence();
      // A projection rebuilt from the log has to skip the same bumps.
      const stored = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
      assert.deepEqual(
        stored.map(({ event }) => [event.type, event.cleanup]),
        [
          ["provider-thread.updated", true],
          ["provider-session.updated", true],
        ],
      );
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), []);
      yield* recovery.reconcile(trigger);
      assert.equal(yield* eventStore.latestSequence(), sequence);
    }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("selects unfinished recovery work without reading settled thread histories", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    for (let index = 0; index < 600; index += 1) {
      yield* createRun(yield* createThread(`settled-${index}`), "completed");
    }
    const queued = yield* createThread("queued");
    const archived = yield* createThread("archived", { archivedAt: now });
    const deleted = yield* createThread("deleted", { deletedAt: now });
    const blocked = yield* createThread("blocked");
    yield* createRun(queued, "completed");
    for (const threadId of [queued, archived, deleted, blocked]) {
      yield* createRun(threadId, "queued", threadId === queued ? { ordinal: 2 } : {});
    }
    yield* createRun(blocked, "waiting", { ordinal: 2 });
    const background = yield* createThread("background");
    yield* createRun(background, "completed");
    yield* projections.apply({
      id: EventId.make("event:recovery:background"),
      type: "turn-item.updated",
      threadId: background,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:recovery:background"),
        threadId: background,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "dynamic_tool",
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        toolName: "background",
        input: null,
        output: null,
      },
    });
    const outboxOnly = yield* createThread("outbox-only");
    const unread = yield* createThread("unread-launch");
    const finishedRun = yield* createRun(unread, "completed");
    yield* projections.apply({
      id: EventId.make("event:recovery:unread-launch"),
      type: "turn-item.updated",
      threadId: unread,
      runId: finishedRun,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:recovery:unread-launch"),
        threadId: unread,
        runId: finishedRun,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        type: "notification",
        source: { kind: "system", launchedThreadId: queued },
        outcome: "completed",
        summary: "Launched thread completed",
        status: "pending",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });
    yield* outbox.enqueue([
      {
        id: "effect:recovery:outbox-only",
        commandId: CommandId.make("command:recovery:outbox-only"),
        threadId: outboxOnly,
        request: { type: "provider-turn.start", runId: RunId.make("run:outbox-only") },
      },
    ]);
    const requestOnly = yield* createThread("request-only");
    yield* projections.apply({
      id: EventId.make("event:recovery:request-only"),
      type: "runtime-request.updated",
      threadId: requestOnly,
      occurredAt: now,
      payload: {
        id: RuntimeRequestId.make("request:recovery:pending"),
        nodeId: NodeId.make("node:recovery:request"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "not_resumable", reason: "Process stopped" },
        createdAt: now,
        resolvedAt: null,
      },
    });
    const delivery = yield* createThread("delivery", { archivedAt: now });
    yield* createRun(delivery, "completed", {
      delegatedCompletion: {
        disposition: "open",
        nextGeneration: 2,
        delivery: { generation: 1, messageId: MessageId.make("message:delivery"), taskIds: [] },
      },
    });

    yield* sql`
      UPDATE orchestration_v2_projection_runs SET payload_json = '{broken'
      WHERE thread_id = ${ThreadId.make("thread:recovery:settled-599")}
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_runs SET payload_json = '{broken'
      WHERE thread_id = ${queued} AND ordinal = 1
    `;
    for (const [kind, expected, ...indexes] of [
      [
        "runtime",
        [archived, background, blocked, outboxOnly, queued, requestOnly],
        "nodes_live_idx",
        "runs_recovery_idx",
        "provider_threads_pending_tasks_idx",
        "subagents_settled_idx",
      ],
      ["queued-runs", [queued], "runs_recovery_idx"],
      ["restart-continuations", [], "turn_items_active_ordinal_idx", "runs_recovery_idx"],
      ["unread-steers", [unread], "turn_items_active_ordinal_idx"],
      ["delegated-completions", [delivery], "runs_delegated_delivery_idx"],
      [
        "subagent-results",
        [],
        "threads_subagent_result_idx",
        "runs_delegated_task_idx",
        "context_transfers_subagent_result_idx",
      ],
    ] as const) {
      const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
      const observe: Statement.Transformer = (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      };
      assert.deepEqual(
        yield* projections
          .getRecoveryThreadIds(kind)
          .pipe(Effect.provideService(Statement.CurrentTransformer, observe)),
        expected,
      );
      const [query, params] = statements[0]!;
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
      for (const index of indexes) {
        assert.isTrue(
          plan.some((row) => row.detail.includes(index)),
          `Expected ${kind} to use ${index}. Plan was ${JSON.stringify(plan)}`,
        );
      }
    }
    const recoveryState = yield* projections.getRuntimeRecoveryProjection(queued);
    assert.deepEqual(
      recoveryState.runs.map((run) => run.id),
      [RunId.make(`run:${queued}:2`)],
    );
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), [
      queued,
      ThreadId.make("thread:recovery:settled-599"),
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("recovers terminal subagent results until their cross-thread transfer exists", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const parent = yield* createThread("subagent-parent");
    const children: Array<ThreadId> = [];
    for (const name of ["terminal", "archived", "deleted", "running", "held", "queued"]) {
      const child = yield* createThread(`subagent-${name}`, {
        lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
        forkedFrom: { type: "node", nodeId: NodeId.make(`node:${name}`) },
        archivedAt: name === "archived" ? now : null,
        deletedAt: name === "deleted" ? now : null,
      });
      yield* createRun(child, name === "running" ? "running" : "completed");
      if (name === "held" || name === "queued") {
        yield* createRun(child, "queued", {
          ordinal: 2,
          startedAt: null,
          ...(name === "held" ? { queueHeld: true } : {}),
        });
      }
      children.push(child);
    }
    const terminalChildren = new Set([children[0]!, children[1]!, children[4]!]);
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("subagent-results")),
      terminalChildren,
    );

    const completed = children[0]!;
    const transferId = ContextTransferId.make("transfer:recovery:subagent-result");
    yield* projections.apply({
      id: EventId.make("event:recovery:subagent-result"),
      type: "context-transfer.created",
      threadId: parent,
      occurredAt: now,
      payload: {
        id: transferId,
        type: "subagent_result",
        sourceThreadId: completed,
        targetThreadId: parent,
        sourcePoint: { threadId: completed },
        basePoint: null,
        sourceProviderInstanceId: providerInstanceId,
        targetProviderInstanceId: providerInstanceId,
        targetRunId: null,
        status: "pending",
        resolution: null,
        createdBy: "system",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: null,
      },
    });
    const archivedChild = children[1];
    assert.isDefined(archivedChild);
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("subagent-results")),
      new Set([archivedChild, children[4]!]),
    );
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), []);
    yield* sql`
      UPDATE orchestration_v2_projection_context_transfers SET payload_json = '{}'
      WHERE context_transfer_id = ${transferId}
    `;
    assert.deepEqual(
      new Set(yield* projections.getUnreadableThreadIds()),
      new Set([parent, completed]),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("recovers only recorded follow-up results with SQLite projections", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const parent = yield* createThread("followup-parent");
    const child = yield* createThread("followup-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
      forkedFrom: { type: "node", nodeId: NodeId.make("node:original") },
    });
    const originalRunId = yield* createRun(child, "completed");
    yield* projections.apply({
      id: EventId.make("event:original-result"),
      type: "context-transfer.created",
      threadId: parent,
      occurredAt: now,
      payload: {
        id: ContextTransferId.make("transfer:original-result"),
        type: "subagent_result",
        sourceThreadId: child,
        targetThreadId: parent,
        sourcePoint: { threadId: child, runId: originalRunId },
        basePoint: null,
        sourceProviderInstanceId: providerInstanceId,
        targetProviderInstanceId: providerInstanceId,
        targetRunId: null,
        status: "pending",
        resolution: null,
        createdBy: "system",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: null,
      },
    });
    yield* createRun(child, "completed", { ordinal: 2 });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), []);
    const taskId = NodeId.make("node:followup");
    yield* createRun(child, "completed", { ordinal: 3, delegatedTaskId: taskId });
    yield* createRun(child, "running", { ordinal: 4 });
    const task = {
      id: taskId,
      threadId: parent,
      runId: null,
      parentNodeId: NodeId.make("node:parent"),
      origin: "app_owned" as const,
      createdBy: "agent" as const,
      driver,
      providerInstanceId,
      providerThreadId: null,
      childThreadId: child,
      nativeTaskRef: null,
      prompt: "Check the follow-up.",
      title: null,
      model: null,
      status: "running" as const,
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    yield* projections.apply({
      id: EventId.make("event:followup-task"),
      type: "subagent.updated",
      threadId: parent,
      occurredAt: now,
      payload: task,
    });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), [child]);
    yield* projections.apply({
      id: EventId.make("event:followup-settled"),
      type: "subagent.updated",
      threadId: parent,
      occurredAt: now,
      payload: { ...task, status: "completed", result: "Follow-up result.", completedAt: now },
    });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["follow-up task", "held message"] as const)(
  "a %s with damaged JSON does not hide other waiting subagent results",
  (damaged) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const createChild = Effect.fnUntraced(function* (name: string) {
        const parent = yield* createThread(`${name}-parent`);
        const child = yield* createThread(`${name}-child`, {
          lineage: {
            parentThreadId: parent,
            relationshipToParent: "subagent",
            rootThreadId: parent,
          },
          forkedFrom: { type: "node", nodeId: NodeId.make(`node:${name}`) },
        });
        yield* createRun(child, "completed");
        return { parent, child };
      });
      const { parent, child } = yield* createChild("damaged");
      const healthy = yield* createChild("healthy");
      if (damaged === "held message") {
        const runId = yield* createRun(child, "queued", { ordinal: 2, queueHeld: true });
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET payload_json = substr(payload_json, 1, 40) WHERE run_id = ${runId}
        `;
      } else {
        const taskId = NodeId.make("node:damaged-followup");
        yield* createRun(child, "completed", { ordinal: 2, delegatedTaskId: taskId });
        yield* projections.apply({
          id: EventId.make("event:damaged-followup"),
          type: "subagent.updated",
          threadId: parent,
          occurredAt: now,
          payload: {
            id: taskId,
            threadId: parent,
            runId: null,
            parentNodeId: NodeId.make("node:parent"),
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId,
            providerThreadId: null,
            childThreadId: child,
            nativeTaskRef: null,
            prompt: "Check the follow-up.",
            title: null,
            model: null,
            status: "completed",
            result: "Follow-up result.",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
        yield* sql`
          UPDATE orchestration_v2_projection_subagents
          SET payload_json = substr(payload_json, 1, 40) WHERE subagent_id = ${taskId}
        `;
      }

      assert.include(yield* projections.getRecoveryThreadIds("subagent-results"), healthy.child);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("includes shared sessions and provider-owned background rosters in recovery", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const first = yield* createThread("shared-first");
    const second = yield* createThread("shared-second", { archivedAt: now });
    const idleShared = [first, second];
    const sharedWork = yield* createThread("shared-work");
    const providerSessionId = ProviderSessionId.make("session:recovery:shared");
    for (const threadId of [...idleShared, sharedWork]) {
      yield* projections.apply({
        id: EventId.make(`event:${threadId}:session`),
        type: "provider-session.attached",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
    }
    yield* projections.apply({
      id: EventId.make("event:recovery:shared-work"),
      type: "provider-thread.updated",
      threadId: sharedWork,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make("provider-thread:recovery:shared-work"),
        appThreadId: sharedWork,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId,
        nativeThreadRef: { driver, nativeId: "native:shared-work", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [
          { taskId: "awaited", description: "Awaited subagent", kind: "subagent" },
        ],
      },
    });
    const roster = yield* createThread("roster");
    yield* projections.apply({
      id: EventId.make("event:recovery:roster"),
      type: "provider-thread.updated",
      threadId: roster,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make("provider-thread:recovery:roster"),
        appThreadId: roster,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [
          { taskId: "background", description: "Still running", kind: "command" },
        ],
      },
    });
    const prepared = yield* createThread("prepared-continuation");
    const preparedSessionId = ProviderSessionId.make("session:recovery:prepared");
    const preparedProviderThreadId = ProviderThreadId.make("provider-thread:recovery:prepared");
    yield* projections.apply({
      id: EventId.make("event:recovery:prepared-session"),
      type: "provider-session.attached",
      threadId: prepared,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: preparedSessionId,
        driver,
        providerInstanceId,
        status: "stopped",
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("event:recovery:prepared-thread"),
      type: "provider-thread.updated",
      threadId: prepared,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: preparedProviderThreadId,
        appThreadId: prepared,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId: preparedSessionId,
        nativeThreadRef: { driver, nativeId: "native:prepared", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [],
      },
    });
    const preparedRunId = yield* createRun(prepared, "starting", {
      providerThreadId: preparedProviderThreadId,
      restartContinuationOfRunId: RunId.make("run:recovery:source"),
    });
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("restart-continuations")),
      new Set([sharedWork, prepared]),
    );
    // One idle bound thread stops the shared session; the rest have nothing to recover.
    const runtime = yield* projections.getRecoveryThreadIds("runtime");
    assert.deepEqual(
      new Set(runtime.filter((threadId) => !idleShared.includes(threadId))),
      new Set([sharedWork, roster, prepared]),
    );
    assert.equal(runtime.filter((threadId) => idleShared.includes(threadId)).length, 1);
    assert.deepEqual(
      yield* projections.getRecoveryThreadIds("restart-continuations", { include: [] }),
      [],
    );
    assert.deepEqual(
      yield* projections.getRecoveryThreadIds("restart-continuations", {
        exclude: ["project:recovery"],
      }),
      [],
    );
    assert.deepEqual(
      new Set(
        yield* projections.getRecoveryThreadIds("restart-continuations", {
          include: ["project:recovery"],
        }),
      ),
      new Set([sharedWork, prepared]),
    );
    const preparedState = yield* projections.getRuntimeRecoveryProjection(prepared);
    assert.deepEqual(
      preparedState.providerSessions.map((session) => session.id),
      [preparedSessionId],
    );
    assert.equal(restartContinuationRun(preparedState, yield* DateTime.now)?.id, preparedRunId);
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), []);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_projection_provider_sessions SET payload_json = '{}'
      WHERE provider_session_id = ${providerSessionId}
    `;
    assert.deepEqual(
      new Set(yield* projections.getUnreadableThreadIds()),
      new Set([...idleShared, sharedWork]),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["startup", "shutdown"] as const)(
  "%s settles a stale provider thread without making it active again",
  (trigger) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const now = yield* DateTime.now;
      const threadId = yield* createThread(`stale-provider:${trigger}`);
      const previousId = ProviderThreadId.make(`provider-thread:${trigger}:previous`);
      const currentId = ProviderThreadId.make(`provider-thread:${trigger}:current`);
      for (const [id, name, status] of [
        [previousId, "antigravity", "active"],
        [currentId, "codex", "idle"],
      ] as const) {
        yield* projections.apply({
          id: EventId.make(`event:${id}`),
          type: "provider-thread.updated",
          threadId,
          driver: ProviderDriverKind.make(name),
          providerInstanceId: ProviderInstanceId.make(name),
          occurredAt: now,
          payload: {
            id,
            appThreadId: threadId,
            ownerNodeId: null,
            driver: ProviderDriverKind.make(name),
            providerInstanceId: ProviderInstanceId.make(name),
            providerSessionId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status,
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            pendingBackgroundTasks: [],
          },
        });
      }

      yield* recovery.reconcile(trigger);

      const recovered = yield* projections.getThreadProjection(threadId);
      assert.equal(recovered.providerThreads.find(({ id }) => id === previousId)?.status, "idle");
      assert.equal(recovered.thread.activeProviderThreadId, currentId);
    }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("bounds streaming recovery reads by candidate runs and preserves message ordering", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("streaming");
    const other = yield* createThread("streaming-other");
    const empty = yield* createThread("streaming-empty");
    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      if (compiled[0].includes("SELECT message.payload_json")) statements.push(compiled);
      return Effect.succeed(statement);
    };
    const expected: MessageId[] = [];
    const statuses = [
      "queued",
      "preparing",
      "starting",
      "running",
      "waiting",
      "completed",
      "interrupted",
      "rolled_back",
      "failed",
      "cancelled",
    ] as const;
    for (const [index, status] of statuses.entries()) {
      const runId = yield* createRun(threadId, status, { ordinal: index + 1 });
      for (const suffix of ["b", "a", "settled", "wrong-thread"]) {
        const id = MessageId.make(`message:streaming:${index}:${suffix}`);
        const streaming = suffix !== "settled";
        const messageThread = suffix === "wrong-thread" ? other : threadId;
        const createdAt = DateTime.add(now, { seconds: -index });
        yield* projections.apply({
          id: EventId.make(`event:${id}`),
          type: "message.updated",
          threadId: messageThread,
          runId,
          occurredAt: now,
          payload: {
            id,
            threadId: messageThread,
            runId,
            nodeId: null,
            role: "assistant",
            text: id,
            attachments: [],
            streaming,
            createdAt,
            updatedAt: now,
            createdBy: "agent",
            creationSource: "provider",
          },
        });
      }
      if (index < 5)
        expected.unshift(
          MessageId.make(`message:streaming:${index}:a`),
          MessageId.make(`message:streaming:${index}:b`),
        );
    }
    const foreignRun = yield* createRun(other, "running");
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('foreign-run', ${threadId}, ${foreignRun}, 'assistant', 1, '', '', '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('old-history', ${empty}, NULL, 'assistant', 1, '', '', '{}')
    `;
    const projection = yield* projections
      .getRuntimeRecoveryProjection(threadId)
      .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
    assert.deepEqual(
      projection.messages.map((message) => message.id),
      expected,
    );
    const emptyProjection = yield* projections
      .getRuntimeRecoveryProjection(empty)
      .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
    assert.deepEqual(emptyProjection.messages, []);
    assert.equal(statements.length, 2);
    for (const [query, params] of statements) {
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
      assert.isTrue(
        plan.some((row) => row.detail.includes("SEARCH message_run ")),
        JSON.stringify(plan),
      );
      assert.isTrue(
        plan.some((row) => row.detail.includes("messages_run_idx")),
        JSON.stringify(plan),
      );
      assert.isFalse(
        plan.some((row) => /\bSCAN message\b/.test(row.detail)),
        JSON.stringify(plan),
      );
      assert.isFalse(
        plan.some((row) => row.detail.includes("messages_thread_created_idx")),
        JSON.stringify(plan),
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("bounds runtime provider-thread reads by ownership and preserves recovery liveness", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("ownership");
    const other = yield* createThread("other-owner");
    const ownerNodeId = NodeId.make("node:recovery:owner");
    yield* projections.apply({
      id: EventId.make("event:recovery:owner"),
      type: "node.updated",
      threadId,
      nodeId: ownerNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: ownerNodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: ownerNodeId,
        kind: "root_turn",
        status: "completed",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: now,
      },
    });
    const cases = [
      { name: "direct", ownership: "direct", status: "active", ordinal: 2, included: true },
      { name: "owner", ownership: "owner", status: "active", ordinal: null, included: true },
      { name: "owner-only", ownership: "owner", status: "active", ordinal: 1, included: true },
      { name: "subagent", ownership: "subagent", status: "active", ordinal: 1, included: true },
      { name: "duplicate", ownership: "all", status: "active", ordinal: 1, included: true },
      { name: "roster", ownership: "direct", status: "idle", ordinal: 3, included: true },
      { name: "run", ownership: "owner", status: "idle", ordinal: 4, included: true },
      { name: "item", ownership: "subagent", status: "idle", ordinal: 5, included: true },
      { name: "waiting-run", ownership: "direct", status: "idle", ordinal: 6, included: true },
      { name: "settled", ownership: "all", status: "idle", ordinal: 7, included: false },
      { name: "unrelated", ownership: "none", status: "active", ordinal: 8, included: false },
      { name: "unrelated-run", ownership: "none", status: "idle", ordinal: 9, included: false },
    ] as const;
    for (const entry of cases) {
      const id = ProviderThreadId.make(`provider-thread:ownership:${entry.name}`);
      yield* projections.apply({
        id: EventId.make(`event:${id}`),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id,
          appThreadId:
            entry.name === "owner-only"
              ? null
              : entry.ownership === "direct" || entry.ownership === "all"
                ? threadId
                : other,
          ownerNodeId:
            entry.ownership === "owner" || entry.ownership === "all" ? ownerNodeId : null,
          driver,
          providerInstanceId,
          providerSessionId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: entry.status,
          firstRunOrdinal: entry.ordinal,
          lastRunOrdinal: entry.ordinal,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          pendingBackgroundTasks:
            entry.name === "roster"
              ? [{ taskId: "shell", description: "background", kind: "command" }]
              : [],
        },
      });
      if (entry.ownership === "subagent" || entry.ownership === "all") {
        for (const suffix of ["a", "b"]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_subagents
              (subagent_id, thread_id, parent_node_id, provider, provider_thread_id,
               origin, status, updated_at, payload_json)
            VALUES (${`${id}:${suffix}`}, ${threadId}, ${ownerNodeId}, 'codex', ${id},
              'provider_native', 'completed', '', '{}')
          `;
        }
      }
      if (entry.name === "run" || entry.name === "unrelated-run") {
        yield* createRun(threadId, "waiting", { ordinal: entry.ordinal, providerThreadId: id });
      }
    }
    const waitingProviderThreadId = ProviderThreadId.make("provider-thread:ownership:waiting-run");
    const waitingRunId = yield* createRun(threadId, "completed", {
      ordinal: 6,
      providerThreadId: waitingProviderThreadId,
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, provider_thread_id, ordinal, type,
         status, updated_at, payload_json)
      VALUES ('item:ownership', ${threadId}, ${waitingRunId}, ${ownerNodeId},
        ${ProviderThreadId.make("provider-thread:ownership:item")}, 1, 'assistant_message', 'waiting', '', '{}')
    `;
    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const nodeStatements: typeof statements = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      if (compiled[0].includes("SELECT provider_thread.payload_json")) statements.push(compiled);
      if (compiled[0].includes("SELECT node.payload_json")) nodeStatements.push(compiled);
      return Effect.succeed(statement);
    };
    const projection = yield* projections
      .getRuntimeRecoveryProjection(threadId)
      .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
    assert.equal(nodeStatements.length, 1);
    const nodePlan = yield* sql.unsafe<{ detail: string }>(
      `EXPLAIN QUERY PLAN ${nodeStatements[0]![0]}`,
      nodeStatements[0]![1],
    );
    assert.isTrue(
      nodePlan.some((row) => /^SEARCH node USING INDEX .*nodes_live_idx/.test(row.detail)),
      JSON.stringify(nodePlan),
    );
    assert.deepEqual(
      projection.providerThreads.map((row) => row.id),
      cases
        .filter((entry) => entry.included)
        .toSorted((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0) || a.name.localeCompare(b.name))
        .map((entry) => ProviderThreadId.make(`provider-thread:ownership:${entry.name}`)),
    );
    assert.equal(statements.length, 1);
    const [query, params] = statements[0]!;
    const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
    assert.isFalse(
      plan.some((row) => /^SCAN provider_thread(?:$| )/.test(row.detail)),
      JSON.stringify(plan),
    );
    assert.isTrue(
      plan.some((row) => row.detail.includes("provider_threads_owner_idx")),
      JSON.stringify(plan),
    );
    assert.isTrue(
      plan.some((row) =>
        row.detail.includes("COVERING INDEX orchestration_v2_projection_subagents_id_thread_idx"),
      ),
      JSON.stringify(plan),
    );
    assert.isFalse(
      plan.some((row) => /SEARCH (owner|n) USING INDEX .*nodes_thread/.test(row.detail)),
      JSON.stringify(plan),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  ["a wake cut before it started", { status: "starting", startedAt: null }],
] as const)("wakes the run whose subagent lost its shell, past %s", ([, later]) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("subagent-shell");
    const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const providerSessionId = ProviderSessionId.make(`session:${threadId}`);
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:session`),
      type: "provider-session.attached",
      threadId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: providerSessionId,
        driver,
        providerInstanceId,
        status: "ready",
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    const settledRun = yield* createRun(threadId, "completed", { providerThreadId });
    yield* createRun(threadId, later.status, {
      ordinal: 2,
      providerThreadId,
      completedAt: null,
      ...later,
    });
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:roster`),
      type: "provider-thread.updated",
      threadId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 2,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [
          { taskId: "shell", description: "sleep 150", kind: "command", parentTaskId: "agent" },
        ],
      },
    });

    yield* recovery.reconcile("startup");

    const effects = yield* sql<{ readonly effect_id: string }>`
      SELECT effect_id FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}
    `;
    assert.deepEqual(effects, [{ effect_id: `effect:restart-continuation:${settledRun}` }]);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(projection.runs[0]?.restartCancelledBackgroundWork, [
      { kind: "subagent", label: "sleep 150 (subagent agent)", id: "agent" },
    ]);
  }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("wakes a settled run whose native subagent ran on its own provider thread", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("native-subagent");
    const parentProviderThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const childProviderThreadId = ProviderThreadId.make(`provider-thread:${threadId}:child`);
    const providerSessionId = ProviderSessionId.make(`session:${threadId}`);
    const subagentId = NodeId.make(`node:${threadId}:subagent`);
    // An older thread on the same Codex session is recovered first and stops it.
    const sibling = yield* createThread("a-shared-session");
    yield* createRun(sibling, "completed");
    for (const boundThreadId of [sibling, threadId]) {
      yield* projections.apply({
        id: EventId.make(`event:${boundThreadId}:session`),
        type: "provider-session.attached",
        threadId: boundThreadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
    }
    const settledRun = yield* createRun(threadId, "completed", {
      providerThreadId: parentProviderThreadId,
    });
    for (const [id, nativeId] of [
      [parentProviderThreadId, "native-thread"],
      [childProviderThreadId, "agent-thread"],
    ] as const) {
      yield* projections.apply({
        id: EventId.make(`event:${id}`),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id,
          appThreadId:
            id === parentProviderThreadId ? threadId : ThreadId.make(`${threadId}:child`),
          ownerNodeId: null,
          driver,
          providerInstanceId,
          providerSessionId,
          nativeThreadRef: { driver, nativeId, strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: id === parentProviderThreadId ? 1 : null,
          lastRunOrdinal: id === parentProviderThreadId ? 1 : null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
    const subagent = {
      threadId,
      runId: settledRun,
      origin: "provider_native",
      driver,
      providerInstanceId,
      childThreadId: null,
      prompt: "audit src",
      status: "running",
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    } as const;
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:subagent`),
      type: "subagent.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...subagent,
        id: subagentId,
        parentNodeId: NodeId.make(`node:${threadId}:root`),
        createdBy: "agent",
        providerThreadId: childProviderThreadId,
        nativeTaskRef: { driver, nativeId: "call_1:agent-thread", strength: "strong" },
        title: null,
        model: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:subagent-item`),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...subagent,
        id: TurnItemId.make(`item:${threadId}:subagent`),
        nodeId: subagentId,
        providerThreadId: childProviderThreadId,
        providerTurnId: null,
        nativeItemRef: { driver, nativeId: "call_1:agent-thread", strength: "strong" },
        parentItemId: null,
        ordinal: 1,
        type: "subagent",
        title: "audit",
        subagentId,
      },
    });

    yield* recovery.reconcile("startup");

    const effects = yield* sql<{ readonly effect_id: string }>`
      SELECT effect_id FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}
    `;
    assert.deepEqual(effects, [{ effect_id: `effect:restart-continuation:${settledRun}` }]);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(projection.runs[0]?.restartCancelledBackgroundWork, [
      {
        kind: "subagent",
        label: "audit (id agent-thread)",
        id: "resume:codex:agent-thread",
        runId: settledRun,
      },
    ]);
  }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("startup ends the provider turn of a native child root it cancels", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const now = yield* DateTime.now;
    const parentThreadId = yield* createThread("native-child-root-turn-parent");
    const threadId = yield* createThread("native-child-root-turn");
    const rootNodeId = NodeId.make(`node:${threadId}:thread-root`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const providerTurnId = ProviderTurnId.make(`provider-turn:${threadId}`);
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:root`),
      type: "node.updated",
      threadId,
      nodeId: rootNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: rootNodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "running",
        countsForRun: false,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    // A native subagent's turn belongs to no run attempt.
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:provider-turn`),
      type: "provider-turn.updated",
      threadId,
      nodeId: rootNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId: rootNodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    const subagentId = NodeId.make(`node:${parentThreadId}:subagent`);
    yield* projections.apply({
      id: EventId.make(`event:${parentThreadId}:subagent`),
      type: "subagent.updated",
      threadId: parentThreadId,
      occurredAt: now,
      payload: {
        id: subagentId,
        threadId: parentThreadId,
        runId: null,
        parentNodeId: NodeId.make(`node:${parentThreadId}:root`),
        origin: "provider_native",
        createdBy: "agent",
        driver,
        providerInstanceId,
        providerThreadId,
        childThreadId: threadId,
        nativeTaskRef: null,
        title: null,
        model: null,
        prompt: "sleep 300",
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });

    yield* recovery.reconcile("startup");

    const projection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      {
        root: projection.nodes.find((node) => node.id === rootNodeId)?.status,
        providerTurn: projection.providerTurns.find((turn) => turn.id === providerTurnId)?.status,
      },
      { root: "cancelled", providerTurn: "cancelled" },
      "a root startup recovery cancelled left its provider turn running",
    );
  }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("startup ends provider work a deleted thread left open", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const deleted = yield* createThread("deleted-open-work", { deletedAt: now });
    const unreadable = yield* createThread("deleted-unreadable-work", { deletedAt: now });
    const live = yield* createThread("live-open-work");
    for (const threadId of [deleted, unreadable, live]) {
      const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
      const providerSessionId = ProviderSessionId.make(`session:${threadId}`);
      const base = { threadId, driver, providerInstanceId, occurredAt: now };
      yield* projections.apply({
        ...base,
        id: EventId.make(`event:${threadId}:session`),
        type: "provider-session.updated",
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        ...base,
        id: EventId.make(`event:${threadId}:provider-thread`),
        type: "provider-thread.updated",
        payload: {
          id: providerThreadId,
          appThreadId: threadId,
          ownerNodeId: null,
          driver,
          providerInstanceId,
          providerSessionId,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projections.apply({
        ...base,
        id: EventId.make(`event:${threadId}:provider-turn`),
        type: "provider-turn.updated",
        payload: {
          id: ProviderTurnId.make(`provider-turn:${threadId}`),
          providerThreadId,
          nodeId: NodeId.make(`node:${threadId}`),
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
    }
    // A row that is not JSON must not stop the cleanup of the others.
    yield* sql`
      UPDATE orchestration_v2_projection_provider_sessions SET payload_json = '{'
      WHERE thread_id = ${unreadable}
    `;

    yield* recovery.reconcile("startup");

    const statuses = (threadId: ThreadId) => sql`
      SELECT turn.status AS turn, json_extract(turn.payload_json, '$.status') AS turnPayload,
        turn.completed_at AS turnEndedAt, thread.status AS thread, session.status AS session
      FROM orchestration_v2_projection_provider_turns AS turn
      JOIN orchestration_v2_projection_provider_threads AS thread USING (thread_id)
      JOIN orchestration_v2_projection_provider_sessions AS session USING (thread_id)
      WHERE turn.thread_id = ${threadId}
    `;
    assert.deepEqual(yield* statuses(deleted), [
      {
        turn: "cancelled",
        turnPayload: "cancelled",
        turnEndedAt: DateTime.formatIso(now),
        thread: "idle",
        session: "stopped",
      },
    ]);
    // Only a deleted thread's turn is ended by its thread.
    assert.equal((yield* statuses(live))[0]?.turn, "running");
  }).pipe(Effect.provide(layerRecoveryTest)),
);

const adapter = {
  instanceId: providerInstanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("This test never reaches a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];
const lastThreadId = ThreadId.make("z-last");
const makeStartupWakeLayer = (
  sql: SqlClient.SqlClient,
  signals: {
    readonly activated: Deferred.Deferred<void>;
    readonly woken: Deferred.Deferred<void>;
  },
) => {
  const offered = Deferred.makeUnsafe<void>();
  let workerListening = false;
  return ProviderReplayHarness.layerWithRegistry(
    { name: "restart-stuck-start" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      runEffectWorker: false,
      databaseLayer: Layer.succeed(SqlClient.SqlClient, sql),
      continuationRequests: Layer.effect(
        ProviderContinuationRequests.ProviderContinuationRequests,
        Effect.map(ProviderContinuationRequests.ProviderContinuationRequests, (live) => ({
          offer: (request) =>
            live.offer(request).pipe(Effect.andThen(Deferred.succeed(offered, undefined))),
          take: Effect.suspend(() => {
            workerListening = true;
            return live.take;
          }),
        })),
      ).pipe(Layer.provide(ProviderContinuationRequests.layer)),
      // The last thread is recovered after the child's result reached the parent. A worker that
      // already takes requests wakes the parent now, so recovery goes on only once it has.
      wrapProjectionStore: (store) => ({
        ...store,
        getRuntimeRecoveryProjection: (threadId) =>
          (threadId === lastThreadId
            ? Deferred.await(offered).pipe(
                Effect.andThen(
                  Effect.suspend(() =>
                    workerListening ? Deferred.await(signals.woken) : Effect.void,
                  ),
                ),
              )
            : Effect.void
          ).pipe(Effect.andThen(store.getRuntimeRecoveryProjection(threadId))),
      }),
    },
  ).pipe(Layer.provide(Layer.succeed(ServerActivation, Deferred.await(signals.activated))));
};

const startThread = Effect.fnUntraced(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project"),
    title: threadId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`send:${threadId}`),
    threadId,
    messageId: MessageId.make(`message:${threadId}`),
    text: "start",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
});

const delegate = Effect.fnUntraced(function* (parentThreadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make("delegate"),
    parentThreadId,
    parentRunId: parentRun.id,
    parentNodeId: parentRun.rootNodeId!,
    task: "review",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake: "always",
    createdBy: "agent",
    creationSource: "mcp",
  });
  return (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!.childThreadId!;
});

/** A subagent the child's own provider runs, which holds the child's result while it is running. */
const helperEvent = (
  run: OrchestrationV2Run,
  status: "running" | "completed",
  now: DateTime.Utc,
): OrchestrationV2DomainEvent => {
  const id = NodeId.make("native-helper");
  return {
    id: EventId.make(`helper:${status}`),
    type: "subagent.updated",
    threadId: run.threadId,
    runId: run.id,
    nodeId: id,
    occurredAt: now,
    payload: {
      id,
      threadId: run.threadId,
      runId: run.id,
      parentNodeId: run.rootNodeId!,
      origin: "provider_native",
      createdBy: "agent",
      driver,
      providerInstanceId,
      providerThreadId: null,
      childThreadId: null,
      nativeTaskRef: null,
      prompt: "Look something up",
      title: null,
      model: null,
      status,
      result: null,
      startedAt: now,
      completedAt: status === "completed" ? now : null,
      updatedAt: now,
    },
  };
};

// What the lost process leaves: a finished parent, and a finished child whose helper still runs.
const seedLostProcess = Effect.fnUntraced(function* (parentThreadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const now = yield* DateTime.now;
  yield* startThread(parentThreadId);
  const childThreadId = yield* delegate(parentThreadId);
  yield* startThread(lastThreadId);
  const finished = Effect.fnUntraced(function* (threadId: ThreadId) {
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const finish = { status: "completed", startedAt: now, completedAt: now } as const;
    const common = { threadId, runId: run.id, occurredAt: now };
    return [
      {
        ...common,
        id: EventId.make(`${threadId}:run`),
        type: "run.updated",
        payload: { ...run, ...finish },
      },
      {
        ...common,
        id: EventId.make(`${threadId}:turn`),
        type: "provider-turn.updated",
        payload: {
          id: ProviderTurnId.make(`${threadId}:turn`),
          providerThreadId: run.providerThreadId!,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId,
          nativeTurnRef: null,
          ordinal: 1,
          ...finish,
        },
      },
    ] satisfies OrchestrationV2DomainEvent[];
  });
  const child = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      ...(yield* finished(parentThreadId)),
      ...(yield* finished(childThreadId)),
      // The child owes its result until this helper ends, and recovering the child ends it.
      helperEvent(child, "running", now),
    ],
  });
});

it.effect("a delegated result found during startup recovery leaves the parent a start to run", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("a-parent");
    yield* seedLostProcess(parentThreadId).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "restart-stuck-start" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { runEffectWorker: false, databaseLayer: Layer.succeed(SqlClient.SqlClient, sql) },
        ),
      ),
    );

    const activated = yield* Deferred.make<void>();
    const woken = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* orchestrator.streamDomainEventsFrom(0).pipe(
        Stream.filter(
          (event) =>
            event.type === "message.updated" &&
            event.threadId === parentThreadId &&
            event.payload.delegatedCompletion !== undefined,
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.andThen(Deferred.succeed(woken, undefined)),
        Effect.forkScoped,
      );

      // Startup as the server runs it: recover, settle delegated tasks, then activate.
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).recover;
      yield* orchestrator.recoverDelegatedTasks;
      yield* Deferred.succeed(activated, undefined);
      yield* Deferred.await(woken);

      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const wake = parent.runs.at(-1)!;
      assert.strictEqual(wake.status, "starting");
      const claimed = yield* outbox.claimNext({ workerId: "worker" });
      assert.deepEqual(
        Option.getOrUndefined(claimed)?.request,
        { type: "provider-turn.start", runId: wake.id },
        "the run says starting, so the effect worker must find its start",
      );
    }).pipe(Effect.provide(makeStartupWakeLayer(sql, { activated, woken })));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

// regression: #71819 a message queued behind a delegated task's first run shared that task's one result
it.effect.each(["completed", "stopped and retried", "waiting for its helper"] as const)(
  "a parent hears every answer when it queues a message behind a first job that is %s",
  (firstJob) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const parentThreadId = ThreadId.make("a-parent");
      yield* startThread(parentThreadId);
      const childThreadId = yield* delegate(parentThreadId);
      const send = (key: string, text: string, type: "queue_after_active" | "start_immediately") =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(key),
          threadId: childThreadId,
          messageId: MessageId.make(key),
          senderThreadId: parentThreadId,
          text,
          attachments: [],
          dispatchMode: { type },
          createdBy: "agent",
          creationSource: "mcp",
        });
      const firstMessageId = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!
        .userMessageId;
      const sendSecondJob = send("second-job", "also list open ports", "queue_after_active");
      if (firstJob !== "waiting for its helper") yield* sendSecondJob;
      // A queued run that another run overtakes gets a new ordinal, so runs are found by message.
      const runOf = (messageId: string) =>
        orchestrator
          .getThreadProjection(childThreadId)
          .pipe(Effect.map(({ runs }) => runs.find((run) => run.userMessageId === messageId)!));
      const finish = Effect.fnUntraced(function* (
        messageId: string,
        status: "completed" | "interrupted",
        text: string,
      ) {
        const run = yield* runOf(messageId);
        const now = yield* DateTime.now;
        const common = { threadId: childThreadId, runId: run.id, occurredAt: now };
        yield* eventSink.write({
          events: [
            {
              ...common,
              id: EventId.make(`${run.id}:answer`),
              type: "message.updated",
              payload: {
                id: MessageId.make(`${run.id}:answer`),
                threadId: childThreadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                role: "assistant",
                text,
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              ...common,
              id: EventId.make(`${run.id}:finished`),
              type: "run.updated",
              payload: { ...run, status, queueHeld: false, startedAt: now, completedAt: now },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
      });
      if (firstJob === "completed") {
        yield* finish(firstMessageId, "completed", "The crash is a null pointer.");
      } else if (firstJob === "waiting for its helper") {
        // The first turn is over but its task is open, so the second job starts at once.
        const first = yield* runOf(firstMessageId);
        yield* eventSink.write({ events: [helperEvent(first, "running", yield* DateTime.now)] });
        yield* finish(firstMessageId, "completed", "The crash is a null pointer.");
        yield* sendSecondJob;
        assert.equal((yield* runOf("second-job")).status, "starting");
      } else {
        // The user's Stop holds the queue, so the retry runs ahead of the second job.
        const queued = yield* runOf("second-job");
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("hold-second-job"),
              type: "run.updated",
              threadId: childThreadId,
              runId: queued.id,
              occurredAt: yield* DateTime.now,
              payload: { ...queued, queueHeld: true },
            },
          ],
        });
        yield* finish(firstMessageId, "interrupted", "");
        yield* send("retry", "try again", "start_immediately");
        yield* finish("retry", "completed", "The crash is a null pointer.");
      }
      yield* finish("second-job", "completed", "Ports 22 and 443 are open.");
      if (firstJob === "waiting for its helper") {
        const first = yield* runOf(firstMessageId);
        yield* eventSink.write({ events: [helperEvent(first, "completed", yield* DateTime.now)] });
        yield* orchestrator.recoverDelegatedTasks;
      }

      const heard = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents
        .map((task) => task.result ?? "")
        .join("\n");
      assert.include(heard, "The crash is a null pointer.");
      assert.include(heard, "Ports 22 and 443 are open.");
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "queued-behind-first-job" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { runEffectWorker: false },
        ),
      ),
    ),
);

// regression: #71819 the queued message's own task ended as cancelled, which woke the parent
it.effect("a queued message steered into the first job does not wake the parent as cancelled", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const parentThreadId = ThreadId.make("a-parent");
    yield* startThread(parentThreadId);
    const childThreadId = yield* delegate(parentThreadId);
    const messageId = MessageId.make("second-job");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("second-job"),
      threadId: childThreadId,
      messageId,
      senderThreadId: parentThreadId,
      text: "also list open ports",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "mcp",
    });
    const child = yield* orchestrator.getThreadProjection(childThreadId);
    const queued = child.runs.find((run) => run.userMessageId === messageId)!;
    const first = child.runs.find((run) => run.id !== queued.id)!;
    const message = child.messages.find((row) => row.id === messageId)!;
    const now = yield* DateTime.now;
    const common = { threadId: childThreadId, occurredAt: now };
    yield* eventSink.write({
      events: [
        {
          ...common,
          id: EventId.make("steered-run"),
          type: "run.updated",
          runId: queued.id,
          payload: { ...queued, status: "cancelled", completedAt: now },
        },
        {
          ...common,
          id: EventId.make("steered-message"),
          type: "message.updated",
          runId: first.id,
          payload: { ...message, runId: first.id },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks;
    const tasks = orchestrator.getThreadProjection(parentThreadId).pipe(
      Effect.map(({ subagents }) => ({
        steered: subagents.find((task) => task.id === queued.delegatedTaskId),
        original: subagents.find((task) => task.id !== queued.delegatedTaskId),
      })),
    );

    const { steered, original } = yield* tasks;
    assert.equal(steered?.status, "cancelled");
    assert.equal(steered?.completionDelivery?.state, "disposed");
    assert.isNull(original?.result);

    // A restart right after the first job ends still finds it, though the steered task settled first.
    yield* eventSink.write({
      events: [
        {
          ...common,
          id: EventId.make("first-job-finished"),
          type: "run.updated",
          runId: first.id,
          payload: { ...first, status: "completed", startedAt: now, completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks;
    assert.equal((yield* tasks).original?.status, "completed");
    assert.equal((yield* tasks).original?.completionDelivery?.state, "claimed");
  }).pipe(
    Effect.provide(
      ProviderReplayHarness.layerWithRegistry(
        { name: "queued-steered-into-first-job" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { runEffectWorker: false },
      ),
    ),
  ),
);

it.effect("a parent resumes its cut turn before it gets a delegated result after a restart", () => {
  const activated = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentThreadId = ThreadId.make("cut-parent");
    yield* startThread(parentThreadId);
    const childThreadId = yield* delegate(parentThreadId);
    const parent = yield* orchestrator.getThreadProjection(parentThreadId);
    const cut = parent.runs[0]!;
    const child = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
    const now = yield* DateTime.now;
    const providerSessionId = ProviderSessionId.make("cut-parent-session");
    const turn = (run: OrchestrationV2Run, status: "running" | "completed") => {
      const times = { status, startedAt: now, completedAt: status === "completed" ? now : null };
      const common = { threadId: run.threadId, runId: run.id, occurredAt: now };
      return [
        {
          ...common,
          id: EventId.make(`${run.threadId}:run`),
          type: "run.updated",
          payload: { ...run, ...times },
        },
        {
          ...common,
          id: EventId.make(`${run.threadId}:turn`),
          type: "provider-turn.updated",
          payload: {
            id: ProviderTurnId.make(`${run.threadId}:turn`),
            providerThreadId: run.providerThreadId!,
            nodeId: run.rootNodeId!,
            runAttemptId: run.activeAttemptId,
            nativeTurnRef: null,
            ordinal: 1,
            ...times,
          },
        },
      ] satisfies OrchestrationV2DomainEvent[];
    };
    // What the lost process leaves: a parent mid-turn, and a finished child it has not heard from.
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make("cut-parent:session"),
          type: "provider-session.attached",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            id: providerSessionId,
            driver,
            providerInstanceId,
            status: "ready",
            cwd: "/repo",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        },
        {
          id: EventId.make("cut-parent:provider-thread"),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            ...parent.providerThreads.find((thread) => thread.id === cut.providerThreadId)!,
            providerSessionId,
            status: "active",
            nativeThreadRef: { driver, nativeId: "native", strength: "strong" },
          },
        },
        ...turn(cut, "running"),
        ...turn(child, "completed"),
      ],
    });

    // Startup as the server runs it: recover, settle delegated tasks, then activate.
    yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).recover;
    yield* orchestrator.recoverDelegatedTasks;
    yield* Deferred.succeed(activated, undefined);
    yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).runOnce();
    yield* orchestrator.streamDomainEventsFrom(0).pipe(
      Stream.filter(
        (event) =>
          event.type === "message.updated" &&
          event.threadId === parentThreadId &&
          event.payload.delegatedCompletion !== undefined,
      ),
      Stream.take(1),
      Stream.runDrain,
    );

    const { runs } = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.deepEqual(
      runs.map((run) => [run.status, run.restartContinuationOfRunId]),
      [
        ["cancelled", undefined],
        ["starting", cut.id],
        ["queued", undefined],
      ],
      "the cut turn's continuation runs, with the result queued behind it",
    );
  }).pipe(
    Effect.provide(
      ProviderReplayHarness.layerWithRegistry(
        { name: "restart-resume-order" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { runEffectWorker: false, continueThreadsAfterServerUpdate: true },
      ).pipe(Layer.provide(Layer.succeed(ServerActivation, Deferred.await(activated)))),
    ),
  );
});

it.effect("startup recovery records an awaited dynamic_tool monitor once and keeps its wait", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const slug = "awaited-monitor";
    const threadId = yield* createThread(slug);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const providerSessionId = ProviderSessionId.make(`session:${threadId}`);
    const itemId = TurnItemId.make(`item:${threadId}:bg`);
    const nativeId = `call_${slug}`;

    yield* projections.apply({
      id: EventId.make(`event:${threadId}:session`),
      type: "provider-session.attached",
      threadId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: providerSessionId,
        driver,
        providerInstanceId,
        status: "ready",
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    const settledRun = yield* createRun(threadId, "completed", { providerThreadId });
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:provider-thread`),
      type: "provider-thread.updated",
      threadId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        appThreadId: threadId,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId,
        nativeThreadRef: { driver, nativeId: `native:${slug}`, strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [
          {
            taskId: nativeId,
            description: "node verify.mjs",
            kind: "monitor",
            awaited: true,
          },
        ],
      },
    });
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:turn-item`),
      type: "turn-item.updated",
      threadId,
      runId: settledRun,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: itemId,
        threadId,
        runId: settledRun,
        nodeId: null,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: { driver, nativeId, strength: "strong" },
        parentItemId: null,
        ordinal: 1,
        type: "dynamic_tool",
        status: "running",
        title: "Watch verification",
        toolName: "Monitor",
        input: { persistent: true },
        output: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });

    yield* recovery.reconcile("startup");

    const projection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(projection.providerThreads[0]?.pendingBackgroundTasks ?? [], []);
    assert.equal(projection.turnItems.find((item) => item.id === itemId)?.status, "cancelled");
    assert.deepEqual(projection.runs[0]?.restartCancelledBackgroundWork, [
      {
        kind: "monitor",
        label: "Watch verification",
        id: itemId,
        runId: settledRun,
        awaited: true,
      },
    ]);
    const effects = yield* sql<{ readonly effect_id: string }>`
        SELECT effect_id FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}
      `;
    assert.deepEqual(effects, [{ effect_id: `effect:restart-continuation:${settledRun}` }]);
  }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect.each([
  { sentWith: "its continuation" },
  { sentWith: "its continuation, cut between two steps" },
  { sentWith: "a message sent after its steps were deleted" },
])(
  "a cut continuation's note names the command it was running, not work it stopped: $sentWith",
  ({ sentWith }) => {
    const continues = sentWith.startsWith("its continuation");
    const commandStatus = sentWith.endsWith("between two steps") ? "completed" : "running";
    const activated = Deferred.makeUnsafe<void>();
    const prompts: string[] = [];
    const promptedAdapter = {
      ...adapter,
      openSession: (input) =>
        Effect.map(
          DateTime.now,
          (now) =>
            ({
              instanceId: providerInstanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId,
                status: "ready",
                cwd: "/repo",
                model: modelSelection.model,
                capabilities: CodexProviderCapabilities,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.never,
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) => Effect.sync(() => void prompts.push(turn.message.text)),
            }) as Partial<ProviderAdapter.ProviderAdapterSessionRuntime> as ProviderAdapter.ProviderAdapterSessionRuntime,
        ),
    } as ProviderAdapter.ProviderAdapter["Service"];
    const scenario = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("cut-continuation");
      yield* startThread(threadId);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const settled = projection.runs[0]!;
      const attempt = projection.attempts.find((entry) => entry.id === settled.activeAttemptId)!;
      const rootNode = projection.nodes.find((node) => node.id === settled.rootNodeId)!;
      const now = yield* DateTime.now;
      const later = DateTime.add(now, { seconds: 1 });
      const server = "python3 -m http.server 37731";
      const continuation: OrchestrationV2Run = {
        ...settled,
        id: RunId.make("cut-continuation:run:2"),
        ordinal: 2,
        userMessageId: MessageId.make("cut-continuation:message:2"),
        rootNodeId: NodeId.make("cut-continuation:node:2"),
        activeAttemptId: RunAttemptId.make("cut-continuation:attempt:2"),
        restartContinuationOfRunId: settled.id,
        status: "running",
        requestedAt: later,
        startedAt: later,
        completedAt: null,
      };
      const providerSessionId = ProviderSessionId.make("cut-continuation:session");
      const turn = (run: OrchestrationV2Run, status: "running" | "completed") =>
        ({
          id: EventId.make(`${run.id}:turn`),
          type: "provider-turn.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make(`${run.id}:turn`),
            providerThreadId: run.providerThreadId!,
            nodeId: run.rootNodeId!,
            runAttemptId: run.activeAttemptId,
            nativeTurnRef: null,
            ordinal: run.ordinal,
            status,
            startedAt: now,
            completedAt: status === "completed" ? now : null,
          },
        }) satisfies OrchestrationV2DomainEvent;
      const command = (ordinal: number, input: string, status: "running" | "completed") =>
        ({
          id: EventId.make(`cut-continuation:command:${ordinal}`),
          type: "turn-item.updated",
          threadId,
          runId: continuation.id,
          providerInstanceId,
          occurredAt: later,
          payload: {
            id: TurnItemId.make(`cut-continuation:command:${ordinal}`),
            threadId,
            runId: continuation.id,
            nodeId: null,
            providerThreadId: continuation.providerThreadId,
            providerTurnId: ProviderTurnId.make(`${continuation.id}:turn`),
            nativeItemRef: { driver, nativeId: `call-${ordinal}`, strength: "strong" },
            parentItemId: null,
            ordinal: 100 + ordinal,
            type: "command_execution",
            status,
            title: null,
            input,
            startedAt: later,
            completedAt: status === "completed" ? later : null,
            updatedAt: later,
          },
        }) satisfies OrchestrationV2DomainEvent;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("cut-continuation:session"),
            type: "provider-session.attached",
            threadId,
            occurredAt: now,
            payload: {
              id: providerSessionId,
              driver,
              providerInstanceId,
              status: "ready",
              cwd: "/repo",
              model: modelSelection.model,
              capabilities: CodexProviderCapabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          },
          {
            id: EventId.make("cut-continuation:provider-thread"),
            type: "provider-thread.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...projection.providerThreads.find(
                (thread) => thread.id === settled.providerThreadId,
              )!,
              providerSessionId,
              status: "active",
              nativeThreadRef: { driver, nativeId: "native", strength: "strong" },
            },
          },
          {
            id: EventId.make("cut-continuation:settled"),
            type: "run.updated",
            threadId,
            runId: settled.id,
            occurredAt: now,
            payload: {
              ...settled,
              status: "completed",
              startedAt: now,
              completedAt: now,
              restartCancelledBackgroundWork: [
                { kind: "shell", label: server, id: "first-server", awaited: true },
              ],
            },
          },
          turn(settled, "completed"),
          {
            id: EventId.make("cut-continuation:run"),
            type: "run.created",
            threadId,
            runId: continuation.id,
            occurredAt: later,
            payload: continuation,
          },
          {
            id: EventId.make("cut-continuation:node"),
            type: "node.updated",
            threadId,
            runId: continuation.id,
            nodeId: continuation.rootNodeId!,
            occurredAt: later,
            payload: {
              ...rootNode,
              id: continuation.rootNodeId!,
              runId: continuation.id,
              rootNodeId: continuation.rootNodeId!,
              status: "running",
            },
          },
          {
            id: EventId.make("cut-continuation:attempt"),
            type: "run-attempt.updated",
            threadId,
            runId: continuation.id,
            occurredAt: later,
            payload: {
              ...attempt,
              id: continuation.activeAttemptId!,
              runId: continuation.id,
              rootNodeId: continuation.rootNodeId!,
              status: "running",
            },
          },
          turn(continuation, "running"),
          command(1, server, "completed"),
          command(2, "sleep 900", commandStatus),
        ],
      });

      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).recover;
      yield* Deferred.succeed(activated, undefined);
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      let note: string | undefined;
      if (continues) {
        yield* worker.runOnce();
        const { messages } = yield* orchestrator.getThreadProjection(threadId);
        note = messages.find(
          (message) => message.id === `message:restart-continuation:${continuation.id}`,
        )?.text;
      } else {
        const steps = makeStepRetention(yield* SqlClient.SqlClient);
        const deleted = yield* steps.deleteIdleSteps(
          DateTime.add(later, { days: 31 }),
          Effect.void,
        );
        assert.equal(deleted, 2);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send-later"),
          threadId,
          messageId: MessageId.make("later"),
          text: "What is left?",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.runOnce();
        note = prompts[0];
      }
      assert.isDefined(note);
      assert.deepEqual(
        note.split("\n").filter((line) => line.startsWith("- ")),
        commandStatus === "running" ? ["- shell: sleep 900"] : [],
      );
    });
    return Effect.flatMap(SqlClient.SqlClient, (sql) =>
      scenario.pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "cut-continuation-note" },
            ProviderAdapterRegistry.layerFromAdapters([promptedAdapter]),
            {
              runEffectWorker: false,
              continueThreadsAfterServerUpdate: continues,
              databaseLayer: Layer.succeed(SqlClient.SqlClient, sql),
            },
          ).pipe(Layer.provide(Layer.succeed(ServerActivation, Deferred.await(activated)))),
        ),
        Effect.provideService(SqlClient.SqlClient, sql),
      ),
    ).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);
