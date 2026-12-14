import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  ContextHandoffId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type { AutoRoutingConstraints, ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  AUTH_REFRESH_FAILED_FAILURE_CODE,
  isListedThreadLineage,
  isLiveSubagentShell,
  ReviewAssignmentHandle,
  ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunStatus,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { threadFolderKey } from "@t3tools/contracts/threadFolders";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as NodeSqlite from "node:sqlite";

import { MODEL_NOT_SUPPORTED_FAILURE_CODE } from "@t3tools/provider-core/server/failure";
import { assert, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import {
  AUTH_REFRESH_FAILURE_COOLDOWN_MS,
  usageHoldMs,
  usageScopeCoversModel,
} from "@t3tools/shared/usageLimits";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { identifyFailureCause } from "../failures/causeKey.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import {
  buildBoundedThreadProjection,
  decodeThreadHistoryCursor,
  encodeThreadHistoryCursor,
  selectHistoryPageFromCursor,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
} from "./threadHistoryPaging.ts";
import { buildBoundedThreadStreamSnapshot } from "./ThreadStream.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";

import { layerReaderDatabase, traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";

declare module "node:sqlite" {
  interface StatementSync {
    // Node 26 has this; @types/node 24 does not declare it yet.
    stat(counter: "vmStep"): number;
  }
}

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
  SqlitePersistence.layerMemory,
);
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");
const coversScope: ProjectionStore.UsageScopeMatcher = (_, scope, model) =>
  usageScopeCoversModel(scope, model);
const providerInstanceId = modelSelection.instanceId;
const encodeUnknownJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const traceSqlStatements = () => {
  const statements: Array<string> = [];
  const queryTransactions: Array<string | null> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        const query = span.attributes.get("db.query.text");
        if (typeof query === "string") {
          statements.push(query);
          let parent = Option.getOrUndefined(span.parent);
          while (parent?._tag === "Span" && parent.name !== "sql.transaction") {
            parent = Option.getOrUndefined(parent.parent);
          }
          queryTransactions.push(parent?._tag === "Span" ? parent.spanId : null);
        }
      };
      return span;
    },
  });
  return { statements, tracer, queryTransactions };
};

/** The shell index flags every live shell and matches its shells on the fields subscriber trims read. */
const assertShellIndexCoversShells = Effect.fnUntraced(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const snapshot = yield* store.getShellSnapshot();
  const shells = snapshot.threads;
  const index = yield* store.listActiveShellIndex();
  const { tracer, statements, queryTransactions } = traceSqlStatements();
  const activity = yield* store.getAgentAwarenessSnapshot().pipe(Effect.withTracer(tracer));
  assert.equal(activity.snapshotSequence, snapshot.snapshotSequence);
  const awareness = (thread: Parameters<typeof projectThreadAwarenessV2>[0]["thread"]) =>
    projectThreadAwarenessV2({
      environmentId: EnvironmentId.make("test"),
      project: { title: "Test" },
      nowMs: 0,
      thread,
    });
  assert.deepEqual(
    activity.threads.map(awareness),
    shells.filter((thread) => isListedThreadLineage(thread.lineage)).map(awareness),
  );
  assert.deepEqual(
    activity.threads.map((thread) => [thread.id, thread.projectId, thread.latestRunCompletedAt]),
    shells
      .filter((thread) => isListedThreadLineage(thread.lineage))
      .map((thread) => [thread.id, thread.projectId, thread.latestRunCompletedAt]),
  );
  assert.isFalse(statements.some((statement) => /COUNT\(\*\)|GROUP BY/i.test(statement)));
  assert.isTrue(queryTransactions.every((transaction) => transaction !== null));
  assert.equal(new Set(queryTransactions).size, 1);
  for (const shell of [...shells, ...snapshot.archivedThreads]) {
    const targeted = yield* store
      .getAgentAwarenessSnapshot(shell.id)
      .pipe(Effect.withTracer(tracer));
    assert.deepEqual(targeted.threads.map(awareness), [awareness(shell)]);
    assert.deepEqual(targeted.threads[0]?.archivedAt, shell.archivedAt);
  }
  assert.isFalse(statements.some((statement) => /COUNT\(\*\)|GROUP BY/i.test(statement)));

  const iso = (value: DateTime.Utc | null | undefined) =>
    value == null ? null : DateTime.formatIso(value);
  const trimmed = (
    row: Pick<
      ProjectionStore.ActiveShellIndexEntry,
      | "id"
      | "projectId"
      | "lineage"
      | "settledOverride"
      | "settledAt"
      | "pinnedAt"
      | "pinOrderKey"
      | "snoozedUntil"
      | "folder"
    >,
  ) => ({
    id: row.id,
    projectId: row.projectId,
    lineage: row.lineage,
    settledOverride: row.settledOverride,
    settledAt: iso(row.settledAt),
    pinnedAt: iso(row.pinnedAt),
    pinOrderKey: row.pinOrderKey ?? null,
    snoozedUntil: iso(row.snoozedUntil),
    folder: row.folder ?? null,
  });
  assert.deepEqual(index.map(trimmed), shells.map(trimmed));
  shells.forEach((shell, position) => {
    if (isLiveSubagentShell(shell)) assert.isTrue(index[position]?.mayBeLive, shell.id);
  });
});

const addRolledBackRecoveryCandidate = Effect.fn("addRolledBackRecoveryCandidate")(function* (
  suffix: string,
) {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${suffix}:rolled-back`);
  const runId = RunId.make(`run:${suffix}:rolled-back`);
  const rootNodeId = NodeId.make(`node:${suffix}:rolled-back`);
  const run = {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`message:${suffix}:rolled-back`),
    rootNodeId,
    activeAttemptId: null,
    status: "running" as const,
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };

  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:thread-created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make(`project:${suffix}`),
      title: "Rolled-back recovery candidate",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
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
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:run-created`),
    type: "run.created",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: run,
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:item-running`),
    type: "turn-item.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`item:${suffix}:rolled-back`),
      threadId,
      runId,
      nodeId: rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: "abandoned command",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "sleep 60",
    },
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:run-rolled-back`),
    type: "run.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    occurredAt: now,
    payload: { ...run, status: "rolled_back", completedAt: now },
  });

  return threadId;
});

const authRefreshFailure: OrchestrationV2ProviderFailure = {
  class: "provider_error",
  message: "Could not renew the ChatGPT connection. Retry, or sign in again.",
  code: AUTH_REFRESH_FAILED_FAILURE_CODE,
  retryable: true,
};

/** Appends failed runs to the thread, each an automatic continuation of the one before. */
const applyFailedRunChain = Effect.fn("applyFailedRunChain")(function* (
  threadId: ThreadId,
  entries: ReadonlyArray<{
    readonly key: string;
    readonly providerInstanceId: ProviderInstanceId;
    readonly messageId?: string;
    /** An in-place restart's message, which then names the run's userMessageId. */
    readonly restartMessageId?: string;
    /** Marks the run's own prompt; an in-place restart's message never carries it. */
    readonly scheduledTaskId?: ScheduledTaskId;
    readonly freshContext?: true;
    readonly failure: OrchestrationV2ProviderFailure;
  }>,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const previous = (yield* store.getThreadProjection(threadId)).runs[0]!;
  let continuationOf: RunId | undefined;
  for (const [index, entry] of entries.entries()) {
    const runId = RunId.make(`run:${threadId}:${entry.key}`);
    const nodeId = NodeId.make(`node:${threadId}:${entry.key}`);
    const messageIds = [
      MessageId.make(entry.messageId ?? `message:${threadId}:${entry.key}`),
      ...(entry.restartMessageId === undefined ? [] : [MessageId.make(entry.restartMessageId)]),
    ];
    for (const [messageIndex, messageId] of messageIds.entries()) {
      yield* store.apply({
        id: EventId.make(`event:${threadId}:${entry.key}:message:${messageIndex}`),
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: messageId,
          threadId,
          runId,
          nodeId,
          createdBy: "user",
          creationSource: "server",
          ...(entry.scheduledTaskId === undefined || messageIndex > 0
            ? {}
            : { scheduledTaskId: entry.scheduledTaskId }),
          role: "user",
          text: "Run check",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* store.apply({
        id: EventId.make(`event:${threadId}:${entry.key}:prompt:${messageIndex}`),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId,
        driver,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`item:${threadId}:${entry.key}:prompt:${messageIndex}`),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: messageIndex,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          createdBy: "user",
          creationSource: "server",
          type: "user_message",
          messageId,
          ...(entry.scheduledTaskId === undefined || messageIndex > 0
            ? {}
            : { scheduledTaskId: entry.scheduledTaskId }),
          inputIntent: "turn_start",
          text: "Run check",
          attachments: [],
        },
      });
    }
    yield* store.apply({
      id: EventId.make(`event:${threadId}:${entry.key}:run`),
      type: "run.created",
      threadId,
      runId,
      nodeId,
      driver,
      providerInstanceId: entry.providerInstanceId,
      occurredAt: now,
      payload: {
        ...previous,
        id: runId,
        providerInstanceId: entry.providerInstanceId,
        ordinal: previous.ordinal + 1 + index,
        rootNodeId: nodeId,
        userMessageId: messageIds.at(-1)!,
        ...(continuationOf === undefined ? {} : { automaticContinuationOfRunId: continuationOf }),
        ...(entry.freshContext === undefined ? {} : { freshContext: entry.freshContext }),
        status: "failed",
        completedAt: DateTime.add(now, { seconds: 1 + index }),
      },
    });
    yield* store.apply({
      id: EventId.make(`event:${threadId}:${entry.key}:error`),
      type: "turn-item.updated",
      threadId,
      runId,
      nodeId,
      driver,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(`item:${threadId}:${entry.key}:error`),
        threadId,
        runId,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 10,
        status: "failed",
        title: "Provider session failed to open",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "error",
        failure: entry.failure,
      },
    });
    continuationOf = runId;
  }
});

const failCandidateRun = Effect.fn("failCandidateRun")(function* (
  suffix: string,
  failureClass: "transport_error" | "provider_error",
  code = "api_error",
  detail?: string,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = yield* addRolledBackRecoveryCandidate(suffix);
  const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
  yield* store.apply({
    id: EventId.make(`event:${suffix}:error`),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`${suffix}:error`),
      threadId,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "failed",
      title: "Provider error",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "error",
      failure: {
        class: failureClass,
        message: "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)",
        code,
        retryable: null,
        ...(detail === undefined ? {} : { detail }),
      },
    },
  });
  yield* store.apply({
    id: EventId.make(`event:${suffix}:failed`),
    type: "run.updated",
    threadId,
    occurredAt: now,
    payload: { ...run, status: "failed", completedAt: now },
  });
  return { threadId, run };
});

it("an automatic settle holds only while every parent result it names still matches", () => {
  const at = DateTime.makeUnsafe("2026-10-03T10:00:00Z");
  const later = DateTime.makeUnsafe("2026-10-03T10:05:00Z");
  const candidate = { parentResultKey: "task:a", parentResultAt: at, parentDone: false };
  const holds = ProjectionStore.autoSettleParentHolds;

  assert.isTrue(holds(candidate, { parentResultKey: "task:a", parentResultAt: at }));
  assert.isFalse(holds(candidate, { parentResultKey: "task:a", parentResultAt: later }));
  assert.isFalse(holds(candidate, { parentResultKey: "task:b", parentResultAt: at }));
  assert.isTrue(holds(candidate, { parentResultKey: "task:a" }));
  assert.isTrue(holds(candidate, { parentResultAt: at }));
  assert.isFalse(holds({ ...candidate, parentResultAt: null }, { parentResultAt: at }));
  assert.isFalse(holds(candidate, {}));
  assert.isTrue(holds({ ...candidate, parentDone: true }, {}));
  assert.isFalse(holds(undefined, { parentResultKey: "task:a" }));
});

it.effect("calls freezeTurnIdentities for each uncoded error on a reused turn item", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = yield* addRolledBackRecoveryCandidate("retry-cause");
    const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
    const now = yield* DateTime.now;
    const messages = ["Cannot open private fixture", "Failed to decode private fixture"];
    for (const [index, message] of messages.entries()) {
      yield* store.apply({
        id: EventId.make("event:retry-cause:" + index),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId ?? undefined,
        driver,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("item:retry-cause"),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "failed",
          title: "Provider error",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "error",
          failure: { class: "provider_error", message, code: null, retryable: null },
          retry: { attempt: index + 1, maxAttempts: null, retryDelayMs: null },
        },
      });
    }
    const rows =
      yield* sql`SELECT * FROM failure_events WHERE json_extract(evidence,'$.turnItemId')='item:retry-cause' ORDER BY seq`;
    assert.deepEqual(
      rows.map((row) => row.masked_template),
      messages.map(
        (message) =>
          identifyFailureCause({ component: "codeship", operation: "error", message })?.key,
      ),
    );
    assert.notInclude(encodeUnknownJsonString(rows), "private fixture");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("routes full projection reads to readers and retains uncommitted writer state", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const parentId = yield* addRolledBackRecoveryCandidate("reader-routing");
    const parent = yield* store.getThreadProjection(parentId);
    const threadId = ThreadId.make("thread:reader-routing:fork");
    yield* store.apply({
      id: EventId.make("event:reader-routing:fork"),
      type: "thread.created",
      threadId,
      occurredAt: parent.thread.createdAt,
      payload: {
        ...parent.thread,
        id: threadId,
        forkedFrom: { type: "run", threadId: parentId, runId: parent.runs[0]!.id },
      },
    });
    // Historical forks use the timestamp fallback even when their source run is now rolled back.
    yield* sql`UPDATE orchestration_v2_projection_threads SET fork_run_ids_json = NULL WHERE thread_id = ${threadId}`;
    const messageId = MessageId.make("message:reader-routing");
    yield* store.apply({
      id: EventId.make("event:reader-routing:message"),
      type: "message.updated",
      threadId,
      occurredAt: parent.thread.createdAt,
      payload: {
        id: messageId,
        threadId,
        runId: null,
        nodeId: null,
        role: "user",
        text: "Committed message",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: parent.thread.createdAt,
        updatedAt: parent.thread.createdAt,
      },
    });
    const { queries, trace } = traceSqlRouting();
    yield* store.getAgentAwarenessSnapshot().pipe(trace);
    const projection = yield* store.getThreadProjection(threadId).pipe(trace);
    assert.equal(projection.thread.id, threadId);
    assert.deepEqual(
      projection.visibleTurnItems
        .filter((row) => row.visibility === "inherited")
        .map((row) => row.sourceItemId),
      parent.turnItems.map((item) => item.id),
    );
    assert.equal(
      (yield* store.getMessagesById(threadId, [messageId]).pipe(trace)).get(messageId)?.text,
      "Committed message",
    );
    assert.isAbove(queries.length, 1);
    assert.deepEqual([...new Set(queries.map((row) => row.connection))], ["reader"]);
    const commitRequested = yield* Deferred.make<void>();
    const writer = yield* Deferred.await(commitRequested).pipe(
      Effect.andThen(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.title', 'Committed title')
          WHERE thread_id = ${threadId}
        `;
            yield* sql`
          UPDATE orchestration_v2_projection_turn_items
          SET payload_json = json_set(payload_json, '$.title', 'Committed command')
          WHERE thread_id = ${parentId}
        `;
          }),
        ),
      ),
      Effect.forkChild,
    );
    let commitInjected = false;
    const duringCommit = yield* store.getThreadProjection(threadId).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        const [query] = statement.compile();
        if (!commitInjected && query.includes("FROM orchestration_v2_projection_turn_items")) {
          commitInjected = true;
          return Deferred.succeed(commitRequested, undefined).pipe(
            Effect.andThen(Fiber.join(writer).pipe(Effect.orDie)),
            Effect.as(statement),
          );
        }
        return Effect.succeed(statement);
      }),
    );
    assert.isTrue(commitInjected);
    assert.deepEqual(duringCommit, projection);
    const afterCommit = yield* store.getThreadProjection(threadId);
    assert.equal(afterCommit.thread.title, "Committed title");
    assert.equal(
      afterCommit.visibleTurnItems.find((row) => row.visibility === "inherited")?.item.title,
      "Committed command",
    );
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.title', 'Uncommitted title')
        WHERE thread_id = ${threadId}
      `;
        yield* sql`
          UPDATE orchestration_v2_projection_messages
          SET payload_json = json_set(payload_json, '$.text', 'Uncommitted message')
          WHERE message_id = ${messageId}
        `;
        assert.equal(
          (yield* store.getMessagesById(threadId, [messageId])).get(messageId)?.text,
          "Uncommitted message",
        );
        assert.equal(
          (yield* store.getAgentAwarenessSnapshot()).threads.find(
            (thread) => thread.id === threadId,
          )?.title,
          "Uncommitted title",
        );
        assert.equal(
          (yield* store.getThreadProjection(threadId)).thread.title,
          "Uncommitted title",
        );
      }),
    );
  }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(layerReaderDatabase)))),
);

it.effect("record reads restrict provider histories to delivery identities", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("delivery-identities");
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    for (const suffix of ["selected", "history"]) {
      const id = ProviderThreadId.make(`provider-thread:${suffix}`);
      yield* store.apply({
        id: EventId.make(`event:delivery-identities:${suffix}`),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          id,
          appThreadId: threadId,
          driver,
          providerInstanceId,
          providerSessionId: null,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          status: "active",
          firstRunOrdinal: 1,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
    for (const [suffix, attempt] of [
      ["selected", "current"],
      ["history", "old"],
      ["runless", null],
    ] as const) {
      yield* store.apply({
        id: EventId.make(`event:delivery-turn:${suffix}`),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make(`turn:${suffix}`),
          providerThreadId: ProviderThreadId.make("provider-thread:selected"),
          nodeId: NodeId.make("node:delivery"),
          runAttemptId: attempt === null ? null : RunAttemptId.make(attempt),
          nativeTurnRef: null,
          ordinal: suffix === "selected" ? 1 : suffix === "history" ? 2 : 3,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
    }
    assert.deepEqual(
      (yield* store.getThreadRecords(threadId, ["providerTurns"], {
        providerTurnAttemptIds: [RunAttemptId.make("current")],
      })).providerTurns.map((turn) => turn.id),
      ["turn:selected"],
    );
    assert.deepEqual(
      (yield* store.getThreadRecords(threadId, ["providerTurns"], {
        providerTurnAttemptIds: [],
      })).providerTurns,
      [],
    );
    const selected = yield* store.getThreadRecords(threadId, ["providerThreads"], {
      providerThreadIds: [ProviderThreadId.make("provider-thread:selected")],
    });
    assert.deepEqual(
      selected.providerThreads.map((row) => row.id),
      ["provider-thread:selected"],
    );
    assert.deepEqual(
      (yield* store.getThreadRecords(threadId, ["providerThreads"], {
        providerThreadIds: [],
      })).providerThreads,
      [],
    );
    const ownerNodeId = NodeId.make("node:delivery-identities:owner");
    yield* store.apply({
      id: EventId.make("event:delivery-identities:owner-node"),
      type: "node.updated",
      threadId,
      runId: RunId.make("run:delivery-identities:rolled-back"),
      nodeId: ownerNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: ownerNodeId,
        threadId,
        runId: RunId.make("run:delivery-identities:rolled-back"),
        rootNodeId: NodeId.make("node:delivery-identities:rolled-back"),
        parentNodeId: NodeId.make("node:delivery-identities:rolled-back"),
        kind: "subagent",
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
    yield* store.apply({
      id: EventId.make("event:delivery-identities:owned"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make("provider-thread:owned"),
        appThreadId: ThreadId.make("thread:delivery-identities:child"),
        driver,
        providerInstanceId,
        providerSessionId: null,
        ownerNodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        status: "idle",
        firstRunOrdinal: 2,
        createdAt: now,
        updatedAt: now,
      },
    });
    assert.deepEqual(
      (yield* store.getThreadRecords(threadId, ["providerThreads"])).providerThreads.map(
        (row) => row.id,
      ),
      ["provider-thread:history", "provider-thread:selected", "provider-thread:owned"],
    );
    // Unselected history must not be decoded, even if its payload is unreadable.
    yield* sql`UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{}'
      WHERE provider_thread_id = 'provider-thread:history'`;
    assert.lengthOf(
      (yield* store.getThreadRecords(threadId, ["providerThreads"], {
        providerThreadIds: [ProviderThreadId.make("provider-thread:selected")],
      })).providerThreads,
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("idle compaction filters keep the latest run, live work and the newest usage", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    // Its rolled-back run 1 still has a running item, which background work must ignore.
    const threadId = yield* addRolledBackRecoveryCandidate("idle-compaction");
    const now = yield* DateTime.now;
    const minutes = (count: number) => DateTime.add(now, { minutes: count });
    const selected = ProviderThreadId.make("provider-thread:idle-selected");
    const nodeId = NodeId.make("node:idle-compaction");
    for (const [ordinal, status] of [
      [2, "completed"],
      [3, "completed"],
      [4, "failed"],
      // A removed or steered queued message.
      [5, "cancelled"],
    ] as const) {
      const runId = RunId.make(`run:idle-compaction:${ordinal}`);
      yield* store.apply({
        id: EventId.make(`event:idle-compaction:run-${ordinal}`),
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
          ordinal,
          providerInstanceId,
          modelSelection,
          providerThreadId: selected,
          userMessageId: MessageId.make(`message:idle-compaction:${ordinal}`),
          rootNodeId: nodeId,
          activeAttemptId: null,
          status,
          requestedAt: now,
          startedAt: status === "cancelled" ? null : now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
    }
    for (const [id, providerThreadId, ordinal, usageAt] of [
      ["turn:idle-old", selected, 1, minutes(1)],
      ["turn:idle-newest", selected, 2, minutes(3)],
      ["turn:idle-later-ordinal", selected, 3, minutes(2)],
      ["turn:idle-no-usage", selected, 4, null],
      [
        "turn:idle-other-thread",
        ProviderThreadId.make("provider-thread:idle-other"),
        1,
        minutes(9),
      ],
    ] as const) {
      yield* store.apply({
        id: EventId.make(`event:${id}`),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make(id),
          providerThreadId,
          nodeId,
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal,
          status: "completed",
          startedAt: now,
          completedAt: now,
          ...(usageAt === null
            ? {}
            : { tokenUsage: { usedTokens: 150_000, updatedAt: DateTime.formatIso(usageAt) } }),
        },
      });
    }
    for (const status of ["pending", "resolved"] as const) {
      yield* store.apply({
        id: EventId.make(`event:idle-compaction:request-${status}`),
        type: "runtime-request.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make(`request:idle-compaction:${status}`),
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status,
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: status === "pending" ? null : now,
        },
      });
    }
    for (const status of ["pending", "consumed"] as const) {
      yield* store.apply({
        id: EventId.make(`event:idle-compaction:transfer-${status}`),
        type: "context-transfer.created",
        threadId,
        occurredAt: now,
        payload: {
          id: ContextTransferId.make(`transfer:idle-compaction:${status}`),
          type: "merge_back",
          sourceThreadId: ThreadId.make("thread:idle-compaction:side"),
          targetThreadId: threadId,
          sourcePoint: { threadId: ThreadId.make("thread:idle-compaction:side") },
          basePoint: null,
          sourceProviderInstanceId: providerInstanceId,
          targetProviderInstanceId: providerInstanceId,
          targetRunId: null,
          status,
          resolution: null,
          createdBy: "user",
          error: null,
          createdAt: now,
          updatedAt: now,
          consumedAt: status === "pending" ? null : now,
        },
      });
    }

    const records = yield* store.getThreadRecords(
      threadId,
      ["runs", "providerTurns", "runtimeRequests", "contextTransfers"],
      {
        runStatuses: ["preparing", "starting", "running", "rolled_back"],
        includeLatestRun: true,
        providerTurnThreadIds: [selected],
        latestProviderTurnUsageOnly: true,
        runtimeRequestStatuses: ["pending"],
        contextTransferStatuses: ["pending"],
      },
    );
    // The failed latest run stays, so a completed earlier run is not mistaken for the latest,
    // and a cancelled queued run never counts as the latest.
    assert.deepEqual(
      records.runs.map((run) => run.id),
      ["run:idle-compaction:rolled-back", "run:idle-compaction:4"],
    );
    const { statements, tracer } = traceSqlStatements();
    const statusOnly = yield* store
      .getThreadRecords(threadId, ["runs"], {
        runStatuses: ["preparing", "starting", "running", "rolled_back"],
      })
      .pipe(Effect.withTracer(tracer));
    assert.deepEqual(
      statusOnly.runs.map((run) => run.id),
      ["run:idle-compaction:rolled-back"],
    );
    const runQuery = statements.find((statement) =>
      statement.includes("FROM orchestration_v2_projection_runs"),
    );
    assert.isDefined(runQuery);
    const sql = yield* SqlClient.SqlClient;
    // Read only the matching runs, not every run in ordinal order.
    const runPlan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${runQuery}`,
    ))
      .map((row) => row.detail)
      .join("\n");
    assert.notInclude(runPlan, "orchestration_v2_projection_runs_thread_ordinal_idx");
    assert.match(runPlan, /SEARCH orchestration_v2_projection_runs USING INDEX \w*status\w*/);
    // The newest runs by ordinal, whatever their status, or the run that ended last, plus older runs
    // the statuses match.
    for (const [filter, expected] of [
      [{ latestRunLimit: 2 }, [4, 5]],
      [{ latestRunLimit: 2, runStatuses: ["rolled_back"] as const }, [1, 4, 5]],
      [{ includeLatestExecutedRun: true, runStatuses: ["rolled_back"] as const }, [1, 4]],
    ] as const) {
      const traced = traceSqlStatements();
      const recent = yield* store
        .getThreadRecords(threadId, ["runs"], filter)
        .pipe(Effect.withTracer(traced.tracer));
      assert.deepEqual(
        recent.runs.map((run) => run.ordinal),
        [...expected],
      );
      const recentQuery = traced.statements.find((statement) =>
        statement.includes("FROM orchestration_v2_projection_runs"),
      );
      assert.isDefined(recentQuery);
      // Fetches the chosen runs by key instead of walking every run of the thread.
      assert.match(
        (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${recentQuery}`))
          .map((row) => row.detail)
          .join("\n"),
        /^SEARCH orchestration_v2_projection_runs USING INDEX \w+ \(run_id=\?\)/,
      );
    }
    // An id filter reads by primary key, not every row of the thread.
    const byId = traceSqlStatements();
    const found = yield* store
      .getThreadRecords(
        threadId,
        ["runs", "nodes", "subagents", "messages", "attempts", "providerTurns"],
        {
          runIds: [RunId.make("run:idle-compaction:4")],
          nodeIds: [nodeId],
          subagentIds: [nodeId],
          messageIds: [MessageId.make("message:idle-compaction:4")],
          attemptIds: [RunAttemptId.make("attempt:idle-compaction")],
          providerTurnIds: [ProviderTurnId.make("turn:idle-old")],
        },
      )
      .pipe(Effect.withTracer(byId.tracer));
    assert.deepEqual(
      found.runs.map((run) => run.id),
      ["run:idle-compaction:4"],
    );
    assert.deepEqual(
      found.providerTurns.map((turn) => turn.id),
      ["turn:idle-old"],
    );
    // A task's turn item and a child thread's tasks are found through their own indexes.
    yield* store
      .getThreadRecords(threadId, ["subagents", "turnItems"], {
        subagentChildThreadIds: [threadId],
        turnItemNodeIds: [nodeId],
      })
      .pipe(Effect.withTracer(byId.tracer));
    for (const [table, index] of [
      ...["runs", "nodes", "subagents", "messages", "run_attempts", "provider_turns"].map(
        (name) => [name, `sqlite_autoindex_orchestration_v2_projection_${name}_1`] as const,
      ),
      ["subagents", "orchestration_v2_projection_subagents_child_thread_idx"],
      ["turn_items", "orchestration_v2_projection_turn_items_node_ordinal_idx"],
    ] as const) {
      const plans = yield* Effect.forEach(
        byId.statements.filter((statement) =>
          statement.includes(`FROM orchestration_v2_projection_${table}`),
        ),
        (query) => sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`),
      );
      assert.isTrue(
        plans.some((plan) => plan.some((row) => row.detail.includes(`USING INDEX ${index}`))),
        `${table} is not read through ${index}`,
      );
    }
    // The filters every command reads with seek the rows they keep, not every row of the thread.
    const command = traceSqlStatements();
    yield* store
      .getThreadRecords(threadId, ["nodes", "subagents", "turnItems", "contextTransfers"], {
        turnItemTypes: ["user_message", "error"],
        omitSettledLeafNodes: true,
        omitSettledSubagents: true,
        contextTransferStatuses: ["pending"],
      })
      .pipe(Effect.withTracer(command.tracer));
    for (const [table, seeks] of [
      ["turn_items", ["turn_items_thread_type_idx (thread_id=? AND type=?)"]],
      ["nodes", ["nodes_settled_leaf_idx (thread_id=? AND <expr>=?)"]],
      ["subagents", ["USING COVERING INDEX orchestration_v2_projection_subagents_settled_idx"]],
      [
        "context_transfers",
        [
          "source_thread_status_idx (source_thread_id=? AND status=?)",
          "target_thread_idx (target_thread_id=? AND status=?)",
        ],
      ],
    ] as const) {
      const query = command.statements.find((statement) =>
        statement.includes(`FROM orchestration_v2_projection_${table}`),
      );
      assert.isDefined(query);
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`))
        .map((row) => row.detail)
        .join("\n");
      for (const seek of seeks) assert.include(plan, seek);
    }
    // Live items found by status alone: sorted by ordinal, SQLite would fetch every row of the thread.
    const live = traceSqlStatements();
    const liveItems = yield* store
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemStatuses: ["pending", "running", "waiting"],
      })
      .pipe(Effect.withTracer(live.tracer));
    assert.deepEqual(
      liveItems.turnItems.map((item) => item.id),
      ["item:idle-compaction:rolled-back"],
    );
    const liveQuery = live.statements.find((statement) =>
      statement.includes("FROM orchestration_v2_projection_turn_items"),
    );
    assert.isDefined(liveQuery);
    assert.include(
      (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${liveQuery}`))
        .map((row) => row.detail)
        .join("\n"),
      "USING COVERING INDEX orchestration_v2_projection_turn_items_thread_type_idx",
    );
    assert.deepEqual(
      records.providerTurns.map((turn) => turn.id),
      ["turn:idle-newest"],
    );
    assert.deepEqual(
      records.runtimeRequests.map((request) => request.id),
      ["request:idle-compaction:pending"],
    );
    assert.deepEqual(
      records.contextTransfers.map((transfer) => transfer.id),
      ["transfer:idle-compaction:pending"],
    );
    const empty = yield* store.getThreadRecords(threadId, ["runs", "providerTurns"], {
      runStatuses: [],
      providerTurnThreadIds: [],
      latestProviderTurnUsageOnly: true,
    });
    assert.deepEqual([empty.runs, empty.providerTurns], [[], []]);
  }).pipe(Effect.provide(layerTest)),
);

// One thread holds every way a run can still matter after a compaction. A run is requested at
// its ordinal in minutes and ends 30 seconds later, unless the table says otherwise.
it.effect("a compacted thread reads every run, but records and prompts only for recent ones", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("compacted");
    const created = yield* DateTime.now;
    const at = (minutes: number) => DateTime.add(created, { minutes });
    const runId = (ordinal: number) => RunId.make(`run:compacted:${ordinal}`);
    const rootNodeId = (ordinal: number) => NodeId.make(`node:compacted:${ordinal}`);
    const attemptId = (ordinal: number) => RunAttemptId.make(`attempt:compacted:${ordinal}`);
    const providerThreadId = ProviderThreadId.make("provider-thread:compacted");
    const messageId = (ordinal: number) => MessageId.make(`message:compacted:${ordinal}`);
    const item = (
      ordinal: number,
      itemOrdinal: number,
      status: "completed" | "failed" | "running",
    ) => ({
      threadId,
      runId: runId(ordinal),
      nodeId: rootNodeId(ordinal),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: itemOrdinal,
      status,
      title: null,
      startedAt: at(ordinal),
      completedAt: status === "running" ? null : at(ordinal),
      updatedAt: at(ordinal),
    });
    const compaction = (ordinal: number, status: "completed" | "failed" | "running") =>
      store.apply({
        id: EventId.make(`event:compacted:compaction-${ordinal}`),
        type: "turn-item.updated",
        threadId,
        runId: runId(ordinal),
        nodeId: rootNodeId(ordinal),
        driver,
        occurredAt: at(ordinal),
        payload: {
          ...item(ordinal, ordinal * 10 + 1, status),
          id: TurnItemId.make(`item:compacted:compaction-${ordinal}`),
          type: "compaction",
          driver,
        },
      });
    for (const [ordinal, status, endedAt, fresh] of [
      [2, "queued", null],
      // A fresh-context run starts its own conversation, so its prompt is read for the schedule check.
      [3, "completed", undefined, true],
      // A held queue ran this old run after the compactions.
      [4, "completed", at(11.5)],
      [5, "completed"],
      [6, "completed"],
      [7, "completed"],
      [8, "completed"],
      [9, "completed"],
      [10, "completed"],
      [11, "completed"],
      [12, "completed"],
      [13, "rolled_back"],
      [14, "completed"],
      [15, "running", null],
    ] as const) {
      const text = `Prompt ${ordinal}`;
      const authored = { createdBy: "user", creationSource: "web" } as const;
      const nodeId = rootNodeId(ordinal);
      const ended = endedAt === undefined ? at(ordinal + 0.5) : endedAt;
      yield* store.apply({
        id: EventId.make(`event:compacted:run-${ordinal}`),
        type: "run.created",
        threadId,
        runId: runId(ordinal),
        nodeId,
        driver,
        providerInstanceId,
        occurredAt: at(ordinal),
        payload: {
          id: runId(ordinal),
          threadId,
          ordinal,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: messageId(ordinal),
          rootNodeId: nodeId,
          activeAttemptId: attemptId(ordinal),
          status,
          requestedAt: at(ordinal),
          startedAt: status === "queued" ? null : at(ordinal),
          completedAt: ended,
          checkpointId: null,
          contextHandoffId: null,
          ...(fresh === true ? { freshContext: true } : {}),
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:attempt-${ordinal}`),
        type: "run-attempt.created",
        threadId,
        runId: runId(ordinal),
        nodeId,
        driver,
        occurredAt: at(ordinal),
        payload: {
          id: attemptId(ordinal),
          runId: runId(ordinal),
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId,
          providerThreadId,
          providerTurnId: null,
          reason: "initial",
          status: ended === null ? "running" : "completed",
          startedAt: at(ordinal),
          completedAt: ended,
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:node-${ordinal}`),
        type: "node.updated",
        threadId,
        runId: runId(ordinal),
        nodeId,
        driver,
        occurredAt: at(ordinal),
        payload: {
          id: nodeId,
          threadId,
          runId: runId(ordinal),
          rootNodeId: nodeId,
          parentNodeId: null,
          kind: "root_turn",
          status: ended === null ? "running" : "completed",
          countsForRun: true,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: at(ordinal),
          completedAt: ended,
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:turn-${ordinal}`),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: at(ordinal),
        payload: {
          id: ProviderTurnId.make(`turn:compacted:${ordinal}`),
          providerThreadId,
          nodeId,
          runAttemptId: attemptId(ordinal),
          nativeTurnRef: null,
          ordinal,
          status: ended === null ? "running" : "completed",
          startedAt: at(ordinal),
          completedAt: ended,
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:message-${ordinal}`),
        type: "message.updated",
        threadId,
        runId: runId(ordinal),
        occurredAt: at(ordinal),
        payload: {
          ...authored,
          id: messageId(ordinal),
          threadId,
          runId: runId(ordinal),
          nodeId,
          role: "user",
          text,
          attachments: [],
          streaming: false,
          createdAt: at(ordinal),
          updatedAt: at(ordinal),
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:prompt-${ordinal}`),
        type: "turn-item.updated",
        threadId,
        runId: runId(ordinal),
        nodeId,
        driver,
        occurredAt: at(ordinal),
        payload: {
          ...authored,
          ...item(ordinal, ordinal * 10, status === "queued" ? "running" : "completed"),
          ...(status === "queued" ? { status: "pending" as const } : {}),
          id: TurnItemId.make(`item:compacted:prompt-${ordinal}`),
          type: "user_message",
          messageId: messageId(ordinal),
          inputIntent: status === "queued" ? "queued_turn" : "turn_start",
          text,
          attachments: [],
        },
      });
    }
    // Each collection as the ordinals of the runs it was read for. Run 1 is the helper's.
    const ordinals = (ids: ReadonlyArray<string | null>) =>
      [...new Set(ids.map((id) => Number(id?.split(":").at(-1)) || 1))].toSorted((a, b) => a - b);
    const read = (keepRunIds: ReadonlyArray<RunId> = [], keepMessageId = messageId(0)) =>
      store
        .getThreadRecords(
          threadId,
          ["runs", "attempts", "nodes", "providerTurns", "messages", "turnItems"],
          {
            messageRoles: ["user"],
            omitSettledLeafNodes: true,
            sinceLastCompaction: { keepRunIds, keepMessageId },
          },
        )
        .pipe(
          Effect.map((records) => ({
            runs: records.runs.length,
            attempts: ordinals(records.attempts.map((attempt) => attempt.runId)),
            nodes: ordinals(records.nodes.map((node) => node.runId)),
            providerTurns: ordinals(records.providerTurns.map((turn) => turn.runAttemptId)),
            messages: ordinals(records.messages.map((message) => message.runId)),
            turnItems: ordinals(records.turnItems.map((row) => row.runId)),
          })),
        );
    const all = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    // Every run is read. Turn items are the failed errors of every run, and the prompts of the
    // recent runs, of the fresh-context run 3 and of the run a model switch is measured from.
    // Run 1, the helper's, holds only a command item.
    const expected = (
      recent: ReadonlyArray<number>,
      prompts: ReadonlyArray<number> = [...recent, 3],
    ) => ({
      runs: 15,
      attempts: recent,
      nodes: recent,
      providerTurns: recent,
      messages: recent,
      turnItems: [...new Set([5, ...prompts])].toSorted((a, b) => a - b),
    });

    // Run 5 failed, and nothing is compacted yet, so the whole history is current.
    yield* store.apply({
      id: EventId.make("event:compacted:error-5"),
      type: "turn-item.updated",
      threadId,
      runId: runId(5),
      nodeId: rootNodeId(5),
      driver,
      occurredAt: at(5),
      payload: {
        ...item(5, 52, "failed"),
        id: TurnItemId.make("item:compacted:error-5"),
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
    assert.deepEqual(yield* read(), { ...expected(all), turnItems: [1, ...all] });

    // The window starts at the compaction's run. Queued run 2 and held run 4 are older but had
    // not ended by then.
    yield* compaction(7, "completed");
    assert.deepEqual(yield* read(), expected([2, 4, 7, 8, 9, 10, 11, 12, 13, 14, 15]));

    // The latest compaction wins.
    yield* compaction(11, "completed");
    const latest = expected([2, 4, 11, 12, 13, 14, 15]);
    assert.deepEqual(yield* read(), latest);

    // A compaction that was rolled back, failed or is still running does not move the window.
    yield* compaction(13, "completed");
    yield* compaction(14, "failed");
    yield* compaction(15, "running");
    assert.deepEqual(yield* read(), latest);

    // A named run and the run that holds a re-sent message are read too.
    assert.deepEqual(
      yield* read([runId(3)], messageId(6)),
      expected([2, 3, 4, 6, 11, 12, 13, 14, 15]),
    );

    // Only an unfiltered read with runs narrows its prompts; any other read keeps its filter.
    const itemRuns = (fields: ReadonlyArray<"runs" | "turnItems">, filter: object) =>
      store
        .getThreadRecords(threadId, fields, {
          sinceLastCompaction: { keepRunIds: [], keepMessageId: messageId(0) },
          ...filter,
        })
        .pipe(Effect.map((records) => ordinals(records.turnItems.map((row) => row.runId))));
    assert.deepEqual(yield* itemRuns(["runs", "turnItems"], { turnItemRunIds: [runId(5)] }), [5]);
    assert.deepEqual(yield* itemRuns(["runs", "turnItems"], { turnItemRunIds: [] }), []);
    assert.deepEqual(yield* itemRuns(["runs", "turnItems"], { turnItemRunId: runId(5) }), [5]);
    assert.deepEqual(yield* itemRuns(["runs", "turnItems"], { runIds: [runId(15)] }), [1, ...all]);
    assert.deepEqual(yield* itemRuns(["turnItems"], {}), [1, ...all]);

    // A command also skips the node and the provider thread of each settled task. Tasks ended on
    // both sides of the compaction; one ran in the provider thread the thread's own runs use.
    const addProviderThread = (id: ProviderThreadId, appThreadId: ThreadId) =>
      store.apply({
        id: EventId.make(`event:compacted:${id}`),
        type: "provider-thread.updated",
        threadId,
        occurredAt: created,
        payload: {
          id,
          appThreadId,
          driver,
          providerInstanceId,
          providerSessionId: null,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          status: "idle",
          firstRunOrdinal: null,
          createdAt: created,
          updatedAt: created,
        },
      });
    yield* addProviderThread(providerThreadId, threadId);
    for (const [name, ordinal, delivery] of [
      ["old-delivered", 5, "delivered"],
      ["old-pending", 5, "pending"],
      ["old-own-thread", 5, "delivered"],
      ["recent-delivered", 12, "delivered"],
      ["recent-pending", 12, "pending"],
    ] as const) {
      const id = NodeId.make(`node:compacted:task:${name}`);
      const taskProviderThreadId =
        name === "old-own-thread"
          ? providerThreadId
          : ProviderThreadId.make(`provider-thread:compacted:task:${name}`);
      if (taskProviderThreadId !== providerThreadId) {
        yield* addProviderThread(
          taskProviderThreadId,
          ThreadId.make(`thread:compacted:child:${name}`),
        );
      }
      const task = {
        id,
        threadId,
        runId: runId(ordinal),
        parentNodeId: rootNodeId(ordinal),
        status: "completed",
        startedAt: at(ordinal),
        completedAt: at(ordinal),
      } as const;
      yield* store.apply({
        id: EventId.make(`event:compacted:task:${name}`),
        type: "subagent.updated",
        threadId,
        runId: runId(ordinal),
        nodeId: id,
        driver,
        providerInstanceId,
        occurredAt: at(ordinal),
        payload: {
          ...task,
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId,
          providerThreadId: taskProviderThreadId,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Do the work",
          title: name,
          model: null,
          completionDelivery: { state: delivery, observedByRunId: null },
          result: null,
          updatedAt: at(ordinal),
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:task-node:${name}`),
        type: "node.updated",
        threadId,
        runId: runId(ordinal),
        nodeId: id,
        driver,
        occurredAt: at(ordinal),
        payload: {
          ...task,
          rootNodeId: rootNodeId(ordinal),
          kind: "subagent",
          countsForRun: false,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
        },
      });
    }
    const names = (ids: ReadonlyArray<string>) => ids.map((id) => id.split(":").at(-1)).toSorted();
    const readWithTasks = (filter: ProjectionStore.ProjectionRecordFilter) =>
      store
        .getThreadRecords(
          threadId,
          [
            "runs",
            "attempts",
            "nodes",
            "providerThreads",
            "providerTurns",
            "messages",
            "turnItems",
          ],
          { messageRoles: ["user"], omitSettledLeafNodes: true, ...filter },
        )
        .pipe(
          Effect.map((records) => ({
            runs: names(records.runs.map((run) => run.id)),
            turnItems: names(records.turnItems.map((row) => row.id)),
            attempts: names(records.attempts.map((attempt) => attempt.id)),
            rootNodes: names(
              records.nodes.flatMap((node) => (node.kind === "root_turn" ? [node.id] : [])),
            ),
            taskNodes: names(
              records.nodes.flatMap((node) => (node.kind === "subagent" ? [node.id] : [])),
            ),
            providerThreads: names(records.providerThreads.map((thread) => thread.id)),
            providerTurns: names(records.providerTurns.map((turn) => turn.id)),
            messages: names(records.messages.map((message) => message.id)),
          })),
        );
    const window = {
      sinceLastCompaction: { keepRunIds: [runId(3)], keepMessageId: messageId(6) },
    };
    const windowed = yield* readWithTasks(window);
    const unsettled = yield* readWithTasks({ omitSettledSubagentRecords: true });
    const both = yield* readWithTasks({ ...window, omitSettledSubagentRecords: true });
    // Each filter alone keeps records the other one drops.
    assert.deepEqual(windowed.taskNodes, ["recent-delivered", "recent-pending"]);
    assert.lengthOf(windowed.providerThreads, 5);
    assert.deepEqual(unsettled.taskNodes, ["old-pending", "recent-pending"]);
    assert.deepEqual(unsettled.providerThreads, ["compacted", "old-pending", "recent-pending"]);
    assert.lengthOf(unsettled.rootNodes, all.length);
    assert.lengthOf(unsettled.runs, 15);
    // Together: every run and the provider thread the runs use stay, and the windowed records are
    // read for the recent and named runs, less each settled task's node.
    const recentRuns = ["11", "12", "13", "14", "15", "2", "3", "4", "6"];
    assert.deepEqual(both, {
      ...unsettled,
      turnItems: windowed.turnItems,
      attempts: recentRuns,
      rootNodes: recentRuns,
      taskNodes: ["recent-pending"],
      providerTurns: recentRuns,
      messages: recentRuns,
    });
    const keptUnsettled = new Map(Object.entries(unsettled));
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(windowed).map(([key, kept]) => [
          key,
          kept.filter((name) => keptUnsettled.get(key)?.includes(name)),
        ]),
      ),
      both,
    );

    // A prompt that clients do not show cannot anchor a model switch. With the recent ones, and
    // run 4's, folded into async answers, the switch is measured from run 10, so its prompt is
    // read, with run 9's from the same batch.
    const storedRuns = (yield* store.getThreadRecords(threadId, ["runs"])).runs;
    for (const ordinal of [4, 11, 12, 14, 15]) {
      yield* store.apply({
        id: EventId.make(`event:compacted:async-run-${ordinal}`),
        type: "run.updated",
        threadId,
        occurredAt: at(ordinal),
        payload: {
          ...storedRuns.find((run) => run.id === runId(ordinal))!,
          userMessageId: MessageId.make(`async-answer:${ordinal}`),
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:async-${ordinal}`),
        type: "turn-item.updated",
        threadId,
        runId: runId(ordinal),
        nodeId: rootNodeId(ordinal),
        driver,
        occurredAt: at(ordinal),
        payload: {
          createdBy: "user",
          creationSource: "web",
          ...item(ordinal, ordinal * 10, "completed"),
          id: TurnItemId.make(`item:compacted:prompt-${ordinal}`),
          type: "user_message",
          messageId: MessageId.make(`async-answer:${ordinal}`),
          inputIntent: "turn_start",
          text: `Answer ${ordinal}`,
          attachments: [],
        },
      });
    }
    assert.deepEqual(
      (yield* read()).turnItems,
      expected([2, 4, 11, 12, 13, 14, 15], [2, 3, 4, 9, 10, 11, 12, 13, 14, 15]).turnItems,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "settlement and thread origin distinguish a scheduled or launched opening prompt from a later scheduled message",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      for (const opening of ["scheduled", "legacy", "manual", "launched"] as const) {
        const threadId = yield* addRolledBackRecoveryCandidate(`settle-${opening}`);
        for (const [index, source] of [opening, "scheduled"].entries()) {
          const createdAt = DateTime.add(now, { seconds: index });
          const id = MessageId.make(
            source === "legacy"
              ? `scheduled-task-message:fixture:${threadId}`
              : `${threadId}:${index}`,
          );
          yield* store.apply({
            id: EventId.make(`event:${id}`),
            type: "message.updated",
            threadId,
            occurredAt: createdAt,
            payload: {
              id,
              threadId,
              runId: null,
              nodeId: null,
              createdBy: source === "manual" ? "user" : "agent",
              creationSource:
                source === "manual" ? "web" : source === "launched" ? "mcp" : "server",
              role: "user",
              text: "Prompt",
              attachments: [],
              streaming: false,
              createdAt,
              updatedAt: createdAt,
              ...(source === "scheduled" ? { scheduledTaskId: ScheduledTaskId.make("task") } : {}),
              ...(source === "launched" ? { senderThreadId: ThreadId.make("launcher") } : {}),
            },
          });
        }
        const scheduled = opening === "scheduled" || opening === "legacy";
        const [candidate] = yield* store.getSettlementCandidates(threadId);
        assert.equal(candidate?.startedByScheduledTask, scheduled);
        const shell = yield* store.getThreadShell(threadId);
        assert.equal(shell?.scheduledTaskId, opening === "scheduled" ? "task" : undefined);
        assert.deepEqual(yield* store.getThreadOrigin(threadId), {
          startedByScheduledTask: scheduled,
          launchedByThreadId: opening === "launched" ? ThreadId.make("launcher") : null,
        });
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a runtime request that reached a final status never returns to pending", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = yield* addRolledBackRecoveryCandidate("request-final-status");
    const requestId = RuntimeRequestId.make("runtime-request:final-status");
    const request = {
      id: requestId,
      nodeId: NodeId.make("node:runtime-request:final-status"),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: now,
      resolvedAt: null,
    } satisfies OrchestrationV2RuntimeRequest;
    const event = (index: number, payload: OrchestrationV2RuntimeRequest) =>
      ({
        id: EventId.make(`event:runtime-request:final-status:${index}`),
        type: "runtime-request.updated",
        threadId,
        nodeId: request.nodeId,
        occurredAt: now,
        payload,
      }) satisfies OrchestrationV2DomainEvent;
    const update = (index: number, payload: OrchestrationV2RuntimeRequest) =>
      store.apply(event(index, payload));
    yield* update(0, request);
    const resolved = {
      ...request,
      status: "resolved",
      resolvedAt: now,
      answers: { answer: "yes" },
    } satisfies OrchestrationV2RuntimeRequest;
    yield* update(1, resolved);
    // A process that replays the question it was already answered on.
    const askedAgain = event(2, request);
    const answered = yield* store.getThreadProjection(threadId);
    assert.deepEqual(
      ProjectionStore.applyToProjection(answered, askedAgain).runtimeRequests,
      answered.runtimeRequests,
    );
    yield* store.apply(askedAgain);
    assert.deepEqual(yield* store.getRuntimeRequest(threadId, requestId), resolved);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("record reads filter notification sources without dropping matching message bodies", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("notification-filter");
    const now = yield* DateTime.now;
    for (const [id, role, kind] of [
      ["ordinary", "user", null],
      ["monitor", "user", "monitor"],
      ["system", "user", "system"],
      ["assistant-monitor", "assistant", "monitor"],
      ["wake", "user", "wake"],
    ] as const) {
      yield* store.apply({
        id: EventId.make(`notification-filter:${id}`),
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: MessageId.make(id),
          threadId,
          runId: null,
          nodeId: null,
          createdBy: "agent",
          creationSource: "server",
          role,
          text: `Complete body for ${id}`,
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
          ...(kind === null
            ? {}
            : kind === "wake"
              ? {
                  delegatedCompletion: {
                    parentRunId: RunId.make("run:wake-parent"),
                    generation: 1,
                    taskIds: [],
                  },
                }
              : {
                  notification: {
                    source: { kind },
                    outcome: "updated",
                    summary: "Background notification",
                  },
                }),
        },
      });
    }
    const matching = yield* store.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
      monitorNotificationsOnly: true,
    });
    assert.deepEqual(
      matching.messages.map((message) => [message.id, message.text]),
      [["monitor", "Complete body for monitor"]],
    );
    const delegatedTaskMessages = yield* store.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
      delegatedTaskMessagesOnly: true,
    });
    assert.deepEqual(
      delegatedTaskMessages.messages.map((message) => message.id),
      ["monitor", "wake"],
    );
    const { statements, tracer } = traceSqlStatements();
    const userMessages = yield* store
      .getThreadRecords(threadId, ["messages"], { messageRoles: ["user"] })
      .pipe(Effect.withTracer(tracer));
    assert.lengthOf(userMessages.messages, 4);
    const ordinalLookup = statements.find((statement) => statement.includes("MIN(ordinal)"));
    // User-only reads must seek the message-ordinal index instead of scanning every turn item.
    yield* assertReadsThroughMessageOrdinalIndex(ordinalLookup, ["thread_id=?", "<expr>=?"]);
    // With every user item loaded, the items give the order and the lookup does not run.
    const withItems = traceSqlStatements();
    const ordered = yield* store
      .getThreadRecords(threadId, ["messages", "turnItems"], {
        messageRoles: ["user"],
        turnItemTypes: ["user_message"],
      })
      .pipe(Effect.withTracer(withItems.tracer));
    assert.deepEqual(ordered.messages, userMessages.messages);
    assert.isFalse(withItems.statements.some((statement) => statement.includes("MIN(ordinal)")));
    assert.lengthOf((yield* store.getThreadRecords(threadId, ["messages"])).messages, 5);
    assert.lengthOf(
      (yield* store.getThreadRecords(threadId, ["messages"], {
        monitorNotificationsOnly: true,
      })).messages,
      2,
    );
    assert.lengthOf(
      (yield* store.getThreadRecords(threadId, ["messages"], {
        monitorNotificationsOnly: false,
      })).messages,
      5,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reads a delegated child's recent, unfinished and task runs without its history", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("delegated-child-runs");
    const first = (yield* store.getThreadRecords(threadId, ["runs"])).runs[0]!;
    const at = (minutes: number) => DateTime.add(first.requestedAt, { minutes: minutes + 60 });
    const id = (ordinal: number) => RunId.make(`run:delegated-child-runs:${ordinal}`);
    const unstartedCancel = { status: "cancelled", startedAt: null } as const;
    for (const [ordinal, patch] of [
      [3, { status: "running", completedAt: null }],
      // Unstarted cancelled runs are outside the window's index: one ends after the floor.
      [4, { ...unstartedCancel, completedAt: at(20) }],
      [5, { ...unstartedCancel, completedAt: at(1) }],
      ...[2, 6, 7, 8, 9, 10, 11, 12].map((ordinal) => [ordinal, {}] as const),
    ] as const) {
      yield* store.apply({
        id: EventId.make(`event:delegated-child-runs:${ordinal}`),
        type: "run.created",
        threadId,
        runId: id(ordinal),
        occurredAt: first.requestedAt,
        payload: {
          ...first,
          id: id(ordinal),
          ordinal,
          status: "completed",
          startedAt: at(ordinal),
          completedAt: at(ordinal),
          delegatedTaskId: NodeId.make(`node:delegated-child-runs:task:${ordinal}`),
          ...patch,
        },
      });
    }
    const taskIds = [NodeId.make("node:delegated-child-runs:task:2")];
    const bounded = yield* store.getDelegatedChildControls(threadId, { taskIds, windowSize: 3 });
    assert.equal(bounded.runsFloor?.id, id(11));
    assert.deepEqual(
      bounded.runs.map((run) => run.id),
      [2, 3, 4, 11, 12].map(id),
    );
    const whole = yield* store.getDelegatedChildControls(threadId, { taskIds, windowSize: 100 });
    assert.isUndefined(whole.runsFloor);
    assert.deepEqual(
      whole.runs.map((run) => run.id),
      (yield* store.getThreadRecords(threadId, ["runs"])).runs.map((run) => run.id),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("shells flag a latest run triggered by a provider background wake", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("background-wake");
    const initial = yield* store.getThreadProjection(threadId);
    const at = initial.updatedAt;
    let ordinal = 1;
    for (const [id, source, outcome, expected] of [
      ["background-task", { kind: "background_task" }, "updated", true],
      ["monitor", { kind: "monitor" }, "updated", true],
      ["command", { kind: "command" }, "updated", true],
      ["command-finished", { kind: "command" }, "completed", false],
      ["monitor-stopped", { kind: "monitor" }, "cancelled", false],
      ["subagent", { kind: "subagent" }, "updated", false],
      ["delegated", { kind: "delegated_task", taskIds: [] }, "updated", false],
      ["steered", { kind: "background_task" }, "updated", false],
    ] as const) {
      const messageId = MessageId.make(`message:background-wake:${id}`);
      yield* store.apply({
        id: EventId.make(`event:background-wake:${id}:message`),
        type: "message.updated",
        threadId,
        occurredAt: at,
        payload: {
          id: messageId,
          threadId,
          runId: null,
          nodeId: null,
          createdBy: "agent",
          creationSource: "server",
          role: "user",
          text: id,
          attachments: [],
          streaming: false,
          createdAt: at,
          updatedAt: at,
          notification: { source, outcome, summary: "Background activity updated" },
          ...(id === "delegated"
            ? {
                delegatedCompletion: {
                  parentRunId: initial.runs[0]!.id,
                  generation: 1,
                  taskIds: [],
                },
              }
            : {}),
        },
      });
      ordinal += 1;
      yield* store.apply({
        id: EventId.make(`event:background-wake:${id}:run`),
        type: "run.created",
        threadId,
        occurredAt: at,
        payload: {
          ...initial.runs[0]!,
          id: RunId.make(`run:background-wake:${id}`),
          ordinal,
          userMessageId: messageId,
          status: "completed",
          completedAt: at,
        },
      });
      if (id === "steered") {
        yield* store.apply({
          id: EventId.make("event:background-wake:steered:follow-up"),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            id: MessageId.make("message:background-wake:steered:follow-up"),
            threadId,
            runId: RunId.make("run:background-wake:steered"),
            nodeId: null,
            createdBy: "user",
            creationSource: "web",
            role: "user",
            text: "also fix X",
            attachments: [],
            streaming: false,
            createdAt: at,
            updatedAt: at,
          },
        });
      }
      const shells = [
        yield* store.getThreadShell(threadId),
        ProjectionStore.threadShellFromProjection(yield* store.getThreadProjection(threadId)),
      ];
      assert.deepEqual(
        shells.map((shell) => shell?.latestRunBackgroundWake),
        [expected, expected],
        id,
      );
      yield* assertShellIndexCoversShells();
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "landing readiness counts only ready, unlanded changes, longest ready first, and which are under way",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const ago = (minutes: number) => DateTime.subtract(now, { minutes });
      const iso = (minutes: number) => DateTime.formatIso(ago(minutes));
      const create = (
        id: string,
        tags?: ReadonlyArray<string>,
        parentThreadId?: ThreadId,
        ownWorktree = true,
      ) => {
        const threadId = ThreadId.make(id);
        const thread = {
          ...(tags === undefined ? {} : { tags }),
          createdBy: "user" as const,
          creationSource: "web" as const,
          id: threadId,
          projectId: ProjectId.make("project:landing-readiness"),
          title: id,
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
          branch: id,
          worktreePath: ownWorktree ? `/worktrees/${id}` : null,
          activeProviderThreadId: null,
          lineage:
            parentThreadId === undefined
              ? { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId }
              : {
                  parentThreadId,
                  relationshipToParent: "subagent" as const,
                  rootThreadId: parentThreadId,
                },
          forkedFrom: null,
          createdAt: ago(48 * 60),
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        };
        return store
          .apply({
            id: EventId.make(`event:${id}:created`),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: thread,
          })
          .pipe(Effect.as(thread));
      };
      type Thread = Effect.Success<ReturnType<typeof create>>;
      let pullRequestNumber = 0;
      const pullRequestLink = (
        thread: Thread,
        number: number,
        linkedMinutesAgo: number,
        checksState: "failing" | "passing",
      ) => ({
        host: "github.com",
        repository: "owner/repository",
        number,
        url: `https://github.com/owner/repository/pull/${number}`,
        source: "agent" as const,
        linkedAt: iso(linkedMinutesAgo),
        snapshot: {
          title: "Change",
          headBranch: `${thread.id}-${number}`,
          baseBranch: "main",
          isDraft: false,
          updatedAt: iso(linkedMinutesAgo),
          syncedAt: iso(linkedMinutesAgo),
          state: "open" as const,
          checksState,
        },
        stack: null,
      });
      const linkPullRequest = (
        thread: Thread,
        minutesAgo: number,
        snapshot: {
          readonly state: "open" | "merged";
          readonly isDraft?: boolean;
          readonly checksState?: "failing" | "passing" | "pending";
          readonly mergedAt?: string;
          readonly syncedAt?: string;
          readonly mergeability?: "conflicting";
          readonly reviewDecision?: "review-required";
          readonly rebaseRequired?: boolean;
          readonly headBranch?: string;
        },
        readySinceMinutesAgo?: number,
        number = (pullRequestNumber += 1),
        blockedMinutesAgo?: number,
      ) =>
        store.apply({
          id: EventId.make(`event:${thread.id}:pull-requests`),
          type: "thread.pull-request-synced",
          threadId: thread.id,
          occurredAt: now,
          payload: {
            ...thread,
            pullRequests: [
              {
                host: "github.com",
                repository: "owner/repository",
                number,
                url: `https://github.com/owner/repository/pull/${number}`,
                source: "agent" as const,
                linkedAt: iso(minutesAgo),
                ...(readySinceMinutesAgo === undefined
                  ? {}
                  : { readySince: iso(readySinceMinutesAgo) }),
                ...(blockedMinutesAgo === undefined ? {} : { blockedAt: iso(blockedMinutesAgo) }),
                snapshot: {
                  title: "Change",
                  headBranch: thread.id,
                  baseBranch: "main",
                  isDraft: false,
                  updatedAt: iso(minutesAgo),
                  syncedAt: snapshot.mergedAt ?? iso(minutesAgo),
                  ...snapshot,
                },
                stack: null,
              },
            ],
          },
        });
      const addReview = (
        thread: Thread,
        minutesAgo: number,
        status: "running" | "completed" | "failed" | "cancelled",
        updatedMinutesAgo = minutesAgo,
        verdict: "approved" | "changes_required" | "blocked" | null = "approved",
        round = 1,
        replacedByMinutesAgo?: number,
      ) => {
        const nodeId = NodeId.make(`node:${thread.id}:review:${minutesAgo}`);
        const at = ago(minutesAgo);
        const updatedAt = ago(updatedMinutesAgo);
        return store.apply({
          id: EventId.make(`event:${thread.id}:review:${minutesAgo}`),
          type: "subagent.updated",
          threadId: thread.id,
          nodeId,
          driver,
          providerInstanceId,
          occurredAt: updatedAt,
          payload: {
            id: nodeId,
            threadId: thread.id,
            runId: null,
            parentNodeId: NodeId.make(`node:${thread.id}:parent`),
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId,
            providerThreadId: null,
            childThreadId: ThreadId.make(`${thread.id}:reviewer`),
            nativeTaskRef: null,
            prompt: "Review the change",
            title: "Review",
            model: null,
            status,
            result: status === "completed" ? "No findings." : null,
            startedAt: at,
            completedAt: status === "completed" ? at : null,
            updatedAt,
            workflowRole: "review",
            ...(replacedByMinutesAgo === undefined
              ? {}
              : {
                  replacedByTaskId: NodeId.make(`node:${thread.id}:review:${replacedByMinutesAgo}`),
                }),
            ...(status !== "completed"
              ? { review: { part: 1, round } }
              : verdict === null
                ? {}
                : {
                    review: {
                      part: 1,
                      round,
                      outcome: {
                        verdict,
                        reviewer: { driver, providerInstanceId, model: null },
                      },
                    },
                  }),
          },
        });
      };
      const reviewed = (
        id: string,
        minutesAgo: number,
        tags?: ReadonlyArray<string>,
        parentThreadId?: ThreadId,
      ) =>
        create(id, tags, parentThreadId).pipe(
          Effect.tap((thread) => addReview(thread, minutesAgo, "completed")),
        );
      const landWithCommand = (
        thread: Thread,
        minutesAgo: number,
        exitCode: number,
        command = "node .github/scripts/landing-turn.cjs land",
        startedIn?: string | null,
      ) => {
        const cwd = startedIn ?? thread.worktreePath ?? "/projects/landing-readiness";
        const nodeId = NodeId.make(`node:${thread.id}:land`);
        // The chat learns of the end a little after the run records it.
        const delivered = ago(minutesAgo - 0.5);
        const status = exitCode === 0 ? "completed" : "failed";
        return store
          .apply({
            id: EventId.make(`event:${thread.id}:land`),
            type: "subagent.updated",
            threadId: thread.id,
            nodeId,
            driver,
            providerInstanceId,
            occurredAt: delivered,
            payload: {
              id: nodeId,
              threadId: thread.id,
              runId: null,
              parentNodeId: NodeId.make(`node:${thread.id}:parent`),
              origin: "app_owned",
              createdBy: "agent",
              driver,
              providerInstanceId,
              providerThreadId: null,
              childThreadId: null,
              command: { command, cwd, logPath: "/logs/output.log", timeoutMinutes: 60 },
              nativeTaskRef: null,
              prompt: command,
              title: "Land",
              model: null,
              status,
              result: `Exited with code ${exitCode}.`,
              startedAt: ago(minutesAgo + 1),
              completedAt: delivered,
              updatedAt: delivered,
            },
          })
          .pipe(
            Effect.andThen(
              sql`
              INSERT INTO command_runs (task_id, thread_id, run_id, command, cwd, directory, status, exit_code, started_at, deadline_at, ended_at)
              VALUES (${nodeId}, ${thread.id}, ${`run:${thread.id}:land`},
                ${command}, ${cwd}, '/logs', 'exited',
                ${exitCode}, ${iso(minutesAgo + 1)}, ${iso(minutesAgo - 60)}, ${iso(minutesAgo)})
            `,
            ),
          );
      };
      const landFromShell = (
        thread: Thread,
        minutesAgo: number,
        input = "node .github/scripts/landing-turn.cjs land",
      ) =>
        sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (${`item:${thread.id}:land`}, ${thread.id}, ${`run:${thread.id}:1`}, 1,
          'command_execution', 'completed', ${iso(minutesAgo)},
          ${JSON.stringify({ input, exitCode: 0 })})
      `;

      yield* sql`
      INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES ('project:landing-readiness', 'Landing readiness', '/projects/landing-readiness', '[]', ${iso(0)}, ${iso(0)})
    `;
      yield* linkPullRequest(yield* create("ready:pr"), 5 * 60, { state: "open" });
      yield* linkPullRequest(yield* create("not-ready:failing-checks"), 6 * 60, {
        state: "open",
        checksState: "failing",
      });
      yield* linkPullRequest(yield* create("not-ready:draft"), 6 * 60, {
        state: "open",
        isDraft: true,
      });
      // Ready for 30 hours: counted, and ordered ahead of every younger change.
      yield* reviewed("ready:review-30h", 30 * 60);
      yield* reviewed("ready:review-30m", 30);
      yield* landWithCommand(yield* reviewed("ready:land-failed", 20), 10, 1);
      // Still under review: nothing is ready to land yet.
      yield* addReview(yield* create("not-ready:reviewing"), 5, "running");
      yield* landWithCommand(yield* reviewed("landed:command", 30), 10, 0);
      // The runner prunes its record of a delivered command; the chat's task still proves it.
      const prunedLanding = yield* reviewed("landed:command-record-pruned", 30);
      yield* landWithCommand(prunedLanding, 10, 0);
      yield* sql`DELETE FROM command_runs WHERE thread_id = ${prunedLanding.id}`;
      // A landing between the reviewers of one round leaves that round's veto standing.
      const splitRound = yield* create("not-ready:veto-split-by-landing");
      yield* addReview(splitRound, 30, "completed", 30, "changes_required");
      yield* landWithCommand(splitRound, 20, 0);
      yield* addReview(splitRound, 10, "completed");
      // A review finished after the landing started may postdate its push, pruned record or not.
      const reviewedDuringLanding = yield* reviewed("ready:review-during-landing", 10.5);
      yield* landWithCommand(reviewedDuringLanding, 10, 0);
      const reviewedDuringPrunedLanding = yield* reviewed(
        "ready:review-during-pruned-landing",
        10.4,
      );
      yield* landWithCommand(reviewedDuringPrunedLanding, 10, 0);
      yield* sql`DELETE FROM command_runs WHERE thread_id = ${reviewedDuringPrunedLanding.id}`;
      // A malformed landing task of a parent proves nothing and breaks no query.
      const numericCwdParent = yield* create("not-ready:malformed-cwd-parent");
      const numericCwdChild = yield* reviewed(
        "ready:malformed-cwd-parent-child",
        30,
        undefined,
        numericCwdParent.id,
      );
      yield* landWithCommand(numericCwdParent, 10, 0);
      yield* sql`
      UPDATE orchestration_v2_projection_subagents
      SET payload_json = json_set(payload_json, '$.command.cwd', 42)
      WHERE thread_id = ${numericCwdParent.id} AND subagent_id LIKE '%:land'
    `;
      const brokenTaskParent = yield* create("not-ready:malformed-json-parent");
      const brokenTaskChild = yield* reviewed(
        "ready:malformed-json-parent-child",
        30,
        undefined,
        brokenTaskParent.id,
      );
      yield* landWithCommand(brokenTaskParent, 10, 0);
      yield* sql`
      UPDATE orchestration_v2_projection_subagents SET payload_json = '{not json'
      WHERE thread_id = ${brokenTaskParent.id} AND subagent_id LIKE '%:land'
    `;
      // A provider's shell records neither where nor when its command started: no landing.
      yield* landFromShell(yield* reviewed("ready:own-shell-landing", 30), 10);
      // Squash-merged on the host after its review: landed, though its chat is not settled yet.
      yield* linkPullRequest(yield* reviewed("landed:squash-merged", 30), 40, {
        state: "merged",
        mergedAt: iso(10),
      });
      // Linked 40 hours ago as a draft, ready only since a minute ago.
      yield* linkPullRequest(yield* create("ready:pr-ready-1m"), 40 * 60, { state: "open" }, 1);
      // An open pull request decides; a review beside its failing checks does not make it ready.
      yield* linkPullRequest(yield* reviewed("not-ready:reviewed-failing-pr", 30), 30, {
        state: "open",
        checksState: "failing",
      });
      // Its review was updated after it landed; it is the completion that dates the review.
      const redelivered = yield* create("landed:review-updated-after");
      yield* addReview(redelivered, 30, "completed", 5);
      yield* landWithCommand(redelivered, 10, 0);
      yield* landWithCommand(
        yield* reviewed("landed:quoted-command", 30),
        10,
        0,
        'node ".github/scripts/landing-turn.cjs" "land"',
      );
      // A command that only names the landing script lands nothing.
      yield* landWithCommand(
        yield* reviewed("ready:mention-only", 25),
        10,
        0,
        "printf 'node .github/scripts/landing-turn.cjs land'",
      );
      // A review that asked for changes, or a later one that did, leaves nothing ready.
      yield* addReview(
        yield* create("not-ready:rejected"),
        30,
        "completed",
        30,
        "changes_required",
      );
      // A review that ended without a recorded verdict approved nothing.
      yield* addReview(yield* create("not-ready:no-verdict"), 30, "completed", 30, null);
      const overruled = yield* create("not-ready:approval-then-rejection");
      yield* addReview(overruled, 60, "completed", 60, "approved");
      yield* addReview(overruled, 20, "completed", 20, "blocked");
      // Ready from the next round's approval that answered the rejection, not from the first review.
      const reworked = yield* create("ready:rejection-then-approval");
      yield* addReview(reworked, 60, "completed", 60, "changes_required");
      yield* addReview(reworked, 15, "completed", 15, "approved", 2);
      // Reviewers of one round judge the same change: one that finishes later approving it does not
      // lift the other's veto.
      const vetoed = yield* create("not-ready:veto-then-approval-same-round");
      yield* addReview(vetoed, 40, "completed", 40, "changes_required");
      yield* addReview(vetoed, 15, "completed", 15, "approved");
      yield* linkPullRequest(yield* create("not-ready:conflicting-pr"), 6 * 60, {
        state: "open",
        mergeability: "conflicting",
      });
      yield* linkPullRequest(yield* create("not-ready:review-required-pr"), 6 * 60, {
        state: "open",
        reviewDecision: "review-required",
      });
      yield* linkPullRequest(yield* create("not-ready:rebase-required-pr"), 6 * 60, {
        state: "open",
        rebaseRequired: true,
      });
      // The landing script lands the HEAD of the checkout it runs in: a parent landing its own branch
      // may not carry the delegated chat's commits, so that change still waits.
      const lander = yield* create("not-ready:landing-parent");
      yield* reviewed("ready:parent-landed-own-checkout", 30, undefined, lander.id);
      yield* landWithCommand(lander, 10, 0);
      // A reviewer's own chat lands nothing.
      yield* reviewed("not-ready:review-chat", 30, ["review"]);
      // A landing by the chat above, run in another repository's checkout, did not land this change.
      const otherRepoLander = yield* create("not-ready:other-repo-parent");
      yield* reviewed("ready:cross-repo-child", 30, undefined, otherRepoLander.id);
      yield* landWithCommand(otherRepoLander, 10, 0, undefined, "/checkouts/other-repo");
      // Nor did one in another repository nested under the project root.
      const siblingRepoLander = yield* create("not-ready:sibling-repo-parent");
      yield* reviewed("ready:sibling-repo-child", 30, undefined, siblingRepoLander.id);
      yield* landWithCommand(
        siblingRepoLander,
        10,
        0,
        undefined,
        "/projects/landing-readiness/api",
      );
      // Nor did one from the project root; one from the change's own checkout landed it.
      const rootLander = yield* create("not-ready:root-parent");
      yield* reviewed("ready:parent-landed-in-root", 30, undefined, rootLander.id);
      yield* landWithCommand(rootLander, 10, 0, undefined, "/projects/landing-readiness/");
      const visitingLander = yield* create("not-ready:visiting-parent");
      const visited = yield* reviewed(
        "landed:by-parent-in-child-checkout",
        30,
        undefined,
        visitingLander.id,
      );
      yield* landWithCommand(visitingLander, 10, 0, undefined, visited.worktreePath);
      // Paths keep their case: on a case-sensitive disk this is another directory than the checkout.
      const otherCaseLander = yield* create("not-ready:other-case-parent");
      const otherCase = yield* reviewed(
        "ready:parent-in-other-case-checkout",
        30,
        undefined,
        otherCaseLander.id,
      );
      yield* landWithCommand(
        otherCaseLander,
        10,
        0,
        undefined,
        otherCase.worktreePath?.toUpperCase(),
      );
      // Nor does the parent's.
      const shellLander = yield* create("not-ready:shell-parent");
      yield* reviewed("ready:parent-shell", 30, undefined, shellLander.id);
      yield* landFromShell(shellLander, 10);
      // Nor does a merge: another repository's pull request of the parent's own branch name may be
      // the one that merged.
      const merger = yield* create("not-ready:merging-parent");
      yield* reviewed("ready:parent-merged", 30, undefined, merger.id);
      yield* linkPullRequest(merger, 40, {
        state: "merged",
        mergedAt: iso(10),
        headBranch: merger.branch ?? undefined,
      });
      // A delegated chat without a worktree of its own may work in another repository: only its own
      // landings count.
      const sharedCheckoutLander = yield* create("not-ready:shared-checkout-parent");
      const unplaced = yield* create(
        "ready:no-worktree-child",
        undefined,
        sharedCheckoutLander.id,
        false,
      );
      yield* addReview(unplaced, 30, "completed");
      yield* landWithCommand(sharedCheckoutLander, 10, 0);
      // An approved round followed by a round still under review is not ready.
      const rereviewing = yield* create("not-ready:newer-round-pending");
      yield* addReview(rereviewing, 60, "completed");
      yield* addReview(rereviewing, 5, "running", 5, null, 2);
      // A pull request merged as recorded on another chat is landed for every chat that links it.
      const mergedElsewhere = yield* create("not-ready:pr-merged-elsewhere");
      yield* linkPullRequest(mergedElsewhere, 6 * 60, { state: "open" }, undefined, 900);
      const mergedHere = yield* create("not-ready:pr-merged-here");
      yield* linkPullRequest(
        mergedHere,
        6 * 60,
        { state: "merged", mergedAt: iso(10) },
        undefined,
        900,
      );
      // A later sync on another chat that found the same pull request failing outdates this copy.
      const outdated = yield* create("not-ready:pr-outdated-passing");
      yield* linkPullRequest(outdated, 6 * 60, { state: "open" }, undefined, 901);
      const refreshed = yield* create("not-ready:pr-refreshed-failing");
      yield* linkPullRequest(
        refreshed,
        6 * 60,
        { state: "open", checksState: "failing", syncedAt: iso(5) },
        undefined,
        901,
      );
      // Required checks still running: not up for merge yet.
      yield* linkPullRequest(yield* create("not-ready:pending-checks"), 6 * 60, {
        state: "open",
        checksState: "pending",
      });
      // A reviewer that failed vetoes its round, and a newer round that failed overrules an approval.
      const halfApproved = yield* create("not-ready:approval-beside-failed-reviewer");
      yield* addReview(halfApproved, 31, "completed");
      yield* addReview(halfApproved, 30, "failed", 30, null);
      const failedRereview = yield* create("not-ready:newer-round-failed");
      yield* addReview(failedRereview, 60, "completed");
      yield* addReview(failedRereview, 10, "failed", 10, null, 2);
      // A retry started after a reviewer failed replaces it in the same round.
      const retried = yield* create("ready:retry-after-failed-reviewer");
      yield* addReview(retried, 40, "failed", 40, null);
      yield* addReview(retried, 30, "completed");
      // One retry replaces one failed reviewer, never two.
      const twoFailedOneRetry = yield* create("not-ready:two-failed-one-retry");
      yield* addReview(twoFailedOneRetry, 42, "failed", 42, null);
      yield* addReview(twoFailedOneRetry, 41, "failed", 41, null);
      yield* addReview(twoFailedOneRetry, 30, "completed");
      const oneReplaced = yield* create("not-ready:retry-replaces-the-other-failure");
      yield* addReview(oneReplaced, 42, "failed", 42, null, 1, 30);
      yield* addReview(oneReplaced, 41, "failed", 41, null);
      yield* addReview(oneReplaced, 30, "completed");
      const recordedRetry = yield* create("ready:recorded-retries");
      yield* addReview(recordedRetry, 42, "failed", 42, null, 1, 31);
      yield* addReview(recordedRetry, 41, "failed", 41, null, 1, 30);
      yield* addReview(recordedRetry, 31, "completed");
      yield* addReview(recordedRetry, 30, "completed");
      // A retry that was cancelled hands the failure on to the retry that replaced it.
      const throughCancelled = yield* create("ready:retry-chain-through-cancelled");
      yield* addReview(throughCancelled, 44, "failed", 44, null, 1, 43);
      // However many retries were cancelled in a row.
      for (let minutesAgo = 43; minutesAgo > 33; minutesAgo--) {
        const next = minutesAgo === 34 ? 30 : minutesAgo - 1;
        yield* addReview(throughCancelled, minutesAgo, "cancelled", minutesAgo, null, 1, next);
      }
      yield* addReview(throughCancelled, 30, "completed");
      const cycle = yield* create("not-ready:retry-cycle");
      yield* addReview(cycle, 44, "failed", 44, null, 1, 43);
      yield* addReview(cycle, 43, "cancelled", 43, null, 1, 42);
      yield* addReview(cycle, 42, "cancelled", 42, null, 1, 43);
      const endsCancelled = yield* create("not-ready:retry-chain-ends-cancelled");
      yield* addReview(endsCancelled, 44, "failed", 44, null, 1, 43);
      yield* addReview(endsCancelled, 43, "cancelled", 43, null);
      // Its age is that of the pull request up for merge, not of an older one that is not.
      const twoPullRequests = yield* create("ready:pr-new-beside-old-failing");
      yield* store.apply({
        id: EventId.make(`event:${twoPullRequests.id}:pull-requests`),
        type: "thread.pull-request-synced",
        threadId: twoPullRequests.id,
        occurredAt: now,
        payload: {
          ...twoPullRequests,
          pullRequests: [
            pullRequestLink(twoPullRequests, 903, 9 * 24 * 60, "failing"),
            pullRequestLink(twoPullRequests, 904, 2, "passing"),
          ],
        },
      });
      // A deleted chat's link is no longer synced: its last failure does not outdate a live copy.
      const recovered = yield* create("ready:pr-failing-copy-deleted");
      yield* linkPullRequest(recovered, 6 * 60, { state: "open" }, undefined, 902);
      const abandoned = yield* create("deleted:pr-failing-copy");
      yield* linkPullRequest(
        abandoned,
        6 * 60,
        { state: "open", checksState: "failing", syncedAt: iso(5) },
        undefined,
        902,
      );
      // A copy that missed a block another live copy saw is ready only since it was found up for
      // merge again, not since its stale readySince.
      yield* linkPullRequest(
        yield* create("ready:pr-recovered-stale-copy"),
        9 * 24 * 60,
        { state: "open", syncedAt: iso(3) },
        9 * 24 * 60,
        905,
      );
      yield* linkPullRequest(
        yield* create("not-ready:pr-stale-copy-blocker"),
        6 * 60,
        { state: "open", checksState: "failing", syncedAt: iso(4) },
        undefined,
        905,
      );
      // The copy that saw the block is up for merge again: the stale copy still dates its ready
      // period from after the block, not from its stale readySince.
      yield* linkPullRequest(
        yield* create("ready:pr-stale-copy-after-block-cleared"),
        9 * 24 * 60,
        { state: "open", syncedAt: iso(3) },
        9 * 24 * 60,
        906,
      );
      yield* linkPullRequest(
        yield* create("ready:pr-block-cleared-copy"),
        6 * 60,
        { state: "open", syncedAt: iso(1.5) },
        1.5,
        906,
        1.8,
      );
      // A copy the sync no longer refreshes (archived or settled chat, dismissed link) keeps its
      // last failure forever: it cannot hold back the copies that are still synced.
      const stoppedSyncing = [
        ["archived", 907],
        ["dismissed", 908],
        ["settled", 909],
      ] as const;
      const stoppedCopies = new Map<string, Thread>();
      for (const [how, number] of stoppedSyncing) {
        yield* linkPullRequest(
          yield* create(`ready:pr-beside-${how}-failing-copy`),
          20,
          { state: "open", syncedAt: iso(2.5) },
          undefined,
          number,
        );
        const copy = yield* create(`${how}:pr-failing-copy`);
        stoppedCopies.set(how, copy);
        yield* linkPullRequest(
          copy,
          6 * 60,
          { state: "open", checksState: "failing", syncedAt: iso(2.2) },
          undefined,
          number,
        );
      }
      // A link that is no ThreadPullRequestLink proves no merge.
      yield* linkPullRequest(
        yield* create("ready:pr-beside-malformed-merged-copy"),
        2.4,
        { state: "open" },
        undefined,
        910,
      );
      const malformedMerge = yield* create("deleted:pr-malformed-merged-copy");
      // Nor does one whose optional fields break the contract.
      yield* linkPullRequest(
        yield* create("ready:pr-beside-invalid-merged-copy"),
        2.3,
        { state: "open" },
        undefined,
        911,
      );
      const invalidMerge = yield* create("deleted:pr-invalid-merged-copy");
      yield* linkPullRequest(
        invalidMerge,
        6 * 60,
        { state: "merged", mergedAt: iso(2) },
        undefined,
        911,
      );
      // With no sync up for merge after the last known block, it is ready from the block, not from
      // a pass before it.
      yield* linkPullRequest(
        yield* create("ready:pr-dated-from-block"),
        6 * 60,
        { state: "open", syncedAt: iso(2) },
        6 * 60,
        912,
      );
      const laterBlock = yield* create("archived:pr-later-block");
      yield* linkPullRequest(
        laterBlock,
        6 * 60,
        { state: "open", checksState: "failing", syncedAt: iso(1.2) },
        undefined,
        912,
      );
      // A link whose dates do not parse may hide a block: its chat is passed over.
      const undatedLink = yield* create("unreadable:link-date");
      yield* linkPullRequest(undatedLink, 30, { state: "open" }, 30, 913);
      // A merge whose date does not parse proves nothing.
      yield* linkPullRequest(
        yield* create("ready:pr-beside-undated-merged-copy"),
        2.25,
        { state: "open" },
        undefined,
        914,
      );
      const undatedMerge = yield* create("deleted:pr-undated-merged-copy");
      yield* linkPullRequest(
        undatedMerge,
        6 * 60,
        { state: "merged", mergedAt: iso(2) },
        undefined,
        914,
      );
      // A candidate's unreadable link costs it its place, not the merge beside it.
      const mergeBesideBroken = yield* create("unreadable:merge-beside-broken-link");
      yield* linkPullRequest(
        mergeBesideBroken,
        6 * 60,
        { state: "merged", mergedAt: iso(3) },
        undefined,
        915,
      );
      yield* linkPullRequest(
        yield* create("not-ready:pr-merged-beside-broken-link"),
        6 * 60,
        { state: "open" },
        undefined,
        915,
      );
      // A merge it cannot read may have landed its reviews: asked about it, the read fails.
      const brokenMergeReviewed = yield* reviewed("unreadable:reviewed-merge-no-repository", 30);
      yield* linkPullRequest(
        brokenMergeReviewed,
        6 * 60,
        { state: "merged", mergedAt: iso(10) },
        undefined,
        916,
      );
      // So may a review whose date does not parse.
      const undatedReview = yield* reviewed("unreadable:review-date", 30);
      // A JSON null is no link either.
      const nullLink = yield* create("unreadable:null-link");
      yield* linkPullRequest(nullLink, 6 * 60, { state: "open" }, undefined, 917);
      // A merge recorded at the instant of the approval landed it, however each date is read.
      const mergedAtApproval = yield* reviewed("landed:merged-at-approval", 30);
      yield* linkPullRequest(mergedAtApproval, 40, { state: "merged", mergedAt: iso(30) });
      // A merge another chat records lands the reviews before it of every chat linking the pull
      // request, one whose own link has not synced yet too.
      const unsyncedLinkMerged = yield* reviewed("landed:unsynced-link-merged-elsewhere", 30);
      yield* linkPullRequest(unsyncedLinkMerged, 60, { state: "open" }, undefined, 918);
      yield* linkPullRequest(
        yield* create("landed:merge-recorded-918"),
        60,
        { state: "merged", mergedAt: iso(10) },
        undefined,
        918,
      );
      // A stack pull request the chat dismissed is no longer its change: a later merge elsewhere
      // lands none of its reviews.
      const dismissedMergedElsewhere = yield* create("ready:review-beside-dismissed-merged-pr");
      yield* addReview(dismissedMergedElsewhere, 0.75, "completed");
      yield* linkPullRequest(dismissedMergedElsewhere, 60, { state: "open" }, undefined, 920);
      yield* linkPullRequest(
        yield* create("landed:merge-recorded-920"),
        60,
        { state: "merged", mergedAt: iso(0.25) },
        undefined,
        920,
      );
      // A dismissed copy that saw the merge only at a later sync dates it by the earliest record.
      const dismissedSyncedLate = yield* create("ready:review-before-dismissed-copy-saw-merge");
      yield* addReview(dismissedSyncedLate, 0.55, "completed");
      yield* linkPullRequest(
        dismissedSyncedLate,
        60,
        { state: "merged", syncedAt: iso(0.3) },
        undefined,
        921,
      );
      yield* linkPullRequest(
        yield* create("landed:merge-recorded-921"),
        60,
        { state: "merged", mergedAt: iso(0.6) },
        undefined,
        921,
      );
      // A stale open copy of a merged pull request no longer speaks for the chat: its review of
      // newer work counts.
      const reviewedAfterMerge = yield* create("ready:review-after-merge-elsewhere");
      yield* addReview(reviewedAfterMerge, 0.5, "completed");
      yield* linkPullRequest(reviewedAfterMerge, 60, { state: "open" }, undefined, 919);
      yield* linkPullRequest(
        yield* create("landed:merge-recorded-919"),
        60,
        { state: "merged", mergedAt: iso(10) },
        undefined,
        919,
      );
      // One server's pull request is one change however a link spells its host; another port is
      // another server.
      const portlessMerge = yield* reviewed("landed:merge-recorded-without-port", 30);
      yield* linkPullRequest(portlessMerge, 60, { state: "open" }, undefined, 931);
      const otherPort = yield* reviewed("ready:pr-on-other-port", 30);
      yield* linkPullRequest(otherPort, 60, { state: "open" }, undefined, 932);
      const forgeMerges = [
        [yield* create("landed:merge-recorded-931"), 931, "forge.example", 3000],
        [yield* create("landed:merge-recorded-932"), 932, "forge.example:3000", 3000],
      ] as const;
      for (const [merger, number] of forgeMerges) {
        yield* linkPullRequest(
          merger,
          60,
          { state: "merged", mergedAt: iso(10) },
          undefined,
          number,
        );
      }
      const forgeLinks = [
        [portlessMerge.id, "forge.example:3000", 3000, 931],
        [otherPort.id, "forge.example:3001", 3001, 932],
        ...forgeMerges.map(
          ([merger, number, host, port]) => [merger.id, host, port, number] as const,
        ),
      ] as const;
      for (const [threadId, host, port, number] of forgeLinks) {
        yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json,
          '$.pullRequests[0].host', ${host},
          '$.pullRequests[0].url', ${`https://forge.example:${port}/owner/repository/pulls/${number}`})
        WHERE thread_id = ${threadId}
      `;
      }
      // Its own landing counts only from its own checkout, without moving elsewhere first.
      yield* landWithCommand(
        yield* reviewed("ready:own-landing-moved", 30),
        10,
        0,
        "cd /checkouts/other && node .github/scripts/landing-turn.cjs land",
      );
      yield* landWithCommand(
        yield* reviewed("ready:own-landing-in-root", 30),
        10,
        0,
        undefined,
        "/projects/landing-readiness",
      );
      // A chat without a checkout of its own works in the project's root.
      const rootWorker = yield* create("landed:no-worktree-in-root", undefined, undefined, false);
      yield* addReview(rootWorker, 30, "completed");
      yield* landWithCommand(rootWorker, 10, 0, undefined, "/projects/landing-readiness");
      // A settled chat has nothing left to land.
      const settled = yield* reviewed("settled:reviewed", 30);
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.settledAt', ${iso(1)})
      WHERE thread_id = ${settled.id}
    `;
      // The merge it recorded still stands once that chat is deleted.
      yield* sql`
      UPDATE orchestration_v2_projection_threads SET deleted_at = ${iso(1)}
      WHERE thread_id IN (${mergedHere.id}, ${abandoned.id})
    `;
      // Chats that cannot be read cost the others nothing.
      const brokenLinks = yield* create("deleted:broken-links");
      const brokenJson = yield* create("deleted:broken-json");
      const unreadable = yield* create("unreadable:live");
      const brokenLinksReviewed = yield* reviewed("unreadable:links-reviewed", 30);
      const unreadableParent = yield* create("not-ready:unreadable-parent");
      yield* reviewed("ready:unreadable-parent-child", 30, undefined, unreadableParent.id);
      yield* landWithCommand(unreadableParent, 10, 0);
      const textLinks = yield* reviewed("unreadable:links-text", 30);
      // An unreadable veto must not leave the approval beside it standing.
      const unreadableVeto = yield* create("not-ready:unreadable-veto");
      yield* addReview(unreadableVeto, 31, "completed");
      yield* addReview(unreadableVeto, 30, "completed", 30, "changes_required");
      // Nor a veto that parses but is no reviewer record.
      const shapelessVeto = yield* create("not-ready:shapeless-veto");
      yield* addReview(shapelessVeto, 31, "completed");
      yield* addReview(shapelessVeto, 30, "completed", 30, "changes_required");
      // A chat whose checkout is no path is passed over, though it ran a landing.
      const numericCheckout = yield* reviewed("unreadable:numeric-checkout", 30);
      yield* landWithCommand(numericCheckout, 10, 0);
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests', json('["broken", 7]'))
      WHERE thread_id = ${brokenLinksReviewed.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests', 'broken')
      WHERE thread_id = ${textLinks.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_subagents SET payload_json = '{not json'
      WHERE thread_id = ${unreadableVeto.id} AND subagent_id LIKE '%:review:30'
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads SET archived_at = ${iso(1)}
      WHERE thread_id = ${stoppedCopies.get("archived")!.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests[0].source', 'stack-dismissed')
      WHERE thread_id = ${stoppedCopies.get("dismissed")!.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.settledAt', ${iso(1)})
      WHERE thread_id = ${stoppedCopies.get("settled")!.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests', json(${JSON.stringify([
        {
          host: "github.com",
          repository: "owner/repository",
          number: 910,
          snapshot: { state: "merged" },
        },
      ])})),
        deleted_at = ${iso(1)}
      WHERE thread_id = ${malformedMerge.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests[0].snapshot.checksState', 'unknown'),
        deleted_at = ${iso(1)}
      WHERE thread_id = ${invalidMerge.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads SET archived_at = ${iso(1)}
      WHERE thread_id = ${laterBlock.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests[0].linkedAt', 'soon')
      WHERE thread_id = ${undatedLink.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests[0].snapshot.mergedAt', 'soon'),
        deleted_at = ${iso(1)}
      WHERE thread_id = ${undatedMerge.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests', json_array('broken', json(json_extract(payload_json, '$.pullRequests[0]'))))
      WHERE thread_id = ${mergeBesideBroken.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_remove(payload_json, '$.pullRequests[0].repository')
      WHERE thread_id = ${brokenMergeReviewed.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_subagents SET completed_at = 'soon'
      WHERE thread_id = ${undatedReview.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests', json('[null]'))
      WHERE thread_id = ${nullLink.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests[0].snapshot', json('null'))
      WHERE thread_id = ${unsyncedLinkMerged.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests[0].source', 'stack-dismissed')
      WHERE thread_id = ${dismissedMergedElsewhere.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests[0].source', 'stack-dismissed')
      WHERE thread_id = ${dismissedSyncedLate.id}
    `;
      // At this instant a plain conversion to Julian days and SQLite's differ in the last bit.
      const approvalInstant = "2026-12-10T00:01:55.000Z";
      yield* sql`
      UPDATE orchestration_v2_projection_subagents SET completed_at = ${approvalInstant}
      WHERE thread_id = ${mergedAtApproval.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests[0].snapshot.mergedAt', ${approvalInstant},
        '$.pullRequests[0].snapshot.syncedAt', ${approvalInstant})
      WHERE thread_id = ${mergedAtApproval.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_subagents SET payload_json = '{}'
      WHERE thread_id = ${shapelessVeto.id} AND subagent_id LIKE '%:review:30'
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.worktreePath', 42)
      WHERE thread_id = ${numericCheckout.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads SET payload_json = '{not json'
      WHERE thread_id = ${unreadableParent.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests', json('["broken", 7]')),
        deleted_at = ${iso(1)}
      WHERE thread_id = ${brokenLinks.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = '{not json', deleted_at = ${iso(1)}
      WHERE thread_id = ${brokenJson.id}
    `;
      yield* sql`
      UPDATE orchestration_v2_projection_threads SET payload_json = '{not json'
      WHERE thread_id = ${unreadable.id}
    `;
      // Asked about the unreadable chat itself, the read fails.
      assert.equal(
        (yield* Effect.flip(store.hasChangeInFlight(unreadable.id)))._tag,
        "ProjectionStoreSetupError",
      );
      assert.equal(
        (yield* Effect.flip(store.hasChangeInFlight(numericCheckout.id)))._tag,
        "ProjectionStoreSetupError",
      );
      assert.equal(
        (yield* Effect.flip(store.hasChangeInFlight(shapelessVeto.id)))._tag,
        "ProjectionStoreSetupError",
      );
      assert.equal(
        (yield* Effect.flip(store.hasChangeInFlight(undatedLink.id)))._tag,
        "ProjectionStoreSetupError",
      );
      assert.equal(
        (yield* Effect.flip(store.hasChangeInFlight(brokenMergeReviewed.id)))._tag,
        "ProjectionStoreSetupError",
      );
      assert.equal(
        (yield* Effect.flip(store.hasChangeInFlight(undatedReview.id)))._tag,
        "ProjectionStoreSetupError",
      );
      assert.equal(
        (yield* Effect.flip(store.hasChangeInFlight(nullLink.id)))._tag,
        "ProjectionStoreSetupError",
      );
      assert.isFalse(yield* store.hasChangeInFlight(mergedAtApproval.id));
      assert.isFalse(yield* store.hasChangeInFlight(unsyncedLinkMerged.id));
      assert.isTrue(yield* store.hasChangeInFlight(dismissedMergedElsewhere.id));
      assert.isFalse(yield* store.hasChangeInFlight(prunedLanding.id));
      assert.isTrue(yield* store.hasChangeInFlight(splitRound.id));
      assert.isTrue(yield* store.hasChangeInFlight(reviewedDuringLanding.id));
      assert.isTrue(yield* store.hasChangeInFlight(reviewedDuringPrunedLanding.id));
      assert.isTrue(yield* store.hasChangeInFlight(numericCwdChild.id));
      assert.isTrue(yield* store.hasChangeInFlight(brokenTaskChild.id));
      assert.isFalse(yield* store.hasChangeInFlight(portlessMerge.id));
      assert.isTrue(yield* store.hasChangeInFlight(otherPort.id));

      assert.deepEqual(yield* store.getThreadsAwaitingLanding, [
        ThreadId.make("ready:review-30h"),
        ThreadId.make("ready:pr-failing-copy-deleted"),
        ThreadId.make("ready:pr"),
        ThreadId.make("ready:pr-on-other-port"),
        ThreadId.make("ready:cross-repo-child"),
        ThreadId.make("ready:malformed-cwd-parent-child"),
        ThreadId.make("ready:malformed-json-parent-child"),
        ThreadId.make("ready:no-worktree-child"),
        ThreadId.make("ready:own-landing-in-root"),
        ThreadId.make("ready:own-landing-moved"),
        ThreadId.make("ready:own-shell-landing"),
        ThreadId.make("ready:parent-in-other-case-checkout"),
        ThreadId.make("ready:parent-landed-in-root"),
        ThreadId.make("ready:parent-landed-own-checkout"),
        ThreadId.make("ready:parent-merged"),
        ThreadId.make("ready:parent-shell"),
        ThreadId.make("ready:recorded-retries"),
        ThreadId.make("ready:retry-after-failed-reviewer"),
        ThreadId.make("ready:retry-chain-through-cancelled"),
        ThreadId.make("ready:review-30m"),
        ThreadId.make("ready:sibling-repo-child"),
        ThreadId.make("ready:unreadable-parent-child"),
        ThreadId.make("ready:mention-only"),
        ThreadId.make("ready:land-failed"),
        ThreadId.make("ready:rejection-then-approval"),
        ThreadId.make("ready:review-during-landing"),
        ThreadId.make("ready:review-during-pruned-landing"),
        ThreadId.make("ready:pr-recovered-stale-copy"),
        ThreadId.make("ready:pr-beside-malformed-merged-copy"),
        ThreadId.make("ready:pr-beside-invalid-merged-copy"),
        ThreadId.make("ready:pr-beside-undated-merged-copy"),
        ThreadId.make("ready:pr-beside-archived-failing-copy"),
        ThreadId.make("ready:pr-beside-dismissed-failing-copy"),
        ThreadId.make("ready:pr-beside-settled-failing-copy"),
        ThreadId.make("ready:pr-new-beside-old-failing"),
        ThreadId.make("ready:pr-block-cleared-copy"),
        ThreadId.make("ready:pr-stale-copy-after-block-cleared"),
        ThreadId.make("ready:pr-dated-from-block"),
        ThreadId.make("ready:pr-ready-1m"),
        ThreadId.make("ready:review-beside-dismissed-merged-pr"),
        ThreadId.make("ready:review-before-dismissed-copy-saw-merge"),
        ThreadId.make("ready:review-after-merge-elsewhere"),
      ]);
      // A reviewer may send back a change under way, ready or not; nothing else is under way.
      const underWay = [
        "ready:pr",
        "ready:review-30m",
        "not-ready:rejected",
        "not-ready:failing-checks",
        "not-ready:pending-checks",
        "not-ready:reviewing",
        "landed:command",
        "landed:squash-merged",
        "not-ready:pr-merged-elsewhere",
        "not-ready:draft",
        "not-ready:landing-parent",
        "not-ready:review-chat",
        "settled:reviewed",
        "not-ready:pr-merged-beside-broken-link",
      ];
      assert.deepEqual(
        yield* Effect.forEach(underWay, (id) => store.hasChangeInFlight(ThreadId.make(id))),
        [
          true,
          true,
          true,
          true,
          true,
          true,
          false,
          false,
          false,
          false,
          false,
          false,
          false,
          false,
        ],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL queue readiness skips held runs without bypassing active work", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("held-queue");
    const { runs } = yield* store.getThreadProjection(threadId);
    const run = runs[0]!;
    const now = yield* DateTime.now;
    const held = { ...run, status: "queued" as const, queueHeld: true };
    yield* store.apply({
      id: EventId.make("held-queue:held"),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: held,
    });
    assert.isFalse(yield* store.canStartQueuedRun(threadId));

    const wake = { ...run, id: RunId.make("held-queue:wake"), ordinal: 2 };
    for (const status of ["running", "queued", "completed"] as const) {
      yield* store.apply({
        id: EventId.make(`held-queue:wake:${status}`),
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload: { ...wake, status },
      });
      assert.equal(yield* store.canStartQueuedRun(threadId), status === "queued");
    }
    assert.deepEqual((yield* store.getThreadProjection(threadId)).runs[0], held);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reads the memory admission queue through the recovery index", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = yield* addRolledBackRecoveryCandidate("memory-queue");
    const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
    const now = yield* DateTime.now;
    const waiting = {
      ...run,
      status: "preparing" as const,
      completedAt: null,
      memoryAdmission: { waitingSince: now },
    };
    const admitted = {
      ...run,
      id: RunId.make("run:memory-queue:admitted"),
      ordinal: 2,
      status: "starting" as const,
      completedAt: null,
      memoryAdmission: { waitingSince: now, admittedAt: now },
    };
    for (const payload of [waiting, admitted]) {
      yield* store.apply({
        id: EventId.make(`memory-queue:${payload.id}`),
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload,
      });
    }
    const { statements, tracer } = traceSqlStatements();

    const queue = yield* store.getMemoryAdmissionQueue().pipe(Effect.withTracer(tracer));

    assert.deepEqual(
      queue.waiting.map((queued) => queued.id),
      [waiting.id],
    );
    assert.isTrue(queue.admittedStarting);
    const queueStatements = statements.filter((statement) => statement.includes("memoryAdmission"));
    assert.lengthOf(queueStatements, 2);
    for (const statement of queueStatements) {
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${statement}`,
      );
      assert.isTrue(
        plan.some((row) => row.detail.includes("orchestration_v2_projection_runs_recovery_idx")),
        plan.map((row) => row.detail).join("; "),
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL shells flag only an active turn blocked solely on T3 thread waits", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("thread-wait");
    const initial = yield* store.getThreadProjection(threadId);
    const at = initial.updatedAt;
    const previousCommand = initial.turnItems.find((item) => item.type === "command_execution")!;
    const itemBase = {
      ...previousCommand,
      providerThreadId: previousCommand.providerThreadId ?? null,
      providerTurnId: previousCommand.providerTurnId ?? null,
      nativeItemRef: previousCommand.nativeItemRef ?? null,
      parentItemId: previousCommand.parentItemId ?? null,
    };
    yield* store.apply({
      id: EventId.make("event:thread-wait:previous-completed"),
      type: "run.updated",
      threadId,
      occurredAt: at,
      payload: { ...initial.runs[0]!, status: "completed", completedAt: at },
    });
    const run = {
      ...initial.runs[0]!,
      id: RunId.make("run:thread-wait:active"),
      ordinal: 2,
      status: "running" as const,
      completedAt: null,
    };
    yield* store.apply({
      id: EventId.make("event:thread-wait:active"),
      type: "run.created",
      threadId,
      occurredAt: at,
      payload: run,
    });
    let sequence = 0;
    const updateItem = (payload: OrchestrationV2TurnItem) =>
      store.apply({
        id: EventId.make(`event:thread-wait:item:${sequence++}`),
        type: "turn-item.updated",
        threadId,
        runId: payload.runId ?? undefined,
        driver,
        occurredAt: at,
        payload,
      });
    const assertBlocked = Effect.fnUntraced(function* (expected: boolean) {
      const listed = (yield* store.getShellSnapshot()).threads.find((row) => row.id === threadId);
      for (const shell of [yield* store.getThreadShell(threadId), listed]) {
        assert.equal(shell?.activeRunId, run.id);
        assert.equal(shell?.status, "running");
        assert.equal(shell?.blockedOnThreadWait ?? false, expected);
      }
      yield* assertShellIndexCoversShells();
    });
    const wait = {
      ...itemBase,
      id: TurnItemId.make("item:thread-wait:active"),
      runId: run.id,
      type: "dynamic_tool" as const,
      toolName: "mcp__t3_code__t3_thread_wait",
      input: { threadId: "child-thread" },
      status: "running" as const,
    };

    yield* updateItem({
      ...wait,
      id: TurnItemId.make("item:thread-wait:stale"),
      runId: initial.runs[0]!.id,
    });
    yield* assertBlocked(false);
    const foreign = {
      ...wait,
      id: TurnItemId.make("item:thread-wait:foreign"),
      toolName: "weather.t3_thread_wait",
    };
    yield* updateItem(foreign);
    yield* assertBlocked(false);
    yield* updateItem({ ...foreign, status: "completed", completedAt: at });
    yield* updateItem({ ...wait, status: "pending", startedAt: null });
    yield* assertBlocked(false);
    yield* updateItem(wait);
    yield* assertBlocked(true);

    yield* updateItem({
      ...wait,
      id: TurnItemId.make("item:thread-wait:plan"),
      type: "todo_list",
      planId: PlanId.make("plan:thread-wait"),
      steps: [{ id: "review", text: "Review the child result", status: "running" }],
    });
    yield* assertBlocked(true);
    yield* updateItem({
      ...wait,
      id: TurnItemId.make("item:thread-wait:proposed-plan"),
      type: "proposed_plan",
      planId: PlanId.make("plan:thread-wait:proposed"),
      markdown: "Review the child result",
      streaming: true,
    });
    yield* updateItem({
      ...wait,
      id: TurnItemId.make("item:thread-wait:named-message"),
      nativeItemRef: { driver, nativeId: "named-message", strength: "weak" },
      type: "assistant_message",
      messageId: MessageId.make("message:thread-wait:named"),
      text: "Waiting for the child result",
      streaming: true,
    });
    yield* updateItem({
      ...wait,
      id: TurnItemId.make("item:thread-wait:named-thought"),
      nativeItemRef: { driver, nativeId: "named-thought", strength: "weak" },
      type: "reasoning",
      text: "I need the child result",
      streaming: true,
    });
    yield* assertBlocked(true);

    const command = {
      ...itemBase,
      id: TurnItemId.make("item:thread-wait:concurrent"),
      runId: run.id,
    };
    yield* updateItem(command);
    yield* assertBlocked(false);
    yield* updateItem({ ...wait, status: "waiting" });
    yield* assertBlocked(false);
    yield* updateItem({ ...command, status: "completed", completedAt: at });
    yield* assertBlocked(true);
    const fileChange = {
      ...command,
      id: TurnItemId.make("item:thread-wait:concurrent-edit"),
      type: "file_change" as const,
      fileName: "example.ts",
    };
    yield* updateItem(fileChange);
    yield* assertBlocked(false);
    yield* updateItem({ ...fileChange, status: "completed", completedAt: at });
    yield* assertBlocked(true);
    const compaction = {
      ...command,
      id: TurnItemId.make("item:thread-wait:compaction"),
      type: "compaction" as const,
      driver,
    };
    yield* updateItem(compaction);
    yield* assertBlocked(false);
    yield* updateItem({ ...compaction, status: "completed", completedAt: at });
    yield* assertBlocked(true);
    yield* updateItem({ ...wait, status: "completed", completedAt: at });
    yield* assertBlocked(false);

    const delegation = {
      ...wait,
      id: TurnItemId.make("item:thread-wait:delegation"),
      toolName: "t3-code-thread_opencode2-adapter_delegate_task",
      input: { task: "Review", mode: "async" },
    };
    yield* updateItem(delegation);
    yield* assertBlocked(false);
    yield* updateItem({ ...delegation, status: "completed", completedAt: at });
    const blockingDelegation = {
      ...delegation,
      id: TurnItemId.make("item:thread-wait:blocking-delegation"),
      input: { task: "Review", mode: "wait" },
    };
    yield* updateItem({
      ...command,
      id: TurnItemId.make("item:thread-wait:child"),
      type: "subagent",
      subagentId: NodeId.make("node:thread-wait:child"),
      origin: "app_owned",
      driver,
      providerInstanceId,
      childThreadId: ThreadId.make("child-thread"),
      prompt: "Review",
      result: null,
    });
    yield* updateItem(blockingDelegation);
    yield* assertBlocked(true);
    yield* updateItem({ ...blockingDelegation, status: "completed", completedAt: at });
    yield* assertBlocked(false);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL shells use the latest subagent owner for duplicate provider-thread ids", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("duplicate-provider-thread-owner");
    const initial = yield* store.getThreadProjection(threadId);
    const at = initial.updatedAt;
    const otherThreadId = yield* addRolledBackRecoveryCandidate(
      "duplicate-provider-thread-owner:other",
    );
    const other = yield* store.getThreadProjection(otherThreadId);
    const otherRun = other.runs[0]!;
    const otherInstanceId = ProviderInstanceId.make("codex-other");
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:other-completed"),
      type: "run.updated",
      threadId: otherThreadId,
      occurredAt: at,
      payload: { ...otherRun, status: "completed", completedAt: at },
    });
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:other-switched"),
      type: "thread.provider-switched",
      threadId: otherThreadId,
      occurredAt: at,
      payload: {
        ...other.thread,
        providerInstanceId: otherInstanceId,
        modelSelection: { ...modelSelection, instanceId: otherInstanceId },
      },
    });
    const providerThreadId = ProviderThreadId.make("provider-thread:duplicate-owner");
    const nativeTaskId = "native-task:duplicate-provider-thread-owner";
    for (const [appThreadId, owner] of [
      [otherThreadId, otherInstanceId],
      [threadId, providerInstanceId],
    ] as const) {
      yield* store.apply({
        id: EventId.make(`event:duplicate-provider-thread-owner:${owner}`),
        type: "provider-thread.updated",
        threadId: appThreadId,
        occurredAt: at,
        payload: {
          id: providerThreadId,
          driver,
          providerInstanceId: owner,
          providerSessionId: null,
          appThreadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: at,
          updatedAt: at,
          pendingBackgroundTasks:
            owner === otherInstanceId
              ? [{ taskId: nativeTaskId, kind: "subagent", description: "Review" }]
              : [],
        },
      });
    }
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:completed"),
      type: "run.updated",
      threadId,
      occurredAt: at,
      payload: { ...initial.runs[0]!, status: "completed", completedAt: at },
    });
    const item = {
      ...initial.turnItems[0]!,
      id: TurnItemId.make("item:duplicate-provider-thread-owner"),
      providerThreadId,
      nativeItemRef: { driver, nativeId: nativeTaskId, strength: "strong" as const },
      type: "subagent" as const,
      status: "running" as const,
      subagentId: NodeId.make("node:duplicate-provider-thread-owner"),
      origin: "provider_native" as const,
      driver,
      providerInstanceId,
      childThreadId: null,
      title: "Review",
      prompt: "Review",
      result: null,
    };
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:item"),
      type: "turn-item.updated",
      threadId,
      occurredAt: at,
      payload: item,
    });
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:other-item"),
      type: "turn-item.updated",
      threadId: otherThreadId,
      occurredAt: at,
      payload: {
        ...item,
        id: TurnItemId.make("item:duplicate-provider-thread-owner:other"),
        threadId: otherThreadId,
        runId: otherRun.id,
        nodeId: otherRun.rootNodeId,
        subagentId: NodeId.make("node:duplicate-provider-thread-owner:other"),
      },
    });
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:switched"),
      type: "thread.provider-switched",
      threadId,
      occurredAt: at,
      payload: {
        ...initial.thread,
        providerInstanceId: otherInstanceId,
        modelSelection: { ...modelSelection, instanceId: otherInstanceId },
      },
    });
    assert.deepEqual((yield* store.getThreadProjection(otherThreadId)).providerThreads, []);
    const assertOwners = Effect.fnUntraced(function* (
      targetThreadId: ThreadId,
      expected: ReadonlyArray<unknown>,
    ) {
      const listed = (yield* store.getShellSnapshot()).threads.find(
        (thread) => thread.id === targetThreadId,
      );
      yield* assertShellIndexCoversShells();
      for (const shell of [yield* store.getThreadShell(targetThreadId), listed]) {
        assert.equal(shell?.providerInstanceId, otherInstanceId);
        assert.equal(shell?.activeRunId, null);
        assert.deepEqual(
          shell?.pendingBackgroundTasks?.filter((task) => task.kind === "subagent"),
          expected,
        );
      }
    });
    const owned = [
      { taskId: nativeTaskId, description: item.title, kind: "subagent", providerInstanceId },
    ];
    yield* assertOwners(threadId, owned);
    yield* assertOwners(otherThreadId, owned);
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:stopped"),
      type: "turn-item.updated",
      threadId,
      occurredAt: at,
      payload: { ...item, status: "cancelled", completedAt: at },
    });
    yield* assertOwners(threadId, []);
    const ownerSnapshot = (yield* store.getThreadProjection(threadId)).providerThreads[0]!;
    // Rollback writes its provider snapshot before the rolled-back run events.
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:rollback-provider-thread"),
      type: "provider-thread.updated",
      threadId: otherThreadId,
      occurredAt: at,
      payload: ownerSnapshot,
    });
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:other-rolled-back"),
      type: "run.updated",
      threadId: otherThreadId,
      occurredAt: at,
      payload: { ...otherRun, status: "rolled_back", completedAt: at },
    });
    const rolledBack = yield* store.getThreadProjection(otherThreadId);
    assert.deepEqual(rolledBack.providerThreads, []);
    assert.equal(
      (yield* store.getThreadProjection(threadId)).thread.activeProviderThreadId,
      providerThreadId,
    );
    assert.deepEqual(
      ProjectionStore.threadShellFromProjection(rolledBack).pendingBackgroundTasks,
      [],
    );
  }).pipe(Effect.provide(layerTest)),
);

const addOrphanedRecoveryCandidate = Effect.fn("addOrphanedRecoveryCandidate")(function* (
  suffix: string,
) {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${suffix}:orphaned`);
  const runId = RunId.make(`run:${suffix}:missing`);
  const rootNodeId = NodeId.make(`node:${suffix}:orphaned`);

  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:thread-created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make(`project:${suffix}`),
      title: "Orphaned recovery candidate",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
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
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:item-running`),
    type: "turn-item.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`item:${suffix}:orphaned`),
      threadId,
      runId,
      nodeId: rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: "orphaned command",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "sleep 60",
    },
  });

  return threadId;
});

const restartCancelledWorkSurvivesStaleRunUpdate = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = yield* addRolledBackRecoveryCandidate("restart-cancelled-work-stale-update");
  const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
  const now = yield* DateTime.now;
  const work = [{ kind: "subagent" as const, label: "Background subagent test" }];
  yield* store.apply({
    id: EventId.make("event:restart-cancelled-work-stale-update:recorded"),
    type: "run.background-work-cancelled",
    threadId,
    runId: run.id,
    providerInstanceId,
    occurredAt: now,
    payload: { runId: run.id, restartCancelledBackgroundWork: work },
  });
  yield* store.apply({
    id: EventId.make("event:restart-cancelled-work-stale-update:completed"),
    type: "run.updated",
    threadId,
    runId: run.id,
    providerInstanceId,
    occurredAt: now,
    payload: { ...run, status: "completed", completedAt: now },
  });
  const updated = (yield* store.getThreadProjection(threadId)).runs[0];
  assert.equal(updated?.status, "completed");
  assert.deepEqual(updated?.restartCancelledBackgroundWork, work);
});

const threadWorktreePathsIncludeArchivedOnRequest = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const now = yield* DateTime.now;
  const create = (
    id: string,
    input: {
      worktreePath: string | null;
      archived?: boolean;
      settledOverride?: "settled";
      settled?: boolean;
      tags?: ReadonlyArray<string>;
      reviewAssignment?: { handle: string };
    },
  ) => {
    const threadId = ThreadId.make(id);
    const thread = {
      ...(input.tags === undefined ? {} : { tags: input.tags }),
      ...(input.reviewAssignment === undefined ? {} : { reviewAssignment: input.reviewAssignment }),
      createdBy: "user" as const,
      creationSource: "web" as const,
      id: threadId,
      projectId: ProjectId.make("project:worktree-paths"),
      title: `Title for ${id}`,
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      branch: input.worktreePath === null ? null : id,
      worktreePath: input.worktreePath,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: input.archived === true ? now : null,
      settledOverride: input.settledOverride ?? null,
      settledAt: input.settled === true ? now : null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    return store
      .apply({
        id: EventId.make(`event:${id}:created`),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      })
      .pipe(Effect.as(thread));
  };
  yield* create("thread:active", { worktreePath: "/worktrees/active" });
  yield* create("thread:archived", { worktreePath: "/worktrees/archived", archived: true });
  yield* create("thread:local", { worktreePath: null });
  const deleted = yield* create("thread:deleted", { worktreePath: "/worktrees/deleted" });
  yield* store.apply({
    id: EventId.make("event:thread:deleted:deleted"),
    type: "thread.deleted",
    threadId: deleted.id,
    occurredAt: now,
    payload: { ...deleted, deletedAt: now },
  });

  assert.deepEqual(yield* store.getThreadWorktreePaths(), [
    { threadId: ThreadId.make("thread:active"), worktreePath: "/worktrees/active" },
  ]);
  assert.deepEqual(yield* store.getThreadWorktreePaths({ includeArchived: true }), [
    { threadId: ThreadId.make("thread:active"), worktreePath: "/worktrees/active" },
    { threadId: ThreadId.make("thread:archived"), worktreePath: "/worktrees/archived" },
  ]);
  assert.deepEqual(
    yield* store.getThreadLinkMetadata([
      deleted.id,
      ThreadId.make("thread:active"),
      ThreadId.make("thread:archived"),
      ThreadId.make("unknown"),
    ]),
    {
      [ThreadId.make("thread:active")]: {
        title: "Title for thread:active",
        projectId: ProjectId.make("project:worktree-paths"),
      },
      [ThreadId.make("thread:archived")]: {
        title: "Title for thread:archived",
        projectId: ProjectId.make("project:worktree-paths"),
      },
    },
  );
  assert.deepEqual(
    yield* store.getThreadTitles([
      deleted.id,
      ThreadId.make("thread:active"),
      ThreadId.make("thread:archived"),
    ]),
    {
      [ThreadId.make("thread:active")]: "Title for thread:active",
      [ThreadId.make("thread:archived")]: "Title for thread:archived",
    },
  );

  const addRun = (
    id: string,
    ordinal: number,
    status: OrchestrationV2RunStatus,
    account = providerInstanceId,
    queueHeld = false,
  ) => {
    const threadId = ThreadId.make(id);
    const runId = RunId.make(`run:${id}:${ordinal}`);
    const rootNodeId = NodeId.make(`node:${id}:${ordinal}`);
    return store.apply({
      id: EventId.make(`event:${id}:run-${ordinal}`),
      type: "run.created",
      threadId,
      runId,
      nodeId: rootNodeId,
      driver,
      providerInstanceId: account,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal,
        providerInstanceId: account,
        modelSelection: { ...modelSelection, instanceId: account },
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${id}:${ordinal}`),
        rootNodeId,
        activeAttemptId: null,
        status,
        requestedAt: now,
        startedAt: status === "queued" || status === "cancelled" ? null : now,
        completedAt: status === "completed" ? now : null,
        checkpointId: null,
        contextHandoffId: null,
        ...(queueHeld ? { queueHeld } : {}),
      },
    });
  };
  yield* addRun("thread:active", 1, "completed");
  yield* addRun("thread:active", 2, "queued");
  yield* addRun("thread:archived", 1, "waiting");
  yield* addRun("thread:local", 1, "running");
  yield* addRun("thread:local", 2, "starting");
  yield* addRun("thread:local", 3, "running", ProviderInstanceId.make("codex_other"));
  yield* addRun("thread:deleted", 1, "running");
  assert.deepEqual(
    (yield* store.getRunsUnderwayOn([providerInstanceId])).map((run) => run.id).toSorted(),
    [RunId.make("run:thread:archived:1"), RunId.make("run:thread:local:1")],
  );
  const projectId = ProjectId.make("project:worktree-paths");
  assert.deepEqual(
    (yield* store.getActiveTurnWorkspaces()).toSorted((left, right) =>
      left.threadId.localeCompare(right.threadId),
    ),
    [
      {
        threadId: ThreadId.make("thread:archived"),
        projectId,
        worktreePath: "/worktrees/archived",
      },
      { threadId: ThreadId.make("thread:local"), projectId, worktreePath: null },
    ],
  );

  // Idle between turns, each thread below has one reason to start again by itself, or none.
  yield* addRun("thread:archived", 2, "queued");
  yield* addRun("thread:local", 4, "queued");
  yield* create("wake:held", { worktreePath: "/worktrees/held" });
  yield* addRun("wake:held", 1, "queued", providerInstanceId, true);
  yield* create("wake:override-settled", {
    worktreePath: "/worktrees/override-settled",
    settledOverride: "settled",
  });
  yield* addRun("wake:override-settled", 1, "queued");
  yield* create("wake:settled-at", { worktreePath: "/worktrees/settled-at", settled: true });
  yield* addRun("wake:settled-at", 1, "queued");
  yield* create("wake:idle", { worktreePath: "/worktrees/idle" });

  const addTask = (
    id: string,
    origin: "app_owned" | "provider_native",
    status: "running" | "completed",
    command?: string,
    turn:
      | { readonly runId: RunId; readonly cwd: string; readonly key: string }
      | undefined = undefined,
  ) => {
    const threadId = ThreadId.make(id);
    const nodeId = NodeId.make(`node:${id}:task${turn === undefined ? "" : `:${turn.key}`}`);
    return store.apply({
      id: EventId.make(`event:${id}:task${turn === undefined ? "" : `:${turn.key}`}`),
      type: "subagent.updated",
      threadId,
      nodeId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: nodeId,
        threadId,
        runId: turn?.runId ?? null,
        parentNodeId: NodeId.make(`node:${id}:parent`),
        origin,
        createdBy: "agent",
        driver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: command === undefined ? ThreadId.make(`${id}:child`) : null,
        ...(command === undefined
          ? {}
          : {
              command: {
                command,
                cwd: turn?.cwd ?? "/worktrees/commands",
                logPath: "/logs",
                timeoutMinutes: 1,
              },
            }),
        nativeTaskRef: null,
        prompt: "Do the work",
        title: id,
        model: null,
        status,
        result: status === "completed" ? "done" : null,
        startedAt: now,
        completedAt: status === "completed" ? now : null,
        updatedAt: now,
      },
    });
  };
  for (const [id, origin, status] of [
    ["wake:task-open", "app_owned", "running"],
    ["wake:task-done", "app_owned", "completed"],
    ["wake:task-native", "provider_native", "running"],
  ] as const) {
    yield* create(id, { worktreePath: `/worktrees/${id}` });
    yield* addTask(id, origin, status);
  }
  yield* create("wake:stale-task", { worktreePath: "/worktrees/stale-task" });
  yield* create("wake:stale-task:child", { worktreePath: null });
  yield* addRun("wake:stale-task:child", 1, "completed");
  yield* addTask("wake:stale-task", "app_owned", "running");
  yield* create("wake:command", { worktreePath: "/worktrees/commands" });
  yield* addTask("wake:command", "app_owned", "running", "vp run check:changed");
  yield* sql`
    INSERT INTO command_runs (task_id, thread_id, run_id, command, cwd, directory, status, started_at, deadline_at)
    VALUES ('node:wake:command:task', 'wake:command', 'run:command', 'vp run check:changed',
      '/worktrees/commands', '/logs', 'exited', ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)})
  `;
  const finishedCommand = (yield* store.getOpenCommandTasks).find(
    (task) => task.taskId === "node:wake:command:task",
  );
  assert.equal(finishedCommand?.processFinished, true);
  assert.equal(finishedCommand?.cwd, "/worktrees/commands");
  const commandsOf = (id: string) =>
    store
      .getThreadOpenCommandTasks(ThreadId.make(id))
      .pipe(Effect.map((tasks) => tasks.map((task) => task.taskId)));
  assert.deepEqual(yield* commandsOf("wake:command"), ["node:wake:command:task"]);
  assert.deepEqual(yield* commandsOf("wake:task-open"), []);

  // A turn keeps the checkouts its commands ran in, ended or not, until the run itself ends.
  yield* create("turn:commands", { worktreePath: null });
  yield* addRun("turn:commands", 1, "completed");
  yield* addRun("turn:commands", 2, "running");
  const turnRun = (ordinal: number) => RunId.make(`run:turn:commands:${ordinal}`);
  yield* addTask("turn:commands", "app_owned", "completed", "npm test", {
    runId: turnRun(1),
    cwd: "/checkouts/earlier-turn",
    key: "earlier",
  });
  yield* addTask("turn:commands", "app_owned", "completed", "npm test", {
    runId: turnRun(2),
    cwd: "/checkouts/ended",
    key: "ended",
  });
  yield* addTask("turn:commands", "app_owned", "running", "vp run check:changed", {
    runId: turnRun(2),
    cwd: "/checkouts/running",
    key: "running",
  });
  assert.deepEqual(
    (yield* store.getTurnCommandCheckouts(ThreadId.make("turn:commands")))
      .map((checkout) => checkout.cwd)
      .toSorted(),
    ["/checkouts/ended", "/checkouts/running"],
  );
  assert.deepEqual(yield* store.getTurnCommandCheckouts(ThreadId.make("wake:task-open")), []);

  const addProviderThread = (id: string, providerThreadId: ProviderThreadId, working: boolean) =>
    store.apply({
      id: EventId.make(`event:${id}:${providerThreadId}`),
      type: "provider-thread.updated",
      threadId: ThreadId.make(id),
      driver,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        driver,
        providerInstanceId,
        providerSessionId: null,
        appThreadId: ThreadId.make(id),
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: `native:${id}`, strength: "strong" },
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: working
          ? [{ kind: "background_task", taskId: `task:${id}`, description: "CI wait" }]
          : [],
        createdAt: now,
        updatedAt: now,
      },
    });
  yield* create("wake:background", { worktreePath: "/worktrees/background" });
  yield* addProviderThread(
    "wake:background",
    ProviderThreadId.make("provider-thread:background"),
    true,
  );
  // A stale provider roster is not evidence that a repo slot is held.
  yield* create("wake:background-replaced", { worktreePath: "/worktrees/background-replaced" });
  yield* addProviderThread(
    "wake:background-replaced",
    ProviderThreadId.make("provider-thread:replaced"),
    true,
  );
  yield* addProviderThread(
    "wake:background-replaced",
    ProviderThreadId.make("provider-thread:current"),
    false,
  );

  const at = DateTime.formatIso(now);
  const watch = {
    startedAt: at,
    headSha: null,
    failedChecks: [],
    passed: false,
    passedChecks: [],
    remarksThrough: at,
    remarkIds: [],
    conflicting: false,
    wakes: 0,
  };
  const link = (number: number) => ({
    host: "github.com",
    repository: "owner/repository",
    number,
    url: `https://github.com/owner/repository/pull/${number}`,
    source: "agent" as const,
    linkedAt: at,
    snapshot: null,
    stack: null,
  });
  const merged = {
    state: "merged" as const,
    title: "Ship it",
    headBranch: "feature",
    baseBranch: "main",
    isDraft: false,
    updatedAt: at,
    syncedAt: at,
  };
  for (const [id, pullRequest] of [
    ["wake:pr-watched", { ...link(1), watch }],
    ["wake:pr-unwatched", link(2)],
    ["wake:pr-ready", { ...link(5), snapshot: { ...merged, state: "open" as const } }],
    [
      "wake:pr-draft",
      { ...link(6), snapshot: { ...merged, state: "open" as const, isDraft: true } },
    ],
    [
      "wake:pr-rework",
      {
        ...link(7),
        snapshot: {
          ...merged,
          state: "open" as const,
          reviewDecision: "changes-requested" as const,
        },
      },
    ],
    ["wake:pr-merged", { ...link(3), watch, snapshot: merged }],
    ["wake:pr-dismissed", { ...link(4), watch, source: "stack-dismissed" as const }],
  ] as const) {
    const thread = yield* create(id, { worktreePath: `/worktrees/${id}` });
    yield* store.apply({
      id: EventId.make(`event:${id}:pull-requests`),
      type: "thread.pull-request-synced",
      threadId: thread.id,
      occurredAt: now,
      payload: { ...thread, pullRequests: [pullRequest] },
    });
  }

  const addLimitError = (
    id: string,
    ordinal: number,
    status: "running" | "failed",
    resetAt: DateTime.Utc,
    nodeId = NodeId.make(`node:${id}:${ordinal}`),
  ) => {
    const threadId = ThreadId.make(id);
    const runId = RunId.make(`run:${id}:${ordinal}`);
    return store.apply({
      id: EventId.make(`event:${id}:limit-${ordinal}`),
      type: "turn-item.updated",
      threadId,
      runId,
      nodeId,
      driver,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(`item:${id}:limit-${ordinal}`),
        threadId,
        runId,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status,
        title: "Usage limit reached",
        startedAt: now,
        completedAt: status === "failed" ? now : null,
        updatedAt: now,
        type: "error",
        failure: {
          class: "usage_limit",
          message: "Plan limit reached.",
          resetAt: DateTime.formatIso(resetAt),
          code: "usageLimitExceeded",
          retryable: null,
        },
      },
    });
  };
  const clock = yield* DateTime.now;
  const later = DateTime.add(clock, { hours: 1 });
  const earlier = DateTime.subtract(clock, { hours: 1 });
  for (const id of [
    "limit:held-turn",
    "limit:turn-resumed",
    "limit:subagent",
    "limit:queued",
    "limit:recovered",
    "limit:no-queue",
    "limit:delegate",
    "limit:other-account",
  ]) {
    yield* create(id, { worktreePath: `/worktrees/${id}` });
  }
  yield* addRun("limit:held-turn", 1, "running");
  yield* addLimitError("limit:held-turn", 1, "running", later);
  yield* addRun("limit:turn-resumed", 1, "running");
  yield* addLimitError("limit:turn-resumed", 1, "running", earlier);
  // A subagent's limit leaves the turn itself working.
  yield* addRun("limit:subagent", 1, "running");
  yield* addLimitError("limit:subagent", 1, "running", later, NodeId.make("node:limit:child"));
  yield* addRun("limit:delegate", 1, "running");
  yield* addLimitError("limit:delegate", 1, "running", later);
  yield* addTask("limit:delegate", "app_owned", "running");
  for (const id of ["limit:queued", "limit:recovered", "limit:no-queue", "limit:other-account"]) {
    yield* addRun(id, 1, "failed");
    yield* addLimitError(id, 1, "failed", later);
  }
  const revisionOf = (id: string) =>
    store
      .getRepoCapacityWorktrees()
      .pipe(Effect.map((rows) => rows.find(({ threadId }) => threadId === id)?.revision));
  const beforeMessage = yield* revisionOf("limit:queued");
  yield* addRun("limit:queued", 2, "queued");
  // A queued message changes no file, so the worktree's last check stays valid.
  assert.equal(yield* revisionOf("limit:queued"), beforeMessage);
  const beforeCancelled = yield* revisionOf("limit:no-queue");
  yield* addRun("limit:no-queue", 2, "cancelled");
  assert.equal(yield* revisionOf("limit:no-queue"), beforeCancelled);
  yield* addRun("limit:other-account", 2, "queued", ProviderInstanceId.make("codex_other"));
  yield* addRun("limit:recovered", 2, "running");
  yield* addRun("limit:recovered", 3, "queued");
  const limitReasons = new Map(
    (yield* store.getRepoCapacityWorktrees())
      .filter(({ threadId }) => threadId.startsWith("limit:"))
      .map(({ threadId, wakeReason }) => [threadId as string, wakeReason]),
  );
  assert.equal(limitReasons.get("limit:held-turn"), "usage limit");
  assert.equal(limitReasons.get("limit:queued"), "usage limit");
  assert.equal(limitReasons.get("limit:delegate"), "active delegate");
  assert.equal(limitReasons.get("limit:other-account"), "queued turn");
  for (const id of ["turn-resumed", "subagent", "recovered", "no-queue"]) {
    assert.notEqual(limitReasons.get(`limit:${id}`), "usage limit", id);
  }
  // Other tests on this database read every account's recorded limits.
  yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id LIKE 'limit:%'`;

  assert.deepEqual(yield* store.getThreadsAwaitingLanding, [ThreadId.make("wake:pr-ready")]);
  assert.deepEqual(
    (yield* store.getRepoCapacityWorktrees())
      .filter((thread) => thread.wakeReason !== null && !thread.threadId.startsWith("limit:"))
      .map((thread) => {
        assert.equal(thread.projectId, projectId);
        return thread.threadId;
      })
      .toSorted(),
    ["thread:active", "wake:pr-watched", "wake:task-open"],
  );

  // The schedule service owns this table; an exempt schedule's runs are known by their prompt.
  yield* sql`CREATE TABLE IF NOT EXISTS scheduled_task_cap_exemption (task_id TEXT PRIMARY KEY, exemption TEXT NOT NULL)`;
  yield* sql`INSERT INTO scheduled_task_cap_exemption (task_id, exemption) VALUES ('task:drain', 'drain'), ('task:incident', 'incident')`;
  yield* create("sender:review", { worktreePath: null, tags: ["Review"] });
  yield* create("sender:assigned", {
    worktreePath: null,
    reviewAssignment: { handle: ReviewAssignmentHandle.make("review_1") },
  });
  yield* create("sender:plain", { worktreePath: null, tags: ["research"] });
  for (const task of ["drain", "incident"]) {
    const threadId = (yield* create(`sender:${task}`, { worktreePath: null })).id;
    yield* store.apply({
      id: EventId.make(`event:sender:${task}:prompt`),
      type: "message.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: MessageId.make(`message:sender:${task}`),
        threadId,
        runId: null,
        nodeId: null,
        role: "user",
        text: "Run the schedule",
        attachments: [],
        streaming: false,
        createdBy: "system",
        creationSource: "web",
        scheduledTaskId: ScheduledTaskId.make(`task:${task}`),
        createdAt: now,
        updatedAt: now,
      },
    });
  }
  for (const [name, drains] of [
    ["review", true],
    ["assigned", true],
    ["drain", true],
    ["incident", false],
    ["plain", false],
  ] as const) {
    assert.equal(yield* store.hasDrainSender([ThreadId.make(`sender:${name}`)]), drains, name);
  }
  assert.isTrue(
    yield* store.hasDrainSender([ThreadId.make("sender:plain"), ThreadId.make("sender:review")]),
  );
  assert.isFalse(yield* store.hasDrainSender([]));

  // A person's follow-up that is queued, then removed, leaves the schedule's turn exempt.
  const takenOver = ThreadId.make("sender:drain");
  const queuedRun = {
    ...(yield* addRolledBackRecoveryCandidate("drain-follow-up").pipe(
      Effect.flatMap((threadId) => store.getThreadProjection(threadId)),
    )).runs[0]!,
    id: RunId.make("run:sender:drain:follow-up"),
    threadId: takenOver,
    ordinal: 1,
    userMessageId: MessageId.make("message:sender:drain:removed"),
    status: "cancelled" as const,
    startedAt: null,
  };
  yield* store.apply({
    id: EventId.make("event:sender:drain:removed-run"),
    type: "run.created",
    threadId: takenOver,
    runId: queuedRun.id,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: queuedRun,
  });
  yield* store.apply({
    id: EventId.make("event:sender:drain:removed"),
    type: "message.updated",
    threadId: takenOver,
    occurredAt: now,
    payload: {
      id: queuedRun.userMessageId,
      threadId: takenOver,
      runId: queuedRun.id,
      nodeId: null,
      role: "user",
      text: "Never mind",
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: DateTime.add(now, { seconds: 30 }),
      updatedAt: DateTime.add(now, { seconds: 30 }),
    },
  });
  assert.isTrue(yield* store.hasDrainSender([takenOver]));

  // A person who takes the schedule's chat over ends its drain exemption.
  yield* store.apply({
    id: EventId.make("event:sender:drain:person"),
    type: "message.updated",
    threadId: takenOver,
    occurredAt: now,
    payload: {
      id: MessageId.make("message:sender:drain:person"),
      threadId: takenOver,
      runId: null,
      nodeId: null,
      role: "user",
      text: "Build something else",
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: DateTime.add(now, { minutes: 1 }),
      updatedAt: DateTime.add(now, { minutes: 1 }),
    },
  });
  assert.isFalse(yield* store.hasDrainSender([takenOver]));
});

const commandReadsSkipSettledLeafNodes = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const sharedSessionId = ProviderSessionId.make("session:settled-subagents:shared");
  const now = yield* DateTime.now;
  const threadId = yield* addRolledBackRecoveryCandidate("settled-leaf-nodes");
  const settledRun = (yield* store.getThreadProjection(threadId)).runs[0]!;
  const activeRun = {
    ...settledRun,
    id: RunId.make("run:settled-leaf-nodes:active"),
    ordinal: 2,
    userMessageId: MessageId.make("message:settled-leaf-nodes:active"),
    rootNodeId: NodeId.make("node:settled-leaf-nodes:active-root"),
    status: "running" as const,
    completedAt: null,
  };
  yield* store.apply({
    id: EventId.make("event:settled-leaf-nodes:active-run"),
    type: "run.created",
    threadId,
    runId: activeRun.id,
    nodeId: activeRun.rootNodeId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: activeRun,
  });
  const nodes = [
    ["settled-root", settledRun, "root_turn", "completed"],
    ["settled-tool", settledRun, "tool_call", "completed"],
    ["settled-message", settledRun, "assistant_message", "failed"],
    ["settled-reasoning", settledRun, "reasoning", "cancelled"],
    ["settled-subagent", settledRun, "subagent", "completed"],
    ["settled-run-live-tool", settledRun, "tool_call", "running"],
    ["settled-run-todo", settledRun, "todo_list", "running"],
    ["active-run-done-tool", activeRun, "tool_call", "completed"],
    ["active-run-todo", activeRun, "todo_list", "running"],
  ] as const;
  for (const [name, run, kind, status] of nodes) {
    const id = NodeId.make(`node:settled-leaf-nodes:${name}`);
    yield* store.apply({
      id: EventId.make(`event:settled-leaf-nodes:${name}`),
      type: "node.updated",
      threadId,
      runId: run.id,
      nodeId: id,
      driver,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: run.id,
        rootNodeId: kind === "root_turn" ? id : run.rootNodeId!,
        parentNodeId: kind === "root_turn" ? null : run.rootNodeId,
        kind,
        status,
        countsForRun: kind === "root_turn",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: status === "running" ? null : now,
      },
    });
    if (kind === "todo_list") {
      yield* store.apply({
        id: EventId.make(`event:settled-leaf-nodes:${name}:plan`),
        type: "plan.updated",
        threadId,
        runId: run.id,
        nodeId: id,
        driver,
        occurredAt: now,
        payload: {
          id: PlanId.make(`plan:settled-leaf-nodes:${name}`),
          threadId,
          runId: run.id,
          nodeId: id,
          status: "active",
          kind: "todo_list",
          steps: [],
        },
      });
    }
  }
  // No row or node of this run is in the window.
  const settledCheckpointId = CheckpointId.make("checkpoint:settled-leaf-nodes:earlier-run");
  yield* store.apply({
    id: EventId.make("event:settled-leaf-nodes:earlier-run-checkpoint"),
    type: "checkpoint.captured",
    threadId,
    occurredAt: now,
    payload: {
      id: settledCheckpointId,
      threadId,
      scopeId: CheckpointScopeId.make("scope:settled-leaf-nodes:root"),
      runId: RunId.make("run:settled-leaf-nodes:earlier"),
      nodeId: NodeId.make("node:settled-leaf-nodes:earlier-root"),
      parentCheckpointId: null,
      ordinalWithinScope: 1,
      appRunOrdinal: 1,
      ref: CheckpointRef.make("refs/t3/settled-leaf-nodes/1"),
      status: "ready",
      files: [],
      capturedAt: now,
    },
  });
  const nodeNames = (records: { readonly nodes: ReadonlyArray<{ readonly id: string }> }) =>
    records.nodes
      .map((node) => node.id.replace("node:settled-leaf-nodes:", ""))
      .filter((name) => nodes.some(([candidate]) => candidate === name))
      .toSorted();

  assert.deepEqual(
    nodeNames(yield* store.getThreadRecords(threadId, ["nodes"], { omitSettledLeafNodes: true })),
    [
      "active-run-done-tool",
      "active-run-todo",
      "settled-root",
      "settled-run-live-tool",
      "settled-run-todo",
      "settled-subagent",
    ],
  );
  assert.deepEqual(
    nodeNames(yield* store.getThreadRecords(threadId, ["nodes"])),
    nodes.map(([name]) => name).toSorted(),
  );
  // A todo list stays running after its run ends. Counted as live work, every old run of a
  // long thread would ride along with each window, with its nodes and subagents.
  const liveWindow = (yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 1 })).projection;
  assert.deepEqual(nodeNames(liveWindow), ["active-run-todo", "settled-run-live-tool"]);
  assert.deepEqual(
    liveWindow.plans.map((plan) => plan.id),
    [PlanId.make("plan:settled-leaf-nodes:active-run-todo")],
  );
  // Clients show the diff of the last finished turn from this record.
  assert.deepEqual(
    liveWindow.checkpoints.map((checkpoint) => checkpoint.id),
    [settledCheckpointId],
  );

  const subagents = [
    ["delivered", settledRun, "completed", "delivered"],
    ["acknowledged", settledRun, "failed", "acknowledged"],
    ["disposed", settledRun, "cancelled", "disposed"],
    ["pending-delivery", settledRun, "completed", "pending"],
    ["claimed", settledRun, "completed", "claimed"],
    ["no-delivery", settledRun, "interrupted", null],
    ["running", settledRun, "running", null],
    ["active-run-delivered", activeRun, "completed", "delivered"],
  ] as const;
  // A follow-up reuses its task's child thread.
  const childThreadIds: Partial<Record<(typeof subagents)[number][0], ThreadId>> = {
    delivered: ThreadId.make("thread:settled-subagents:child-a"),
    running: ThreadId.make("thread:settled-subagents:child-a"),
    "no-delivery": ThreadId.make("thread:settled-subagents:child-b"),
  };
  for (const [index, [name, run, status, delivery]] of subagents.entries()) {
    const id = NodeId.make(`node:settled-subagents:${name}`);
    const childThreadId = childThreadIds[name] ?? null;
    yield* store.apply({
      id: EventId.make(`event:settled-subagents:item:${name}`),
      type: "turn-item.updated",
      threadId,
      runId: run.id,
      nodeId: id,
      driver,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(`item:settled-subagents:${name}`),
        type: "subagent",
        threadId,
        runId: run.id,
        nodeId: id,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 100 + index,
        status: status === "running" ? "running" : "completed",
        title: name,
        startedAt: now,
        completedAt: status === "running" ? null : now,
        updatedAt: now,
        subagentId: id,
        origin: "app_owned",
        driver,
        providerInstanceId,
        childThreadId,
        prompt: "Do the work",
        result: null,
      },
    });
    yield* store.apply({
      id: EventId.make(`event:settled-subagents:${name}`),
      type: "subagent.updated",
      threadId,
      runId: run.id,
      nodeId: id,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: run.id,
        parentNodeId: run.rootNodeId!,
        origin: "app_owned",
        createdBy: "agent",
        driver,
        providerInstanceId,
        providerThreadId: ProviderThreadId.make(`provider-thread:settled-subagents:${name}`),
        childThreadId,
        nativeTaskRef: null,
        prompt: "Do the work",
        title: name,
        model: null,
        ...(delivery === null
          ? {}
          : { completionDelivery: { state: delivery, observedByRunId: null } }),
        status,
        result: null,
        startedAt: now,
        completedAt: status === "running" ? null : now,
        updatedAt: now,
      },
    });
    // Each task has a node in this thread and a provider thread in its child thread.
    yield* store.apply({
      id: EventId.make(`event:settled-subagents:node:${name}`),
      type: "node.updated",
      threadId,
      runId: run.id,
      nodeId: id,
      driver,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: run.id,
        rootNodeId: run.rootNodeId!,
        parentNodeId: run.rootNodeId,
        kind: "subagent",
        status,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: status === "running" ? null : now,
      },
    });
    yield* store.apply({
      id: EventId.make(`event:settled-subagents:provider-thread:${name}`),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make(`provider-thread:settled-subagents:${name}`),
        appThreadId: ThreadId.make(`thread:settled-subagents:child:${name}`),
        driver,
        providerInstanceId,
        // One settled task ran in a provider session this thread also uses.
        providerSessionId: name === "acknowledged" ? sharedSessionId : null,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        status: "idle",
        firstRunOrdinal: null,
        createdAt: now,
        updatedAt: now,
      },
    });
  }
  yield* sql`INSERT INTO orchestration_v2_projection_provider_session_bindings
    (provider_session_id, thread_id) VALUES (${sharedSessionId}, ${threadId})`;
  // A command drops the node and the provider thread of each task it drops. The provider thread
  // in the shared session stays: detaching that session probes it for background work.
  const kept = ["active-run-delivered", "claimed", "no-delivery", "pending-delivery", "running"];
  const commandTrace = traceSqlStatements();
  const commandRecords = yield* store
    .getThreadRecords(threadId, ["nodes", "providerThreads"], {
      omitSettledLeafNodes: true,
      omitSettledSubagentRecords: true,
    })
    .pipe(Effect.withTracer(commandTrace.tracer));
  assert.deepEqual(
    commandRecords.nodes
      .flatMap((node) => (node.kind === "subagent" ? [node.id.split(":").at(-1)] : []))
      .toSorted(),
    // A subagent node that no task record names stays.
    [...kept, "settled-subagent"],
  );
  assert.deepEqual(
    commandRecords.providerThreads.map((thread) => thread.id.split(":").at(-1)).toSorted(),
    ["acknowledged", ...kept],
  );
  assert.lengthOf(
    (yield* store.getThreadRecords(threadId, ["providerThreads"])).providerThreads,
    subagents.length,
  );
  // Both reads stay inside their indexes: no scan of the thread's nodes or provider threads.
  // A dispatcher's statistics: the mostly NULL owner and session indexes match every row.
  yield* sql`ANALYZE orchestration_v2_projection_provider_threads`;
  yield* sql`DELETE FROM sqlite_stat1 WHERE tbl = 'orchestration_v2_projection_provider_threads'`;
  for (const [index, stat] of [
    ["sqlite_autoindex_orchestration_v2_projection_provider_threads_1", "5531 1"],
    ["orchestration_v2_projection_provider_threads_thread_idx", "5531 1"],
    ["orchestration_v2_projection_provider_threads_owner_idx", "5531 5531"],
    ["orchestration_v2_projection_provider_threads_session_idx", "5531 2766"],
  ] as const) {
    yield* sql`INSERT INTO sqlite_stat1 VALUES ('orchestration_v2_projection_provider_threads', ${index}, ${stat})`;
  }
  yield* sql`ANALYZE sqlite_schema`;
  for (const [table, seeks] of [
    [
      "nodes",
      [
        "SEARCH node USING INTEGER PRIMARY KEY",
        "SEARCH settled USING COVERING INDEX",
        "SEARCH settled_node USING COVERING INDEX",
        "subagents_settled_idx (thread_id=?)",
        "SEARCH run USING COVERING INDEX orchestration_v2_projection_runs_run_status_idx",
      ],
    ],
    [
      "provider_threads",
      [
        "SEARCH orchestration_v2_projection_provider_threads USING INTEGER PRIMARY KEY",
        "provider_threads_session_idx (provider_session_id=?)",
        "SEARCH run USING COVERING INDEX orchestration_v2_projection_runs_run_status_idx",
      ],
    ],
  ] as const) {
    const query = commandTrace.statements.find((statement) =>
      statement.includes(`FROM orchestration_v2_projection_${table}`),
    );
    assert.isDefined(query);
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`))
      .map((row) => row.detail)
      .join("\n");
    for (const seek of seeks) assert.include(plan, seek);
    assert.notInclude(plan, `SCAN orchestration_v2_projection_${table}`);
  }
  const subagentNames = (records: {
    readonly subagents: ReadonlyArray<{ readonly title: string | null }>;
  }) => records.subagents.map((subagent) => subagent.title ?? "").toSorted();
  assert.deepEqual(
    subagentNames(
      yield* store.getThreadRecords(threadId, ["subagents"], { omitSettledSubagents: true }),
    ),
    ["active-run-delivered", "claimed", "no-delivery", "pending-delivery", "running"],
  );
  assert.deepEqual(
    subagentNames(yield* store.getThreadRecords(threadId, ["subagents"])),
    subagents.map(([name]) => name).toSorted(),
  );
  // A command about one settled task keeps it, and reads only its node and turn item.
  const deliveredId = NodeId.make("node:settled-subagents:delivered");
  const forTask = yield* store.getThreadRecords(threadId, ["subagents", "nodes", "turnItems"], {
    omitSettledSubagents: { except: [deliveredId] },
    nodeIds: [NodeId.make("node:settled-leaf-nodes:settled-tool")],
    turnItemNodeIds: [deliveredId],
  });
  assert.deepEqual(subagentNames(forTask), [
    "active-run-delivered",
    "claimed",
    "delivered",
    "no-delivery",
    "pending-delivery",
    "running",
  ]);
  assert.deepEqual(nodeNames(forTask), ["settled-tool"]);
  assert.deepEqual(
    forTask.turnItems.map((item) => item.title),
    ["delivered"],
  );
  assert.strictEqual(yield* store.getSubagentCount(threadId), subagents.length);
  assert.deepEqual(
    [...(yield* store.listAppOwnedChildThreadIds(threadId))],
    [childThreadIds.delivered, childThreadIds["no-delivery"]],
  );
});

const backgroundThreadUpdatesKeepTimestamp = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const createdAt = DateTime.makeUnsafe("2026-10-06T14:00:00.000Z");
  const threadId = ThreadId.make("thread:background-updates");
  const thread = {
    createdBy: "user" as const,
    creationSource: "web" as const,
    id: threadId,
    projectId: ProjectId.make("project:background-updates"),
    title: "Background updates",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  yield* store.apply({
    id: EventId.make("event:background-updates:created"),
    type: "thread.created",
    threadId,
    occurredAt: createdAt,
    payload: thread,
  });
  const readActivity = Effect.gen(function* () {
    const projection = yield* store.getThreadProjection(threadId);
    const thread = yield* store.getThread(threadId);
    const shell = yield* store.getThreadShell(threadId);
    const listed = (yield* store.getShellSnapshot()).threads.find((entry) => entry.id === threadId);
    assert.deepEqual(projection.thread.updatedAt, createdAt);
    assert.deepEqual(thread.updatedAt, createdAt);
    assert.deepEqual(shell?.updatedAt, createdAt);
    assert.deepEqual(listed?.updatedAt, createdAt);
    return projection;
  });
  const link = {
    host: "github.com",
    repository: "owner/repository",
    number: 42,
    url: "https://github.com/owner/repository/pull/42",
    source: "manual" as const,
    linkedAt: DateTime.formatIso(createdAt),
    snapshot: null,
    stack: null,
  };
  yield* store.apply({
    id: EventId.make("event:background-updates:pull-request-synced"),
    type: "thread.pull-request-synced",
    threadId,
    occurredAt: DateTime.add(createdAt, { minutes: 45 }),
    payload: { ...thread, pullRequests: [link] },
  });
  const synced = yield* readActivity;
  assert.deepEqual(synced.updatedAt, createdAt);
  assert.equal(synced.thread.pullRequests?.[0]?.number, 42);

  const snapshot = {
    state: "open" as const,
    title: "Ship it",
    headBranch: "feature",
    baseBranch: "main",
    isDraft: false,
    updatedAt: DateTime.formatIso(DateTime.add(createdAt, { minutes: 46 })),
    syncedAt: DateTime.formatIso(DateTime.add(createdAt, { minutes: 47 })),
    closedAt: null,
    mergedAt: null,
  };
  yield* store.apply({
    id: EventId.make("event:background-updates:pull-request-link-updated"),
    type: "thread.pull-request-link-updated",
    threadId,
    occurredAt: DateTime.add(createdAt, { minutes: 48 }),
    payload: { ...link, snapshot },
  });
  const refreshed = yield* readActivity;
  assert.deepEqual(refreshed.updatedAt, createdAt);
  assert.deepEqual(refreshed.thread.pullRequests?.[0]?.snapshot, snapshot);

  yield* store.apply({
    id: EventId.make("event:background-updates:active-reordered"),
    type: "thread.active-reordered",
    threadId,
    occurredAt: DateTime.add(createdAt, { minutes: 50 }),
    payload: { ...refreshed.thread, activeOrderKey: "a" },
  });
  const reordered = yield* readActivity;
  assert.deepEqual(reordered.updatedAt, createdAt);
  assert.equal(reordered.thread.activeOrderKey, "a");

  // MCP pins read the stored pin key from the active shell index.
  yield* store.apply({
    id: EventId.make("event:background-updates:pinned"),
    type: "thread.pinned",
    threadId,
    occurredAt: DateTime.add(createdAt, { minutes: 52 }),
    payload: {
      ...reordered.thread,
      pinnedAt: DateTime.add(createdAt, { minutes: 52 }),
      pinOrderKey: "m",
    },
  });
  const pinned = yield* readActivity;
  yield* assertShellIndexCoversShells();

  // An already-unpinned thread keeps its activity time even when replay's envelope advances.
  yield* store.apply({
    id: EventId.make("event:background-updates:already-unpinned"),
    type: "thread.unpinned",
    threadId,
    occurredAt: DateTime.add(createdAt, { minutes: 55 }),
    payload: { ...pinned.thread, pinnedAt: null, pinOrderKey: null },
  });
  yield* readActivity;
});

it.effect("SQL projection keeps background thread updates out of updatedAt", () =>
  backgroundThreadUpdatesKeepTimestamp.pipe(Effect.provide(layerTest)),
);

const runlessNativeSubagentNeedsRecovery = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = yield* addRolledBackRecoveryCandidate("runless-native-recovery");
  const now = yield* DateTime.now;
  const id = NodeId.make("node:runless-native-recovery");
  assert.notInclude(yield* store.getRecoveryThreadIds("runtime"), threadId);
  for (const status of ["pending", "running", "waiting", "completed"] as const) {
    yield* store.apply({
      id: EventId.make(`event:runless-native-recovery:${status}`),
      type: "subagent.updated",
      threadId,
      nodeId: id,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: null,
        parentNodeId: NodeId.make("node:runless-native-parent"),
        origin: "provider_native",
        createdBy: "agent",
        driver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: { driver, nativeId: "runless-native", strength: "strong" },
        prompt: "Do the work",
        title: "Workflow member",
        model: null,
        status,
        result: null,
        startedAt: now,
        completedAt: status === "completed" ? now : null,
        updatedAt: now,
      },
    });
    assert.equal(
      (yield* store.getRecoveryThreadIds("runtime")).includes(threadId),
      status !== "completed",
    );
  }
});

// A delegated chat cut mid-turn on the VPS was never resumed: its parent's recovery, run
// first, set the chat's provider thread idle, and a continuation needs it active.
const delegatedProviderThreadRecoversInItsOwnChat = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const parentId = yield* addRolledBackRecoveryCandidate("delegated-recovery-parent");
  const childId = yield* addRolledBackRecoveryCandidate("delegated-recovery-child");
  const nativeChildId = yield* addRolledBackRecoveryCandidate("delegated-recovery-native");
  const now = yield* DateTime.now;
  const providerThread = (appThreadId: ThreadId, suffix: string) => ({
    id: ProviderThreadId.make(`provider-thread:delegated-recovery:${suffix}`),
    driver,
    providerInstanceId,
    providerSessionId: null,
    appThreadId,
    ownerNodeId: null,
    nativeThreadRef: {
      driver,
      nativeId: `native:delegated-recovery:${suffix}`,
      strength: "strong" as const,
    },
    nativeConversationHeadRef: null,
    status: "active" as const,
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [
      {
        kind: "background_task" as const,
        taskId: `task:${suffix}`,
        description: "CI wait",
      },
    ],
    createdAt: now,
    updatedAt: now,
  });
  const delegated = providerThread(childId, "delegated");
  const native = providerThread(nativeChildId, "native");
  const task = (provider: typeof delegated, origin: "app_owned" | "provider_native") => {
    const id = NodeId.make(`node:delegated-recovery:${origin}`);
    return store.apply({
      id: EventId.make(`event:delegated-recovery:${origin}`),
      type: "subagent.updated",
      threadId: parentId,
      nodeId: id,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id,
        threadId: parentId,
        runId: null,
        parentNodeId: NodeId.make("node:delegated-recovery:parent"),
        origin,
        createdBy: "agent",
        driver,
        providerInstanceId,
        // A delegated task takes its chat's provider thread when its first run ends.
        providerThreadId: provider.id,
        childThreadId: provider.appThreadId,
        nativeTaskRef: null,
        prompt: "Do the work",
        title: origin,
        model: null,
        status: "completed",
        result: "done",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    });
  };
  for (const payload of [delegated, native]) {
    yield* store.apply({
      id: EventId.make(`event:delegated-recovery:${payload.id}`),
      type: "provider-thread.updated",
      threadId: payload.appThreadId,
      driver,
      occurredAt: now,
      payload,
    });
  }
  yield* task(delegated, "app_owned");
  const providerThreadIds = (threadId: ThreadId) =>
    store
      .getRuntimeRecoveryProjection(threadId)
      .pipe(Effect.map((state) => state.providerThreads.map((candidate) => candidate.id)));

  assert.include(yield* store.getRecoveryThreadIds("runtime"), childId);
  assert.notInclude(yield* store.getRecoveryThreadIds("runtime"), parentId);
  assert.deepEqual(yield* providerThreadIds(childId), [delegated.id]);
  assert.deepEqual(yield* providerThreadIds(parentId), []);

  // A native subagent ends with its parent's process, so the parent recovers its thread.
  yield* task(native, "provider_native");
  assert.include(yield* store.getRecoveryThreadIds("runtime"), parentId);
  assert.deepEqual(yield* providerThreadIds(parentId), [native.id]);
});

const subagentRecordsSelectById = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = yield* addRolledBackRecoveryCandidate("subagent-records-by-id");
  const now = yield* DateTime.now;
  const ids = [NodeId.make("node:subagent-by-id:a"), NodeId.make("node:subagent-by-id:b")];
  for (const id of ids) {
    yield* store.apply({
      id: EventId.make(`event:${id}`),
      type: "subagent.updated",
      threadId,
      nodeId: id,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: null,
        parentNodeId: NodeId.make("node:subagent-by-id:parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Do the work",
        title: "Delegated task",
        model: null,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });
  }
  const read = (subagentIds?: ReadonlyArray<NodeId>) =>
    store
      .getThreadRecords(threadId, ["subagents"], subagentIds === undefined ? {} : { subagentIds })
      .pipe(Effect.map(({ subagents }) => subagents.map((task) => task.id)));
  assert.deepEqual(yield* read(), ids);
  assert.deepEqual(yield* read([ids[1]!]), [ids[1]]);
  assert.deepEqual(yield* read([]), []);
});

const recordsAt = (second: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, 0, second));
const recordsThreadCreated = (threadId: ThreadId) =>
  ({
    id: EventId.make(`event:${threadId}:created`),
    type: "thread.created",
    threadId,
    providerInstanceId,
    occurredAt: recordsAt(0),
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:records"),
      title: threadId,
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: recordsAt(0),
      updatedAt: recordsAt(0),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  }) as never;

const snapshotsReadDeletedThreadAsMissing = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make("thread:records:deleted-snapshot");
  const created: { readonly payload: object } = recordsThreadCreated(threadId);
  yield* store.apply(created as never);
  assert.equal((yield* store.getThreadSnapshot(threadId)).projection.thread.id, threadId);
  yield* store.apply({
    id: EventId.make(`event:${threadId}:deleted`),
    type: "thread.deleted",
    threadId,
    providerInstanceId,
    occurredAt: recordsAt(1),
    payload: { ...created.payload, deletedAt: recordsAt(1) },
  } as never);

  for (const read of [
    store.getThreadSnapshot(threadId),
    store.getThreadSnapshotWindow(threadId, { rowLimit: 10 }),
  ]) {
    assert.equal((yield* Effect.flip(read))._tag, "ProjectionStoreThreadNotFoundError");
  }
  // Forks of the thread still read its rows.
  assert.equal((yield* store.getThreadProjection(threadId)).thread.id, threadId);
});

const queryPlan = Effect.fn("queryPlan")(function* (statement: string | undefined) {
  assert.isDefined(statement);
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`);
  return rows.map((row) => row.detail);
});

// SQLite's plan wording changes between versions, so only the index search, the keys it seeks
// and the absence of a temporary B-tree are pinned.
const assertReadsThroughMessageOrdinalIndex = Effect.fn("assertReadsThroughMessageOrdinalIndex")(
  function* (statement: string | undefined, keys: ReadonlyArray<string>) {
    const plan = yield* queryPlan(statement);
    const search = plan.find((detail) =>
      detail.includes("orchestration_v2_projection_turn_items_message_ordinal_idx"),
    );
    assert.isDefined(search, plan.join("\n"));
    for (const key of keys) assert.include(search, key);
    assert.isFalse(
      plan.some((detail) => detail.includes("TEMP B-TREE")),
      plan.join("\n"),
    );
  },
);

// Each message's first item orders it, not the stored message order (the assistant reply is stored
// first); the message-ordinal statement reads those ordinals through migration 94's index.
const messageOrdinalsReadThroughTheirIndex = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make("thread:message-ordinals");
  yield* store.apply(recordsThreadCreated(threadId));
  const conversation = (name: string, firstOrdinal: number) => {
    const runId = RunId.make(`run:${name}`);
    const nodeId = NodeId.make(`node:${name}:root`);
    const user = MessageId.make(`message:${name}:user`);
    const assistant = MessageId.make(`message:${name}:assistant`);
    const item = (index: number) => ({
      id: TurnItemId.make(`item:${name}:${index}`),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: firstOrdinal + index,
      status: "completed",
      title: null,
      startedAt: recordsAt(2),
      completedAt: recordsAt(2),
      updatedAt: recordsAt(2),
    });
    const message = (id: MessageId, role: "user" | "assistant", second: number) => ({
      id: EventId.make(`event:${id}`),
      type: "message.updated",
      threadId,
      occurredAt: recordsAt(second),
      payload: {
        createdBy: role === "user" ? "user" : "agent",
        creationSource: role === "user" ? "web" : "provider",
        id,
        threadId,
        runId,
        nodeId,
        role,
        text: `${name} ${role}`,
        attachments: [],
        streaming: false,
        createdAt: recordsAt(second),
        updatedAt: recordsAt(second),
      },
    });
    const turnItem = (index: number, payload: object) => ({
      id: EventId.make(`event:item:${name}:${index}`),
      type: "turn-item.updated",
      threadId,
      occurredAt: recordsAt(2),
      payload: { ...item(index), ...payload },
    });
    const events = [
      message(assistant, "assistant", 1),
      message(user, "user", 2),
      turnItem(0, {
        type: "user_message",
        createdBy: "user",
        creationSource: "web",
        messageId: user,
        inputIntent: "turn_start",
        text: `${name} user`,
        attachments: [],
      }),
      // A message streamed over two items keeps its first ordinal.
      ...[1, 2].map((index) =>
        turnItem(index, {
          type: "assistant_message",
          messageId: assistant,
          text: `${name} assistant ${index}`,
          streaming: false,
        }),
      ),
      turnItem(3, {
        type: "dynamic_tool",
        toolName: "tool",
        input: {},
        output: { messageId: user },
      }),
    ];
    return { events, user, assistant };
  };
  const first = conversation("first", 1);
  const second = conversation("second", 10);
  for (const event of [...first.events, ...second.events]) yield* store.apply(event as never);

  const { statements, tracer } = traceSqlStatements();
  const indexed = yield* store
    .getThreadRecords(threadId, ["messages"])
    .pipe(Effect.withTracer(tracer));
  yield* assertReadsThroughMessageOrdinalIndex(
    statements.find((statement) => statement.includes("MIN(ordinal) AS ordinal")),
    ["thread_id=?"],
  );
  assert.deepEqual(
    indexed.messages.map((message) => message.id),
    [first.user, first.assistant, second.user, second.assistant],
  );
  // A narrow read (ids, runs or one role) seeks only its own messages in the same index.
  const narrowReads = [
    {
      filter: { messageIds: [second.assistant, first.user] },
      loaded: [first.user, second.assistant],
    },
    { filter: { messageRunIds: [RunId.make("run:first")] }, loaded: [first.user, first.assistant] },
    { filter: { messageRoles: ["user" as const] }, loaded: [first.user, second.user] },
  ];
  for (const { filter, loaded } of narrowReads) {
    const narrow = traceSqlStatements();
    const narrowed = yield* store
      .getThreadRecords(threadId, ["messages"], filter)
      .pipe(Effect.withTracer(narrow.tracer));
    assert.deepEqual(
      narrowed.messages.map((message) => message.id),
      loaded,
    );
    const bounded = narrow.statements.find((statement) =>
      statement.includes("MIN(ordinal) AS ordinal"),
    );
    yield* assertReadsThroughMessageOrdinalIndex(bounded, ["thread_id=?", "<expr>=?"]);
  }
});

it.effect("reads message ordinals through their index", () =>
  messageOrdinalsReadThroughTheirIndex.pipe(Effect.provide(layerTest)),
);

const assertProjectScopedShells = Effect.fn("assertProjectScopedShells")(function* (
  suffix: string,
) {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const projectId = ProjectId.make(`project:${suffix}:a`);
  const otherProjectId = ProjectId.make(`project:${suffix}:b`);
  const activeThreadId = ThreadId.make(`thread:${suffix}:a-active`);
  const archivedThreadId = ThreadId.make(`thread:${suffix}:a-archived`);
  const forkThreadId = ThreadId.make(`thread:${suffix}:a-fork`);
  const sourceThreadId = ThreadId.make(`thread:${suffix}:b-source`);
  const otherThreadId = ThreadId.make(`thread:${suffix}:b-other`);
  const sourceRunId = RunId.make(`run:${suffix}:b-source`);
  const sourceNodeId = NodeId.make(`node:${suffix}:b-source`);
  const createThread = (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly archived?: boolean;
    readonly forkedFromRunOf?: ThreadId;
  }) =>
    projectionStore.apply({
      id: EventId.make(`event:${input.threadId}:created`),
      type: "thread.created",
      threadId: input.threadId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: input.threadId,
        projectId: input.projectId,
        title: input.threadId,
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage:
          input.forkedFromRunOf === undefined
            ? { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId }
            : {
                parentThreadId: input.forkedFromRunOf,
                relationshipToParent: "fork",
                rootThreadId: input.forkedFromRunOf,
              },
        forkedFrom:
          input.forkedFromRunOf === undefined
            ? null
            : { type: "run", threadId: input.forkedFromRunOf, runId: sourceRunId },
        createdAt: now,
        updatedAt: now,
        archivedAt: input.archived === true ? now : null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });

  yield* createThread({ threadId: sourceThreadId, projectId: otherProjectId, archived: true });
  yield* createThread({ threadId: otherThreadId, projectId: otherProjectId });
  yield* createThread({ threadId: activeThreadId, projectId });
  yield* createThread({ threadId: archivedThreadId, projectId, archived: true });
  yield* createThread({ threadId: forkThreadId, projectId, forkedFromRunOf: sourceThreadId });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:source-run`),
    type: "run.created",
    threadId: sourceThreadId,
    runId: sourceRunId,
    nodeId: sourceNodeId,
    driver,
    occurredAt: now,
    payload: {
      id: sourceRunId,
      threadId: sourceThreadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${suffix}:source-user`),
      rootNodeId: sourceNodeId,
      activeAttemptId: null,
      status: "completed",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:source-item`),
    type: "turn-item.updated",
    threadId: sourceThreadId,
    runId: sourceRunId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`turn-item:${suffix}:source`),
      threadId: sourceThreadId,
      runId: sourceRunId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "assistant_message",
      messageId: MessageId.make(`message:${suffix}:source-assistant`),
      text: "Source answer",
      streaming: false,
    },
  });

  const unscoped = yield* projectionStore.getShellSnapshot();
  const inProject = (thread: { readonly projectId: ProjectId }) => thread.projectId === projectId;
  const active = yield* projectionStore.getShellSnapshot({ projectId, location: "active" });
  assert.deepEqual(active.threads, unscoped.threads.filter(inProject));
  assert.deepEqual(active.archivedThreads, []);
  assert.sameMembers(
    active.threads.map((thread) => thread.id),
    [activeThreadId, forkThreadId],
  );
  const fork = active.threads.find((thread) => thread.id === forkThreadId);
  assert.isAbove(fork?.visibleItemCount ?? 0, 0);

  const all = yield* projectionStore.getShellSnapshot({ projectId });
  assert.deepEqual(all.threads, active.threads);
  assert.deepEqual(all.archivedThreads, unscoped.archivedThreads.filter(inProject));
  assert.sameMembers(
    all.archivedThreads.map((thread) => thread.id),
    [archivedThreadId],
  );
  const missingThreadId = ThreadId.make(`thread:${suffix}:missing`);
  const targeted = yield* projectionStore.getShellSnapshot({
    threadIds: [forkThreadId, archivedThreadId, missingThreadId],
  });
  for (const threadId of [forkThreadId, archivedThreadId, missingThreadId]) {
    assert.deepEqual(
      [...targeted.threads, ...targeted.archivedThreads].find((shell) => shell.id === threadId) ??
        null,
      yield* projectionStore.getThreadShell(threadId),
    );
  }
  return { projectId, activeThreadId, forkThreadId, otherThreadId };
});

it.effect("SQL shells read a subagent family and a worktree's threads", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const projectId = ProjectId.make("project:family");
    const worktreePath = "/repo/.t3/worktrees/family";
    const id = (name: string) => ThreadId.make(`thread:family:${name}`);
    const payloadOf = (input: {
      readonly name: string;
      readonly parent?: string;
      readonly root?: string;
      readonly worktreePath?: string;
      readonly archived?: boolean;
    }) =>
      ({
        createdBy: "user",
        creationSource: input.parent === undefined ? "web" : "mcp",
        id: id(input.name),
        projectId,
        title: input.name,
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: input.worktreePath ?? null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: input.parent === undefined ? null : id(input.parent),
          relationshipToParent: input.parent === undefined ? null : "subagent",
          rootThreadId: id(input.root ?? input.name),
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: input.archived === true ? now : null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      }) as const;
    const createThread = (input: Parameters<typeof payloadOf>[0]) =>
      store.apply({
        id: EventId.make(`event:family:${input.name}`),
        type: "thread.created",
        threadId: id(input.name),
        occurredAt: now,
        payload: payloadOf(input),
      });
    yield* createThread({ name: "root", worktreePath });
    yield* createThread({ name: "child", parent: "root", root: "root", worktreePath });
    yield* createThread({ name: "grandchild", parent: "child", root: "root" });
    yield* createThread({ name: "archived-child", parent: "root", root: "root", archived: true });
    yield* createThread({ name: "other", worktreePath: "/repo" });
    yield* createThread({ name: "other-child", parent: "other", root: "other", worktreePath });
    yield* createThread({
      name: "aliased-child",
      parent: "other",
      root: "other",
      worktreePath: `${worktreePath}/`,
    });
    yield* createThread({ name: "cased", worktreePath: worktreePath.toUpperCase() });
    yield* createThread({ name: "windows", worktreePath: "C:\\Répo\\WT" });

    const family = (threadId: ThreadId) =>
      store
        .getShellSnapshot({ location: "active", familyOf: threadId })
        .pipe(Effect.map((snapshot) => snapshot.threads.map((thread) => thread.id)));
    // Any member, or the root itself, names the same active tree, root included.
    const tree = [id("root"), id("child"), id("grandchild")];
    assert.sameMembers([...(yield* family(id("root")))], tree);
    assert.sameMembers([...(yield* family(id("grandchild")))], tree);
    assert.deepEqual([...(yield* family(id("missing")))], []);

    // Includes another root's idle child on the same path, which a shell may leave out, under any
    // spelling of that path. POSIX paths keep their case.
    const { statements, tracer } = traceSqlStatements();
    const onWorktree = yield* store
      .getShellSnapshot({ location: "active", worktreePath })
      .pipe(Effect.withTracer(tracer));
    assert.sameMembers(
      onWorktree.threads.map((thread) => thread.id),
      [id("root"), id("child"), id("other-child"), id("aliased-child")],
    );
    const onWindowsWorktree = yield* store
      .getShellSnapshot({ location: "active", worktreePath: "c:/Répo/wt/" })
      .pipe(Effect.withTracer(tracer));
    assert.deepEqual(
      onWindowsWorktree.threads.map((thread) => thread.id),
      [id("windows")],
    );
    // A path, ASCII or not, names a few threads; scanning every thread parses every payload.
    const sql = yield* SqlClient.SqlClient;
    const threadQueries = statements.filter((statement) =>
      statement.includes("AS latest_run_stop_requested"),
    );
    assert.lengthOf(threadQueries, 2);
    for (const threadQuery of threadQueries) {
      const threadPlan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${threadQuery}`,
        [],
      )).map((row) => row.detail);
      assert.isFalse(
        threadPlan.some((detail) => detail.startsWith("SCAN t ")),
        threadPlan.join("\n"),
      );
    }
    // A fork keeps its deleted source's root, so the deleted root still names the live tree.
    yield* store.apply({
      id: EventId.make("event:family:root-deleted"),
      type: "thread.deleted",
      threadId: id("root"),
      occurredAt: now,
      payload: { ...payloadOf({ name: "root", worktreePath }), deletedAt: now },
    });
    assert.sameMembers([...(yield* family(id("root")))], [id("child"), id("grandchild")]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("the shell index names each chat's parent on this server", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const id = (name: string) => ThreadId.make(`thread:origin:${name}`);
    const createThread = (name: string, origin: Record<string, unknown> = {}) =>
      store.apply({
        id: EventId.make(`event:origin:${name}`),
        type: "thread.created",
        threadId: id(name),
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: id(name),
          projectId: ProjectId.make("project:origin"),
          title: name,
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id(name) },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          snoozedUntil: null,
          lastVisitedAt: null,
          deletedAt: null,
          ...origin,
        },
      });
    yield* createThread("parent");
    yield* createThread("launched", { launchedFrom: { threadId: id("parent") } });
    yield* createThread("forked", {
      forkedFrom: { type: "run", threadId: id("parent"), runId: RunId.make("run:origin") },
    });
    yield* createThread("subagent", {
      lineage: {
        parentThreadId: id("parent"),
        relationshipToParent: "subagent",
        rootThreadId: id("parent"),
      },
    });
    // Its parent lives on the linked environment that delegated it.
    yield* createThread("delegated", {
      delegatedFrom: {
        environmentId: EnvironmentId.make("environment:origin-elsewhere"),
        threadId: id("parent"),
        title: "parent",
      },
    });

    const index = yield* store.listActiveShellIndex();
    assert.deepEqual(
      Object.fromEntries(index.map((entry) => [entry.id, entry.localParentThreadId])),
      {
        [id("parent")]: null,
        [id("launched")]: id("parent"),
        [id("forked")]: id("parent"),
        [id("subagent")]: id("parent"),
        [id("delegated")]: null,
      },
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL list older settled threads below a cursor", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const id = (name: string) => ThreadId.make(`thread:older:${name}`);
    const at = (day: number) => DateTime.makeUnsafe(Date.UTC(2026, 9, day));
    const createThread = (input: {
      readonly name: string;
      readonly settledDay: number | null;
      readonly project?: string;
      readonly subagent?: boolean;
      readonly archived?: boolean;
      readonly snoozedUntilDay?: number;
      readonly folder?: string;
    }) =>
      store.apply({
        id: EventId.make(`event:older:${input.name}`),
        type: "thread.created",
        threadId: id(input.name),
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: id(input.name),
          projectId: ProjectId.make(input.project ?? "project:a"),
          title: input.name,
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: input.subagent === true ? id("b") : null,
            relationshipToParent: input.subagent === true ? "subagent" : null,
            rootThreadId: input.subagent === true ? id("b") : id(input.name),
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: input.archived === true ? now : null,
          settledOverride: input.settledDay === null ? null : "settled",
          settledAt: input.settledDay === null ? null : at(input.settledDay),
          snoozedUntil: input.snoozedUntilDay === undefined ? null : at(input.snoozedUntilDay),
          lastVisitedAt: null,
          deletedAt: null,
          ...(input.folder === undefined ? {} : { folder: input.folder }),
        },
      });
    yield* createThread({ name: "a", settledDay: 5 });
    // Two spellings of one folder, which SQLite's lower() cannot match.
    yield* createThread({ name: "b", settledDay: 4, folder: "Машини" });
    yield* createThread({ name: "c", settledDay: 4, folder: "машини " });
    yield* createThread({ name: "d", settledDay: 3, project: "project:b", folder: "Other" });
    yield* createThread({ name: "snoozed", settledDay: 2, snoozedUntilDay: 30 });
    yield* createThread({ name: "recent", settledDay: 20 });
    yield* createThread({ name: "unsettled", settledDay: null });
    yield* createThread({ name: "child", settledDay: 1, subagent: true });
    yield* createThread({ name: "archived", settledDay: 1, archived: true });

    const list = (
      before: { readonly settledAt: string; readonly threadId?: ThreadId },
      limit: number,
      projectIds?: ReadonlyArray<ProjectId>,
      folder?: string | null,
    ) => store.listOlderSettledThreads({ before, projectIds, folder, limit });
    const before = { settledAt: DateTime.formatIso(at(10)) };
    const first = yield* list(before, 2);
    assert.deepEqual(first, { threadIds: [id("a"), id("b")], counts: [], folderCounts: [] });
    const counted = yield* list(before, 0);
    assert.sameDeepMembers(
      [...counted.counts],
      [
        { projectId: ProjectId.make("project:a"), count: 4 },
        { projectId: ProjectId.make("project:b"), count: 1 },
      ],
    );
    assert.sameDeepMembers(
      counted.folderCounts.map(({ projectId, folder, count }) => ({
        projectId,
        key: threadFolderKey(folder),
        count,
      })),
      [
        { projectId: ProjectId.make("project:a"), key: "машини", count: 2 },
        { projectId: ProjectId.make("project:b"), key: "other", count: 1 },
      ],
    );
    assert.deepEqual((yield* list(before, 10, undefined, "МАШИНИ")).threadIds, [id("b"), id("c")]);
    assert.deepEqual((yield* list(before, 10, undefined, null)).threadIds, [
      id("a"),
      id("snoozed"),
    ]);
    assert.deepEqual((yield* list(before, 0, undefined, null)).counts, [
      { projectId: ProjectId.make("project:a"), count: 2 },
    ]);
    assert.deepEqual(yield* list(before, 10, undefined, "Missing"), {
      threadIds: [],
      counts: [],
      folderCounts: [],
    });
    // A cursor without an id is strict, as the snapshot's cut is: the day-4 tie is not counted.
    assert.sameDeepMembers(
      [...(yield* list({ settledAt: DateTime.formatIso(at(4)) }, 0)).counts],
      [
        { projectId: ProjectId.make("project:a"), count: 1 },
        { projectId: ProjectId.make("project:b"), count: 1 },
      ],
    );
    // The cursor is the last row: the tie on day 4 continues by id.
    const next = yield* list({ settledAt: DateTime.formatIso(at(4)), threadId: id("b") }, 10);
    assert.deepEqual(next.threadIds, [id("c"), id("d"), id("snoozed")]);
    assert.deepEqual(yield* list(before, 25, []), { threadIds: [], counts: [], folderCounts: [] });
    yield* assertShellIndexCoversShells();
    const scoped = yield* list(before, 0, [ProjectId.make("project:b")]);
    assert.deepEqual(scoped, {
      threadIds: [],
      counts: [{ projectId: ProjectId.make("project:b"), count: 1 }],
      folderCounts: [{ projectId: ProjectId.make("project:b"), folder: "Other", count: 1 }],
    });
  }).pipe(Effect.provide(layerTest)),
);

// regression: #25806 pending request cards outlive the history window that drops their turn
it.effect("SQL snapshot windows keep cards for requests still pending", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:pending-request-window");
    yield* store.apply({
      id: EventId.make("event:pending-request-window:thread"),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project:pending-request-window"),
        title: "Pending request window",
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
    let ordinal = 0;
    const itemBase = (runId: RunId, nodeId: NodeId, id: string) => ({
      id: TurnItemId.make(`item:pending-request-window:${id}`),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: ++ordinal,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });
    const request = (id: string, nodeId: NodeId, kind: "user_input" | "command") => ({
      id: RuntimeRequestId.make(`request:pending-request-window:${id}`),
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind,
      responseCapability: {
        type: "live" as const,
        providerSessionId: ProviderSessionId.make("session:pending-request-window"),
      },
      createdAt: now,
    });
    const turnCount = THREAD_HISTORY_PAGE_POLICY.maxUserTurns + 4;
    for (let turn = 1; turn <= turnCount; turn += 1) {
      const runId = RunId.make(`run:pending-request-window:${turn}`);
      const nodeId = NodeId.make(`node:pending-request-window:${turn}`);
      yield* store.apply({
        id: EventId.make(`event:pending-request-window:run:${turn}`),
        type: "run.created",
        threadId,
        runId,
        nodeId,
        driver,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: turn,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`message:pending-request-window:${turn}`),
          rootNodeId: nodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const items: Array<OrchestrationV2TurnItem> = [
        {
          ...itemBase(runId, nodeId, `message:${turn}`),
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make(`message:pending-request-window:${turn}`),
          inputIntent: "turn_start",
          text: `Turn ${turn}`,
          attachments: [],
        },
      ];
      if (turn === 1) {
        const question = {
          id: "scope",
          header: "Scope",
          question: "Which scope?",
          options: [{ label: "All", description: "Everything" }],
        };
        items.push(
          {
            ...itemBase(runId, nodeId, "question:pending"),
            status: "running",
            type: "user_input_request",
            requestId: request("question:pending", nodeId, "user_input").id,
            questions: [question],
          },
          {
            ...itemBase(runId, nodeId, "approval:pending"),
            status: "running",
            type: "approval_request",
            requestId: request("approval:pending", nodeId, "command").id,
            requestKind: "command",
            prompt: "rm -rf build",
          },
          {
            ...itemBase(runId, nodeId, "question:resolved"),
            type: "user_input_request",
            requestId: request("question:resolved", nodeId, "user_input").id,
            questions: [question],
          },
        );
        for (const [id, kind, status] of [
          ["question:pending", "user_input", "pending"],
          ["approval:pending", "command", "pending"],
          ["question:resolved", "user_input", "resolved"],
        ] as const) {
          yield* store.apply({
            id: EventId.make(`event:pending-request-window:request:${id}`),
            type: "runtime-request.updated",
            threadId,
            nodeId,
            driver,
            occurredAt: now,
            payload: {
              ...request(id, nodeId, kind),
              status,
              resolvedAt: status === "pending" ? null : now,
            },
          });
        }
      }
      for (const item of items) {
        yield* store.apply({
          id: EventId.make(`event:pending-request-window:${item.id}`),
          type: "turn-item.updated",
          threadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: item,
        });
      }
    }

    const pendingCardIds = [
      TurnItemId.make("item:pending-request-window:question:pending"),
      TurnItemId.make("item:pending-request-window:approval:pending"),
    ];
    const { statements, tracer } = traceSqlStatements();
    const snapshot = yield* store
      .getThreadSnapshotWindow(threadId, {
        rowLimit: THREAD_HISTORY_PAGE_POLICY.maxItems + 2,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      })
      .pipe(Effect.withTracer(tracer));
    const sql = yield* SqlClient.SqlClient;
    const query = statements.find(
      (statement) =>
        statement.includes("FROM orchestration_v2_projection_runtime_requests AS request") &&
        statement.includes("item.payload_json"),
    );
    assert.isDefined(query);
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${query}`,
    )).map((row) => row.detail);
    assert.include(
      plan[0],
      "SEARCH request USING INDEX orchestration_v2_projection_runtime_requests_thread_status_idx",
    );
    assert.include(
      plan[1],
      "SEARCH item USING INDEX orchestration_v2_projection_turn_items_node_ordinal_idx",
    );
    const bounded = buildBoundedThreadProjection({
      projection: snapshot.projection,
      snapshotSequence: snapshot.snapshotSequence,
    });
    assert.isTrue(bounded.hasMoreHistory);
    assert.notInclude(
      bounded.projection.turnItems.map((item) => item.id),
      TurnItemId.make("item:pending-request-window:question:resolved"),
    );
    for (const projection of [snapshot.projection, bounded.projection]) {
      const visibleIds = projection.visibleTurnItems.map((row) => row.sourceItemId);
      assert.notInclude(visibleIds, TurnItemId.make("item:pending-request-window:message:1"));
      assert.includeMembers(
        projection.turnItems.map((item) => item.id),
        pendingCardIds,
      );
      for (const id of pendingCardIds) assert.notInclude(visibleIds, id);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL snapshot windows leave handoff bodies in SQLite without changing the wire", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:handoff-window");
    yield* store.apply({
      id: EventId.make("event:handoff-window:thread"),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project:handoff-window"),
        title: "Handoff window",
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
    const providerThreadId = ProviderThreadId.make("provider-thread:handoff-window");
    const earlierItemId = TurnItemId.make("item:handoff-window:earlier");
    const handoff = (id: string, status: "ready" | "superseded") => ({
      id: ContextHandoffId.make(`handoff:handoff-window:${id}`),
      transferId: null,
      threadId,
      targetRunId: RunId.make("run:handoff-window"),
      fromProviderThreadIds: [providerThreadId],
      toProviderThreadId: providerThreadId,
      coveredRunOrdinals: { from: 1, to: 1 },
      strategy: "full_thread_summary" as const,
      status,
      summaryMessageId: null,
      summaryText: `Summary ${id}`,
      history: {
        messages: [
          {
            role: "user" as const,
            text: "Earlier request ".repeat(1_000),
            threadId,
            runId: null,
            itemId: earlierItemId,
            providerThreadId,
            status: "completed",
            kind: "user_message",
          },
        ],
        coverage: "full",
        omittedItems: 0,
      },
      delivery: { nativeThreadId: "native", status: "injected" as const, itemIds: [earlierItemId] },
      createdByProviderInstanceId: providerInstanceId,
      createdAt: now,
      updatedAt: now,
    });
    // The window keeps a ready handoff and one its rows show; the third is outside it.
    const handoffs = [
      handoff("ready", "ready"),
      handoff("shown", "superseded"),
      handoff("old", "superseded"),
    ];
    for (const payload of handoffs) {
      yield* store.apply({
        id: EventId.make(`event:${payload.id}`),
        type: "context-handoff.updated",
        threadId,
        occurredAt: now,
        payload,
      });
    }
    yield* store.apply({
      id: EventId.make("event:handoff-window:item"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:handoff-window:handoff"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "handoff",
        contextHandoffId: handoffs[1]!.id,
        fromProviderThreadIds: [providerThreadId],
        toProviderThreadId: providerThreadId,
        fromProviderInstanceIds: [providerInstanceId],
        toProviderInstanceId: providerInstanceId,
        strategy: "full_thread_summary",
      },
    });

    const window = yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 10 });
    const windowHandoffs = window.projection.contextHandoffs;
    assert.deepEqual(
      windowHandoffs.map((row) => row.id),
      [handoffs[0]!.id, handoffs[1]!.id],
    );
    for (const row of windowHandoffs) {
      assert.isUndefined(row.history);
      assert.isUndefined(row.delivery);
    }
    const full = yield* store.getThreadSnapshot(threadId);
    assert.deepEqual(full.projection.contextHandoffs, handoffs);
    assert.deepEqual(
      buildBoundedThreadStreamSnapshot(window),
      buildBoundedThreadStreamSnapshot({
        ...window,
        projection: { ...window.projection, contextHandoffs: handoffs.slice(0, 2) },
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("lists only active subagent IDs without loading shell data", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const createdAt = "2026-01-05T00:00:00.000Z";
    for (const [id, relationship, archivedAt, deletedAt] of [
      ["parent", null, null, null],
      ["active-subagent", "subagent", null, null],
      ["archived-subagent", "subagent", createdAt, null],
      ["deleted-subagent", "subagent", null, createdAt],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          ${id}, 'project:test', ${id}, 'codex', 'full-access', 'default',
          ${createdAt}, ${createdAt}, ${archivedAt}, ${deletedAt},
          ${JSON.stringify({ lineage: { relationshipToParent: relationship }, archivedAt })}
        )
      `;
    }

    assert.sameMembers(
      [...(yield* store.listActiveSubagentThreadIds())],
      [ThreadId.make("active-subagent")],
    );
  }).pipe(Effect.provide(layerTest)),
);

// regression: #25621 SQLite rejects statements binding more than 32,766 variables
it.effect("lists every thread in the shell snapshot past SQLite's bound variable limit", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const templateId = ThreadId.make("thread:many:00000");
    yield* store.apply({
      id: EventId.make(`event:${templateId}:created`),
      type: "thread.created",
      threadId: templateId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: templateId,
        projectId: ProjectId.make("project:many"),
        title: "Many",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: templateId },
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
    const threadCount = 32_767;
    yield* sql`
      CREATE TEMP TABLE many_threads AS
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${threadCount - 1})
      SELECT t.*, n.i AS clone_index FROM orchestration_v2_projection_threads t, n
      WHERE t.thread_id = ${templateId}
    `;
    yield* sql`
      UPDATE many_threads SET
        thread_id = printf('thread:many:%05d', clone_index),
        payload_json = json_set(
          payload_json,
          '$.id', printf('thread:many:%05d', clone_index),
          '$.lineage.rootThreadId', printf('thread:many:%05d', clone_index)
        )
    `;
    yield* sql`ALTER TABLE many_threads DROP COLUMN clone_index`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads SELECT * FROM many_threads`;

    const [unscoped, active] = yield* Effect.all([
      store.getShellSnapshot(),
      store.getShellSnapshot({ location: "active" }),
    ]);
    assert.strictEqual(unscoped.threads.length, threadCount);
    assert.strictEqual(active.threads.length, threadCount);
  }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("ProjectionStoreV2", (it) => {
  // regression: #21969 keep corrupt plan JSON in the typed read error
  it.effect("returns a typed read error for malformed stored plan JSON", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* addRolledBackRecoveryCandidate("corrupt-plan");
      const planId = PlanId.make("plan:corrupt");
      yield* sql`INSERT INTO orchestration_v2_projection_plans
        (plan_id, thread_id, node_id, kind, status, payload_json)
        VALUES (${planId}, ${threadId}, 'node:corrupt-plan', 'proposed_plan', 'active', '{broken')`;

      const failure = yield* store
        .getPlan(threadId, planId)
        .pipe(
          Effect.flip,
          Effect.ensuring(
            Effect.orDie(
              sql`DELETE FROM orchestration_v2_projection_plans WHERE plan_id = ${planId}`,
            ),
          ),
        );
      assert.strictEqual(failure._tag, "ProjectionStoreReadError");
    }),
  );

  it.effect(
    "skips a malformed subagent payload when reading a workflow declaration's members",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = yield* addRolledBackRecoveryCandidate("broken-workflow-member");
        const runId = RunId.make("run:broken-workflow-member:rolled-back");
        yield* sql`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, run_id, parent_node_id, provider, driver, origin, status, updated_at,
          completion_delivery_state, payload_json)
        VALUES ('subagent:broken-member', ${threadId}, ${runId}, 'node:broken-member', 'custom', 'custom',
          'app_owned', 'running', 'today', 'pending', '{broken')`;

        const records = yield* store
          .getThreadRecords(threadId, ["subagents"], {
            workflowDeclarationId: NodeId.make("subagent:declaring-owner"),
          })
          .pipe(
            Effect.ensuring(
              Effect.orDie(
                sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = 'subagent:broken-member'`,
              ),
            ),
          );
        assert.deepStrictEqual(records.subagents, []);
      }),
  );

  it.effect(
    "lists only active app-owned reviews with a child thread, HEAD, and valid pushWatch",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = yield* addRolledBackRecoveryCandidate("active-reviews");
        const head = "a".repeat(40);
        const pushWatch = {
          worktree: "/work/repo",
          branch: "cs/work",
          trackingRef: "refs/remotes/origin/cs/work",
          baselineTip: head,
        };
        const reviewed = JSON.stringify({ review: { part: 1, round: 1, head, pushWatch } });
        const withoutWatch = JSON.stringify({ review: { part: 1, round: 1, head } });
        const badWatch = JSON.stringify({
          review: { part: 1, round: 1, head, pushWatch: { worktree: "/work/repo" } },
        });
        const rows = [
          ["subagent:review-running", "running", "app_owned", "thread:review-child", reviewed],
          [
            "subagent:review-no-watch",
            "running",
            "app_owned",
            "thread:review-no-watch",
            withoutWatch,
          ],
          [
            "subagent:review-bad-watch",
            "running",
            "app_owned",
            "thread:review-bad-watch",
            badWatch,
          ],
          ["subagent:review-done", "completed", "app_owned", "thread:review-done", reviewed],
          [
            "subagent:review-native",
            "running",
            "provider_native",
            "thread:review-native",
            reviewed,
          ],
          ["subagent:review-remote", "running", "app_owned", null, reviewed],
          ["subagent:not-review", "running", "app_owned", "thread:plain", "{}"],
          ["subagent:broken", "running", "app_owned", "thread:broken", "{broken"],
        ] as const;
        yield* Effect.forEach(
          rows,
          ([
            id,
            status,
            origin,
            child,
            payload,
          ]) => sql`INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, run_id, parent_node_id, provider, driver, child_thread_id, origin,
            status, updated_at, completion_delivery_state, payload_json)
          VALUES (${id}, ${threadId}, NULL, 'node:active-reviews', 'custom', 'custom', ${child},
            ${origin}, ${status}, 'today', 'pending', ${payload})`,
          { discard: true },
        );

        const active = yield* store
          .listActiveReviewTasks()
          .pipe(
            Effect.ensuring(
              Effect.orDie(
                sql`DELETE FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId}`,
              ),
            ),
          );

        assert.deepStrictEqual(active, [
          {
            parentThreadId: threadId,
            taskId: NodeId.make("subagent:review-running"),
            childThreadId: ThreadId.make("thread:review-child"),
            head,
            pushWatch,
          },
        ]);
      }),
  );

  it.effect("reads a thread's git writes and its command tasks' folders", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:git-writes");
      const otherThreadId = ThreadId.make("thread:git-writes-other");
      const longOutput = `${"a".repeat(20_000)}${"b".repeat(20_000)}`;
      const command = (
        id: string,
        thread: ThreadId,
        ordinal: number,
        payload: string,
      ) => sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${id}, ${thread}, 'run:git-writes', ${ordinal}, 'command_execution', 'completed',
          '2026-12-14T00:00:00.000Z', ${payload})`;
      const commandTask = (id: string, origin: string, payload: unknown) =>
        sql`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, run_id, parent_node_id, provider, driver, origin, status, updated_at,
          completion_delivery_state, payload_json)
        VALUES (${id}, ${threadId}, 'run:git-writes', 'node:git-writes', 'custom', 'custom',
          ${origin}, 'completed', 'today', 'pending', ${JSON.stringify(payload)})`;
      yield* command(
        "item:git-writes:commit",
        threadId,
        1,
        JSON.stringify({ input: "git commit -m fix", output: "[fix/x 1234567] fix" }),
      );
      yield* command(
        "item:git-writes:status",
        threadId,
        2,
        JSON.stringify({ input: "git status" }),
      );
      yield* command("item:git-writes:broken", threadId, 3, "{broken git commit");
      yield* command(
        "item:git-writes:push",
        threadId,
        4,
        JSON.stringify({ input: "git push -u origin fix/x", output: longOutput }),
      );
      yield* command(
        "item:git-writes:other-thread",
        otherThreadId,
        5,
        JSON.stringify({ input: "git commit -m other", output: "" }),
      );
      yield* commandTask("subagent:git-writes:task", "app_owned", { command: { cwd: "/repos/b" } });
      yield* commandTask("subagent:git-writes:task-2", "app_owned", {
        command: { cwd: "/repos/b" },
      });
      yield* commandTask("subagent:git-writes:native", "provider_native", {
        command: { cwd: "/repos/native" },
      });

      const writes = yield* store
        .getThreadGitWrites(threadId)
        .pipe(
          Effect.ensuring(
            Effect.orDie(
              Effect.all([
                sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id LIKE 'item:git-writes:%'`,
                sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id LIKE 'subagent:git-writes:%'`,
              ]),
            ),
          ),
        );

      assert.deepStrictEqual(writes, {
        commands: [
          {
            input: "git push -u origin fix/x",
            output: `${"a".repeat(16 * 1024)}\n${"b".repeat(16 * 1024)}`,
          },
          { input: "git commit -m fix", output: "[fix/x 1234567] fix" },
        ],
        commandTaskFolders: ["/repos/b"],
      });
    }),
  );

  it.effect("skips a malformed thread payload when resuming organize-after-run requests", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* addRolledBackRecoveryCandidate("broken-organize-after-run");
      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
      const original = row!.payload_json;
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{broken'
        WHERE thread_id = ${threadId}`;

      const pending = yield* store.listThreadsOrganizingAfterRun().pipe(
        Effect.ensuring(
          Effect.orDie(
            sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${original}
                WHERE thread_id = ${threadId}`,
          ),
        ),
      );
      assert.isFalse(pending.some((entry) => entry.threadId === threadId));
    }),
  );

  // regression: #25157 streamed payloads are not re-parsed to read their indexed timestamps
  it.effect("indexes streamed payload timestamps without parsing the payload JSON", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* addRolledBackRecoveryCandidate("streamed-payload-parse");
      const runId = RunId.make("run:streamed-payload-parse:rolled-back");
      const createdAt = DateTime.makeUnsafe("2026-01-02T03:04:05.006Z");
      const updatedAt = DateTime.makeUnsafe("2026-01-02T03:04:06.007Z");
      const text = "x".repeat(128 * 1024);
      const messageId = MessageId.make("message:streamed-payload-parse");
      const itemId = TurnItemId.make("item:streamed-payload-parse");

      const parsedPayloads = yield* Effect.acquireUseRelease(
        Effect.sync(() => vi.spyOn(JSON, "parse")),
        (parse) =>
          Effect.gen(function* () {
            yield* store.apply({
              id: EventId.make("event:streamed-payload-parse:message"),
              type: "message.updated",
              threadId,
              occurredAt: updatedAt,
              payload: {
                createdBy: "agent",
                creationSource: "server",
                id: messageId,
                threadId,
                runId,
                nodeId: null,
                role: "assistant",
                text,
                attachments: [],
                streaming: true,
                createdAt,
                updatedAt,
              },
            });
            yield* store.apply({
              id: EventId.make("event:streamed-payload-parse:item"),
              type: "turn-item.updated",
              threadId,
              runId,
              occurredAt: updatedAt,
              payload: {
                id: itemId,
                threadId,
                runId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                type: "assistant_message",
                status: "running",
                title: "Assistant",
                messageId,
                text,
                streaming: true,
                startedAt: createdAt,
                completedAt: null,
                updatedAt,
              },
            });
            return parse.mock.calls
              .filter(([json]) => typeof json === "string" && json.includes(text))
              .map(([json]) => (JSON.parse(json) as { readonly id: string }).id);
          }),
        (parse) => Effect.sync(() => parse.mockRestore()),
      );

      assert.deepStrictEqual(parsedPayloads, []);
      assert.deepStrictEqual(
        yield* sql`
          SELECT created_at, updated_at FROM orchestration_v2_projection_messages
          WHERE message_id = ${messageId}
        `,
        [{ created_at: DateTime.formatIso(createdAt), updated_at: DateTime.formatIso(updatedAt) }],
      );
      assert.deepStrictEqual(
        yield* sql`
          SELECT updated_at FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${itemId}
        `,
        [{ updated_at: DateTime.formatIso(updatedAt) }],
      );
    }),
  );

  it.effect(
    "SQL recovery selects unfinished runless native subagents",
    () => runlessNativeSubagentNeedsRecovery,
  );
  it.effect(
    "snapshot reads report a deleted thread as missing",
    () => snapshotsReadDeletedThreadAsMissing,
  );
  it.effect(
    "leaves a delegated chat's provider thread to that chat's own recovery",
    () => delegatedProviderThreadRecoversInItsOwnChat,
  );
  it.effect(
    "worktree lookups list active threads, archived on request, and turns underway, also by account",
    () => threadWorktreePathsIncludeArchivedOnRequest,
  );

  it.effect(
    "keeps restart-cancelled work through a stale run.updated",
    () => restartCancelledWorkSurvivesStaleRunUpdate,
  );
  it.effect("keeps a run's explicit queue marker through a run.updated that omits it", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("explicit-queue-stale-update");
      const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const update = (id: string, payload: typeof run) =>
        store.apply({
          id: EventId.make(`event:explicit-queue-stale-update:${id}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          providerInstanceId,
          occurredAt: now,
          payload,
        });
      yield* update("marked", { ...run, explicitQueue: true });
      yield* update("completed", { ...run, status: "completed", completedAt: now });
      const updated = (yield* store.getThreadProjection(threadId)).runs[0];
      assert.equal(updated?.status, "completed");
      assert.equal(updated?.explicitQueue, true);
    }),
  );
  it.effect("records restart-cancelled work without regressing a run that completed since", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("restart-cancelled-work");
      const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      yield* store.apply({
        id: EventId.make("event:restart-cancelled-work:completed"),
        type: "run.updated",
        threadId,
        runId: run.id,
        providerInstanceId,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      });
      const work = [{ kind: "subagent" as const, label: "Background subagent test" }];
      yield* store.apply({
        id: EventId.make("event:restart-cancelled-work:recorded"),
        type: "run.background-work-cancelled",
        threadId,
        runId: run.id,
        providerInstanceId,
        occurredAt: now,
        payload: { runId: run.id, restartCancelledBackgroundWork: work },
      });
      const recorded = (yield* store.getThreadProjection(threadId)).runs[0];
      assert.equal(recorded?.status, "completed");
      assert.deepEqual(recorded?.restartCancelledBackgroundWork, work);
      const [recovery] = (yield* store.getThreadRecords(threadId, ["runs"], {
        runIds: [run.id],
      })).runs;
      assert.equal(recovery?.status, "completed");
      assert.deepEqual(recovery?.restartCancelledBackgroundWork, work);
    }),
  );
  it.effect("record reads select subagents by id", () => subagentRecordsSelectById);
  it.effect(
    "command reads skip finished leaf nodes of finished runs",
    () => commandReadsSkipSettledLeafNodes,
  );
  it.effect("preserves stored provider usage when a terminal update omits it", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:provider-usage-reload");
      const providerThreadId = ProviderThreadId.make("provider-thread:provider-usage-reload");
      const providerTurnId = ProviderTurnId.make("provider-turn:provider-usage-reload");
      const nodeId = NodeId.make("node:provider-usage-reload");
      const initialUsage = {
        usedTokens: 12_000,
        maxTokens: 200_000,
        inputTokens: 11_000,
        outputTokens: 1_000,
        updatedAt: "2026-08-29T12:00:00.000Z",
      } as const;
      const replacementUsage = {
        usedTokens: 18_000,
        maxTokens: 200_000,
        inputTokens: 16_000,
        outputTokens: 2_000,
        updatedAt: "2026-08-29T12:00:01.000Z",
      } as const;

      yield* projectionStore.apply({
        id: EventId.make("event:provider-usage-reload:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:provider-usage-reload"),
          title: "Provider usage reload",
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

      const providerTurn = {
        id: providerTurnId,
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running" as const,
        startedAt: now,
        completedAt: null,
      };
      yield* projectionStore.apply({
        id: EventId.make("event:provider-usage-reload:running"),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: now,
        payload: { ...providerTurn, tokenUsage: initialUsage },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:provider-usage-reload:completed"),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: now,
        payload: { ...providerTurn, status: "completed", completedAt: now },
      });

      const reloaded = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(reloaded.providerTurns[0]?.tokenUsage, initialUsage);
      assert.strictEqual(reloaded.providerTurns[0]?.status, "completed");

      yield* projectionStore.apply({
        id: EventId.make("event:provider-usage-reload:replacement"),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: now,
        payload: {
          ...providerTurn,
          status: "completed",
          completedAt: now,
          tokenUsage: replacementUsage,
        },
      });

      const replaced = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(replaced.providerTurns[0]?.tokenUsage, replacementUsage);
    }),
  );

  it.effect("reads a fixed SQL turn-item window for long histories and repeated clients", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:bounded-sql-history");
      // The raw SQL edits below stand in for committed writes, which always append a thread event.
      let revision = 0;
      const committed = <A, E, R>(read: Effect.Effect<A, E, R>) =>
        sql`INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`event:bounded-sql-history:revision:${++revision}`}, 'thread', ${threadId}, ${revision},
          'turn-item.updated', ${nowIso}, 'user', '{}', '{}', 2
        )`.pipe(Effect.andThen(read));
      const historyPage = (...args: Parameters<typeof projectionStore.getThreadHistoryPage>) =>
        committed(projectionStore.getThreadHistoryPage(...args));
      yield* projectionStore.apply({
        id: EventId.make("event:bounded-sql-history:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:bounded-sql-history"),
          title: "Bounded SQL history",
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

      for (let ordinal = 1; ordinal <= 1_000; ordinal += 1) {
        const id = `turn-item:bounded-sql-history:${ordinal}`;
        const runId = `run:bounded-sql-history:${ordinal}`;
        const message = ordinal === 1 || ordinal === 1_000;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status,
            requested_at, completed_at, payload_json
          ) VALUES (
            ${runId}, ${threadId}, ${ordinal}, 'codex', NULL, 'completed', ${nowIso}, ${nowIso},
            ${encodeUnknownJsonString({
              id: runId,
              threadId,
              ordinal,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: `message:bounded-sql-history:${ordinal}`,
              rootNodeId: `node:bounded-sql-history:${ordinal}`,
              activeAttemptId: null,
              status: "completed",
              requestedAt: nowIso,
              startedAt: nowIso,
              completedAt: nowIso,
              checkpointId: null,
              contextHandoffId: null,
            })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, ${runId}, NULL, NULL, NULL, NULL, ${ordinal},
            ${message ? "user_message" : "command_execution"}, 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `command ${ordinal}`,
              input: `echo ${ordinal}`,
              output: "ok",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              ...(message
                ? {
                    type: "user_message",
                    createdBy: "user",
                    creationSource: "web",
                    messageId: `message:bounded-sql-history:${ordinal}`,
                    inputIntent: "turn_start",
                    text: `Turn ${ordinal}`,
                    attachments: [],
                  }
                : { type: "command_execution" }),
            })}
          )
        `;
      }

      for (const ordinal of [1, 1_000]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:bounded-sql-history:message:${ordinal}`),
          type: "message.updated",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: MessageId.make(`message:bounded-sql-history:${ordinal}`),
            threadId,
            runId: RunId.make(`run:bounded-sql-history:${ordinal}`),
            nodeId: NodeId.make(`node:bounded-sql-history:${ordinal}`),
            role: "user",
            text: `Turn ${ordinal}`,
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });
      }
      const scopeId = CheckpointScopeId.make("scope:bounded-sql-history:root");
      const baselineId = CheckpointId.make("checkpoint:bounded-sql-history:baseline");
      yield* projectionStore.apply({
        id: EventId.make("event:bounded-sql-history:scope"),
        type: "checkpoint-scope.created",
        threadId,
        occurredAt: now,
        payload: {
          id: scopeId,
          threadId,
          runId: RunId.make("run:bounded-sql-history:1000"),
          nodeId: NodeId.make("node:bounded-sql-history:1000"),
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: "/repo/worktree",
          createdAt: now,
        },
      });
      // A reused root scope can retain its original baseline on a node outside the window.
      yield* projectionStore.apply({
        id: EventId.make("event:bounded-sql-history:baseline"),
        type: "checkpoint.captured",
        threadId,
        occurredAt: now,
        payload: {
          id: baselineId,
          threadId,
          scopeId,
          runId: null,
          nodeId: NodeId.make("node:bounded-sql-history:1"),
          parentCheckpointId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          ref: CheckpointRef.make("refs/t3/bounded-sql-history/0"),
          status: "ready",
          files: [],
          capturedAt: now,
        },
      });

      // A tracked repository's scope names the run that first changed it, here one outside the
      // window, while its newest checkpoint belongs to a run inside it.
      const repositoryScope = {
        id: CheckpointScopeId.make("scope:bounded-sql-history:repository"),
        threadId,
        runId: RunId.make("run:bounded-sql-history:1"),
        nodeId: NodeId.make("node:bounded-sql-history:1"),
        parentScopeId: scopeId,
        providerThreadId: null,
        kind: "manual" as const,
        ordinalWithinParent: 1,
        advancesAppRunCount: false,
        cwd: "/repo/worktree/api",
        label: "api",
        repositoryPath: "/repo/worktree/api",
        createdAt: now,
      };
      const repositoryCheckpointId = CheckpointId.make("checkpoint:bounded-sql-history:repository");
      yield* projectionStore.apply({
        id: EventId.make("event:bounded-sql-history:repository-scope"),
        type: "checkpoint-scope.created",
        threadId,
        occurredAt: now,
        payload: repositoryScope,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:bounded-sql-history:repository-checkpoint"),
        type: "checkpoint.captured",
        threadId,
        occurredAt: now,
        payload: {
          id: repositoryCheckpointId,
          threadId,
          scopeId: repositoryScope.id,
          runId: RunId.make("run:bounded-sql-history:1000"),
          nodeId: NodeId.make("node:bounded-sql-history:1000"),
          parentCheckpointId: null,
          ordinalWithinScope: 1_000,
          appRunOrdinal: null,
          ref: CheckpointRef.make("refs/t3/bounded-sql-history/repository/1000"),
          status: "ready",
          files: [{ path: "src/main.ts", kind: "modified", additions: 1, deletions: 0 }],
          capturedAt: now,
        },
      });

      const snapshots = yield* Effect.all(
        Array.from({ length: 4 }, () =>
          projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 76 }),
        ),
        { concurrency: 4 },
      );
      for (const snapshot of snapshots) {
        assert.lengthOf(snapshot.projection.turnItems, 76);
        assert.lengthOf(snapshot.projection.runs, 76);
        assert.lengthOf(snapshot.projection.visibleTurnItems, 76);
        assert.strictEqual(snapshot.projection.turnItems[0]?.ordinal, 925);
        assert.strictEqual(snapshot.projection.turnItems.at(-1)?.ordinal, 1_000);
        assert.deepEqual(
          snapshot.projection.messages.map((message) => message.id),
          [MessageId.make("message:bounded-sql-history:1000")],
        );
        assert.deepEqual(
          snapshot.projection.checkpointScopes.map((scope) => scope.id),
          [scopeId, repositoryScope.id],
        );
        assert.deepEqual(snapshot.projection.checkpointScopes[1], repositoryScope);
        assert.deepEqual(
          snapshot.projection.checkpoints.map((checkpoint) => checkpoint.id),
          [repositoryCheckpointId, baselineId],
        );
      }
      const humanWindow = () =>
        projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: 77,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        });
      assert.lengthOf(
        (yield* humanWindow()).projection.turnItems,
        THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
      );
      // With the newest user turn 1,000 rows back, the window pages from inside it.
      const setNewestTurnType = (type: "command_execution" | "user_message") => sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = ${type}, payload_json = json_set(payload_json, '$.type', ${type})
        WHERE thread_id = ${threadId} AND ordinal = 1000
      `;
      yield* setNewestTurnType("command_execution");
      assert.lengthOf((yield* humanWindow()).projection.turnItems, 77);
      yield* setNewestTurnType("user_message");

      // Fewer than 75 rows still need a byte pass after materializing wire payloads.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'assistant_message', payload_json = json_set(payload_json,
          '$.type', 'assistant_message', '$.text', ${"x".repeat(40_000)},
          '$.messageId', turn_item_id, '$.streaming', json('false'))
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 2 AND 70
      `;
      const byteCursor = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("turn-item:bounded-sql-history:71"),
        position: 70,
      });
      const bytePage = yield* historyPage(threadId, byteCursor);
      assert.isAbove(bytePage.items.length, 0);
      assert.isBelow(bytePage.items.length, 70);
      assert.isAtMost(
        Buffer.byteLength(JSON.stringify(bytePage.items), "utf8"),
        THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
      );
      const byteIds = bytePage.items.map((row) => String(row.sourceItemId));
      let byteNext = bytePage.nextCursor;
      for (let pages = 0; byteNext !== null; pages += 1) {
        assert.isBelow(pages, 70);
        const page = yield* historyPage(threadId, byteNext);
        assert.isAbove(page.items.length, 0);
        byteIds.unshift(...page.items.map((row) => String(row.sourceItemId)));
        byteNext = page.nextCursor;
      }
      assert.deepEqual(
        byteIds,
        Array.from({ length: 70 }, (_, index) => `turn-item:bounded-sql-history:${index + 1}`),
      );

      // Selected message reads recover ordinals for only the loaded messages, while 69
      // unloaded assistant messages remain in the thread's history.
      const firstMessageId = MessageId.make("message:bounded-sql-history:1");
      const lastMessageId = MessageId.make("message:bounded-sql-history:1000");
      const insertMessageItem = (
        suffix: string,
        itemThreadId: string,
        ordinal: number,
        messageId: string | null | undefined,
      ) => sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${`turn-item:bounded-sql-history:ordinal-${suffix}`}, ${itemThreadId}, NULL, NULL, NULL,
          NULL, NULL, ${ordinal}, 'user_message', 'completed', ${nowIso},
          ${encodeUnknownJsonString({ messageId })}
        )
      `;
      yield* insertMessageItem("duplicate", threadId, 0, lastMessageId);
      yield* insertMessageItem(
        "other-thread",
        "thread:bounded-sql-history:other",
        -1,
        firstMessageId,
      );
      yield* insertMessageItem("null-id", threadId, -2, null);
      yield* insertMessageItem("missing-id", threadId, -3, undefined);
      const absentMessageId = MessageId.make("message:bounded-sql-history:absent");
      const messageReadTrace = traceSqlStatements();
      const selected = yield* projectionStore
        .getMessagesById(threadId, [firstMessageId, lastMessageId, firstMessageId, absentMessageId])
        .pipe(Effect.withTracer(messageReadTrace.tracer));
      assert.isFalse(messageReadTrace.statements.some((query) => query.includes("turn_items")));
      assert.equal(selected.size, 2);
      assert.equal(selected.get(firstMessageId)?.id, firstMessageId);
      assert.equal(selected.get(lastMessageId)?.id, lastMessageId);
      assert.isFalse(selected.has(absentMessageId));
      assert.equal((yield* projectionStore.getMessagesById(threadId, [])).size, 0);
      assert.equal(
        (yield* projectionStore.getMessagesById(ThreadId.make("other-thread"), [firstMessageId]))
          .size,
        0,
      );
      const readMessageIds = (filter?: ProjectionStore.ProjectionRecordFilter) =>
        projectionStore
          .getThreadRecords(threadId, ["messages"], filter)
          .pipe(Effect.map(({ messages }) => messages.map((message) => message.id)));
      const canonical = yield* projectionStore.getThreadRecords(threadId, ["messages"]);
      for (const message of canonical.messages) assert.deepEqual(selected.get(message.id), message);
      assert.deepEqual(yield* readMessageIds(), [lastMessageId, firstMessageId]);
      assert.deepEqual(yield* readMessageIds({ messageRoles: ["user", "assistant"] }), [
        lastMessageId,
        firstMessageId,
      ]);
      for (const filter of [
        {
          messageIds: [
            firstMessageId,
            lastMessageId,
            MessageId.make("message:bounded-sql-history:absent"),
          ],
        },
        { messageRoles: ["user" as const] },
        {
          messageRunIds: [
            RunId.make("run:bounded-sql-history:1"),
            RunId.make("run:bounded-sql-history:1000"),
          ],
        },
      ]) {
        assert.deepEqual(yield* readMessageIds(filter), [lastMessageId, firstMessageId]);
      }
      assert.deepEqual(yield* readMessageIds({ messageIds: [] }), []);
      assert.deepEqual(yield* readMessageIds({ messageIds: [firstMessageId] }), [firstMessageId]);
      yield* sql`
        DELETE FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id LIKE 'turn-item:bounded-sql-history:ordinal-%'
      `;

      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 2 AND 70
      `;

      // A targeted page that needs more than 20 human turns must still reach its target
      // after the byte pass re-bounds it.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'user_message', payload_json = json_set(payload_json,
          '$.type', 'user_message', '$.createdBy', 'user', '$.creationSource', 'web',
          '$.inputIntent', 'turn_start', '$.messageId', turn_item_id, '$.text', 'Turn',
          '$.attachments', json('[]'))
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 600 AND 624
      `;
      const targetedPage = yield* historyPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("turn-item:bounded-sql-history:625"),
          position: 624,
        }),
        "turn-item:bounded-sql-history:600",
      );
      assert.strictEqual(
        String(targetedPage.items[0]?.sourceItemId),
        "turn-item:bounded-sql-history:600",
      );
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 600 AND 624
      `;

      // A turn split by the row budget keeps an interrupt result's request on the same page.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET run_id = 'run:bounded-sql-history:500',
          type = CASE ordinal WHEN 500 THEN 'run_interrupt_request' ELSE 'run_interrupt_result' END,
          payload_json = json_set(payload_json,
            '$.runId', 'run:bounded-sql-history:500', '$.message', 'Stop',
            '$.type', CASE ordinal WHEN 500 THEN 'run_interrupt_request' ELSE 'run_interrupt_result' END)
        WHERE thread_id = ${threadId} AND ordinal IN (500, 580)
      `;
      const interruptPage = yield* historyPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("turn-item:bounded-sql-history:590"),
          position: 589,
        }),
      );
      const interruptIds = interruptPage.items.map((row) => String(row.sourceItemId));
      assert.include(interruptIds, "turn-item:bounded-sql-history:580");
      assert.include(interruptIds, "turn-item:bounded-sql-history:500");
      assert.notInclude(interruptIds, "turn-item:bounded-sql-history:501");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET run_id = 'run:bounded-sql-history:' || ordinal, type = 'command_execution',
          payload_json = json_set(payload_json,
            '$.runId', 'run:bounded-sql-history:' || ordinal, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal IN (500, 580)
      `;

      // A settled subagent of an old run is outside the window; its page carries its record.
      const subagentId = NodeId.make("node:bounded-sql-history:subagent");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'subagent', payload_json = json_set(payload_json,
          '$.type', 'subagent', '$.subagentId', ${subagentId}, '$.origin', 'provider_native',
          '$.driver', ${driver}, '$.providerInstanceId', ${providerInstanceId},
          '$.childThreadId', json('null'), '$.prompt', 'Look', '$.result', 'Done')
        WHERE thread_id = ${threadId} AND ordinal = 580
      `;
      yield* projectionStore.apply({
        id: EventId.make("event:bounded-sql-history:subagent"),
        type: "subagent.updated",
        threadId,
        nodeId: subagentId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: subagentId,
          threadId,
          runId: RunId.make("run:bounded-sql-history:580"),
          parentNodeId: NodeId.make("node:bounded-sql-history:580"),
          origin: "provider_native",
          createdBy: "agent",
          driver,
          providerInstanceId,
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Look",
          title: "Old child",
          model: "claude-haiku-4-5-20251001",
          status: "completed",
          result: "Done",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      });
      assert.deepEqual(
        (yield* projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 76 })).projection
          .subagents,
        [],
      );
      const subagentPage = yield* historyPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("turn-item:bounded-sql-history:590"),
          position: 589,
        }),
      );
      assert.deepEqual(
        subagentPage.subagents?.map((agent) => [agent.id, agent.model]),
        [[subagentId, "claude-haiku-4-5-20251001"]],
      );
      yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = ${subagentId}`;
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal = 580
      `;

      // Older pages and timeline pages read the rows near the page, not the whole history. A
      // full index that another read left cached gives the same page.
      const pageStatements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const recordPageStatements = <A, E, R>(read: Effect.Effect<A, E, R>) =>
        committed(
          read.pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              pageStatements.push(statement.compile());
              return Effect.succeed(statement);
            }),
          ),
        );
      const olderCursor = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("turn-item:bounded-sql-history:990"),
        position: 989,
      });
      const ordinalsFrom = (first: number, length: number) =>
        Array.from({ length }, (_, index) => first + index);
      for (const workMode of [undefined, "deferred"] as const) {
        const read = (throughEntryId?: string) =>
          projectionStore.getThreadHistoryPage(
            threadId,
            olderCursor,
            throughEntryId,
            false,
            workMode,
          );
        const page = yield* recordPageStatements(read());
        assert.deepEqual(
          page.items.map((row) => row.item.ordinal),
          ordinalsFrom(915, 75),
        );
        assert.strictEqual(decodeThreadHistoryCursor(page.nextCursor!).p, 914);
        // A jump to an entry reads the full index and leaves it cached. With work, it looks for
        // inline output only in its page's runs, not in a run after its cursor.
        const scannedRuns: Array<string> = [];
        yield* read("turn-item:bounded-sql-history:950").pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            const [query, params] = statement.compile();
            if (query.includes("item.inline_work_output = 1")) scannedRuns.push(String(params[0]));
            return Effect.succeed(statement);
          }),
        );
        assert.deepEqual(
          [
            scannedRuns.length,
            scannedRuns.some((runs) => runs.includes('"run:bounded-sql-history:950"')),
            scannedRuns.some((runs) => runs.includes('"run:bounded-sql-history:995"')),
          ],
          workMode === undefined ? [0, false, false] : [1, true, false],
        );
        assert.deepEqual(yield* read(), page);
      }
      for (const [view, ordinals] of [
        ["activity", ordinalsFrom(902, 20)],
        ["messages", [1000]],
      ] as const) {
        const read = projectionStore.getTimelinePage(threadId, {
          afterPosition: 900,
          limit: 20,
          view,
        });
        const page = yield* recordPageStatements(read);
        assert.deepEqual(
          page.items.map((row) => [row.item.ordinal, row.position]),
          ordinals.map((ordinal) => [ordinal, ordinal - 1]),
        );
        assert.strictEqual(page.totalItems, 1000);
        // An attachment lookup reads the full index and leaves it cached.
        yield* projectionStore.getTimelinePage(threadId, { attachmentId: "absent", limit: 1 });
        assert.deepEqual(yield* read, page);
      }
      {
        const pagePath = "file:/history-page-steps?vfs=memdb";
        using copy = new NodeSqlite.DatabaseSync(pagePath);
        yield* sql`VACUUM INTO ${pagePath}`;
        // Only statements that count positions may grow with the history, and those read an
        // index alone. Every other statement costs the same when the rows below the page are gone.
        const countsPositions = ([query]: readonly [string, ReadonlyArray<unknown>]) =>
          /COUNT\(\*\)|OFFSET/.test(query);
        for (const [query, params] of pageStatements.filter(countsPositions)) {
          const plan = copy
            .prepare(`EXPLAIN QUERY PLAN ${query}`)
            .all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>))
            .map((row) => String(row.detail))
            .filter((detail) => detail.includes("orchestration_v2_projection_turn_items"));
          assert.isTrue(
            plan.every((detail) => detail.includes("COVERING INDEX")),
            `${query}\n${plan.join("\n")}`,
          );
        }
        const rowReads = pageStatements.filter((statement) => !countsPositions(statement));
        const rowReadSteps = () =>
          rowReads.reduce((steps, [query, params]) => {
            const statement = copy.prepare(query);
            statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
            return steps + statement.stat("vmStep");
          }, 0);
        const fullSteps = rowReadSteps();
        assert.isAbove(fullSteps, 0);
        copy.exec(
          "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 2 AND 400",
        );
        assert.isAtMost(fullSteps, rowReadSteps() * 1.1);
      }
      // Rows that a rolled-back run hides below the page still shift every position above them.
      const setOldRunStatus = (status: "rolled_back" | "completed") => sql`
        UPDATE orchestration_v2_projection_runs
        SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status})
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 100 AND 109`;
      yield* setOldRunStatus("rolled_back");
      const shiftedPage = yield* historyPage(threadId, olderCursor);
      assert.strictEqual(decodeThreadHistoryCursor(shiftedPage.nextCursor!).p, 904);
      const shiftedTimeline = yield* committed(
        projectionStore.getTimelinePage(threadId, {
          afterPosition: 900,
          limit: 1,
          view: "activity",
        }),
      );
      assert.deepEqual(
        [shiftedTimeline.totalItems, shiftedTimeline.items[0]?.item.ordinal],
        [990, 912],
      );
      yield* setOldRunStatus("completed");

      const retainedRequestPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        WITH selected AS (
          SELECT run_id, type
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
          ORDER BY ordinal DESC, turn_item_id DESC
          LIMIT 77
        )
        SELECT request.payload_json
        FROM orchestration_v2_projection_turn_items AS request
        WHERE request.run_id IN (
            SELECT run_id FROM selected
            WHERE type = 'run_interrupt_result' AND run_id IS NOT NULL
          )
          AND request.type = 'run_interrupt_request'
      `;
      assert.isTrue(
        retainedRequestPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_turn_items_run_ordinal_idx"),
        ),
      );

      const older = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: 76,
        anchorItemId: TurnItemId.make("turn-item:bounded-sql-history:925"),
      });
      assert.lengthOf(older.projection.turnItems, 76);
      assert.lengthOf(older.projection.runs, 76);
      assert.strictEqual(older.projection.turnItems[0]?.ordinal, 850);
      assert.strictEqual(older.projection.turnItems.at(-1)?.ordinal, 925);

      const itemId = TurnItemId.make("turn-item:bounded-sql-history:925");
      const stored = yield* projectionStore.getTurnItem({ threadId, itemId });
      assert.strictEqual(stored?.type === "command_execution" ? stored.output : undefined, "ok");
      assert.isNull(
        yield* projectionStore.getTurnItem({ threadId: ThreadId.make("thread:other"), itemId }),
      );

      const autoOwner = RunId.make("run:bounded-sql-history:1");
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json =
        json_set(payload_json, '$.autoRouteOwnerRunId', ${autoOwner}) WHERE thread_id = ${threadId}`;
      const withOwner = yield* projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 2 });
      assert.deepEqual(
        withOwner.projection.runs.map((run) => run.ordinal),
        [1, 999, 1000],
      );
      assert.deepEqual(
        withOwner.projection.turnItems.map((item) => item.ordinal),
        [999, 1000],
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json =
        json_remove(payload_json, '$.autoRouteOwnerRunId') WHERE thread_id = ${threadId}`;

      const sqlPageLimit = THREAD_HISTORY_PAGE_POLICY.maxItems + 2;
      const initialSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      });
      const initialPage = buildBoundedThreadProjection({
        projection: initialSnapshot.projection,
        snapshotSequence: initialSnapshot.snapshotSequence,
      });
      const loadedIds = initialPage.projection.visibleTurnItems.map((row) =>
        String(row.sourceItemId),
      );
      let cursor = initialPage.historyCursor;
      let pageCount = 1;
      while (cursor !== null) {
        const anchorItemId = TurnItemId.make(decodeThreadHistoryCursor(cursor).si);
        const snapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 20,
          anchorItemId,
        });
        assert.isAtMost(
          snapshot.projection.visibleTurnItems.length,
          THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
        );
        const page = selectHistoryPageFromCursor({
          items: snapshot.projection.visibleTurnItems,
          cursor,
          snapshotSequence: snapshot.snapshotSequence,
        });
        loadedIds.push(...page.items.map((row) => String(row.sourceItemId)));
        pageCount += 1;
        cursor = page.nextCursor;
      }

      assert.isAtLeast(pageCount, 3);
      assert.lengthOf(loadedIds, 1_000);
      assert.strictEqual(new Set(loadedIds).size, 1_000);
      assert.deepEqual(
        loadedIds.toSorted(
          (left, right) => Number(left.split(":").at(-1)) - Number(right.split(":").at(-1)),
        ),
        Array.from({ length: 1_000 }, (_, index) => `turn-item:bounded-sql-history:${index + 1}`),
      );

      yield* setNewestTurnType("command_execution");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET run_id = 'run:bounded-sql-history:1',
          payload_json = json_set(payload_json, '$.runId', 'run:bounded-sql-history:1')
        WHERE thread_id = ${threadId}
      `;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET ordinal = 1000,
        payload_json = json_set(payload_json, '$.ordinal', 1000)
        WHERE thread_id = ${threadId} AND ordinal = 999`;
      const promptId = TurnItemId.make("turn-item:bounded-sql-history:1");
      const { statements: deferredStatements, tracer: deferredTracer } = traceSqlStatements();
      const deferred = yield* projectionStore
        .getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 10,
          deferWork: true,
        })
        .pipe(Effect.withTracer(deferredTracer));
      const deferredQuery = deferredStatements.find((statement) =>
        statement.includes("blocked_runs AS MATERIALIZED"),
      );
      assert.isDefined(deferredQuery);
      const deferredPlan = yield* sql.unsafe<{
        readonly id: number;
        readonly parent: number;
        readonly detail: string;
      }>(`EXPLAIN QUERY PLAN ${deferredQuery}`);
      const blockedRunsPlan = deferredPlan.find((row) => row.detail === "MATERIALIZE blocked_runs");
      assert.isDefined(blockedRunsPlan);
      const blockedLookup = deferredPlan.find(
        (row) => row.parent === blockedRunsPlan!.id && row.detail.startsWith("SEARCH "),
      );
      assert.include(blockedLookup?.detail ?? "", "run_id=?");
      assert.lengthOf(deferred.projection.visibleTurnItems, 3);
      assert.strictEqual(deferred.projection.visibleTurnItems[0]?.sourceItemId, promptId);
      const anchor = deferred.projection.visibleTurnItems[1]!;
      assert.strictEqual(anchor.item.deferredWork?.itemCount, 999);
      const workIds = new Set<TurnItemId>();
      let workCursor: string | null = anchor.item.deferredWork!.cursor;
      for (let pages = 0; workCursor !== null; pages += 1) {
        assert.isBelow(pages, 20);
        const page: OrchestrationV2ThreadHistoryPage = yield* historyPage(
          threadId,
          workCursor,
          anchor.sourceItemId,
          false,
          "work",
        );
        assert.isAtMost(page.items.length, 75);
        for (const row of page.items) workIds.add(row.sourceItemId);
        workCursor = page.nextCursor;
      }
      assert.strictEqual(workIds.size, 999);
      const secondItemId = TurnItemId.make("turn-item:bounded-sql-history:2");
      const secondItem = {
        id: secondItemId,
        threadId,
        runId: (yield* projectionStore.getTurnItem({ threadId, itemId: secondItemId }))!.runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed" as const,
        title: "command 2",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      const writeSecondItem = (item: OrchestrationV2TurnItem) =>
        projectionStore.apply({
          id: EventId.make(`event:bounded-sql-history:item-2:${item.type}`),
          type: "turn-item.updated",
          threadId,
          runId: secondItem.runId ?? undefined,
          driver,
          occurredAt: now,
          payload: item,
        });
      for (const inline of [
        { toolName: "t3-code.delegate_task" },
        { toolName: "mcp__t3_code__delegate_task" },
        { toolName: "mcp__docs__search", output: { next: "Delegate-Task" } },
        { toolName: "view_image", viewedImagePath: "/repo/screenshot.png" },
        { toolName: "mcp__docs__chart", output: { [MCP_APP_OUTPUT_KEY]: { uri: "ui://chart" } } },
        { toolName: "mcp__t3-code__send_to_user" },
        // OpenCode Code Mode reports a nested send_to_user call as one `execute` item.
        { toolName: "execute", output: JSON.stringify({ sentMessage: "Draft" }) },
      ]) {
        yield* writeSecondItem({
          ...secondItem,
          type: "dynamic_tool",
          input: {},
          ...inline,
        });
        const window = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 10,
          deferWork: true,
        });
        assert.isUndefined(
          window.projection.visibleTurnItems.find((row) => row.item.ordinal === 2)?.item
            .deferredWork,
        );
        assert.strictEqual(
          window.projection.visibleTurnItems.find((row) => row.item.deferredWork)?.item.ordinal,
          3,
        );
        const newestCursor = encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "turn-item:bounded-sql-history:1000",
          position: 1000,
        });
        const page = yield* historyPage(threadId, newestCursor, undefined, false, "deferred");
        assert.isUndefined(page.items.find((row) => row.item.ordinal === 2)?.item.deferredWork);
        // A page that reads the full index, as a jump to an entry does, looks for inline output
        // only in its own runs.
        const pageRead = traceSqlStatements();
        yield* historyPage(
          threadId,
          newestCursor,
          "turn-item:bounded-sql-history:2",
          false,
          "deferred",
        ).pipe(Effect.withTracer(pageRead.tracer));
        const payloadScans = pageRead.statements.filter((statement) =>
          statement.includes("item.inline_work_output = 1"),
        );
        assert.lengthOf(payloadScans, 1);
        assert.include(payloadScans[0], "item.run_id IS json_extract(wanted.value, '$.id')");
      }
      // Until its run is scanned, a cursor on inline output is hidden inside a work group.
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'dynamic_tool',
        payload_json = json_set(payload_json, '$.type', 'dynamic_tool', '$.toolName', 't3-code.delegate_task'),
        inline_work_output = 1 WHERE thread_id = ${threadId} AND ordinal = 4`;
      const sharedRunId = "run:bounded-sql-history:1";
      // A work page of rows that have no run leaves their inline output out too.
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = NULL
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 3 AND 6`;
      const runlessWork = yield* historyPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "turn-item:bounded-sql-history:6",
          position: 6,
          inclusive: true,
        }),
        "turn-item:bounded-sql-history:3",
        false,
        "work",
      );
      assert.deepEqual(
        runlessWork.items.map((row) => row.item.ordinal),
        [3, 5, 6],
      );
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = ${sharedRunId}
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 3 AND 6`;
      // A stale position selects from the cursor row itself, or from more than a page after it
      // once the later rows are another run's and cannot fold.
      for (const [position, laterStatus, laterRun] of [
        [0, "completed", sharedRunId],
        [999, "running", "run:bounded-sql-history:300"],
      ] as const) {
        yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = ${laterStatus},
          run_id = ${laterRun},
          payload_json = json_set(payload_json, '$.status', ${laterStatus}, '$.runId', ${laterRun})
          WHERE thread_id = ${threadId} AND ordinal >= 300`;
        const beforeInlineOutput = yield* historyPage(
          threadId,
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: threadId,
            sourceItemId: "turn-item:bounded-sql-history:4",
            position,
          }),
          undefined,
          false,
          "deferred",
        );
        assert.deepEqual(
          beforeInlineOutput.items.map((row) => row.item.ordinal),
          [1, 2, 3],
        );
      }
      // A cursor whose row is gone falls back to its position. Inline output between the page
      // and that position can belong to a run with no other row there.
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET status = CASE WHEN ordinal <= 700 THEN 'running' ELSE 'completed' END,
          run_id = CASE WHEN ordinal <= 700 THEN 'run:bounded-sql-history:300' ELSE ${sharedRunId} END,
          payload_json = json_set(payload_json,
            '$.status', CASE WHEN ordinal <= 700 THEN 'running' ELSE 'completed' END,
            '$.runId', CASE WHEN ordinal <= 700 THEN 'run:bounded-sql-history:300' ELSE ${sharedRunId} END)
        WHERE thread_id = ${threadId} AND ordinal >= 100`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'dynamic_tool',
        payload_json = json_set(payload_json, '$.type', 'dynamic_tool', '$.toolName', 't3-code.delegate_task'),
        inline_work_output = 1 WHERE thread_id = ${threadId} AND ordinal = 720`;
      const beforeMissingCursor = yield* historyPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "turn-item:bounded-sql-history:gone",
          position: 800,
        }),
        undefined,
        false,
        "deferred",
      );
      assert.strictEqual(beforeMissingCursor.items.at(-1)?.item.ordinal, 720);
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'completed',
        run_id = ${sharedRunId},
        payload_json = json_set(payload_json, '$.status', 'completed', '$.runId', ${sharedRunId})
        WHERE thread_id = ${threadId} AND ordinal >= 100`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'command_execution',
        payload_json = json_set(payload_json, '$.type', 'command_execution'), inline_work_output = 0
        WHERE thread_id = ${threadId} AND ordinal IN (4, 720)`;
      yield* writeSecondItem({
        ...secondItem,
        type: "command_execution",
        input: "echo 2",
        output: "ok",
        exitCode: 0,
      });
      for (const [ordinal, status] of [
        [0, "completed"],
        [1, "superseded"],
        [2, "running"],
      ] as const) {
        const attempt = {
          id: `attempt:bounded-sql-history:${ordinal}`,
          runId: sharedRunId,
          attemptOrdinal: ordinal + 1,
          rootNodeId: `node:bounded-sql-history:attempt-${ordinal === 0 ? 1 : ordinal}`,
          providerInstanceId,
          providerThreadId: "provider-thread:bounded-sql-history",
          providerTurnId: null,
          reason: ordinal === 1 ? "initial" : "steering_restart",
          status,
          startedAt: nowIso,
          completedAt: status === "superseded" ? nowIso : null,
        };
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
          (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json)
          VALUES (${attempt.id}, ${threadId}, ${sharedRunId}, ${attempt.attemptOrdinal}, ${attempt.rootNodeId}, ${providerInstanceId}, ${providerInstanceId}, ${attempt.providerThreadId}, NULL, ${status}, ${encodeUnknownJsonString(attempt)})`;
      }
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET node_id = CASE WHEN ordinal < 990 AND ordinal <> 10 THEN 'node:bounded-sql-history:attempt-1' ELSE 'node:bounded-sql-history:attempt-2' END,
          payload_json = json_set(payload_json, '$.nodeId', CASE WHEN ordinal < 990 AND ordinal <> 10 THEN 'node:bounded-sql-history:attempt-1' ELSE 'node:bounded-sql-history:attempt-2' END)
        WHERE thread_id = ${threadId}`;
      for (const status of ["completed", "running"]) {
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = ${status},
          payload_json = json_set(payload_json, '$.status', ${status}) WHERE run_id = ${sharedRunId}`;
        const window = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 10,
          deferWork: true,
        });
        const oldWork = window.projection.visibleTurnItems.find((row) => row.item.deferredWork);
        assert.strictEqual(oldWork?.item.deferredWork?.itemCount, 987);
        // A jump to an entry reads the full index, which folds the same group.
        const jump = yield* historyPage(
          threadId,
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: threadId,
            sourceItemId: "turn-item:bounded-sql-history:1000",
            position: 1000,
          }),
          oldWork!.sourceItemId,
          false,
          "deferred",
        );
        assert.strictEqual(
          jump.items.find((row) => row.item.deferredWork)?.item.deferredWork?.itemCount,
          987,
        );
        let cursor: string | null = oldWork!.item.deferredWork!.cursor;
        const loaded = new Set<TurnItemId>();
        for (let pages = 0; cursor !== null; pages += 1) {
          assert.isBelow(pages, 20);
          const page: OrchestrationV2ThreadHistoryPage = yield* historyPage(
            threadId,
            cursor,
            oldWork!.sourceItemId,
            false,
            "work",
          );
          for (const row of page.items) loaded.add(row.sourceItemId);
          cursor = page.nextCursor;
        }
        assert.strictEqual(loaded.size, 987);
        assert.isFalse(loaded.has(TurnItemId.make("turn-item:bounded-sql-history:10")));
      }
      yield* sql`DELETE FROM orchestration_v2_projection_run_attempts WHERE thread_id = ${threadId}`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed',
        payload_json = json_set(payload_json, '$.status', 'completed') WHERE run_id = ${sharedRunId}`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET node_id = NULL,
        payload_json = json_set(payload_json, '$.nodeId', NULL) WHERE thread_id = ${threadId}`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = NULL,
        payload_json = json_set(payload_json, '$.runId', NULL)
        WHERE thread_id = ${threadId} AND ordinal > 1 AND ordinal < 851`;
      const inlineWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      assert.isFalse(inlineWindow.projection.visibleTurnItems.some((row) => row.item.deferredWork));
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = ${sharedRunId},
        payload_json = json_set(payload_json, '$.runId', ${sharedRunId})
        WHERE thread_id = ${threadId} AND ordinal = 850`;
      const deferredWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      assert.isTrue(
        deferredWindow.projection.visibleTurnItems.some(
          (row) => row.item.deferredWork?.itemCount === 151,
        ),
      );
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET run_id = 'run:bounded-sql-history:1',
          payload_json = json_set(payload_json, '$.runId', 'run:bounded-sql-history:1')
        WHERE thread_id = ${threadId}`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET ordinal = 999,
        payload_json = json_set(payload_json, '$.ordinal', 999)
        WHERE turn_item_id = 'turn-item:bounded-sql-history:999'`;
      // Work folded below the newest 502 visible rows still counts its whole group, so the
      // 100 commands after the messages stay hidden in the 398-item group.
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'assistant_message',
        payload_json = json_set(payload_json, '$.type', 'assistant_message', '$.text', 'Working',
          '$.messageId', turn_item_id, '$.streaming', json('false'))
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 300 AND 899`;
      const straddledWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      const straddledOrdinals = [
        ...Array.from({ length: sqlPageLimit }, (_, index) => 900 - sqlPageLimit + index),
        1000,
      ];
      assert.deepEqual(
        straddledWindow.projection.turnItems.map((item) => item.ordinal),
        straddledOrdinals,
      );
      // A run that starts with work (a wake) has no segment start, so the group begins at its first item.
      const moveFirstItemToRun = (runId: string) => sql`
        UPDATE orchestration_v2_projection_turn_items SET run_id = ${runId},
          payload_json = json_set(payload_json, '$.runId', ${runId})
        WHERE thread_id = ${threadId} AND ordinal = 1`;
      yield* moveFirstItemToRun("run:bounded-sql-history:2");
      const wakeWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      assert.deepEqual(
        wakeWindow.projection.turnItems.map((item) => item.ordinal),
        straddledOrdinals,
      );
      yield* moveFirstItemToRun(sharedRunId);
      // A failed error below the tail still blocks folding for its run. Only the SQL columns
      // change; the row sits below the window, so its payload is never decoded.
      // A steer at 100 starts a later segment, so the error sits below the scan start too.
      const setItem = (ordinal: number, type: string, status: string) => sql`
        UPDATE orchestration_v2_projection_turn_items SET type = ${type}, status = ${status}
        WHERE thread_id = ${threadId} AND ordinal = ${ordinal}`;
      yield* setItem(100, "user_message", "completed");
      yield* setItem(2, "error", "failed");
      const blockedWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      assert.isFalse(
        blockedWindow.projection.visibleTurnItems.some((row) => row.item.deferredWork),
      );
      assert.deepEqual(
        blockedWindow.projection.turnItems.map((item) => item.ordinal),
        Array.from({ length: sqlPageLimit }, (_, index) => 1001 - sqlPageLimit + index),
      );
      yield* setItem(2, "command_execution", "completed");
      yield* setItem(100, "command_execution", "completed");
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'command_execution',
        payload_json = json_set(payload_json, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 300 AND 899`;

      // Runless rows below a run that starts after the newest 502 visible rows stay in the window.
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET run_id = CASE WHEN ordinal > 990 THEN 'run:bounded-sql-history:991' END,
          type = CASE WHEN ordinal = 991 THEN 'user_message' ELSE 'assistant_message' END,
          payload_json = CASE WHEN ordinal = 991
            THEN json_set(payload_json, '$.type', 'user_message', '$.runId', 'run:bounded-sql-history:991',
              '$.createdBy', 'user', '$.creationSource', 'web', '$.inputIntent', 'turn_start',
              '$.messageId', turn_item_id, '$.text', 'Turn 991', '$.attachments', json('[]'))
            ELSE json_set(payload_json, '$.type', 'assistant_message',
              '$.runId', CASE WHEN ordinal > 990 THEN 'run:bounded-sql-history:991' END,
              '$.text', 'Working', '$.messageId', turn_item_id, '$.streaming', json('false'))
          END
        WHERE thread_id = ${threadId} AND ordinal > 1`;
      const windowStatements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const runlessWindow = yield* projectionStore
        .getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 10,
          deferWork: true,
        })
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            windowStatements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
      // The window read must not grow with history below the newest visible rows. VM steps are
      // deterministic; reading the whole history here cost 65% more steps.
      const copyPath = "file:/thread-window-steps?vfs=memdb";
      {
        using copy = new NodeSqlite.DatabaseSync(copyPath);
        yield* sql`VACUUM INTO ${copyPath}`;
        assert.isNotEmpty(windowStatements);
        const windowSteps = () =>
          windowStatements.reduce((steps, [query, params]) => {
            const statement = copy.prepare(query);
            statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
            return steps + statement.stat("vmStep");
          }, 0);
        const fullSteps = windowSteps();
        assert.isAbove(fullSteps, 0);
        copy.exec(
          "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 2 AND 498",
        );
        assert.isAtMost(fullSteps, windowSteps() * 1.1);
      }
      assert.deepEqual(
        runlessWindow.projection.turnItems.map((item) => item.ordinal),
        Array.from({ length: THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT }, (_, index) => 499 + index),
      );
      const runlessPage = buildBoundedThreadProjection({
        projection: runlessWindow.projection,
        snapshotSequence: runlessWindow.snapshotSequence,
      });
      assert.isTrue(runlessPage.hasMoreHistory);
      assert.isNotNull(runlessPage.historyCursor);
      // Limits SQLite reads differently from `tailRows` skip the tail bound and match main.
      const windowOrdinalCount = (rowLimit: number) =>
        projectionStore
          .getThreadSnapshotWindow(threadId, { rowLimit, userTurnLimit: 10, deferWork: true })
          .pipe(Effect.map((window) => window.projection.turnItems.length));
      assert.strictEqual(yield* windowOrdinalCount(502.5), THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT);
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_set(payload_json, '$.inputIntent', 'steer')
        WHERE thread_id = ${threadId} AND ordinal = 991`;
      assert.strictEqual(yield* windowOrdinalCount(-1), 1000);
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = ${sharedRunId},
        type = 'command_execution',
        payload_json = json_set(payload_json, '$.type', 'command_execution', '$.runId', ${sharedRunId})
        WHERE thread_id = ${threadId} AND ordinal > 1`;
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal = 1
      `;
      const backgroundWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      assert.lengthOf(backgroundWindow.projection.visibleTurnItems, sqlPageLimit);
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'user_message', payload_json = json_set(payload_json, '$.type', 'user_message')
        WHERE thread_id = ${threadId} AND ordinal = 1
      `;
      // A running run folds nothing, so its newest rows are the window. Reading them must not
      // walk the rest of the turn: 999 commands here, tens of thousands after a day of work.
      const setSharedRunStatus = (status: "running" | "completed") => sql`
        UPDATE orchestration_v2_projection_runs
        SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status})
        WHERE run_id = ${sharedRunId}`;
      yield* setSharedRunStatus("running");
      // Another thread's rows that carry this run's id must not count toward the tail.
      const foreignThreadId = "thread:bounded-sql-history:foreign";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        )
        SELECT turn_item_id || ':foreign', ${foreignThreadId}, run_id, NULL, NULL, NULL,
          NULL, ordinal + 5000, type, status, updated_at, payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND ordinal > 400`;
      const liveStatements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const liveWindow = yield* projectionStore
        .getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 10,
          deferWork: true,
        })
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            liveStatements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
      assert.deepEqual(
        liveWindow.projection.turnItems.map((item) => item.ordinal),
        Array.from({ length: sqlPageLimit }, (_, index) => 1001 - sqlPageLimit + index),
      );
      {
        const livePath = "file:/thread-window-live-steps?vfs=memdb";
        using copy = new NodeSqlite.DatabaseSync(livePath);
        yield* sql`VACUUM INTO ${livePath}`;
        const liveSteps = (statements = liveStatements) =>
          statements.reduce((steps, [query, params]) => {
            const statement = copy.prepare(query);
            statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
            return steps + statement.stat("vmStep");
          }, 0);
        const deleteOrdinals = (from: number, to: number) =>
          copy.exec(
            `DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN ${from} AND ${to}`,
          );
        // Nothing below the newest 502 rows is read to find the tail.
        const fullSteps = liveSteps();
        assert.isAbove(fullSteps, 0);
        deleteOrdinals(2, 498);
        assert.isAtMost(fullSteps, liveSteps() * 1.1);
        // The rows themselves are read only from the newest page, not from all 502.
        const rowStatements = liveStatements.filter(([query]) => query.includes("work_segments"));
        assert.lengthOf(rowStatements, 1);
        const pageSteps = liveSteps(rowStatements);
        deleteOrdinals(499, 900);
        assert.isAtMost(pageSteps, liveSteps(rowStatements) * 1.1);
        // The tail search reads conversation rows from their own index, not past the work rows.
        const tailSearch = liveStatements.find(([query]) => query.includes("visible_tail"));
        assert.isDefined(tailSearch);
        const plan = copy
          .prepare(`EXPLAIN QUERY PLAN ${tailSearch![0]}`)
          .all(...(tailSearch![1] as ReadonlyArray<NodeSqlite.SQLInputValue>))
          .map((row) => String(row.detail));
        assert.isTrue(
          plan.some((detail) => detail.includes("turn_items_conversation_idx")),
          plan.join("\n"),
        );
      }
      const olderLivePage = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
        anchorItemId: TurnItemId.make("turn-item:bounded-sql-history:600"),
      });
      // Rows above the anchor must not set the tail, or the page would start above its end.
      assert.deepEqual(
        olderLivePage.projection.turnItems.map((item) => item.ordinal),
        Array.from({ length: sqlPageLimit }, (_, index) => 601 - sqlPageLimit + index),
      );
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${foreignThreadId}`;
      yield* setSharedRunStatus("completed");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET run_id = 'run:bounded-sql-history:' || ordinal,
          payload_json = json_set(payload_json, '$.runId', 'run:bounded-sql-history:' || ordinal)
        WHERE thread_id = ${threadId}
      `;
      yield* setNewestTurnType("user_message");

      const tiedIds = [
        TurnItemId.make("turn-item:bounded-sql-history:tie:b"),
        TurnItemId.make("turn-item:bounded-sql-history:tie:a"),
      ];
      for (const id of tiedIds) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          )
          SELECT ${id}, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, 2000, type, status, updated_at,
            json_set(payload_json, '$.id', ${id}, '$.ordinal', 2000)
          FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${itemId}
        `;
      }
      const tied = yield* projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 3 });
      assert.deepEqual(
        tied.projection.turnItems.map((item) => item.id),
        [TurnItemId.make("turn-item:bounded-sql-history:1000"), tiedIds[1], tiedIds[0]],
      );
      yield* sql`
        DELETE FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id IN ${sql.in(tiedIds)}
      `;

      const hiddenRunId = RunId.make("run:bounded-sql-history:hidden-suffix");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${hiddenRunId}, ${threadId}, 1001, 'codex', NULL, 'rolled_back', ${nowIso}, ${nowIso},
          ${encodeUnknownJsonString({
            id: hiddenRunId,
            threadId,
            ordinal: 1001,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: "message:bounded-sql-history:hidden-suffix",
            rootNodeId: "node:bounded-sql-history:hidden-suffix",
            activeAttemptId: null,
            status: "rolled_back",
            requestedAt: nowIso,
            startedAt: nowIso,
            completedAt: nowIso,
            checkpointId: null,
            contextHandoffId: null,
          })}
        )
      `;
      for (let ordinal = 1_001; ordinal <= 1_100; ordinal += 1) {
        const id = `turn-item:bounded-sql-history:hidden:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, ${hiddenRunId}, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId: hiddenRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "rolled back",
              input: "echo hidden",
              output: "hidden",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }

      const hiddenSuffixSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
      });
      const hiddenSuffixPage = buildBoundedThreadProjection({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
        projection: hiddenSuffixSnapshot.projection,
        snapshotSequence: hiddenSuffixSnapshot.snapshotSequence,
      });
      assert.lengthOf(hiddenSuffixPage.projection.visibleTurnItems, 75);
      assert.strictEqual(hiddenSuffixPage.latestLocalTurnOrdinal, 1_100);
      assert.isTrue(hiddenSuffixPage.hasMoreHistory);
      assert.isFalse(
        hiddenSuffixPage.projection.visibleTurnItems.some((row) =>
          String(row.sourceItemId).includes(":hidden:"),
        ),
      );
      const hiddenSuffixCursor = hiddenSuffixPage.historyCursor;
      assert.isNotNull(hiddenSuffixCursor);
      const hiddenSuffixAnchor = TurnItemId.make(decodeThreadHistoryCursor(hiddenSuffixCursor!).si);
      const hiddenSuffixOlderSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        anchorItemId: hiddenSuffixAnchor,
      });
      const hiddenSuffixOlderPage = selectHistoryPageFromCursor({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
        items: hiddenSuffixOlderSnapshot.projection.visibleTurnItems,
        cursor: hiddenSuffixCursor!,
        snapshotSequence: hiddenSuffixOlderSnapshot.snapshotSequence,
      });
      assert.lengthOf(hiddenSuffixOlderPage.items, 75);
      assert.isTrue(hiddenSuffixOlderPage.hasMoreHistory);

      const cancelledRunId = RunId.make("run:bounded-sql-history:cancelled-suffix");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${cancelledRunId}, ${threadId}, 1002, 'codex', NULL, 'cancelled', ${nowIso}, ${nowIso},
          ${encodeUnknownJsonString({
            id: cancelledRunId,
            threadId,
            ordinal: 1002,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: "message:bounded-sql-history:cancelled-suffix",
            rootNodeId: "node:bounded-sql-history:cancelled-suffix",
            activeAttemptId: null,
            status: "cancelled",
            requestedAt: nowIso,
            startedAt: null,
            completedAt: nowIso,
            checkpointId: null,
            contextHandoffId: null,
          })}
        )
      `;
      for (let ordinal = 1_101; ordinal <= 1_200; ordinal += 1) {
        const id = `turn-item:bounded-sql-history:cancelled:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, ${cancelledRunId}, NULL, NULL, NULL, NULL, ${ordinal},
            'user_message', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              createdBy: "user",
              creationSource: "web",
              id,
              threadId,
              runId: cancelledRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "cancelled queued message",
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "user_message",
              messageId: `message:bounded-sql-history:cancelled:${ordinal}`,
              inputIntent: "queued_turn",
              text: "cancelled",
              attachments: [],
            })}
          )
        `;
      }
      const runlessQueuedId = "turn-item:bounded-sql-history:runless-queued";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${runlessQueuedId}, ${threadId}, NULL, NULL, NULL, NULL, NULL, 1201,
          'user_message', 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            createdBy: "user",
            creationSource: "web",
            id: runlessQueuedId,
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1201,
            status: "completed",
            title: "runless queued message",
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "user_message",
            messageId: "message:bounded-sql-history:runless-queued",
            inputIntent: "queued_turn",
            text: "still visible",
            attachments: [],
          })}
        )
      `;
      const laterCancelledId = "turn-item:bounded-sql-history:cancelled:1202";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${laterCancelledId}, ${threadId}, ${cancelledRunId}, NULL, NULL, NULL, NULL, 1202,
          'user_message', 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            createdBy: "user",
            creationSource: "web",
            id: laterCancelledId,
            threadId,
            runId: cancelledRunId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1202,
            status: "completed",
            title: "later cancelled queued message",
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "user_message",
            messageId: "message:bounded-sql-history:cancelled:1202",
            inputIntent: "queued_turn",
            text: "cancelled",
            attachments: [],
          })}
        )
      `;
      // A steer that fell back to the queue keeps its queued-turn item while its
      // run waits. End on cancelled for the checks below.
      for (const status of ["queued", "cancelled"] as const) {
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status})
          WHERE run_id = ${cancelledRunId}
        `;
        const cancelledSuffixSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
        });
        const cancelledSuffixPage = buildBoundedThreadProjection({
          policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
          projection: cancelledSuffixSnapshot.projection,
          snapshotSequence: cancelledSuffixSnapshot.snapshotSequence,
        });
        assert.strictEqual(cancelledSuffixPage.latestLocalTurnOrdinal, 1_202);
        assert.lengthOf(cancelledSuffixPage.projection.visibleTurnItems, 75);
        assert.isFalse(
          cancelledSuffixPage.projection.visibleTurnItems.some((row) =>
            String(row.sourceItemId).includes(":cancelled:"),
          ),
          status,
        );
        assert.isTrue(
          cancelledSuffixPage.projection.visibleTurnItems.some(
            (row) => row.sourceItemId === runlessQueuedId,
          ),
        );
      }

      // Recovery cancels a run that had started; its delivered queued message stays.
      const setCancelledStartedAt = (startedAt: string | null) => sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = json_set(payload_json, '$.startedAt', ${startedAt})
        WHERE run_id = ${cancelledRunId}
      `;
      yield* setCancelledStartedAt(nowIso);
      const startedCancelledSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
      });
      assert.isTrue(
        startedCancelledSnapshot.projection.visibleTurnItems.some((row) =>
          String(row.sourceItemId).includes(":cancelled:"),
        ),
      );
      yield* setCancelledStartedAt(null);

      // A steer moves the cancelled queued message outside the window.
      const steeredItemId = "turn-item:bounded-sql-history:steered-output";
      const steeredRunId = RunId.make("run:bounded-sql-history:1000");
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${steeredItemId}, ${threadId}, ${steeredRunId}, NULL, NULL, NULL, NULL, 1203,
          'command_execution', 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            id: steeredItemId,
            threadId,
            runId: steeredRunId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1203,
            status: "completed",
            title: "steered output",
            input: "echo steered",
            output: "steered",
            exitCode: 0,
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "command_execution",
          })}
        )
      `;
      const steeredSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
      });
      assert.isFalse(
        steeredSnapshot.projection.turnItems.some((item) => item.runId === cancelledRunId),
      );
      const latestRunId = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      )?.latestRunId;
      assert.equal(latestRunId, hiddenRunId);
      assert.isFalse(
        steeredSnapshot.projection.turnItems.some((item) => item.runId === latestRunId),
      );
      assert.isTrue(steeredSnapshot.projection.runs.some((run) => run.id === latestRunId));
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${steeredItemId}`;

      const interruptRunId = RunId.make("run:bounded-sql-history:interrupt");
      const interruptNodeId = NodeId.make("node:bounded-sql-history:interrupt");
      const interruptRequestId = TurnItemId.make("turn-item:bounded-sql-history:interrupt-request");
      const interruptResultId = TurnItemId.make("turn-item:bounded-sql-history:interrupt-result");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${interruptRunId}, ${threadId}, 1003, 'codex', 'provider-thread:interrupt', 'completed',
          ${nowIso}, ${nowIso},
          ${encodeUnknownJsonString({
            id: interruptRunId,
            threadId,
            ordinal: 1003,
            providerInstanceId,
            modelSelection,
            providerThreadId: "provider-thread:interrupt",
            userMessageId: "message:interrupt",
            rootNodeId: interruptNodeId,
            activeAttemptId: "attempt:bounded-sql-history:interrupt",
            status: "completed",
            requestedAt: nowIso,
            startedAt: nowIso,
            completedAt: nowIso,
            checkpointId: null,
            contextHandoffId: null,
          })}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts (
          attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
          provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json
        ) VALUES (
          'attempt:bounded-sql-history:interrupt', ${threadId}, ${interruptRunId}, 1,
          ${interruptNodeId}, 'codex', ${providerInstanceId}, 'provider-thread:interrupt', NULL,
          'superseded',
          ${encodeUnknownJsonString({
            id: "attempt:bounded-sql-history:interrupt",
            runId: interruptRunId,
            attemptOrdinal: 1,
            rootNodeId: interruptNodeId,
            providerInstanceId,
            providerThreadId: "provider-thread:interrupt",
            providerTurnId: null,
            reason: "initial",
            status: "superseded",
            startedAt: nowIso,
            completedAt: nowIso,
          })}
        )
      `;
      const insertInterruptItem = (input: {
        id: TurnItemId;
        ordinal: number;
        type: "run_interrupt_request" | "run_interrupt_result";
      }) => sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${input.id}, ${threadId}, ${interruptRunId}, ${interruptNodeId}, NULL, NULL, NULL,
          ${input.ordinal}, ${input.type}, 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            id: input.id,
            threadId,
            runId: interruptRunId,
            nodeId: interruptNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: input.ordinal,
            status: "completed",
            title: input.type,
            message: input.type === "run_interrupt_request" ? "Stopping" : "Stopped",
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: input.type,
          })}
        )
      `;
      yield* insertInterruptItem({
        id: interruptRequestId,
        ordinal: 1_201,
        type: "run_interrupt_request",
      });
      for (let ordinal = 1_202; ordinal <= 1_281; ordinal += 1) {
        const id = `turn-item:bounded-sql-history:interrupt-filler:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, NULL, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "filler",
              input: "echo filler",
              output: "ok",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }
      yield* insertInterruptItem({
        id: interruptResultId,
        ordinal: 1_282,
        type: "run_interrupt_result",
      });

      const interruptSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
      });
      assert.isTrue(
        interruptSnapshot.projection.turnItems.some((item) => item.id === interruptRequestId),
      );
      assert.isTrue(
        interruptSnapshot.projection.visibleTurnItems.some(
          (row) => row.sourceItemId === interruptResultId,
        ),
      );

      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_set(payload_json, '$.createdBy', 'agent')
        WHERE thread_id = ${threadId} AND type = 'user_message'
      `;
      const agentPromptId = TurnItemId.make("turn-item:bounded-sql-history:interrupt-filler:1281");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'user_message',
          payload_json = json_set(payload_json,
            '$.type', 'user_message', '$.inputIntent', 'turn_start',
            '$.createdBy', 'agent', '$.creationSource', 'provider',
            '$.messageId', 'message:bounded-sql-history:agent-prompt',
            '$.text', 'Continue the child task', '$.attachments', json('[]'))
        WHERE turn_item_id = ${agentPromptId}
      `;
      const agentWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      });
      assert.lengthOf(
        agentWindow.projection.visibleTurnItems.filter(
          (row) => row.item.type !== "run_interrupt_request",
        ),
        sqlPageLimit,
      );
      assert.isTrue(
        agentWindow.projection.visibleTurnItems.some((row) => row.sourceItemId === agentPromptId),
      );
    }),
  );

  it.effect("keeps an open question's row in the window after the run kept working", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:open-question-window");
      yield* projectionStore.apply({
        id: EventId.make("event:open-question-window:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:open-question-window"),
          title: "Open question window",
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
      for (let ordinal = 10; ordinal <= 300; ordinal += 1) {
        const id = `turn-item:open-question-window:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, NULL, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `command ${ordinal}`,
              input: `echo ${ordinal}`,
              output: "ok",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }
      const requestId = RuntimeRequestId.make("request:open-question-window");
      const nodeId = NodeId.make("node:open-question-window");
      const itemId = TurnItemId.make("turn-item:open-question-window:question");
      yield* projectionStore.apply({
        id: EventId.make("event:open-question-window:node"),
        type: "node.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: {
          id: nodeId,
          threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: nodeId,
          kind: "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
      });
      const request = {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input" as const,
        status: "pending" as const,
        responseCapability: { type: "message" as const },
        createdAt: now,
        resolvedAt: null,
      };
      yield* projectionStore.apply({
        id: EventId.make("event:open-question-window:request"),
        type: "runtime-request.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: request,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:open-question-window:item"),
        type: "turn-item.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: {
          id: itemId,
          type: "user_input_request",
          threadId,
          runId: null,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 5,
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          requestId,
          responseMode: "message",
          questions: [{ id: "choice", header: "Choice", question: "Continue?", options: [] }],
        },
      });

      const questionRows = (snapshot: {
        readonly projection: { readonly turnItems: ReadonlyArray<{ readonly id: string }> };
      }) => snapshot.projection.turnItems.filter((item) => item.id === itemId).length;
      const open = yield* projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 76 });
      assert.strictEqual(questionRows(open), 1);
      const bounded = buildBoundedThreadProjection({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined, maxItems: 50 },
        projection: open.projection,
        snapshotSequence: open.snapshotSequence,
      });
      assert.strictEqual(questionRows(bounded), 1);
      assert.isFalse(
        bounded.projection.visibleTurnItems.some((row) => row.sourceItemId === itemId),
      );

      yield* projectionStore.apply({
        id: EventId.make("event:open-question-window:resolved"),
        type: "runtime-request.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: { ...request, status: "resolved", resolvedAt: now },
      });
      const answered = yield* projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 76 });
      assert.strictEqual(questionRows(answered), 0);
    }),
  );

  it.effect("pages a whole thread without re-reading its full timeline for every page", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:paged-scrollback");
      const runId = RunId.make("run:paged-scrollback");
      const itemCount = 600;
      yield* projectionStore.apply({
        id: EventId.make("event:paged-scrollback:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:paged-scrollback"),
          title: "Paged scrollback",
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
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${runId}, ${threadId}, 1, 'codex', NULL, 'completed', ${nowIso}, ${nowIso},
          ${encodeUnknownJsonString({
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: "message:paged-scrollback",
            rootNodeId: "node:paged-scrollback",
            activeAttemptId: null,
            status: "completed",
            requestedAt: nowIso,
            startedAt: nowIso,
            completedAt: nowIso,
            checkpointId: null,
            contextHandoffId: null,
          })}
        )
      `;
      for (let ordinal = 0; ordinal < itemCount; ordinal += 1) {
        const id = `turn-item:paged-scrollback:${ordinal}`;
        const message = ordinal % 9 === 0;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, ${runId}, NULL, NULL, NULL, NULL, ${ordinal},
            ${message ? "user_message" : "command_execution"}, 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `item ${ordinal}`,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              ...(message
                ? {
                    type: "user_message",
                    createdBy: "user",
                    creationSource: "web",
                    messageId: `message:paged-scrollback:${ordinal}`,
                    inputIntent: "turn_start",
                    text: `Turn ${ordinal}`,
                    attachments: [],
                  }
                : { type: "command_execution", input: "echo", output: "ok", exitCode: 0 }),
            })}
          )
        `;
      }
      // An unbounded read of every turn item in the thread costs O(thread) per page, so a full
      // scrollback that repeats it on each page is quadratic in thread length.
      const wholeThreadReads = (statements: ReadonlyArray<string>) =>
        statements.filter(
          (statement) =>
            /FROM orchestration_v2_projection_turn_items(\s+AS item)?\s+WHERE (item\.)?thread_id = \?\s*(ORDER BY|$)/.test(
              statement,
            ) && !/\bLIMIT\b/.test(statement),
        ).length;
      const snapshot = yield* projectionStore.getThreadSnapshot(threadId);

      const history = traceSqlStatements();
      let cursor: string | null = encodeThreadHistoryCursor({
        snapshotSequence: snapshot.snapshotSequence,
        sourceThreadId: threadId,
        sourceItemId: "absent",
        position: itemCount,
      });
      const historyIds: Array<string> = [];
      let historyPages = 0;
      while (cursor !== null) {
        const page: OrchestrationV2ThreadHistoryPage = yield* projectionStore
          .getThreadHistoryPage(threadId, cursor)
          .pipe(Effect.withTracer(history.tracer));
        historyIds.push(...page.items.map((row) => String(row.sourceItemId)));
        historyPages += 1;
        cursor = page.hasMoreHistory ? page.nextCursor : null;
      }
      assert.strictEqual(new Set(historyIds).size, itemCount);
      assert.isAtLeast(historyPages, 4);

      const timeline = traceSqlStatements();
      const timelineIds: Array<string> = [];
      let afterPosition = -1;
      let timelinePages = 0;
      for (let hasMore = true; hasMore;) {
        const page = yield* projectionStore
          .getTimelinePage(threadId, { view: "activity", afterPosition, limit: 100 })
          .pipe(Effect.withTracer(timeline.tracer));
        timelineIds.push(...page.items.map((row) => String(row.sourceItemId)));
        afterPosition = page.items.at(-1)?.position ?? afterPosition;
        timelinePages += 1;
        hasMore = page.hasMore;
      }
      assert.strictEqual(new Set(timelineIds).size, itemCount);
      assert.isAtLeast(timelinePages, 4);

      assert.isAtMost(
        wholeThreadReads(history.statements),
        1,
        `getThreadHistoryPage read the whole thread on each of ${historyPages} pages`,
      );
      assert.isAtMost(
        wholeThreadReads(timeline.statements),
        1,
        `getTimelinePage read the whole thread on each of ${timelinePages} pages`,
      );

      // A write to the thread a fork inherits from must reach the fork's next page.
      const forkThreadId = ThreadId.make("thread:paged-scrollback:fork");
      yield* projectionStore.apply({
        id: EventId.make("event:paged-scrollback:fork"),
        type: "thread.created",
        threadId: forkThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: forkThreadId,
          projectId: ProjectId.make("project:paged-scrollback"),
          title: "Paged scrollback fork",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: threadId,
            relationshipToParent: "fork",
            rootThreadId: threadId,
          },
          forkedFrom: { type: "run", threadId, runId },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      const forkPage = () =>
        projectionStore.getTimelinePage(forkThreadId, { view: "activity", limit: 1 });
      const forkTotal = (yield* forkPage()).totalItems;
      assert.strictEqual((yield* forkPage()).totalItems, forkTotal);
      yield* projectionStore.apply({
        id: EventId.make("event:paged-scrollback:late-item"),
        type: "turn-item.updated",
        threadId,
        runId,
        driver,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("turn-item:paged-scrollback:late"),
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: itemCount,
          status: "completed",
          title: "late",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "command_execution",
          input: "echo",
        },
      });
      assert.strictEqual((yield* forkPage()).totalItems, forkTotal + 1);

      // Another store instance's write reaches this one only through the committed thread event.
      const directId = "turn-item:paged-scrollback:direct";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${directId}, ${threadId}, ${runId}, NULL, NULL, NULL, NULL, ${itemCount + 1},
          'command_execution', 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            id: directId,
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: itemCount + 1,
            status: "completed",
            title: "direct",
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "command_execution",
            input: "echo",
          })}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'event:paged-scrollback:direct', 'thread', ${threadId}, 1,
          'turn-item.updated', ${nowIso}, 'user', '{}', '{}', 2
        )
      `;
      assert.strictEqual((yield* forkPage()).totalItems, forkTotal + 2);

      // An agent started this thread, so the snapshot folds no work. Its cursor then names a
      // command that an older page folds into the run's one work group.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = CASE WHEN ordinal = 0 THEN type ELSE 'assistant_message' END,
          payload_json = CASE
            WHEN ordinal = 0 THEN json_set(payload_json, '$.createdBy', 'agent')
            ELSE json_set(payload_json, '$.type', 'assistant_message',
              '$.messageId', turn_item_id, '$.streaming', json('false'))
          END
        WHERE thread_id = ${threadId} AND type = 'user_message'
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'event:paged-scrollback:agent-started', 'thread', ${threadId}, 2,
          'turn-item.updated', ${nowIso}, 'user', '{}', '{}', 2
        )
      `;
      const window = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        deferWork: true,
      });
      const bounded = buildBoundedThreadProjection({
        projection: window.projection,
        snapshotSequence: window.snapshotSequence,
      });
      const loaded = [bounded.projection.visibleTurnItems];
      let earlier = bounded.hasMoreHistory ? bounded.historyCursor : null;
      while (earlier !== null) {
        assert.isBelow(loaded.length, 20);
        const page: OrchestrationV2ThreadHistoryPage = yield* projectionStore.getThreadHistoryPage(
          threadId,
          earlier,
          undefined,
          false,
          "deferred",
        );
        loaded.unshift(page.items);
        earlier = page.hasMoreHistory ? page.nextCursor : null;
      }
      const held = loaded.flat();
      const heldOrdinals = held.map((row) => row.item.ordinal);
      assert.deepEqual(
        heldOrdinals,
        [...new Set(heldOrdinals)].toSorted((left, right) => left - right),
      );
      const folded = held.find((row) => row.item.deferredWork !== undefined)?.item;
      assert.isAbove(folded?.deferredWork?.itemCount ?? 0, 150);
      const everyRow = yield* projectionStore.getTimelinePage(threadId, {
        view: "activity",
        limit: itemCount + 2,
      });
      // Every row is on the client, or is work that the folded row stands for.
      assert.deepEqual(
        everyRow.items
          .filter(
            ({ item }) =>
              !heldOrdinals.includes(item.ordinal) &&
              !(
                item.type === "command_execution" &&
                folded?.deferredWork !== undefined &&
                item.ordinal > folded.ordinal &&
                item.ordinal <= folded.deferredWork.lastOrdinal
              ),
          )
          .map(({ item }) => item.ordinal),
        [],
      );
    }),
  );

  it.effect("a page read from a window equals the page read from the full index", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      // Seeded, so every run builds the same threads.
      let seed = 0x5eed;
      const random = () => {
        seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
        return seed / 2 ** 32;
      };
      const chance = (probability: number) => random() < probability;
      const spans: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          spans.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      });
      let windowReads = 0;
      let foldedGroups = 0;

      for (let round = 0; round < 5; round += 1) {
        const threadId = ThreadId.make(`thread:window-equivalence:${round}`);
        const created = {
          id: EventId.make(`event:window-equivalence:${round}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:window-equivalence"),
            title: "Window equivalence",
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
        } satisfies Parameters<typeof projectionStore.apply>[0];
        yield* projectionStore.apply(created);
        // The last thread puts three things below a window: a user turn under a hidden queued
        // turn, the start of a long run that folds, and the start of the run before it, which
        // has later rows among the first rows of the long run.
        const windowEdges = round === 4;
        // One run of each kind in a random order, then an active run. Every other thread has
        // one user turn and then only wake turns.
        // The fourth thread is a turn, many rolled-back rows, a late notification of that turn,
        // then 149 one-row turns. A page stops at that notification only if it counts as a turn.
        const kinds =
          round === 3
            ? ["rolled back", "late wake", ...Array.from({ length: 149 }, () => "one row")]
            : windowEdges
              ? ["short", "cancelled queued turn", "folds work", "long fold", "stopped"]
              : [
                  "rolled back",
                  "cancelled queued turn",
                  "held queued turn",
                  "replaced attempt",
                  "stopped",
                  "stopped",
                  "folds work",
                  "folds work",
                  "short",
                  "short",
                  "short",
                ]
                  .map((kind) => ({ kind, order: random() }))
                  .toSorted((left, right) => left.order - right.order)
                  .map(({ kind }) => kind);
        const agentDriven = round === 1;
        const runs: Array<unknown> = [];
        const attempts: Array<unknown> = [];
        const items: Array<unknown> = [];
        const tiedWithHidden: Array<TurnItemId> = [];
        const pageEnds: Array<string> = [];
        let ordinal = 0;
        for (const [index, kind] of [...kinds, "active"].entries()) {
          const run = index + 1;
          const runId = `run:window-equivalence:${round}:${run}`;
          const nodeId = `node:window-equivalence:${round}:${run}`;
          const status =
            kind === "active"
              ? "running"
              : kind === "rolled back"
                ? "rolled_back"
                : kind === "cancelled queued turn"
                  ? "cancelled"
                  : kind === "held queued turn"
                    ? "queued"
                    : kind === "short" && chance(0.5)
                      ? "interrupted"
                      : "completed";
          runs.push({
            id: runId,
            threadId,
            ordinal: run,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: `message:window-equivalence:${round}:${run}`,
            rootNodeId: nodeId,
            activeAttemptId: null,
            status,
            requestedAt: nowIso,
            startedAt: nowIso,
            completedAt: nowIso,
            checkpointId: null,
            contextHandoffId: null,
          });
          attempts.push({
            id: `attempt:window-equivalence:${round}:${run}`,
            runId,
            attemptOrdinal: 1,
            rootNodeId: nodeId,
            providerInstanceId,
            providerThreadId: "provider-thread:window-equivalence",
            providerTurnId: null,
            reason: "initial",
            status: kind === "replaced attempt" || chance(0.2) ? "superseded" : "completed",
            startedAt: nowIso,
            completedAt: nowIso,
          });
          // The first row after a rolled-back run shares the ordinal of that run's last row.
          let tie = kinds[index - 1] === "rolled back";
          if (tie)
            tiedWithHidden.push(
              TurnItemId.make(`turn-item:window-equivalence:${round}:${items.length}`),
            );
          const add = (type: string, fields: Record<string, unknown> = {}) => {
            if (ordinal === 0 || !(tie || chance(0.04))) ordinal += 1;
            tie = false;
            items.push({
              id: `turn-item:window-equivalence:${round}:${items.length}`,
              threadId,
              runId,
              nodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: null,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type,
              ...fields,
            });
          };
          const userMessage = (inputIntent: string) =>
            add("user_message", {
              createdBy: "user",
              creationSource: "web",
              messageId: `message:window-equivalence:${round}:${items.length}`,
              inputIntent,
              text: "Turn",
              attachments: [],
            });
          const notification = () =>
            add("notification", {
              source: { kind: "system" },
              outcome: "completed",
              summary: "Wake",
            });
          const wakes =
            kind === "one row"
              ? run % 10 !== 0
              : windowEdges
                ? ["folds work", "long fold", "stopped"].includes(kind)
                : kind !== "late wake" && (agentDriven ? run > 1 : chance(0.2));
          if (round === 3 && kind === "active")
            pageEnds.push(`turn-item:window-equivalence:${round}:${items.length}`);
          if (wakes) notification();
          else
            userMessage(
              kind === "cancelled queued turn" || kind === "held queued turn"
                ? "queued_turn"
                : "turn_start",
            );
          // A stopped run never folds, so it is long enough for page ends to fall inside it.
          const work =
            kind === "late wake"
              ? 420 + Math.floor(random() * 40)
              : kind === "stopped"
                ? 320 + Math.floor(random() * 60)
                : kind === "folds work"
                  ? 155 + Math.floor(random() * 60)
                  : kind === "long fold"
                    ? 300
                    : kind === "one row"
                      ? 0
                      : Math.floor(random() * 30);
          for (let row = 0; row < work; row += 1) {
            // The first rows of a long fold and the work of a late wake belong to the run before.
            const owner =
              (kind === "long fold" && row < 140) || kind === "late wake"
                ? {
                    runId: `run:window-equivalence:${round}:${run - 1}`,
                    nodeId: `node:window-equivalence:${round}:${run - 1}`,
                  }
                : {};
            if (chance(0.5))
              add("command_execution", { input: "echo", output: "ok", exitCode: 0, ...owner });
            else add("reasoning", { text: "", streaming: false, ...owner });
            // A reply deep in a stopped run: a page that ends on it has enough work below it
            // to fold, and only the stop request above it says that it does not.
            const reply = kind === "stopped" && row === 200;
            if (reply) pageEnds.push(`turn-item:window-equivalence:${round}:${items.length}`);
            // With these replies, the part of a long fold in one window is too small to fold,
            // and a shown row lies below the notification of a late wake.
            const replies = kind === "long fold" || kind === "late wake";
            if (reply || (replies && row % 5 === 0) || chance(0.02))
              add("assistant_message", {
                messageId: `message:window-equivalence:${round}:${items.length}`,
                text: "Reply",
                streaming: false,
              });
            // A late wake has no other input above its turn start.
            if (chance(0.01) && kind !== "late wake") notification();
            if (chance(0.004) && !agentDriven && !windowEdges && kind !== "late wake")
              userMessage("steer");
          }
          if (kind === "late wake") notification();
          if (kind === "stopped") add("run_interrupt_request", { message: "Stop" });
          if (kind === "replaced attempt" || (kind === "stopped" && chance(0.5)))
            add("run_interrupt_result", { message: "Stopped" });
          if (kind === "short" && chance(0.3))
            add("error", {
              status: "failed",
              failure: { class: "unknown", message: "Failed", code: null, retryable: false },
            });
        }
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status,
            requested_at, completed_at, payload_json
          )
          SELECT json_extract(value, '$.id'), ${threadId}, json_extract(value, '$.ordinal'), 'codex',
            NULL, json_extract(value, '$.status'), ${nowIso}, ${nowIso}, value
          FROM json_each(${encodeUnknownJsonString(runs)})`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_run_attempts (
            attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
            provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json
          )
          SELECT json_extract(value, '$.id'), ${threadId}, json_extract(value, '$.runId'), 1,
            json_extract(value, '$.rootNodeId'), ${providerInstanceId}, ${providerInstanceId},
            json_extract(value, '$.providerThreadId'), NULL, json_extract(value, '$.status'), value
          FROM json_each(${encodeUnknownJsonString(attempts)})`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          )
          SELECT json_extract(value, '$.id'), ${threadId}, json_extract(value, '$.runId'),
            json_extract(value, '$.nodeId'), NULL, NULL, NULL, json_extract(value, '$.ordinal'),
            json_extract(value, '$.type'), json_extract(value, '$.status'), ${nowIso}, value
          FROM json_each(${encodeUnknownJsonString(items)})`;

        // Applying an event drops the thread's cached index, as each event of a run does, so
        // each of these reads a window.
        const requests: Array<{
          readonly read: Effect.Effect<unknown, ProjectionStore.ProjectionStoreV2Error>;
          readonly page: unknown;
        }> = [];
        const windowed = <A>(read: Effect.Effect<A, ProjectionStore.ProjectionStoreV2Error>) =>
          Effect.gen(function* () {
            yield* projectionStore.apply(created);
            spans.length = 0;
            const page = yield* read.pipe(Effect.withTracer(tracer));
            if (spans.includes("ProjectionStore.readTimelineWindow")) windowReads += 1;
            requests.push({ read, page });
            return page;
          });
        const history = (
          cursor: string,
          throughEntryId?: string,
          conversationOnly?: boolean,
          workMode?: "deferred" | "work",
        ) =>
          projectionStore.getThreadHistoryPage(
            threadId,
            cursor,
            throughEntryId,
            conversationOnly,
            workMode,
          );
        const timeline = (options: ProjectionStore.ProjectionTimelinePageOptions) =>
          projectionStore.getTimelinePage(threadId, options);

        const { totalItems } = yield* windowed(timeline({ limit: 0 }));
        const newest = (yield* windowed(
          timeline({ view: "activity", afterPosition: totalItems - 2, limit: 1 }),
        )).items[0]!;
        const firstCursor = encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: newest.sourceItemId,
          position: newest.position,
        });
        const groups = new Map<string, string>();
        for (const [conversationOnly, workMode] of [
          [false, "deferred"],
          [false, undefined],
          [true, undefined],
        ] as const) {
          for (let cursor: string | null = firstCursor; cursor !== null;) {
            const page: OrchestrationV2ThreadHistoryPage = yield* windowed(
              history(cursor, undefined, conversationOnly, workMode),
            );
            for (const { item } of page.items)
              if (item.deferredWork !== undefined) groups.set(item.id, item.deferredWork.cursor);
            cursor = page.nextCursor;
          }
        }
        for (const sourceItemId of pageEnds) {
          const cursor = encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: threadId,
            sourceItemId,
            position: 0,
          });
          yield* windowed(history(cursor, undefined, false, "deferred"));
        }
        foldedGroups += groups.size;
        for (const [anchorId, groupCursor] of groups) {
          for (let cursor: string | null = groupCursor; cursor !== null;)
            cursor = (yield* windowed(history(cursor, anchorId, false, "work"))).nextCursor;
        }
        for (const view of ["messages", "activity"] as const) {
          for (const afterPosition of [-1, Math.floor(totalItems / 3), totalItems - 5])
            yield* windowed(timeline({ view, afterPosition, limit: 20 }));
          for (const beforePosition of [
            Number.POSITIVE_INFINITY,
            Math.floor(totalItems / 3),
            totalItems - 5,
          ])
            yield* windowed(timeline({ view, beforePosition, limit: 20 }));
          yield* windowed(timeline({ view, afterPosition: 3, beforePosition: 40, limit: 20 }));
        }
        for (const itemId of [newest.sourceItemId, ...tiedWithHidden])
          yield* windowed(timeline({ itemId, limit: 1 }));

        // An attachment lookup and a jump to an entry read the full index and leave it cached,
        // so the same requests now come from it.
        yield* timeline({ attachmentId: "absent", limit: 1 });
        yield* history(firstCursor, "absent", false, "deferred");
        spans.length = 0;
        for (const { read, page } of requests)
          assert.deepEqual(yield* read.pipe(Effect.withTracer(tracer)), page);
        assert.notInclude(spans, "ProjectionStore.readTimelineWindow");
      }
      assert.isAtLeast(foldedGroups, 2);
      assert.isAbove(windowReads, 60);
    }),
  );

  it.effect("scopes actionable provider state to the requested bounded thread", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:bounded-provider-scope");
      const targetThreadId = ThreadId.make("thread:bounded-provider-scope:target");
      const unrelatedThreadId = ThreadId.make("thread:bounded-provider-scope:unrelated");
      const makeThread = (threadId: ThreadId) => ({
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: String(threadId),
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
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
      });
      for (const threadId of [targetThreadId, unrelatedThreadId]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:bounded-provider-scope:thread:${threadId}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: makeThread(threadId),
        });
        const sessionId = ProviderSessionId.make(`provider-session:${threadId}`);
        const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
        yield* projectionStore.apply({
          id: EventId.make(`event:bounded-provider-scope:session:${threadId}`),
          type: "provider-session.attached",
          threadId,
          driver,
          occurredAt: now,
          payload: {
            id: sessionId,
            driver,
            providerInstanceId,
            status: "running",
            cwd: "/workspace",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:bounded-provider-scope:provider-thread:${threadId}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId,
            providerSessionId: sessionId,
            appThreadId: threadId,
            ownerNodeId: null,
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
      }

      const snapshot = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 10,
      });

      assert.deepEqual(
        snapshot.projection.providerSessions.map((session) => session.id),
        [ProviderSessionId.make(`provider-session:${targetThreadId}`)],
      );
      assert.deepEqual(
        snapshot.projection.providerThreads.map((thread) => thread.id),
        [ProviderThreadId.make(`provider-thread:${targetThreadId}`)],
      );
    }),
  );

  it.effect("projects root provider owners into the shell in first-use order", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:provider-history");
      const threadId = ThreadId.make("thread:provider-history");
      const claudeInstanceId = ProviderInstanceId.make("claude");
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      yield* projectionStore.apply({
        id: EventId.make("event:provider-history:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Provider history",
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
      const providerThreads = [
        { suffix: "codex", instanceId: providerInstanceId, ownerNodeId: null, seconds: 0 },
        {
          suffix: "claude-subagent",
          instanceId: claudeInstanceId,
          ownerNodeId: NodeId.make("node:provider-history"),
          seconds: 1,
        },
        { suffix: "claude", instanceId: claudeInstanceId, ownerNodeId: null, seconds: 2 },
        { suffix: "codex-again", instanceId: providerInstanceId, ownerNodeId: null, seconds: 3 },
      ] as const;
      for (const providerThread of providerThreads) {
        const createdAt = DateTime.add(now, { seconds: providerThread.seconds });
        yield* projectionStore.apply({
          id: EventId.make(`event:provider-history:${providerThread.suffix}`),
          type: "provider-thread.updated",
          threadId,
          driver: providerThread.instanceId === claudeInstanceId ? claudeDriver : driver,
          occurredAt: createdAt,
          payload: {
            id: ProviderThreadId.make(`provider-thread:provider-history:${providerThread.suffix}`),
            driver: providerThread.instanceId === claudeInstanceId ? claudeDriver : driver,
            providerInstanceId: providerThread.instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: providerThread.ownerNodeId,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt,
            updatedAt: createdAt,
          },
        });
      }

      const shell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.deepEqual(shell?.providerInstanceHistory, [providerInstanceId, claudeInstanceId]);
    }),
  );

  it.effect("shows the native goal of the active provider thread on the shell", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:provider-goal");
      yield* projectionStore.apply({
        id: EventId.make("event:provider-goal:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:provider-goal"),
          title: "Provider goal",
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
      const applyProviderThread = (
        suffix: string,
        goal: OrchestrationV2ProviderThread["goal"],
        seconds: number,
      ) =>
        projectionStore.apply({
          id: EventId.make(`event:provider-goal:${suffix}:${seconds}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          occurredAt: DateTime.add(now, { seconds }),
          payload: {
            id: ProviderThreadId.make(`provider-thread:provider-goal:${suffix}`),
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
            goal,
            createdAt: now,
            updatedAt: DateTime.add(now, { seconds }),
          },
        });
      const shellGoal = Effect.map(
        projectionStore.getShellSnapshot(),
        (snapshot) => snapshot.threads.find((thread) => thread.id === threadId)?.goal,
      );
      const goal = { objective: "Ship it", status: "active" as const, tokensUsed: 10 };

      yield* applyProviderThread("first", goal, 0);
      assert.deepEqual(yield* shellGoal, goal);
      yield* applyProviderThread("second", null, 1);
      assert.isNull(yield* shellGoal);
    }),
  );

  // regression: #17141 shell snapshot decoding blocked other database reads
  it.effect("reads the shell snapshot first and decodes it in a separate step", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const createThread = (threadId: ThreadId) =>
        projectionStore.apply({
          id: EventId.make(`event:${threadId}:created`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:shell-read"),
            title: "Shell read",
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
      const readThreadId = ThreadId.make("thread:shell-read:before");
      const laterThreadId = ThreadId.make("thread:shell-read:after");
      const shellIds = (snapshot: OrchestrationV2ThreadShellSnapshot) =>
        snapshot.threads
          .map((thread) => thread.id)
          .filter((id) => id === readThreadId || id === laterThreadId);

      yield* createThread(readThreadId);
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.linkedPullRequest', json(${JSON.stringify({
          projectId: "project:shell-read",
          repository: "acme/project",
          number: 42,
          url: "https://github.com/acme/project/pull/42",
        })})) WHERE thread_id = ${readThreadId}`;
      const [latest] = yield* sql<{ readonly sequence: number }>`
        SELECT COALESCE(MAX(sequence), 0) AS sequence FROM orchestration_events`;
      const trace = traceSqlStatements();
      const discovery = yield* projectionStore
        .getPullRequestSnapshot({})
        .pipe(Effect.withTracer(trace.tracer));
      assert.deepEqual(
        discovery.threads
          .map((thread) => thread.id)
          .filter((id) => id === readThreadId || id === laterThreadId),
        [readThreadId],
      );
      assert.strictEqual(discovery.snapshotSequence, latest?.sequence);
      assert.strictEqual(trace.queryTransactions.length, 2);
      assert.isNotNull(trace.queryTransactions[0]);
      assert.strictEqual(new Set(trace.queryTransactions).size, 1);
      assert.isFalse(
        trace.statements.some((query) =>
          /orchestration_v2_projection_(runs|messages|turn_items|provider_threads)/.test(query),
        ),
      );
      const fullShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === readThreadId,
      )!;
      const metadata = discovery.threads.find((thread) => thread.id === readThreadId)!;
      for (const key of Object.keys(metadata) as Array<keyof typeof metadata>) {
        assert.deepEqual(metadata[key], fullShell[key]);
      }
      const narrow = yield* projectionStore.getPullRequestSnapshot({ threadId: readThreadId });
      assert.deepEqual(
        narrow.threads,
        discovery.threads.filter((thread) => thread.id === readThreadId),
      );
      const settledPayload = (settledAt: string | null, archivedAt: string | null) => sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledAt', ${settledAt}, '$.archivedAt', ${archivedAt}),
          archived_at = ${archivedAt}
        WHERE thread_id = ${readThreadId}
      `;
      yield* settledPayload(DateTime.formatIso(now), null);
      assert.isFalse(
        (yield* projectionStore.getPullRequestSnapshot({ unsettledOnly: true })).threads.some(
          (thread) => thread.id === readThreadId,
        ),
      );
      assert.strictEqual(
        (yield* projectionStore.getPullRequestSnapshot({ threadId: readThreadId })).threads.length,
        1,
      );
      yield* settledPayload(null, DateTime.formatIso(now));
      assert.isFalse(
        (yield* projectionStore.getPullRequestSnapshot({})).threads.some(
          (thread) => thread.id === readThreadId,
        ),
      );
      assert.strictEqual(
        (yield* projectionStore.getPullRequestSnapshot({ threadId: readThreadId })).threads.length,
        1,
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-11-03T00:00:00.000Z' WHERE thread_id = ${readThreadId}`;
      assert.deepEqual(
        (yield* projectionStore.getPullRequestSnapshot({ threadId: readThreadId })).threads,
        [],
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = NULL WHERE thread_id = ${readThreadId}`;
      yield* settledPayload(null, null);
      const decode = yield* sql.withTransaction(projectionStore.readShellSnapshot());
      yield* createThread(laterThreadId);

      assert.deepEqual(shellIds(yield* decode), [readThreadId]);
      assert.sameMembers(shellIds(yield* projectionStore.getShellSnapshot()), [
        readThreadId,
        laterThreadId,
      ]);

      const [stored] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_threads
        WHERE thread_id = ${laterThreadId}
      `;
      const setPayload = (payload: string) =>
        sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${payload}
          WHERE thread_id = ${laterThreadId}`;
      yield* setPayload("{}");
      const failure = yield* sql
        .withTransaction(projectionStore.readShellSnapshot())
        .pipe(
          Effect.flatMap(Effect.flip),
          Effect.ensuring(Effect.orDie(setPayload(stored!.payload_json))),
        );
      assert.strictEqual(failure._tag, "ProjectionStoreReadError");
    }),
  );

  it.effect("reads only the requested project's threads into a scoped shell snapshot", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const { projectId, activeThreadId, forkThreadId, otherThreadId } =
        yield* assertProjectScopedShells("sql-project-shell");

      const [stored] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_threads
        WHERE thread_id = ${otherThreadId}
      `;
      const setPayload = (payload: string) =>
        sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${payload}
          WHERE thread_id = ${otherThreadId}`;
      yield* setPayload("{}");
      const [unscoped, scoped] = yield* Effect.all([
        projectionStore.getShellSnapshot().pipe(Effect.flip),
        projectionStore.getShellSnapshot({ projectId, location: "active" }),
      ]).pipe(Effect.ensuring(Effect.orDie(setPayload(stored!.payload_json))));
      assert.strictEqual(unscoped._tag, "ProjectionStoreReadError");
      assert.sameMembers(
        scoped.threads.map((thread) => thread.id),
        [activeThreadId, forkThreadId],
      );
    }),
  );

  it.effect("reads shell runs and item counts without walking a thread's history", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const { projectId } = yield* assertProjectScopedShells("sql-shell-stop-index");
      const { statements, tracer } = traceSqlStatements();
      yield* projectionStore
        .getShellSnapshot({ projectId, location: "active" })
        .pipe(Effect.withTracer(tracer));
      const planOf = (statement: string) =>
        sql
          .unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`)
          .pipe(Effect.map((rows) => rows.map((row) => row.detail)));

      const threadQuery = statements.find((statement) =>
        statement.includes("AS latest_run_stop_requested"),
      );
      assert.isDefined(threadQuery);
      const plan = yield* planOf(threadQuery);
      const stopRequestLookups = plan.filter((detail) => detail.startsWith("SEARCH stop_request "));
      assert.lengthOf(stopRequestLookups, 2);
      for (const lookup of stopRequestLookups) {
        assert.include(lookup, "orchestration_v2_projection_turn_items_stop_request_idx");
      }
      // The active, activity (status, startedAt, modelSelection), and pending-secret lookups;
      // walking the ordinal index instead reads every run of an idle thread.
      const activeRunLookups = plan.filter(
        (detail) => detail.startsWith("SEARCH r ") && detail.includes("(thread_id=?"),
      );
      assert.lengthOf(activeRunLookups, 5);
      for (const lookup of activeRunLookups) {
        assert.include(lookup, "orchestration_v2_projection_runs_thread_status_idx");
      }
      const lastExecutedIndex = plan.findIndex((detail) =>
        detail.includes("orchestration_v2_projection_runs_last_executed_idx"),
      );
      assert.notStrictEqual(lastExecutedIndex, -1);
      // The lookup that follows the search is the sort it no longer needs.
      assert.notInclude(plan[lastExecutedIndex + 1] ?? "", "USE TEMP B-TREE");

      const countQueries = statements.filter((statement) => statement.includes("item_count"));
      assert.isNotEmpty(countQueries);
      for (const countQuery of countQueries) {
        for (const detail of yield* planOf(countQuery)) {
          // A thread's counts read only each run's status, never its row and payload.
          if (/^SEARCH (r|run) /.test(detail)) {
            assert.include(detail, "COVERING INDEX", detail);
          }
          // A thread's item count reads one count row per hidden run, not one per run it had.
          if (detail.startsWith("SEARCH counts ")) {
            assert.include(detail, "run_key=?", detail);
          }
          if (detail.includes("orchestration_v2_projection_turn_items")) {
            // Only held input is read from the sparse index; transcript history stays unread.
            assert.include(
              detail,
              "SEARCH held USING INDEX orchestration_v2_projection_turn_items_queued_input_idx (run_id=?)",
            );
          }
        }
      }

      // Without the hint the planner walks every settled command, tool, and subagent item.
      const pendingQuery = statements.find((statement) =>
        statement.includes("AS owning_provider_instance_id"),
      );
      assert.isDefined(pendingQuery);
      const pendingPlan = yield* planOf(pendingQuery);
      assert.include(
        pendingPlan.find((detail) => detail.startsWith("SEARCH i ")) ?? "",
        "orchestration_v2_projection_turn_items_shell_pending_idx",
        pendingPlan.join("\n"),
      );
    }),
  );

  it.effect("reads a run's turn-start items by thread and run, not by walking thread history", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:turn-start-items");
      const otherThreadId = ThreadId.make("thread:turn-start-items:other");
      const selectedRunId = RunId.make("run:turn-start-items:selected");
      const emptyRunId = RunId.make("run:turn-start-items:empty");
      const siblingRunId = RunId.make("run:turn-start-items:sibling");

      for (const id of [threadId, otherThreadId]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:${id}:created`),
          type: "thread.created",
          threadId: id,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id,
            projectId: ProjectId.make("project:turn-start-items"),
            title: id,
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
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
      }
      for (const [ordinal, runId] of [selectedRunId, emptyRunId, siblingRunId].entries()) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status,
            requested_at, completed_at, payload_json
          ) VALUES (
            ${runId}, ${threadId}, ${ordinal + 1}, 'codex', NULL, 'completed', ${nowIso}, ${nowIso},
            ${encodeUnknownJsonString({
              id: runId,
              threadId,
              ordinal: ordinal + 1,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: `message:${runId}`,
              rootNodeId: `node:${runId}`,
              activeAttemptId: null,
              status: "completed",
              requestedAt: nowIso,
              startedAt: nowIso,
              completedAt: nowIso,
              checkpointId: null,
              contextHandoffId: null,
            })}
          )
        `;
      }

      const insertItem = (
        id: string,
        itemThreadId: ThreadId,
        runId: string | null,
        ordinal: number,
      ) =>
        sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${itemThreadId}, ${runId}, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId: itemThreadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: id,
              input: "echo",
              output: "ok",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      const addHistory = (from: number, to: number) => sql`
        WITH RECURSIVE history(position) AS (
          SELECT ${from} UNION ALL SELECT position + 1 FROM history WHERE position < ${to}
        )
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        )
        SELECT 'item:turn-start-items:history:' || position, ${threadId},
          'run:turn-start-items:history:' || (position % 100), NULL, NULL, NULL, NULL, position,
          'command_execution', 'completed', ${nowIso},
          json_object(
            'id', 'item:turn-start-items:history:' || position,
            'threadId', ${threadId},
            'runId', 'run:turn-start-items:history:' || (position % 100),
            'nodeId', NULL, 'providerThreadId', NULL, 'providerTurnId', NULL,
            'nativeItemRef', NULL, 'parentItemId', NULL, 'ordinal', position,
            'status', 'completed', 'title', 'history', 'input', 'echo', 'output', 'ok',
            'exitCode', 0, 'startedAt', ${nowIso}, 'completedAt', ${nowIso},
            'updatedAt', ${nowIso}, 'type', 'command_execution'
          )
        FROM history
      `;

      // Twelve ordinals with two items each, inserted in reverse id order.
      const selectedIds: Array<string> = [];
      for (let slot = 1; slot <= 12; slot += 1) {
        for (const suffix of ["b", "a"]) {
          yield* insertItem(
            `item:turn-start-items:selected:${String(slot).padStart(2, "0")}:${suffix}`,
            threadId,
            selectedRunId,
            slot * 100,
          );
        }
        selectedIds.push(
          `item:turn-start-items:selected:${String(slot).padStart(2, "0")}:a`,
          `item:turn-start-items:selected:${String(slot).padStart(2, "0")}:b`,
        );
      }
      yield* insertItem("item:turn-start-items:no-run", threadId, null, 100);
      yield* insertItem("item:turn-start-items:sibling:1", threadId, siblingRunId, 100);
      yield* insertItem("item:turn-start-items:sibling:2", threadId, siblingRunId, 101);
      yield* insertItem("item:turn-start-items:other-thread:b", otherThreadId, selectedRunId, 100);
      yield* insertItem("item:turn-start-items:other-thread:a", otherThreadId, selectedRunId, 100);

      const readItems = Effect.fn("readTurnStartItems")(function* (
        readThreadId: ThreadId,
        readRunId: RunId,
      ) {
        const { statements, tracer } = traceSqlStatements();
        const context = yield* projectionStore
          .getTurnStartContext(readThreadId, readRunId)
          .pipe(Effect.withTracer(tracer));
        const lookups = statements.filter((statement) =>
          statement.includes("FROM orchestration_v2_projection_turn_items"),
        );
        assert.lengthOf(lookups, 1);
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${lookups[0]}`,
          [readThreadId, readRunId],
        )).map((row) => row.detail);
        return { ids: context.turnItems.map((item) => item.id), plan };
      });

      const lookupPlans: Array<ReadonlyArray<string>> = [];
      for (const [from, to] of [
        [1, 1_000],
        [1_001, 10_000],
      ] as const) {
        yield* addHistory(from, to);
        const { ids, plan } = yield* readItems(threadId, selectedRunId);
        assert.deepEqual(ids, selectedIds);
        lookupPlans.push(plan);
      }

      assert.deepEqual((yield* readItems(threadId, emptyRunId)).ids, []);
      assert.deepEqual(
        (yield* readItems(threadId, RunId.make("run:turn-start-items:missing"))).ids,
        [],
      );
      assert.deepEqual((yield* readItems(threadId, siblingRunId)).ids, [
        "item:turn-start-items:sibling:1",
        "item:turn-start-items:sibling:2",
      ]);
      assert.deepEqual((yield* readItems(otherThreadId, selectedRunId)).ids, [
        "item:turn-start-items:other-thread:a",
        "item:turn-start-items:other-thread:b",
      ]);
      assert.deepEqual((yield* readItems(otherThreadId, siblingRunId)).ids, []);

      for (const plan of lookupPlans) {
        const lookup = plan.filter((detail) =>
          detail.includes("orchestration_v2_projection_turn_items"),
        );
        assert.lengthOf(lookup, 1);
        assert.match(
          lookup[0]!,
          /^SEARCH .*\((?:thread_id=\? AND )?run_id=\?(?: AND thread_id=\?)?\)$/,
        );
      }
    }),
  );

  it.effect(
    "a turn start reads a long thread's deferred commands, routable tasks and fork by index",
    () =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = yield* addRolledBackRecoveryCandidate("turn-start-commands");
        const runId = RunId.make("run:turn-start-commands:rolled-back");
        const created = yield* DateTime.now;
        const nowIso = DateTime.formatIso(created);
        const message = (id: string, role: "user" | "assistant", text: string, minutes: number) =>
          projectionStore.apply({
            id: EventId.make(`event:${id}`),
            type: "message.updated",
            threadId,
            occurredAt: created,
            payload: {
              id: MessageId.make(id),
              threadId,
              runId: null,
              nodeId: null,
              role,
              text,
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: DateTime.add(created, { minutes }),
              updatedAt: DateTime.add(created, { minutes }),
            },
          });
        yield* message("message:turn-start-commands:rolled-back", "user", "Own prompt", 5);
        yield* message("message:turn-start-commands:compact", "user", "\u00a0 /Compact\n", 1);
        yield* message("message:turn-start-commands:goal", "user", "/goal ship it", 2);
        yield* message("message:turn-start-commands:plain", "user", "Plain prompt", 3);
        yield* message("message:turn-start-commands:later", "user", "/compact later", 4);
        yield* message("message:turn-start-commands:assistant", "assistant", "/compact", 6);

        const otherThreadId = ThreadId.make("thread:other");
        const transfer = (id: string, type: "fork" | "merge_back") =>
          projectionStore.apply({
            id: EventId.make(`event:${id}`),
            type: "context-transfer.created",
            threadId,
            occurredAt: created,
            payload: {
              id: ContextTransferId.make(id),
              type,
              sourceThreadId: otherThreadId,
              targetThreadId: threadId,
              sourcePoint: { threadId: otherThreadId },
              basePoint: null,
              sourceProviderInstanceId: providerInstanceId,
              targetProviderInstanceId: providerInstanceId,
              targetRunId: null,
              status: "pending",
              resolution: null,
              createdBy: "user",
              error: null,
              createdAt: created,
              updatedAt: created,
              consumedAt: null,
            },
          });
        yield* transfer("transfer:turn-start-commands:fork", "fork");
        yield* transfer("transfer:turn-start-commands:referenced", "merge_back");
        yield* projectionStore.apply({
          id: EventId.make("event:turn-start-commands:handoff"),
          type: "context-handoff.updated",
          threadId,
          occurredAt: created,
          payload: {
            id: ContextHandoffId.make("handoff:turn-start-commands"),
            transferId: ContextTransferId.make("transfer:turn-start-commands:referenced"),
            threadId,
            targetRunId: runId,
            fromProviderThreadIds: [],
            toProviderThreadId: ProviderThreadId.make("provider-thread:turn-start-commands"),
            coveredRunOrdinals: { from: 1, to: 1 },
            strategy: "full_thread_summary",
            status: "ready",
            summaryMessageId: null,
            summaryText: "Summary",
            createdByProviderInstanceId: providerInstanceId,
            createdAt: created,
            updatedAt: created,
          },
        });
        const nativeId = NodeId.make("subagent:turn-start-commands:native");
        yield* projectionStore.apply({
          id: EventId.make("event:turn-start-commands:native"),
          type: "subagent.updated",
          threadId,
          runId,
          nodeId: nativeId,
          driver,
          providerInstanceId,
          occurredAt: created,
          payload: {
            id: nativeId,
            threadId,
            runId,
            parentNodeId: NodeId.make("node:turn-start-commands:rolled-back"),
            status: "completed",
            startedAt: created,
            completedAt: created,
            origin: "provider_native",
            createdBy: "agent",
            driver,
            providerInstanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Do the work",
            title: "native",
            model: null,
            completionDelivery: { state: "delivered", observedByRunId: null },
            result: null,
            updatedAt: created,
          },
        });
        yield* sql`
        INSERT INTO orchestration_v2_projection_subagents (
          subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at,
          payload_json
        ) VALUES
          ('subagent:turn-start-commands:delegated', ${threadId}, NULL, 'node', 'codex',
           'app_owned', 'completed', ${nowIso}, '{}'),
          ('subagent:turn-start-commands:running', ${threadId}, NULL, 'node', 'codex',
           'provider_native', 'running', ${nowIso}, '{}')
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_context_transfers (
          context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at,
          payload_json
        ) VALUES
          ('transfer:turn-start-commands:result', 'thread:other', ${threadId},
           'subagent_result', 'consumed', ${nowIso}, '{}'),
          ('transfer:turn-start-commands:other-fork', ${threadId}, 'thread:other',
           'fork', 'pending', ${nowIso}, '{}')
      `;

        const { statements, tracer } = traceSqlStatements();
        const context = yield* projectionStore
          .getTurnStartContext(threadId, runId)
          .pipe(Effect.withTracer(tracer));
        assert.deepEqual(
          context.messages.map((item) => item.id),
          [
            "message:turn-start-commands:compact",
            "message:turn-start-commands:goal",
            "message:turn-start-commands:later",
            "message:turn-start-commands:rolled-back",
          ],
        );
        assert.deepEqual(
          context.subagents.map((task) => task.id),
          [nativeId],
        );
        assert.deepEqual(
          context.contextTransfers.map((item) => item.id),
          ["transfer:turn-start-commands:fork", "transfer:turn-start-commands:referenced"],
        );

        const planOf = Effect.fn("planOf")(function* (table: string) {
          const statement = statements.find((query) =>
            query.includes(`FROM orchestration_v2_projection_${table}`),
          )!;
          const params = Array.from({ length: statement.split("?").length - 1 }, () => threadId);
          return (yield* sql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${statement}`,
            params,
          )).map((row) => row.detail);
        });
        for (const [table, index] of [
          ["messages", "orchestration_v2_projection_messages_deferred_command_idx"],
          ["subagents", "orchestration_v2_projection_subagents_routable_idx"],
          ["context_transfers", "orchestration_v2_projection_context_transfers_fork_idx"],
        ] as const) {
          const plan = yield* planOf(table);
          assert.isTrue(
            plan.some((detail) => detail.includes(index)),
            `${table}\n${plan.join("\n")}`,
          );
        }
      }),
  );

  it.effect(
    "counts each shell's own runless and live-run items, skipping rolled back and missing runs",
    () =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = ProjectId.make("project:shell-item-counts");
        const busyThreadId = ThreadId.make("thread:shell-item-counts:busy");
        const emptyThreadId = ThreadId.make("thread:shell-item-counts:empty");
        const otherThreadId = ThreadId.make("thread:shell-item-counts:other");
        for (const threadId of [busyThreadId, emptyThreadId, otherThreadId]) {
          yield* projectionStore.apply({
            id: EventId.make(`event:${threadId}:created`),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId,
              title: threadId,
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
        }
        let runWrites = 0;
        const applyRun = (
          threadId: ThreadId,
          suffix: string,
          ordinal: number,
          rolledBack: boolean,
        ) => {
          const runId = RunId.make(`run:shell-item-counts:${suffix}`);
          const rootNodeId = NodeId.make(`node:shell-item-counts:${suffix}`);
          runWrites += 1;
          return projectionStore
            .apply({
              id: EventId.make(`event:shell-item-counts:${suffix}:run:${runWrites}`),
              type: "run.created",
              threadId,
              runId,
              nodeId: rootNodeId,
              driver,
              occurredAt: now,
              payload: {
                id: runId,
                threadId,
                ordinal,
                providerInstanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId: MessageId.make(`message:shell-item-counts:${suffix}:user`),
                rootNodeId,
                activeAttemptId: null,
                status: rolledBack ? "rolled_back" : "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              },
            })
            .pipe(Effect.as(runId));
        };
        let items = 0;
        let writes = 0;
        // Passing `rewrite` writes that earlier item again, possibly under another run.
        const applyItem = (threadId: ThreadId, runId: RunId | null, rewrite?: number) => {
          const ordinal = rewrite ?? (items += 1);
          writes += 1;
          return projectionStore.apply({
            id: EventId.make(`event:shell-item-counts:write:${writes}`),
            type: "turn-item.updated",
            threadId,
            ...(runId === null ? {} : { runId }),
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`turn-item:shell-item-counts:${ordinal}`),
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId: MessageId.make(`message:shell-item-counts:${ordinal}`),
              text: `item ${ordinal}`,
              streaming: false,
            },
          });
        };

        const completedRunId = yield* applyRun(busyThreadId, "busy-completed", 1, false);
        const rolledBackRunId = yield* applyRun(busyThreadId, "busy-rolled-back", 2, true);
        const otherRunId = yield* applyRun(otherThreadId, "other", 1, false);
        yield* applyItem(busyThreadId, null);
        yield* applyItem(busyThreadId, null);
        yield* applyItem(busyThreadId, completedRunId);
        yield* applyItem(busyThreadId, completedRunId);
        yield* applyItem(busyThreadId, rolledBackRunId);
        yield* applyItem(busyThreadId, RunId.make("run:shell-item-counts:missing"));
        yield* applyItem(otherThreadId, otherRunId);

        const snapshot = yield* projectionStore.getShellSnapshot({ projectId });
        const expected = [
          [busyThreadId, 4],
          [emptyThreadId, 0],
          [otherThreadId, 1],
        ] as const;
        for (const [threadId, itemCount] of expected) {
          const shell = yield* projectionStore.getThreadShell(threadId);
          assert.deepEqual(
            snapshot.threads.find((thread) => thread.id === threadId),
            shell ?? undefined,
          );
          assert.equal(shell?.itemCount, itemCount);
        }

        // Writing an item again keeps its count; moving it to another run moves the count.
        const itemCountOf = (threadId: ThreadId) =>
          projectionStore.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.itemCount));
        yield* applyItem(busyThreadId, completedRunId, 3);
        assert.equal(yield* itemCountOf(busyThreadId), 4);
        yield* applyItem(busyThreadId, rolledBackRunId, 3);
        assert.equal(yield* itemCountOf(busyThreadId), 3);
        yield* applyItem(busyThreadId, null, 3);
        assert.equal(yield* itemCountOf(busyThreadId), 4);

        // A run's rollback uncounts its items, and writing the run again counts them back.
        yield* applyRun(busyThreadId, "busy-completed", 1, true);
        assert.equal(yield* itemCountOf(busyThreadId), 3);
        yield* applyRun(busyThreadId, "busy-completed", 1, false);
        assert.equal(yield* itemCountOf(busyThreadId), 4);
        // Items written before their run exist count once it does.
        const lateRunId = RunId.make("run:shell-item-counts:late");
        yield* applyItem(otherThreadId, lateRunId);
        assert.equal(yield* itemCountOf(otherThreadId), 1);
        yield* applyRun(otherThreadId, "late", 2, false);
        assert.equal(yield* itemCountOf(otherThreadId), 2);
      }),
  );

  it.effect("does not treat visited or marked-unread state as thread activity", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const createdAt = yield* DateTime.now;
      const visitedOccurredAt = DateTime.add(createdAt, { seconds: 1 });
      const markedUnreadOccurredAt = DateTime.add(createdAt, { seconds: 2 });
      const threadId = ThreadId.make("thread:projection-read-state");
      const projectId = ProjectId.make("project:projection-read-state");
      const thread = {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: "Projection read state",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt,
        updatedAt: createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };

      yield* projectionStore.apply({
        id: EventId.make("event:projection-read-state:created"),
        type: "thread.created",
        threadId,
        occurredAt: createdAt,
        payload: thread,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-read-state:visited"),
        type: "thread.visited",
        threadId,
        occurredAt: visitedOccurredAt,
        payload: { ...thread, lastVisitedAt: createdAt },
      });

      const visited = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(visited.thread.lastVisitedAt, createdAt);
      assert.deepEqual(visited.thread.updatedAt, createdAt);

      yield* projectionStore.apply({
        id: EventId.make("event:projection-read-state:marked-unread"),
        type: "thread.marked-unread",
        threadId,
        occurredAt: markedUnreadOccurredAt,
        payload: thread,
      });

      const markedUnread = yield* projectionStore.getThreadProjection(threadId);
      assert.isNull(markedUnread.thread.lastVisitedAt);
      assert.deepEqual(markedUnread.thread.updatedAt, createdAt);
    }),
  );

  it.effect("dates thread activity by a run event and leaves the rest of the thread alone", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const createdAt = yield* DateTime.now;
      const runOccurredAt = DateTime.add(createdAt, { seconds: 5 });
      const threadId = ThreadId.make("thread:projection-activity");
      const runId = RunId.make("run:projection-activity");
      const rootNodeId = NodeId.make("node:projection-activity");
      const thread = {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId: ProjectId.make("project:projection-activity"),
        title: "Projection activity",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: "feature/activity",
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt,
        updatedAt: createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: createdAt,
        deletedAt: null,
      };

      yield* projectionStore.apply({
        id: EventId.make("event:projection-activity:created"),
        type: "thread.created",
        threadId,
        occurredAt: createdAt,
        payload: thread,
      });
      const created = (yield* projectionStore.getThreadProjection(threadId)).thread;

      const { statements, tracer } = traceSqlStatements();
      yield* projectionStore
        .apply({
          id: EventId.make("event:projection-activity:run-created"),
          type: "run.created",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId,
          occurredAt: runOccurredAt,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("message:projection-activity"),
            rootNodeId,
            activeAttemptId: null,
            status: "running" as const,
            requestedAt: runOccurredAt,
            startedAt: runOccurredAt,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        })
        .pipe(Effect.withTracer(tracer));
      assert.isEmpty(
        statements.filter(
          (statement) =>
            /^\s*SELECT/i.test(statement) &&
            statement.includes("orchestration_v2_projection_threads"),
        ),
      );

      const active = (yield* projectionStore.getThreadProjection(threadId)).thread;
      assert.deepEqual(active, { ...created, updatedAt: runOccurredAt });
      const shell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (candidate) => candidate.id === threadId,
      );
      assert.deepEqual(shell?.updatedAt, runOccurredAt);
    }),
  );

  it.effect("preserves delegated completion and lost work across stale run and task updates", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const later = DateTime.add(now, { seconds: 1 });
      const threadId = ThreadId.make("thread:projection-delegated-completion");
      const projectId = ProjectId.make("project:projection-delegated-completion");
      const runId = RunId.make("run:projection-delegated-completion");
      const rootNodeId = NodeId.make("node:projection-delegated-completion-root");
      const taskId = NodeId.make("node:projection-delegated-completion-task");
      const thread = {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: "Delegated completion projection",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };
      const run = {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("message:projection-delegated-completion"),
        rootNodeId,
        activeAttemptId: null,
        status: "running" as const,
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
        delegatedCompletion: {
          disposition: "stopped" as const,
          nextGeneration: 2,
          delivery: null,
        },
        restartCancelledBackgroundWork: [{ kind: "shell" as const, label: "vp dev", id: "dev" }],
      };
      // Recorded while the run ran: its finishing snapshot from its start still lists only "dev".
      const lostWork = [
        ...run.restartCancelledBackgroundWork,
        { kind: "task" as const, label: "vp run build", id: "build" },
      ];
      const task = {
        id: taskId,
        threadId,
        runId,
        parentNodeId: rootNodeId,
        origin: "app_owned" as const,
        createdBy: "agent" as const,
        driver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Inspect the stop barrier.",
        title: null,
        model: null,
        completionWake: "always" as const,
        completionDelivery: {
          state: "disposed" as const,
          observedByRunId: null,
        },
        status: "running" as const,
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };

      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:run"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId,
        occurredAt: now,
        payload: run,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:task"),
        type: "subagent.updated",
        threadId,
        runId,
        nodeId: taskId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { ...task, terminalResultObservation: { runId, at: now } },
      });

      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:lost-work"),
        type: "run.background-work-cancelled",
        threadId,
        runId,
        providerInstanceId,
        occurredAt: now,
        payload: { runId, restartCancelledBackgroundWork: lostWork },
      });

      const output = { value: { verdict: "merge" }, submittedAt: "2026-11-11T00:00:00.000Z" };
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:output"),
        type: "run.output-submitted",
        threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId,
        occurredAt: now,
        payload: { runId, output },
      });

      // Lifecycle writers hold the run as it was when the turn started.
      const { delegatedCompletion: _delegatedCompletion, ...staleRun } = run;
      const { completionDelivery: _completionDelivery, ...staleTask } = task;
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:stale-run"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId,
        occurredAt: later,
        payload: {
          ...staleRun,
          // An earlier submission, read before the latest one landed.
          output: { value: { verdict: "fix-first" }, submittedAt: "2026-11-10T00:00:00.000Z" },
          status: "interrupted",
          completedAt: later,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:stale-task"),
        type: "subagent.updated",
        threadId,
        runId,
        nodeId: taskId,
        driver,
        providerInstanceId,
        occurredAt: later,
        payload: {
          ...staleTask,
          status: "interrupted",
          completedAt: later,
          updatedAt: later,
        },
      });

      const projection = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(projection.runs[0]?.delegatedCompletion, run.delegatedCompletion);
      assert.deepEqual(projection.runs[0]?.restartCancelledBackgroundWork, lostWork);
      assert.deepEqual(projection.runs[0]?.output, output);
      assert.deepEqual(projection.subagents[0]?.completionDelivery, task.completionDelivery);
      assert.deepEqual(projection.subagents[0]?.terminalResultObservation, { runId, at: now });
      assert.deepEqual(
        (yield* projectionStore.getThreadRecords(threadId, ["subagents"], {
          omitSettledSubagents: true,
        })).subagents,
        [],
      );

      // A new attempt owes its own result, even when its writer copied the earlier one.
      const attemptId = RunAttemptId.make("attempt:projection-delegated-completion:second");
      for (const id of ["new-attempt", "new-attempt-stale"]) {
        const restarted = {
          id: EventId.make(`event:projection-delegated-completion:${id}`),
          type: "run.updated" as const,
          threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId,
          occurredAt: later,
          payload: { ...run, activeAttemptId: attemptId, output },
        };
        assert.isUndefined(
          ProjectionStore.applyToProjection(projection, restarted).runs[0]?.output,
        );
        yield* projectionStore.apply(restarted);
        assert.isUndefined((yield* projectionStore.getThreadProjection(threadId)).runs[0]?.output);
      }

      // A result already on its way when the attempt changed belongs to the attempt it was read on.
      for (const [from, kept] of [
        [RunAttemptId.make("attempt:projection-delegated-completion:first"), false],
        [attemptId, true],
      ] as const) {
        const submitted = {
          id: EventId.make(`event:projection-delegated-completion:output-from:${from}`),
          type: "run.output-submitted" as const,
          threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId,
          occurredAt: later,
          payload: { runId, output: { ...output, attemptId: from } },
        };
        const current = yield* projectionStore.getThreadProjection(threadId);
        const memory = ProjectionStore.applyToProjection(current, submitted).runs[0]?.output;
        yield* projectionStore.apply(submitted);
        const stored = (yield* projectionStore.getThreadProjection(threadId)).runs[0]?.output;
        assert.equal(memory !== undefined, kept);
        assert.equal(stored !== undefined, kept);
      }
    }),
  );

  it.effect(
    "replaces an unversioned sourceChildRunId terminalResultObservation while preserving proofVersion 2",
    () =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:projection-unversioned-observation");
        const projectId = ProjectId.make("project:projection-unversioned-observation");
        const runId = RunId.make("run:projection-unversioned-observation");
        const childRunId = RunId.make("run:projection-unversioned-child");
        const rootNodeId = NodeId.make("node:projection-unversioned-root");
        const taskId = NodeId.make("node:projection-unversioned-task");
        const now = DateTime.makeUnsafe("2026-04-06T00:00:00.000Z");
        const later = DateTime.makeUnsafe("2026-04-06T00:01:00.000Z");
        const evenLater = DateTime.makeUnsafe("2026-04-06T00:02:00.000Z");
        const driver = ProviderDriverKind.make("codex");
        const providerInstanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

        yield* projectionStore.apply({
          id: EventId.make("event:projection-unversioned-observation:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user" as const,
            creationSource: "web" as const,
            id: threadId,
            projectId,
            title: "Unversioned observation",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: threadId,
            },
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

        const baseTask = {
          id: taskId,
          threadId,
          runId,
          parentNodeId: rootNodeId,
          origin: "app_owned" as const,
          createdBy: "agent" as const,
          driver,
          providerInstanceId,
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Inspect child output.",
          title: null,
          model: null,
          completionWake: "always" as const,
          status: "completed" as const,
          result: "child answer",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        };

        // Pre-fix cached observation with sourceChildRunId and no proofVersion.
        const legacy = { runId, at: now, sourceChildRunId: childRunId };
        yield* projectionStore.apply({
          id: EventId.make("event:projection-unversioned-observation:legacy"),
          type: "subagent.updated",
          threadId,
          runId,
          nodeId: taskId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            ...baseTask,
            terminalResultObservation: legacy,
          },
        });

        // An unrelated update omitting terminalResultObservation must still preserve the legacy record.
        yield* projectionStore.apply({
          id: EventId.make("event:projection-unversioned-observation:unrelated"),
          type: "subagent.updated",
          threadId,
          runId,
          nodeId: taskId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            ...baseTask,
            title: "Updated title",
          },
        });
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).subagents[0]
            ?.terminalResultObservation,
          legacy,
        );

        // A newly proven observation must overwrite the unversioned legacy one.
        const proven = {
          runId,
          at: later,
          sourceChildRunId: childRunId,
          proofVersion: 2 as const,
        };
        yield* projectionStore.apply({
          id: EventId.make("event:projection-unversioned-observation:proven"),
          type: "subagent.updated",
          threadId,
          runId,
          nodeId: taskId,
          driver,
          providerInstanceId,
          occurredAt: later,
          payload: {
            ...baseTask,
            updatedAt: later,
            terminalResultObservation: proven,
          },
        });
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).subagents[0]
            ?.terminalResultObservation,
          proven,
        );

        // A later update omitting terminalResultObservation must preserve the proofVersion: 2 record.
        yield* projectionStore.apply({
          id: EventId.make("event:projection-unversioned-observation:preserve"),
          type: "subagent.updated",
          threadId,
          runId,
          nodeId: taskId,
          driver,
          providerInstanceId,
          occurredAt: evenLater,
          payload: {
            ...baseTask,
            updatedAt: evenLater,
          },
        });
        assert.deepEqual(
          (yield* projectionStore.getThreadProjection(threadId)).subagents[0]
            ?.terminalResultObservation,
          proven,
        );
      }),
  );

  it.effect.each([
    ["T3.CodeShip's idle compaction", "agent", "server", undefined, true, "/compact"],
    ["compacting on return", "user", "web", "onReturn", true, "/compact"],
    ["a typed /compact", "user", "mobile", undefined, false, "/compact"],
    ["a normalized idle command", "agent", "server", undefined, true, " \t\u00a0/COMPACT\u3000\n"],
    ["an ordinary prompt with idle metadata", "user", "web", "onReturn", false, "Continue"],
  ] as const)(
    "keeps the shell on the user's last turn only during %s",
    ([name, createdBy, creationSource, idleCompaction, silent, text]) =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const key = name.replaceAll(/\W+/g, "-");
        const threadId = ThreadId.make(`thread:projection-shell-silent:${key}`);
        const runId = RunId.make(`run:projection-shell-silent:${key}`);
        const messageId = MessageId.make(`message:projection-shell-silent:${key}`);
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:thread`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:projection-shell-silent"),
            title: "Idle compaction",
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
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:message`),
          type: "message.updated",
          threadId,
          occurredAt: now,
          payload: {
            createdBy,
            creationSource,
            ...(idleCompaction === undefined ? {} : { idleCompaction }),
            id: messageId,
            threadId,
            runId,
            nodeId: null,
            role: "user",
            text,
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:run`),
          type: "run.created",
          threadId,
          runId,
          nodeId: NodeId.make(`node:projection-shell-silent:${key}`),
          driver,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: messageId,
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        });

        const presented = Effect.gen(function* () {
          const sqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
            (thread) => thread.id === threadId,
          );
          const memoryShell = ProjectionStore.threadShellFromProjection(
            yield* projectionStore.getThreadProjection(threadId),
          );
          return [sqlShell, memoryShell].map((shell) => ({
            latestRunId: shell?.latestRunId ?? null,
            activityRunStatus: shell?.activityRunStatus ?? null,
            activeRunId: shell?.activeRunId ?? null,
            latestUserMessageAt: shell?.latestUserMessageAt != null,
          }));
        });
        const visible = {
          latestRunId: runId,
          activityRunStatus: "running" as const,
          activeRunId: runId,
          latestUserMessageAt: true,
        };
        const hidden = {
          latestRunId: null,
          activityRunStatus: null,
          activeRunId: null,
          latestUserMessageAt: false,
        };
        assert.deepStrictEqual(yield* presented, [
          silent ? hidden : visible,
          silent ? hidden : visible,
        ]);

        // A follow-up removed before it started stays latest unless a visible run outlives it.
        const removedRunId = RunId.make(`run:projection-shell-silent:${key}:removed`);
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:removed`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: {
            ...(yield* projectionStore.getThreadProjection(threadId)).runs[0]!,
            id: removedRunId,
            ordinal: 2,
            userMessageId: MessageId.make(`message:projection-shell-silent:${key}:removed`),
            status: "cancelled",
            startedAt: null,
            completedAt: now,
          },
        });
        assert.deepStrictEqual(
          (yield* presented).map((shell) => shell.latestRunId),
          silent ? [removedRunId, removedRunId] : [runId, runId],
        );

        // A run that fails outright, e.g. on a provider error, needs the user too.
        const running = (yield* projectionStore.getThreadProjection(threadId)).runs[0]!;
        const setRunStatus = (status: "failed" | "running") =>
          projectionStore.apply({
            id: EventId.make(`event:projection-shell-silent:${key}:run-${status}`),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...running, status, completedAt: status === "failed" ? now : null },
          });
        yield* setRunStatus("failed");
        assert.deepStrictEqual(
          (yield* presented).map((shell) => shell.latestRunId),
          [runId, runId],
        );
        yield* setRunStatus("running");

        // Claude can finish the run successfully even when its /compact failed.
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:failure`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:projection-shell-silent:${key}:compaction`),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "compaction",
            driver,
            status: "failed",
            title: "Context compaction failed",
            summary: "Not enough messages to compact.",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
        // A failure needs the user, so it surfaces even though its prompt stays hidden.
        assert.deepStrictEqual(
          yield* presented,
          [visible, visible].map((shell) =>
            silent ? { ...shell, latestUserMessageAt: false } : shell,
          ),
        );
      }),
  );

  it.effect("only exposes interruptible runs through the shell activeRunId", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:projection-shell-interruptible");
      const projectId = ProjectId.make("project:projection-shell-interruptible");
      const runId = RunId.make("run:projection-shell-interruptible");
      const rootNodeId = NodeId.make("node:projection-shell-interruptible");
      const run = {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("message:projection-shell-interruptible"),
        rootNodeId,
        activeAttemptId: null,
        status: "running" as const,
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Interruptible shell run",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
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
      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:running"),
        type: "run.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: run,
      });

      let shell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.equal(shell?.status, "running");
      assert.equal(shell?.activeRunId, runId);
      assert.equal(
        shell?.latestRunRequestedAt && DateTime.toEpochMillis(shell.latestRunRequestedAt),
        DateTime.toEpochMillis(now),
      );
      assert.equal(
        shell?.latestRunStartedAt && DateTime.toEpochMillis(shell.latestRunStartedAt),
        DateTime.toEpochMillis(now),
      );
      assert.isNull(shell?.latestRunCompletedAt);

      const requestId = RuntimeRequestId.make("request:projection-shell-question");
      for (const [responseCapability, blocking] of [
        [{ type: "message" }, false],
        [{ type: "live", providerSessionId: ProviderSessionId.make("session:question") }, true],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-question:${responseCapability.type}`),
          type: "runtime-request.updated",
          threadId,
          nodeId: rootNodeId,
          driver,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId: rootNodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability,
            createdAt: now,
            resolvedAt: null,
          },
        });
        const projection = yield* projectionStore.getThreadProjection(threadId);
        const sqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
          (row) => row.id === threadId,
        )!;
        yield* assertShellIndexCoversShells();
        for (const questionShell of [
          sqlShell,
          ProjectionStore.threadShellFromProjection(projection),
        ]) {
          assert.equal(questionShell.activeRunId, runId);
          assert.deepEqual(questionShell.pendingRuntimeRequest, {
            id: requestId,
            kind: "user_input",
            createdAt: now,
            blocking,
          });
        }
      }

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:waiting"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: { ...run, status: "waiting" },
      });

      shell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.equal(shell?.status, "waiting");
      assert.isNull(shell?.activeRunId);
      const later = DateTime.add(now, { hours: 1 });
      const newerSelection = { ...run.modelSelection, model: "newer-run-model" };
      for (const status of ["queued", "cancelled"] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:clock:newer:${status}`),
          type: "run.updated",
          threadId,
          occurredAt: later,
          payload: {
            ...run,
            id: RunId.make("run:clock:newer"),
            ordinal: 2,
            modelSelection: newerSelection,
            status,
            requestedAt: later,
            startedAt: null,
            completedAt: status === "cancelled" ? later : null,
          },
        });
        for (const activityStatus of ["preparing", "running", "waiting", "completed"] as const) {
          yield* projectionStore.apply({
            id: EventId.make(`event:clock:${status}:${activityStatus}`),
            type: "run.updated",
            threadId,
            occurredAt: later,
            payload: {
              ...run,
              status: activityStatus,
              startedAt: activityStatus === "preparing" ? null : now,
              completedAt: activityStatus === "completed" ? later : null,
            },
          });
          const projection = yield* projectionStore.getThreadProjection(threadId);
          const sqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
            (row) => row.id === threadId,
          )!;
          const memoryShell = ProjectionStore.threadShellFromProjection(projection);
          const expected = activityStatus === "completed" ? null : DateTime.toEpochMillis(now);
          const timestamp = (value: DateTime.Utc | null | undefined) =>
            value == null ? null : DateTime.toEpochMillis(value);
          assert.equal(timestamp(sqlShell.activityRunStartedAt), expected);
          assert.equal(timestamp(memoryShell.activityRunStartedAt), expected);
          // A queued message steered or removed before it started never ran, so the run that did presents.
          // Each presented run carries the selection it was started with, not the thread's.
          for (const shell of [sqlShell, memoryShell]) {
            assert.equal(shell.latestRunId, status === "cancelled" ? runId : "run:clock:newer");
            assert.deepEqual(
              shell.latestRunModelSelection,
              status === "cancelled" ? run.modelSelection : newerSelection,
            );
            assert.deepEqual(
              shell.activityRunModelSelection,
              activityStatus === "completed" ? null : run.modelSelection,
            );
          }
        }
      }
      // Removing a message after the earlier run ended leaves the cancelled run as the latest.
      yield* projectionStore.apply({
        id: EventId.make("event:clock:ended-before-cancel"),
        type: "run.updated",
        threadId,
        occurredAt: later,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      });
      const endedBeforeCancelProjection = yield* projectionStore.getThreadProjection(threadId);
      for (const shell of [
        (yield* projectionStore.getShellSnapshot()).threads.find((row) => row.id === threadId)!,
        ProjectionStore.threadShellFromProjection(endedBeforeCancelProjection),
      ]) {
        assert.equal(shell.latestRunId, "run:clock:newer");
      }

      yield* projectionStore.apply({
        id: EventId.make("event:clock:newer:held"),
        type: "run.updated",
        threadId,
        occurredAt: later,
        payload: {
          ...run,
          id: RunId.make("run:clock:newer"),
          ordinal: 2,
          status: "queued",
          queueHeld: true,
          requestedAt: later,
          startedAt: null,
          completedAt: null,
        },
      });
      const heldProjection = yield* projectionStore.getThreadProjection(threadId);
      const heldSqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (row) => row.id === threadId,
      )!;
      for (const heldShell of [
        heldSqlShell,
        ProjectionStore.threadShellFromProjection(heldProjection),
      ]) {
        assert.equal(heldShell.latestRunId, runId);
        assert.equal(heldShell.status, "completed");
      }

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:held-first"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: later,
        payload: { ...run, status: "queued", queueHeld: true, startedAt: null, completedAt: null },
      });
      const onlyHeldProjection = yield* projectionStore.getThreadProjection(threadId);
      const onlyHeldSqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (row) => row.id === threadId,
      )!;
      for (const onlyHeldShell of [
        onlyHeldSqlShell,
        ProjectionStore.threadShellFromProjection(onlyHeldProjection),
      ]) {
        assert.isNull(onlyHeldShell.latestRunId);
        assert.equal(onlyHeldShell.status, "idle");
      }

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:wake"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: later,
        payload: {
          ...run,
          status: "running",
          requestedAt: later,
          startedAt: later,
          workStartedAt: now,
        },
      });
      const wakeProjection = yield* projectionStore.getThreadProjection(threadId);
      const wakeSqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (row) => row.id === threadId,
      )!;
      for (const wakeShell of [
        wakeSqlShell,
        ProjectionStore.threadShellFromProjection(wakeProjection),
      ]) {
        assert.equal(
          wakeShell.activityRunStartedAt && DateTime.toEpochMillis(wakeShell.activityRunStartedAt),
          DateTime.toEpochMillis(now),
        );
      }
    }),
  );

  it.effect("selects only threads with runtime state that needs recovery", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const settledThreadId = ThreadId.make("thread:recovery-candidates:settled");
      const runningThreadId = ThreadId.make("thread:recovery-candidates:running");
      const memberThreadId = ThreadId.make("thread:recovery-candidates:member");
      const childThreadId = ThreadId.make("thread:recovery-candidates:child");
      const rolledBackThreadId = yield* addRolledBackRecoveryCandidate("recovery-candidates");
      const orphanedThreadId = yield* addOrphanedRecoveryCandidate("recovery-candidates");
      const projectId = ProjectId.make("project:recovery-candidates");
      const makeThread = (threadId: ThreadId) => ({
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: "Recovery candidate",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      });

      for (const threadId of [settledThreadId, runningThreadId, memberThreadId, childThreadId]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:recovery-candidates:${threadId}:created`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: makeThread(threadId),
        });
      }

      const runId = RunId.make("run:recovery-candidates:running");
      const rootNodeId = NodeId.make("node:recovery-candidates:running");
      yield* projectionStore.apply({
        id: EventId.make("event:recovery-candidates:run-created"),
        type: "run.created",
        threadId: runningThreadId,
        runId,
        nodeId: rootNodeId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId: runningThreadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:recovery-candidates:running"),
          rootNodeId,
          activeAttemptId: null,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });

      const memberId = NodeId.make("node:recovery-candidates:member");
      const childRootNodeId = NodeId.make("node:recovery-candidates:child-root");
      const nativeTaskRef = { driver, nativeId: "workflow:agent:1", strength: "strong" as const };
      const memberNode = {
        id: memberId,
        threadId: memberThreadId,
        runId: null,
        parentNodeId: NodeId.make("node:recovery-candidates:coordinator-root"),
        rootNodeId: NodeId.make("node:recovery-candidates:coordinator-root"),
        kind: "subagent" as const,
        status: "running" as const,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: nativeTaskRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      yield* projectionStore.apply({
        id: EventId.make("event:recovery-candidates:member"),
        type: "subagent.updated",
        threadId: memberThreadId,
        nodeId: memberId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: memberId,
          threadId: memberThreadId,
          runId: null,
          parentNodeId: memberNode.parentNodeId,
          origin: "provider_native",
          createdBy: "agent",
          driver,
          providerInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef,
          prompt: "Do the work",
          title: "Member",
          model: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      });
      for (const [threadId, node] of [
        [memberThreadId, memberNode],
        [
          childThreadId,
          {
            ...memberNode,
            id: childRootNodeId,
            threadId: childThreadId,
            parentNodeId: null,
            rootNodeId: childRootNodeId,
            kind: "root_turn" as const,
          },
        ],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:recovery-candidates:node:${node.id}`),
          type: "node.updated",
          threadId,
          nodeId: node.id,
          driver,
          occurredAt: now,
          payload: node,
        });
      }

      const recoveryThreadIds = yield* projectionStore.getRecoveryThreadIds("runtime");
      assert.include(recoveryThreadIds, runningThreadId);
      assert.include(recoveryThreadIds, orphanedThreadId);
      assert.include(recoveryThreadIds, memberThreadId);
      assert.include(recoveryThreadIds, childThreadId);
      assert.notInclude(recoveryThreadIds, settledThreadId);
      assert.notInclude(recoveryThreadIds, rolledBackThreadId);
      const memberRecovery = yield* projectionStore.getRuntimeRecoveryProjection(memberThreadId);
      const childRecovery = yield* projectionStore.getRuntimeRecoveryProjection(childThreadId);
      assert.deepEqual(
        memberRecovery.subagents.map((subagent) => subagent.id),
        [memberId],
      );
      assert.deepEqual(
        memberRecovery.nodes.map((node) => node.id),
        [memberId],
      );
      assert.deepEqual(
        childRecovery.nodes.map((node) => node.id),
        [childRootNodeId],
      );
      yield* projectionStore.apply({
        id: EventId.make("event:recovery-candidates:member-cancelled"),
        type: "subagent.updated",
        threadId: memberThreadId,
        nodeId: memberId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...memberRecovery.subagents[0]!,
          status: "cancelled",
          completedAt: now,
          updatedAt: now,
        },
      });
      assert.include(yield* projectionStore.getRecoveryThreadIds("runtime"), childThreadId);
    }),
  );

  it.effect("lists threads whose latest run a lost connection stopped", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const offline = yield* failCandidateRun("network-offline", "transport_error");
      yield* failCandidateRun("network-rejected", "provider_error");
      const setup = yield* failCandidateRun(
        "network-setup",
        "transport_error",
        ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
      );
      const start = yield* failCandidateRun(
        "network-start",
        "transport_error",
        ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
      );
      const catalog = yield* failCandidateRun(
        "network-catalog",
        "transport_error",
        ORCHESTRATION_V2_PROMPT_NOT_SENT_FAILURE_CODE,
        "AcpCatalogUnavailableError",
      );
      const stopped = yield* failCandidateRun("network-stopped", "transport_error");
      yield* store.apply({
        id: EventId.make("event:network-stopped:stop"),
        type: "turn-item.updated",
        threadId: stopped.threadId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("network-stopped:stop"),
          threadId: stopped.threadId,
          runId: stopped.run.id,
          nodeId: stopped.run.rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 3,
          status: "completed",
          title: "Interrupt requested",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "run_interrupt_request",
          message: "Stopped by the user.",
        },
      });
      const listed = (since: DateTime.Utc) =>
        store
          .getNetworkRecoveryCandidates({ now, since })
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => [row.threadId, row.run.id, row.undelivered, row.overloaded]),
            ),
          );
      const dayAgo = DateTime.add(now, { hours: -24 });
      assert.deepEqual(yield* listed(dayAgo), [
        [catalog.threadId, catalog.run.id, true, true],
        [offline.threadId, offline.run.id, false, false],
        [setup.threadId, setup.run.id, true, false],
        [start.threadId, start.run.id, true, false],
      ]);
      assert.deepEqual(yield* listed(DateTime.add(now, { minutes: 1 })), []);
      // A queued message starts on its own once the failed run ends.
      const queuedRunId = RunId.make("run:network-offline:queued");
      yield* store.apply({
        id: EventId.make("event:network-offline:queued"),
        type: "run.created",
        threadId: offline.threadId,
        runId: queuedRunId,
        nodeId: NodeId.make("node:network-offline:queued"),
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...offline.run,
          id: queuedRunId,
          ordinal: offline.run.ordinal + 1,
          rootNodeId: NodeId.make("node:network-offline:queued"),
          userMessageId: MessageId.make("message:network-offline:queued"),
          status: "queued",
          startedAt: null,
          completedAt: null,
        },
      });
      assert.deepEqual(yield* listed(dayAgo), [
        [catalog.threadId, catalog.run.id, true, true],
        [setup.threadId, setup.run.id, true, false],
        [start.threadId, start.run.id, true, false],
      ]);
    }),
  );

  it.effect("lists threads an overloaded provider stopped, unless the person set them aside", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const overloaded = (suffix: string, code = "api_error_529") =>
        failCandidateRun(`overloaded-${suffix}`, "provider_error", code);
      const claude = yield* overloaded("claude");
      const codex = yield* overloaded("codex", "serverOverloaded");
      const kimi = yield* overloaded("kimi", "provider.overloaded");
      const gateway = yield* overloaded("gateway", "overloaded");
      yield* overloaded("server-error", "api_error_500");

      const setAside = Effect.fnUntraced(function* (
        suffix: string,
        change: (thread: OrchestrationV2AppThread) => Partial<OrchestrationV2AppThread>,
      ) {
        const { threadId } = yield* overloaded(suffix);
        const { thread } = yield* store.getThreadProjection(threadId);
        yield* store.apply({
          id: EventId.make(`event:overloaded-${suffix}:set-aside`),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: now,
          payload: { ...thread, ...change(thread) },
        });
        return thread;
      });
      const awake = yield* setAside("snoozed", () => ({
        snoozedUntil: DateTime.add(now, { hours: 1 }),
      }));
      yield* setAside("settled", () => ({ settledOverride: "settled", settledAt: now }));
      yield* setAside("archived", () => ({ archivedAt: now }));
      yield* setAside("delegated", (thread) => ({
        lineage: {
          ...thread.lineage,
          parentThreadId: claude.threadId,
          relationshipToParent: "subagent",
        },
      }));
      const addItem = (
        { threadId, run }: typeof claude,
        ordinal: number,
        item:
          | { readonly type: "run_interrupt_request"; readonly message: string }
          | {
              readonly type: "assistant_message";
              readonly messageId: MessageId;
              readonly text: string;
              readonly streaming: boolean;
            },
      ) => {
        const at = DateTime.add(now, { minutes: ordinal });
        return store.apply({
          id: EventId.make(`event:${run.id}:${ordinal}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: at,
          payload: {
            id: TurnItemId.make(`${run.id}:${ordinal}`),
            threadId,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            startedAt: at,
            completedAt: at,
            updatedAt: at,
            ...item,
          },
        });
      };
      yield* addItem(yield* overloaded("stopped"), 3, {
        type: "run_interrupt_request",
        message: "Stopped by the user.",
      });
      // Claude writes the 529 itself as a reply, which is not the agent at work.
      yield* addItem(claude, 4, {
        type: "assistant_message",
        messageId: MessageId.make("message:overloaded-claude:error"),
        text: "API Error: 529 Overloaded.",
        streaming: false,
      });

      const listed = yield* store.getNetworkRecoveryCandidates({
        now,
        since: DateTime.add(now, { hours: -24 }),
      });
      assert.deepEqual(
        listed
          .filter((row) => row.threadId.startsWith("thread:overloaded-"))
          .map((row) => [row.run.id, row.overloaded, row.undelivered, row.lastWorkAt]),
        [claude, codex, gateway, kimi].map(({ run }) => [run.id, true, false, now]),
      );
      // The tests share one store, and others read its earliest snooze end.
      yield* store.apply({
        id: EventId.make("event:overloaded-snoozed:awake"),
        type: "thread.metadata-updated",
        threadId: awake.id,
        occurredAt: now,
        payload: awake,
      });
    }),
  );

  it.effect("lists threads a rejected login stopped, and whether the agent did any work", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("signed-out");
      const previous = (yield* store.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const failedRunId = RunId.make("run:signed-out:failed");
      const rootNodeId = NodeId.make("node:signed-out:failed");
      const messageId = MessageId.make("message:signed-out:failed");
      const run = {
        ...previous,
        id: failedRunId,
        ordinal: previous.ordinal + 1,
        rootNodeId,
        userMessageId: messageId,
        status: "failed" as const,
        completedAt: DateTime.add(now, { seconds: 1 }),
      };
      const listed = (maxAgeMs = 60_000) =>
        store
          .getSignedOutCandidates({ now: DateTime.add(now, { seconds: 2 }), maxAgeMs })
          .pipe(Effect.map((rows) => rows.find((row) => row.id === threadId)));
      const screenshot = {
        type: "image" as const,
        id: ChatAttachmentId.make("signed-out-inbox"),
        name: "inbox.png",
        mimeType: "image/png",
        sizeBytes: 1024,
      };
      yield* store.apply({
        id: EventId.make("event:signed-out:message"),
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: messageId,
          threadId,
          runId: failedRunId,
          nodeId: rootNodeId,
          createdBy: "user",
          creationSource: "server",
          role: "user",
          text: "Summarise the inbox",
          attachments: [screenshot],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* store.apply({
        id: EventId.make("event:signed-out:run"),
        type: "run.created",
        threadId,
        runId: failedRunId,
        nodeId: rootNodeId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { ...run, status: "running" as const, completedAt: null },
      });
      const errorItem = (code: string) => ({
        id: TurnItemId.make("item:signed-out:error"),
        threadId,
        runId: failedRunId,
        nodeId: rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "failed" as const,
        title: "Claude could not authenticate",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "error" as const,
        failure: {
          class: "provider_error" as const,
          message: "Claude could not authenticate.",
          code,
          retryable: null,
        },
      });
      const withoutFailure = ({ failure: _failure, ...item }: ReturnType<typeof errorItem>) => item;
      const applyError = (code: string) =>
        store.apply({
          id: EventId.make(`event:signed-out:error:${code}`),
          type: "turn-item.updated",
          threadId,
          runId: failedRunId,
          nodeId: rootNodeId,
          driver,
          occurredAt: now,
          payload: errorItem(code),
        });
      yield* applyError("api_error_500");
      yield* store.apply({
        id: EventId.make("event:signed-out:failed:other"),
        type: "run.updated",
        threadId,
        runId: failedRunId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: run,
      });
      assert.isUndefined(yield* listed(), "another failure is not a rejected login");

      yield* applyError("authentication_failed");
      const candidate = yield* listed();
      assert.equal(candidate?.latestRunId, failedRunId);
      assert.equal(candidate?.latestRunProviderInstanceId, providerInstanceId);
      assert.deepEqual(candidate?.latestRunCompletedAt, run.completedAt);
      assert.equal(candidate?.latestRunUserMessageId, messageId);
      assert.isFalse(candidate?.workDone);
      assert.deepEqual(candidate?.message, {
        text: "Summarise the inbox",
        attachments: [screenshot],
      });
      assert.isUndefined(yield* listed(500), "an older failure is left alone");

      yield* store.apply({
        id: EventId.make("event:signed-out:work"),
        type: "turn-item.updated",
        threadId,
        runId: failedRunId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          ...withoutFailure(errorItem("authentication_failed")),
          id: TurnItemId.make("item:signed-out:work"),
          ordinal: 2,
          status: "completed" as const,
          type: "command_execution" as const,
          title: "ran",
          input: "ls",
        },
      });
      assert.isTrue((yield* listed())?.workDone);
    }),
  );

  it.effect(
    "lists zero-work auth_refresh_failed scheduled runs with task fallbacks and short cooldown limits",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = yield* addRolledBackRecoveryCandidate("auth-refresh");
        const previous = (yield* store.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        const refreshInstanceId = ProviderInstanceId.make("codex_auth_refresh_test");
        const taskId = ScheduledTaskId.make("scheduled:auth-refresh");
        const fallback: ModelSelection = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-1",
        };
        const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
        if (!columns.some((column) => column.name === "fallback_model_selections_json")) {
          yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN fallback_model_selections_json TEXT`;
        }
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
            workspace_strategy_json, model_selection_json, fallback_model_selections_json,
            runtime_mode, interaction_mode, created_by, creation_source,
            created_at, updated_at, next_run_at, last_run_at, last_run_status, last_run_error, run_count
          ) VALUES (
            ${taskId}, 'Check', 'Run check', 1, '{"type":"interval","everyMinutes":30}',
            ${ProjectId.make("project:test")}, NULL, '{"type":"project_root"}',
            ${JSON.stringify({ instanceId: refreshInstanceId, model: "gpt-5.4" })},
            ${JSON.stringify([fallback])},
            'full-access', 'default', 'user', 'web',
            ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, NULL, NULL, 'idle', NULL, 0
          )
        `;
        const failedRunId = RunId.make("run:auth-refresh:failed");
        const rootNodeId = NodeId.make("node:auth-refresh:failed");
        const messageId = MessageId.make("message:auth-refresh:failed");
        yield* store.apply({
          id: EventId.make("event:auth-refresh:message"),
          type: "message.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId,
            runId: failedRunId,
            nodeId: rootNodeId,
            createdBy: "user",
            creationSource: "server",
            scheduledTaskId: taskId,
            role: "user",
            text: "Run check",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* store.apply({
          id: EventId.make("event:auth-refresh:run"),
          type: "run.created",
          threadId,
          runId: failedRunId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId: refreshInstanceId,
          occurredAt: now,
          payload: {
            ...previous,
            id: failedRunId,
            providerInstanceId: refreshInstanceId,
            ordinal: previous.ordinal + 1,
            rootNodeId,
            userMessageId: messageId,
            status: "failed",
            completedAt: DateTime.add(now, { seconds: 1 }),
          },
        });
        yield* store.apply({
          id: EventId.make("event:auth-refresh:error"),
          type: "turn-item.updated",
          threadId,
          runId: failedRunId,
          nodeId: rootNodeId,
          driver,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:auth-refresh:error"),
            threadId,
            runId: failedRunId,
            nodeId: rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "failed",
            title: "Provider session failed to open",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "error",
            failure: {
              class: "provider_error",
              message: "Could not renew the ChatGPT connection. Retry, or sign in again.",
              code: AUTH_REFRESH_FAILED_FAILURE_CODE,
              retryable: true,
            },
          },
        });

        const candidate = (yield* store.getSignedOutCandidates({
          now: DateTime.add(now, { seconds: 2 }),
          maxAgeMs: 60_000,
        })).find((row) => row.id === threadId);
        assert.equal(candidate?.latestRunId, failedRunId);
        assert.equal(candidate?.failureCode, AUTH_REFRESH_FAILED_FAILURE_CODE);
        assert.isTrue(candidate?.scheduled);
        assert.deepEqual(candidate?.fallbackModelSelections, [fallback]);
        assert.equal(candidate?.message.scheduledTaskId, taskId);
        assert.isFalse(candidate?.workDone);

        // The failed turn item alone holds nothing: session open records the cooldown itself.
        const beforeRecord = yield* store.getUsageLimitedProviderInstances(
          DateTime.add(now, { seconds: 30 }),
          () => false,
        );
        assert.isFalse(beforeRecord.has(refreshInstanceId));
        yield* store.recordUsageLimitRefusal({
          providerInstanceId: refreshInstanceId,
          refusedAt: now,
          resetAt: DateTime.formatIso(
            DateTime.add(now, { milliseconds: AUTH_REFRESH_FAILURE_COOLDOWN_MS }),
          ),
          code: AUTH_REFRESH_FAILED_FAILURE_CODE,
          modelScope: null,
        });
        const duringCooldown = yield* store.getUsageLimitedProviderInstances(
          DateTime.add(now, { seconds: 30 }),
          () => false,
        );
        assert.isTrue(
          duringCooldown.get(refreshInstanceId)?.some((entry) => entry.authRefreshFailure === true),
        );

        const afterCooldown = yield* store.getUsageLimitedProviderInstances(
          DateTime.add(now, { milliseconds: AUTH_REFRESH_FAILURE_COOLDOWN_MS + 1000 }),
          () => false,
        );
        assert.isFalse(
          afterCooldown
            .get(refreshInstanceId)
            ?.some((entry) => entry.authRefreshFailure === true) ?? false,
        );
        yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`;
        yield* sql`DELETE FROM orchestration_v2_usage_limit_refusals WHERE provider_instance_id = ${refreshInstanceId}`;
        yield* sql`DELETE FROM scheduled_tasks WHERE task_id = ${taskId}`;
      }),
  );

  it.effect(
    "resolves the scheduled task fallbacks of an auth_refresh_failed run that continued a usage-limited scheduled run",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = yield* addRolledBackRecoveryCandidate("auth-refresh-chain");
        const now = yield* DateTime.now;
        const limitedInstanceId = ProviderInstanceId.make("codex_chain_limited");
        const refreshInstanceId = ProviderInstanceId.make("codex_chain_refresh");
        const taskId = ScheduledTaskId.make("scheduled:auth-refresh-chain");
        const fallback: ModelSelection = {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-1",
        };
        const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
        if (!columns.some((column) => column.name === "fallback_model_selections_json")) {
          yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN fallback_model_selections_json TEXT`;
        }
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
            workspace_strategy_json, model_selection_json, fallback_model_selections_json,
            runtime_mode, interaction_mode, created_by, creation_source,
            created_at, updated_at, next_run_at, last_run_at, last_run_status, last_run_error, run_count
          ) VALUES (
            ${taskId}, 'Check', 'Run check', 1, '{"type":"interval","everyMinutes":30}',
            ${ProjectId.make("project:test")}, NULL, '{"type":"project_root"}',
            ${JSON.stringify({ instanceId: limitedInstanceId, model: "gpt-5.4" })},
            ${JSON.stringify([fallback])},
            'full-access', 'default', 'user', 'web',
            ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, NULL, NULL, 'idle', NULL, 0
          )
        `;
        yield* applyFailedRunChain(threadId, [
          {
            key: "origin",
            providerInstanceId: limitedInstanceId,
            scheduledTaskId: taskId,
            failure: {
              class: "usage_limit",
              message: "Usage limit reached.",
              code: "usage_limit_reached",
              retryable: true,
            },
          },
          {
            key: "continuation",
            providerInstanceId: refreshInstanceId,
            failure: authRefreshFailure,
          },
        ]);

        const candidate = (yield* store.getSignedOutCandidates({
          now: DateTime.add(now, { seconds: 5 }),
          maxAgeMs: 60_000,
        })).find((row) => row.id === threadId);
        assert.equal(candidate?.latestRunId, RunId.make(`run:${threadId}:continuation`));
        assert.equal(candidate?.authRefreshFailovers, 0);
        assert.equal(candidate?.message.scheduledTaskId, undefined);
        assert.isTrue(candidate?.scheduled);
        assert.deepEqual(candidate?.fallbackModelSelections, [fallback]);
        yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`;
        yield* sql`DELETE FROM scheduled_tasks WHERE task_id = ${taskId}`;
      }),
  );

  it.effect(
    "counts every refresh-failure failover in the continuation chain across other failures and resumes",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = yield* addRolledBackRecoveryCandidate("auth-refresh-mixed");
        const now = yield* DateTime.now;
        const instanceA = ProviderInstanceId.make("codex_mixed_a");
        const instanceB = ProviderInstanceId.make("codex_mixed_b");
        yield* applyFailedRunChain(threadId, [
          {
            key: "origin",
            providerInstanceId: instanceA,
            failure: authRefreshFailure,
          },
          {
            key: "failover-1",
            providerInstanceId: instanceB,
            messageId: `auth-refresh-failover:1:${threadId}:origin:${instanceB}`,
            failure: {
              class: "provider_error",
              message: "Authentication failed.",
              code: "authentication_failed",
              retryable: false,
            },
          },
          {
            key: "resume",
            providerInstanceId: instanceB,
            messageId: `signed-in-resume:${threadId}:failover-1`,
            failure: authRefreshFailure,
          },
          {
            key: "failover-2",
            providerInstanceId: instanceA,
            messageId: `auth-refresh-failover:1:${threadId}:resume:${instanceA}`,
            failure: authRefreshFailure,
          },
        ]);

        const candidate = (yield* store.getSignedOutCandidates({
          now: DateTime.add(now, { seconds: 10 }),
          maxAgeMs: 60_000,
        })).find((row) => row.id === threadId);
        assert.equal(candidate?.authRefreshFailovers, 2);
        yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`;
      }),
  );

  it.effect("counts a refresh-failure failover whose run an in-place restart took over", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* addRolledBackRecoveryCandidate("auth-refresh-restarted");
      const now = yield* DateTime.now;
      const instanceA = ProviderInstanceId.make("codex_restarted_a");
      const instanceB = ProviderInstanceId.make("codex_restarted_b");
      yield* applyFailedRunChain(threadId, [
        { key: "origin", providerInstanceId: instanceA, failure: authRefreshFailure },
        {
          key: "failover-1",
          providerInstanceId: instanceB,
          messageId: `auth-refresh-failover:1:${threadId}:origin:${instanceB}`,
          restartMessageId: `usage-limit-restart:${threadId}:failover-1`,
          failure: authRefreshFailure,
        },
      ]);

      const candidate = (yield* store.getSignedOutCandidates({
        now: DateTime.add(now, { seconds: 10 }),
        maxAgeMs: 60_000,
      })).find((row) => row.id === threadId);

      assert.equal(candidate?.authRefreshFailovers, 1);
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`;
    }),
  );

  it.effect(
    "resends a restarted fresh-session schedule run with the task its own prompt named",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = yield* addRolledBackRecoveryCandidate("auth-refresh-restarted-schedule");
        const now = yield* DateTime.now;
        const taskId = ScheduledTaskId.make("schedule:restarted-fresh");
        yield* applyFailedRunChain(threadId, [
          {
            key: "scheduled",
            providerInstanceId: ProviderInstanceId.make("codex_restarted_schedule"),
            scheduledTaskId: taskId,
            restartMessageId: `usage-limit-restart:${threadId}:scheduled`,
            freshContext: true,
            failure: authRefreshFailure,
          },
        ]);

        const candidate = (yield* store.getSignedOutCandidates({
          now: DateTime.add(now, { seconds: 10 }),
          maxAgeMs: 60_000,
        })).find((row) => row.id === threadId);

        assert.equal(candidate?.message.scheduledTaskId, taskId);
        yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`;
      }),
  );

  it.effect("counts refresh-failure failovers that lie beyond the resume depth limit", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* addRolledBackRecoveryCandidate("auth-refresh-deep");
      const now = yield* DateTime.now;
      const instanceA = ProviderInstanceId.make("codex_deep_a");
      const instanceB = ProviderInstanceId.make("codex_deep_b");
      const usageLimited = Array.from({ length: 14 }, (_, index) => ({
        key: `limited-${index}`,
        providerInstanceId: instanceA,
        failure: {
          class: "usage_limit" as const,
          message: "Usage limit reached.",
          code: "usage_limit_reached",
          retryable: true,
        },
      }));
      yield* applyFailedRunChain(threadId, [
        { key: "origin", providerInstanceId: instanceA, failure: authRefreshFailure },
        {
          key: "failover-1",
          providerInstanceId: instanceB,
          messageId: `auth-refresh-failover:1:${threadId}:origin:${instanceB}`,
          failure: authRefreshFailure,
        },
        {
          key: "failover-2",
          providerInstanceId: instanceA,
          messageId: `auth-refresh-failover:2:${threadId}:failover-1:${instanceA}`,
          failure: authRefreshFailure,
        },
        ...usageLimited,
        { key: "latest", providerInstanceId: instanceA, failure: authRefreshFailure },
      ]);

      const candidate = (yield* store.getSignedOutCandidates({
        now: DateTime.add(now, { seconds: 30 }),
        maxAgeMs: 60_000,
      })).find((row) => row.id === threadId);
      assert.equal(candidate?.authRefreshFailovers, 2);
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`;
    }),
  );

  it.effect("a limited Auto chat keeps the tier its own run, else its first run, asked for", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const suffix = "limit-routing-constraints";
      const threadId = yield* addRolledBackRecoveryCandidate(suffix);
      yield* applyFailedRunChain(threadId, [
        {
          key: "later-turn",
          providerInstanceId,
          failure: {
            class: "usage_limit",
            message: "Plan limit reached.",
            code: "usage_limit_reached",
            retryable: true,
            resetAt: "2099-01-01T00:00:00.000Z",
          },
        },
      ]);
      const { thread, runs } = yield* store.getThreadProjection(threadId);
      const [first, later] = [runs[0]!, runs[1]!];
      const routeRun = (
        run: OrchestrationV2Run,
        routingConstraints: AutoRoutingConstraints | undefined,
      ) =>
        store.apply({
          id: EventId.make(`event:${suffix}:${run.id}:${routingConstraints?.capabilityTier}`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: {
            ...run,
            autoRoute: {
              version: 1,
              selection: modelSelection,
              driver,
              entitlement: "codex-plan",
              decidedAt: DateTime.formatIso(now),
              workClass: "scheduled",
              reason: "upcoming_reset",
              alternative: null,
              observedAt: DateTime.formatIso(now),
              resetsAt: null,
              inventory: "measured",
              ...(routingConstraints && { routingConstraints }),
            },
          },
        });
      const limited = store
        .getLimitRecoveryCandidates({
          now: DateTime.add(now, { seconds: 10 }),
          autoResume: true,
          snooze: false,
        })
        .pipe(
          Effect.map((rows) => rows.find((row) => row.id === threadId)),
          Effect.tap((row) => Effect.sync(() => assert.equal(row?.latestRunId, later.id))),
        );
      const asked = { capabilityTier: "standard", minTier: "fast" } as const;

      yield* routeRun(first, undefined);
      assert.isUndefined(yield* store.getAutoRoutingConstraints(threadId, later.id));
      yield* routeRun(first, asked);
      yield* routeRun(later, undefined);
      assert.deepEqual(yield* store.getAutoRoutingConstraints(threadId, later.id), asked);
      assert.deepEqual(yield* store.getAutoRoutingConstraints(threadId), asked);

      assert.isUndefined((yield* limited)?.routingConstraints);
      yield* store.apply({
        id: EventId.make(`event:${suffix}:auto`),
        type: "thread.metadata-updated",
        threadId,
        occurredAt: now,
        payload: { ...thread, modelSelection: { ...thread.modelSelection, quotaAwareAuto: true } },
      });
      assert.deepEqual((yield* limited)?.routingConstraints, asked);

      yield* routeRun(later, { capabilityTier: "deep" });
      assert.deepEqual((yield* limited)?.routingConstraints, { capabilityTier: "deep" });
      assert.deepEqual(yield* store.getAutoRoutingConstraints(threadId), asked);

      // A newer build can save a tier this one does not know; the sweep must still see the chat.
      yield* sql`UPDATE orchestration_v2_projection_runs
        SET payload_json = json_set(
          payload_json, '$.autoRoute.routingConstraints.capabilityTier', 'a-newer-tier')
        WHERE run_id = ${later.id}`;
      assert.isUndefined((yield* limited)?.routingConstraints);
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`;
    }),
  );

  it.effect(
    "leaves latestRunWorkDone false for Antigravity/Claude refusal notices and zero-progress restarted held attempts",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = yield* addRolledBackRecoveryCandidate("limit-refusal-attempts");
        const original = (yield* store.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        const attempt1 = RunAttemptId.make("attempt:limit-refusal-attempts:1");
        const attempt2 = RunAttemptId.make("attempt:limit-refusal-attempts:2");
        const pt1 = ProviderTurnId.make("pt:limit-refusal-attempts:1");
        const pt2 = ProviderTurnId.make("pt:limit-refusal-attempts:2");
        const resetResumeMessageId = MessageId.make(
          `limit-reset-resume:${threadId}:${original.id}`,
        );

        // Register provider turns for attempt 1 (did real work) and attempt 2 (restarted held run).
        for (const [id, attemptId, ordinal] of [
          [pt1, attempt1, 1],
          [pt2, attempt2, 2],
        ] as const) {
          yield* store.apply({
            id: EventId.make(`event:limit-refusal:pt:${ordinal}`),
            type: "provider-turn.updated",
            threadId,
            occurredAt: now,
            payload: {
              id,
              providerThreadId: ProviderThreadId.make("pthread:limit-refusal-attempts"),
              nodeId: original.rootNodeId!,
              runAttemptId: attemptId,
              nativeTurnRef: null,
              ordinal,
              status: "failed",
              startedAt: now,
              completedAt: now,
            },
          });
        }

        // Update run to attempt 2 with the limit-reset-resume userMessageId (as restart_active does).
        yield* store.apply({
          id: EventId.make("event:limit-refusal:run:attempt2"),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: {
            ...original,
            activeAttemptId: attempt2,
            userMessageId: resetResumeMessageId,
            status: "failed",
            completedAt: now,
          },
        });

        // Attempt 2 receives provider refusal assistant_message notices and late attempt-1 work before failing.
        yield* store.apply({
          id: EventId.make("event:limit-refusal:prompt2"),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:limit-refusal:prompt2"),
            threadId,
            runId: original.id,
            nodeId: original.rootNodeId,
            providerThreadId: null,
            providerTurnId: pt2,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 10,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            createdBy: "user",
            creationSource: "server",
            messageId: resetResumeMessageId,
            inputIntent: "turn_start",
            text: "Continue where you left off.",
            attachments: [],
          },
        });
        yield* store.apply({
          id: EventId.make("event:limit-refusal:ag-notice"),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:limit-refusal:ag-notice"),
            threadId,
            runId: original.id,
            nodeId: original.rootNodeId,
            providerThreadId: null,
            providerTurnId: pt2,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 11,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make("msg:limit-refusal:ag"),
            text: "Usage Limit Reached. You have reached your current quota.",
            streaming: false,
          },
        });
        yield* store.apply({
          id: EventId.make("event:limit-refusal:claude-notice"),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:limit-refusal:claude-notice"),
            threadId,
            runId: original.id,
            nodeId: original.rootNodeId,
            providerThreadId: null,
            providerTurnId: pt2,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 12,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make("msg:limit-refusal:claude"),
            text: "You've reached your Fable limit. Switch to another model to continue.",
            streaming: false,
          },
        });
        yield* store.apply({
          id: EventId.make("event:limit-refusal:late-attempt1-work"),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:limit-refusal:late-attempt1-work"),
            threadId,
            runId: original.id,
            nodeId: original.rootNodeId,
            providerThreadId: null,
            providerTurnId: pt1,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 13,
            status: "completed",
            title: "stale attempt 1 command",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "command_execution",
            input: "echo stale",
            output: "stale",
          },
        });
        yield* store.apply({
          id: EventId.make("event:limit-refusal:error"),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:limit-refusal:error"),
            threadId,
            runId: original.id,
            nodeId: original.rootNodeId,
            providerThreadId: null,
            providerTurnId: pt2,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 14,
            status: "failed",
            title: "Usage limit reached",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "error",
            failure: {
              class: "usage_limit",
              message: "You have reached your Antigravity quota for this period.",
              resetAt: "2099-01-01T00:00:00.000Z",
              code: "QUOTA_EXHAUSTED",
              retryable: true,
            },
          },
        });

        const beforeAttempt2Work = (yield* store.getLimitRecoveryCandidates({
          now,
          autoResume: true,
          snooze: false,
        })).find((row) => row.id === threadId);
        assert.isDefined(beforeAttempt2Work);
        assert.strictEqual(beforeAttempt2Work?.latestRunUserMessageId, resetResumeMessageId);
        // Attempt 1's earlier work (ordinal 1), late attempt 1 work (ordinal 13 on pt1),
        // and attempt 2's refusal assistant_message notices must NOT mark attempt 2 as work done.
        assert.isFalse(beforeAttempt2Work?.latestRunWorkDone);
        assert.isUndefined(beforeAttempt2Work?.latestRunResumeDepth);
        // A zero-progress run that continues another run is a resume that hit a limit again.
        yield* sql`UPDATE orchestration_v2_projection_runs
          SET payload_json = json_set(payload_json, '$.usageLimitContinuationOfRunId', 'run:earlier-limited')
          WHERE thread_id = ${threadId} AND run_id = ${beforeAttempt2Work!.latestRunId!}`;
        assert.strictEqual(
          (yield* store.getLimitRecoveryCandidates({ now, autoResume: true, snooze: false })).find(
            (row) => row.id === threadId,
          )?.latestRunResumeDepth,
          1,
        );
        yield* sql`UPDATE orchestration_v2_projection_runs
          SET payload_json = json_remove(payload_json, '$.usageLimitContinuationOfRunId')
          WHERE thread_id = ${threadId} AND run_id = ${beforeAttempt2Work!.latestRunId!}`;

        // Once attempt 2 actually performs work (reasoning / tool call on pt2 after ordinal 10),
        // latestRunWorkDone flips to true.
        yield* store.apply({
          id: EventId.make("event:limit-refusal:attempt2-work"),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:limit-refusal:attempt2-work"),
            threadId,
            runId: original.id,
            nodeId: original.rootNodeId,
            providerThreadId: null,
            providerTurnId: pt2,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 15,
            status: "completed",
            title: "real attempt 2 work",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "command_execution",
            input: "git status",
            output: "clean",
          },
        });
        const afterAttempt2Work = (yield* store.getLimitRecoveryCandidates({
          now,
          autoResume: true,
          snooze: false,
        })).find((row) => row.id === threadId);
        assert.isTrue(afterAttempt2Work?.latestRunWorkDone);
        yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`;
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${DateTime.formatIso(now)} WHERE thread_id = ${threadId}`;
      }),
  );

  it.effect("projects only the latest failed root turn's limit into SQL and memory shells", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("limit-shell");
      const otherThreadId = yield* addRolledBackRecoveryCandidate("other-limit-shell");
      const original = (yield* store.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const limitItem = {
        id: TurnItemId.make("limit-shell:error"),
        threadId,
        runId: original.id,
        nodeId: original.rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "failed" as const,
        title: "Usage limit reached",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "error" as const,
        failure: {
          class: "usage_limit" as const,
          message: "Plan limit reached.",
          resetAt: "2099-01-01T00:00:00.000Z",
          code: "usageLimitExceeded",
          retryable: null,
        },
      };
      const applyRun = (status: typeof original.status, rootNodeId = original.rootNodeId) =>
        store.apply({
          id: EventId.make(`event:limit-shell:run:${status}:${rootNodeId}`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: { ...original, rootNodeId, status },
        });
      const assertSummary = Effect.fnUntraced(function* (
        lastError: string | null,
        lastErrorClass: string | null,
      ) {
        const projection = yield* store.getThreadProjection(threadId);
        const memoryShell = ProjectionStore.threadShellFromProjection(projection);
        const shells = yield* store.getShellSnapshot();
        const sqlShell = shells.threads.find((row) => row.id === threadId)!;
        for (const shell of [memoryShell, sqlShell]) {
          assert.equal(shell.lastError, lastError);
          assert.equal(shell.lastErrorClass, lastErrorClass);
          assert.equal(
            shell.usageLimitResetAt,
            lastErrorClass === "usage_limit" ? "2099-01-01T00:00:00.000Z" : null,
          );
        }
        assert.isNull(shells.threads.find((row) => row.id === otherThreadId)!.lastErrorClass);
        const candidates = yield* store.getLimitRecoveryCandidates({
          now,
          autoResume: true,
          snooze: false,
        });
        const candidate = candidates.find((row) => row.id === threadId);
        if (lastErrorClass === "usage_limit") {
          assert.deepEqual(candidate, {
            id: sqlShell.id,
            projectId: sqlShell.projectId,
            providerInstanceId: sqlShell.providerInstanceId,
            modelSelection: sqlShell.modelSelection,
            runtimeMode: sqlShell.runtimeMode,
            latestRunProviderInstanceId: sqlShell.providerInstanceId,
            latestRunModel: sqlShell.modelSelection.model,
            status: sqlShell.status,
            lastErrorClass: sqlShell.lastErrorClass,
            usageLimitResetAt: sqlShell.usageLimitResetAt,
            latestRunId: sqlShell.latestRunId,
            latestRunUserMessageId: original.userMessageId,
            latestRunWorkDone: true,
            latestRunStopRequested: false,
            latestRunCompletedAt: sqlShell.latestRunCompletedAt,
            updatedAt: sqlShell.updatedAt,
            archivedAt: sqlShell.archivedAt,
            settledOverride: sqlShell.settledOverride,
            pendingRuntimeRequest: null,
            limitRecovery: sqlShell.limitRecovery,
            snoozedUntil: sqlShell.snoozedUntil,
          });
        } else assert.isUndefined(candidate);
        assert.isUndefined(candidates.find((row) => row.id === otherThreadId));
      });
      yield* store.apply({
        id: EventId.make("event:limit-shell:error"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: limitItem,
      });
      yield* applyRun("failed");
      yield* assertSummary("Plan limit reached.", "usage_limit");
      const queuedRunId = RunId.make("run:limit-shell:queued");
      yield* store.apply({
        id: EventId.make("event:limit-shell:queued"),
        type: "run.created",
        threadId,
        runId: queuedRunId,
        nodeId: NodeId.make("node:limit-shell:queued"),
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...original,
          id: queuedRunId,
          ordinal: original.ordinal + 1,
          rootNodeId: NodeId.make("node:limit-shell:queued"),
          userMessageId: MessageId.make("message:limit-shell:queued"),
          status: "queued",
          startedAt: null,
          completedAt: null,
        },
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      const queuedProjection = yield* store.getThreadProjection(threadId);
      const queuedMemoryShell = ProjectionStore.threadShellFromProjection(queuedProjection);
      const queuedSqlShell = (yield* store.getShellSnapshot()).threads.find(
        (row) => row.id === threadId,
      )!;
      assert.equal(queuedMemoryShell.status, "failed");
      assert.equal(queuedMemoryShell.latestRunId, original.id);
      assert.equal(queuedSqlShell.status, "failed");
      assert.equal(queuedSqlShell.latestRunId, original.id);
      assert.equal(queuedProjection.runs.find((run) => run.id === queuedRunId)?.status, "queued");
      const cancelledRunId = RunId.make("run:limit-shell:cancelled-queued");
      yield* store.apply({
        id: EventId.make("event:limit-shell:cancelled-queued"),
        type: "run.created",
        threadId,
        runId: cancelledRunId,
        nodeId: NodeId.make("node:limit-shell:cancelled-queued"),
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...original,
          id: cancelledRunId,
          ordinal: original.ordinal + 2,
          rootNodeId: NodeId.make("node:limit-shell:cancelled-queued"),
          userMessageId: MessageId.make("message:limit-shell:cancelled-queued"),
          status: "cancelled",
          startedAt: null,
          completedAt: now,
        },
      });
      yield* store.apply({
        id: EventId.make("event:limit-shell:cancelled-queued-message"),
        type: "turn-item.updated",
        threadId,
        runId: cancelledRunId,
        nodeId: NodeId.make("node:limit-shell:cancelled-queued"),
        driver,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: TurnItemId.make("limit-shell:cancelled-queued-message"),
          threadId,
          runId: cancelledRunId,
          nodeId: NodeId.make("node:limit-shell:cancelled-queued"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 3,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          messageId: MessageId.make("message:limit-shell:cancelled-queued"),
          inputIntent: "turn_start",
          text: "cancelled before the provider started",
          attachments: [],
        },
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      const aheadRunId = RunId.make("run:limit-shell:ran-ahead");
      yield* store.apply({
        id: EventId.make("event:limit-shell:ran-ahead"),
        type: "run.created",
        threadId,
        runId: aheadRunId,
        nodeId: NodeId.make("node:limit-shell:ran-ahead"),
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...original,
          id: aheadRunId,
          ordinal: original.ordinal + 3,
          rootNodeId: NodeId.make("node:limit-shell:ran-ahead"),
          userMessageId: MessageId.make("message:limit-shell:ran-ahead"),
          status: "completed",
          startedAt: DateTime.subtract(now, { minutes: 10 }),
          completedAt: DateTime.subtract(now, { minutes: 5 }),
        },
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      assert.deepEqual(
        [...(yield* store.getUsageLimitedProviderInstances(now, coversScope)).keys()],
        [providerInstanceId],
      );
      assert.deepEqual(
        [...(yield* store.getUsageLimitedProviderInstances(now, coversScope))],
        [
          [
            providerInstanceId,
            [
              {
                resetAt: limitItem.failure.resetAt,
                refusedAt: DateTime.formatIso(limitItem.updatedAt),
              },
            ],
          ],
        ],
      );
      yield* store.apply({
        id: EventId.make("event:limit-shell:unknown-reset"),
        type: "turn-item.updated",
        threadId,
        runId: original.id,
        nodeId: original.rootNodeId!,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { ...limitItem, failure: { ...limitItem.failure, resetAt: undefined } },
      });
      assert.deepEqual(
        [...(yield* store.getUsageLimitedProviderInstances(now, coversScope))],
        [
          [
            providerInstanceId,
            [
              {
                resetAt: null,
                refusedAt: DateTime.formatIso(limitItem.updatedAt),
              },
            ],
          ],
        ],
      );
      // Try again lifts the refusals recorded so far; a refusal after it would hold again.
      const liftSql = yield* SqlClient.SqlClient;
      yield* store.liftUsageLimitHolds(
        providerInstanceId,
        DateTime.add(limitItem.updatedAt, { seconds: 1 }),
      );
      assert.deepEqual([...(yield* store.getUsageLimitedProviderInstances(now, coversScope))], []);
      yield* liftSql`DELETE FROM orchestration_v2_usage_limit_lifts`;
      yield* store.apply({
        id: EventId.make("event:limit-shell:app-cap"),
        type: "turn-item.updated",
        threadId,
        runId: original.id,
        nodeId: original.rootNodeId!,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { ...limitItem, failure: { ...limitItem.failure, code: "chatgpt_app_cap" } },
      });
      assert.deepEqual(
        (yield* store.getUsageLimitedProviderInstances(now, coversScope)).get(providerInstanceId),
        [
          {
            resetAt: limitItem.failure.resetAt,
            refusedAt: DateTime.formatIso(limitItem.updatedAt),
            appCap: true,
          },
        ],
      );
      yield* store.apply({
        id: EventId.make("event:limit-shell:app-cap-cleared"),
        type: "turn-item.updated",
        threadId,
        runId: original.id,
        nodeId: original.rootNodeId!,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { ...limitItem, failure: { ...limitItem.failure, resetAt: undefined } },
      });
      // An unknown reset holds for at most usageHoldMs, so the read stops returning it then.
      const holdEnd = DateTime.add(limitItem.updatedAt, { milliseconds: usageHoldMs(undefined) });
      assert.isTrue(
        (yield* store.getUsageLimitedProviderInstances(
          DateTime.subtract(holdEnd, { milliseconds: 1 }),
          coversScope,
        )).has(providerInstanceId),
      );
      assert.deepEqual(
        [...(yield* store.getUsageLimitedProviderInstances(holdEnd, coversScope))],
        [],
      );
      yield* store.apply({
        id: EventId.make("event:limit-shell:model-not-supported"),
        type: "turn-item.updated",
        threadId,
        runId: original.id,
        nodeId: original.rootNodeId!,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...limitItem,
          failure: {
            class: "provider_error",
            message:
              "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account.",
            code: MODEL_NOT_SUPPORTED_FAILURE_CODE,
            retryable: null,
            modelScope: "gpt_6_2_astra",
          },
        },
      });
      // A refused model holds that model on the account, though the failure is no usage limit.
      assert.deepEqual(
        (yield* store.getUsageLimitedProviderInstances(now, coversScope)).get(providerInstanceId),
        [
          {
            resetAt: null,
            refusedAt: DateTime.formatIso(limitItem.updatedAt),
            modelScope: "gpt_6_2_astra",
          },
        ],
      );
      // An unscoped model_not_supported row (e.g. legacy DB row) must never latch a 5h account-wide hold.
      yield* store.apply({
        id: EventId.make("event:limit-shell:model-not-supported-unscoped"),
        type: "turn-item.updated",
        threadId,
        runId: original.id,
        nodeId: original.rootNodeId!,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...limitItem,
          failure: {
            class: "provider_error",
            message: 'The agent did not accept the model "gemini-4-neon".',
            code: MODEL_NOT_SUPPORTED_FAILURE_CODE,
            retryable: false,
          },
        },
      });
      assert.deepEqual([...(yield* store.getUsageLimitedProviderInstances(now, coversScope))], []);
      yield* store.apply({
        id: EventId.make("event:limit-shell:model-scoped"),
        type: "turn-item.updated",
        threadId,
        runId: original.id,
        nodeId: original.rootNodeId!,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { ...limitItem, failure: { ...limitItem.failure, modelScope: "opus" } },
      });
      // A completed run of another model does not lift a model-scoped refusal.
      const laterSonnetRunId = RunId.make("run:limit-shell:later-sonnet");
      yield* store.apply({
        id: EventId.make("event:limit-shell:later-sonnet"),
        type: "run.created",
        threadId,
        runId: laterSonnetRunId,
        nodeId: NodeId.make("node:limit-shell:later-sonnet"),
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...original,
          id: laterSonnetRunId,
          ordinal: original.ordinal + 4,
          rootNodeId: NodeId.make("node:limit-shell:later-sonnet"),
          userMessageId: MessageId.make("message:limit-shell:later-sonnet"),
          modelSelection: { ...original.modelSelection, model: "claude-sonnet-5-5" },
          status: "completed",
          startedAt: DateTime.add(now, { minutes: 1 }),
          completedAt: DateTime.add(now, { minutes: 2 }),
        },
      });
      assert.deepEqual(
        (yield* store.getUsageLimitedProviderInstances(now, coversScope)).get(providerInstanceId),
        [
          {
            resetAt: limitItem.failure.resetAt,
            refusedAt: DateTime.formatIso(limitItem.updatedAt),
            modelScope: "opus",
          },
        ],
      );
      const sql = yield* SqlClient.SqlClient;
      // A refusal stored with the turn's model but no scope still decodes, and holds the account.
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_set(json_remove(payload_json, '$.failure.modelScope'),
          '$.failure.modelScoped', json('true'), '$.failure.model', 'claude-opus-5-5')
        WHERE turn_item_id = ${limitItem.id}`;
      const legacyRefusal = (yield* store.getThreadProjection(threadId)).turnItems.find(
        (item) => item.id === limitItem.id,
      );
      assert.deepEqual(legacyRefusal?.type === "error" ? legacyRefusal.failure : undefined, {
        ...limitItem.failure,
      });
      assert.isFalse(
        (yield* store.getUsageLimitedProviderInstances(now, coversScope)).has(providerInstanceId),
      );
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${laterSonnetRunId}`;
      yield* store.apply({
        id: EventId.make("event:limit-shell:restore-reset"),
        type: "turn-item.updated",
        threadId,
        runId: original.id,
        nodeId: original.rootNodeId!,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: limitItem,
      });
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${aheadRunId}`;
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${queuedRunId}`;
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${cancelledRunId}`;
      const [originalRow] = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
      const limitThread = (yield* store.getThreadProjection(threadId)).thread;
      for (const archivedAt of [now, null]) {
        yield* store.apply({
          id: EventId.make(`event:limit-shell:archived:${archivedAt !== null}`),
          type: archivedAt === null ? "thread.unarchived" : "thread.archived",
          threadId,
          occurredAt: now,
          payload: { ...limitThread, archivedAt },
        });
        assert.strictEqual(
          (yield* store.getLimitRecoveryCandidates({ now, autoResume: true, snooze: false })).some(
            (row) => row.id === threadId,
          ),
          archivedAt === null,
        );
      }
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledOverride', 'settled')
        WHERE thread_id = ${threadId}`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ now, autoResume: true, snooze: false })).find(
          (row) => row.id === threadId,
        ),
      );
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = ${originalRow!.payload_json} WHERE thread_id = ${threadId}`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${DateTime.formatIso(now)} WHERE thread_id = ${threadId}`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ now, autoResume: true, snooze: false })).find(
          (row) => row.id === threadId,
        ),
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = NULL WHERE thread_id = ${threadId}`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('limit-shell:malformed-error', ${threadId}, ${original.id}, ${original.rootNodeId},
          99, 'error', 'failed', '2999-01-01T00:00:00.000Z', '{broken')`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ now, autoResume: true, snooze: false })).find(
          (row) => row.id === threadId,
        ),
      );
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'limit-shell:malformed-error'`;
      const recoveryOptions = { now, autoResume: false, snooze: false };
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates(recoveryOptions)).find(
          (row) => row.id === threadId,
        ),
      );
      const observe = () =>
        store.getLimitRecoveryCandidates({ ...recoveryOptions, observeStops: true });
      // An upgraded database applied earlier migrations long before this one.
      yield* sql`UPDATE codeship_migrations SET created_at = '1900-01-01' WHERE name <> 'UsageStopDecisions'`;
      yield* sql`UPDATE codeship_migrations SET created_at = '2100-01-01' WHERE name = 'UsageStopDecisions'`;
      assert.isUndefined((yield* observe()).find((row) => row.id === threadId));
      yield* sql`UPDATE codeship_migrations SET created_at = ${DateTime.formatIso(DateTime.subtract(now, { seconds: 1 }))} WHERE name = 'UsageStopDecisions'`;
      assert.isTrue((yield* observe()).find((row) => row.id === threadId)?.observationOnly);
      const reset = DateTime.makeUnsafe(limitItem.failure.resetAt);
      const waitingCandidate = (yield* store.getLimitRecoveryCandidates({
        ...recoveryOptions,
        waiting: true,
      })).find((row) => row.id === threadId);
      assert.isDefined(waitingCandidate);
      assert.strictEqual(waitingCandidate?.latestRunUserMessageId, original.userMessageId);
      assert.isTrue(waitingCandidate?.latestRunWorkDone);
      // Refusal assistant_message items (as emitted by Antigravity and Claude on usage limits)
      // and non-progress lifecycle items (handoff, compaction, checkpoint) leave latestRunWorkDone false.
      for (const nonWorkType of [
        "user_message",
        "assistant_message",
        "handoff",
        "compaction",
        "checkpoint",
      ]) {
        yield* sql`UPDATE orchestration_v2_projection_turn_items
          SET type = ${nonWorkType}
          WHERE turn_item_id = 'item:limit-shell:rolled-back'`;
        assert.isFalse(
          (yield* store.getLimitRecoveryCandidates({ ...recoveryOptions, waiting: true })).find(
            (row) => row.id === threadId,
          )?.latestRunWorkDone,
        );
      }
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET type = 'command_execution'
        WHERE turn_item_id = 'item:limit-shell:rolled-back'`;
      // A Stop can reach the run before anything records it on the thread.
      yield* store.apply({
        id: EventId.make("event:limit-shell:stop"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...limitItem,
          id: TurnItemId.make("item:limit-shell:stop"),
          ordinal: limitItem.ordinal + 1,
          status: "completed",
          title: "Interrupt requested",
          type: "run_interrupt_request",
          message: "Stopped by the user.",
        },
      });
      assert.isTrue(
        (yield* store.getLimitRecoveryCandidates({ ...recoveryOptions, waiting: true })).find(
          (row) => row.id === threadId,
        )?.latestRunStopRequested,
      );
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'item:limit-shell:stop'`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({
          ...recoveryOptions,
          now: reset,
          waiting: true,
        })).find((row) => row.id === threadId),
      );
      assert.deepEqual(
        [...(yield* store.getUsageLimitedProviderInstances(reset, coversScope))],
        [],
      );
      yield* store.apply({
        id: EventId.make("event:limit-shell:unknown-before-success"),
        type: "turn-item.updated",
        threadId,
        runId: original.id,
        nodeId: original.rootNodeId!,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { ...limitItem, failure: { ...limitItem.failure, resetAt: undefined } },
      });
      assert.isTrue(
        (yield* store.getUsageLimitedProviderInstances(now, coversScope)).has(providerInstanceId),
      );
      // Completing after the refusal is not enough: the run has to start after it.
      const straddlingRunId = RunId.make("run:limit-shell:straddling");
      yield* store.apply({
        id: EventId.make("event:limit-shell:straddling"),
        type: "run.created",
        threadId,
        runId: straddlingRunId,
        nodeId: NodeId.make("node:limit-shell:straddling"),
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...original,
          id: straddlingRunId,
          ordinal: original.ordinal + 5,
          rootNodeId: NodeId.make("node:limit-shell:straddling"),
          userMessageId: MessageId.make("message:limit-shell:straddling"),
          status: "completed",
          startedAt: DateTime.subtract(now, { minutes: 1 }),
          completedAt: DateTime.add(now, { minutes: 1 }),
        },
      });
      assert.isTrue(
        (yield* store.getUsageLimitedProviderInstances(now, coversScope)).has(providerInstanceId),
      );
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${straddlingRunId}`;
      const afterRefusalRunId = RunId.make("run:limit-shell:after-refusal");
      yield* store.apply({
        id: EventId.make("event:limit-shell:after-refusal"),
        type: "run.created",
        threadId,
        runId: afterRefusalRunId,
        nodeId: NodeId.make("node:limit-shell:after-refusal"),
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...original,
          id: afterRefusalRunId,
          ordinal: original.ordinal + 4,
          rootNodeId: NodeId.make("node:limit-shell:after-refusal"),
          userMessageId: MessageId.make("message:limit-shell:after-refusal"),
          status: "completed",
          startedAt: DateTime.add(now, { minutes: 1 }),
          completedAt: DateTime.add(now, { minutes: 2 }),
        },
      });
      assert.deepEqual([...(yield* store.getUsageLimitedProviderInstances(now, coversScope))], []);
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${afterRefusalRunId}`;
      // A run still working ends the hold once the account answers it: a turn of an attempt
      // started after the refusal reports token usage.
      const answeringRunId = RunId.make("run:limit-shell:answering");
      const answeringNodeId = NodeId.make("node:limit-shell:answering");
      const answeringAttempt = {
        id: RunAttemptId.make("attempt:limit-shell:answering"),
        runId: answeringRunId,
        attemptOrdinal: 1,
        rootNodeId: answeringNodeId,
        providerInstanceId,
        providerThreadId: ProviderThreadId.make("provider-thread:limit-shell:answering"),
        providerTurnId: null,
        reason: "initial" as const,
        status: "running" as const,
        startedAt: DateTime.add(now, { minutes: 1 }),
        completedAt: null,
      };
      const answeringTurn = {
        id: ProviderTurnId.make("provider-turn:limit-shell:answering"),
        providerThreadId: answeringAttempt.providerThreadId,
        nodeId: answeringNodeId,
        runAttemptId: answeringAttempt.id,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running" as const,
        startedAt: answeringAttempt.startedAt,
        completedAt: null,
      };
      yield* store.apply({
        id: EventId.make("event:limit-shell:answering"),
        type: "run.created",
        threadId,
        runId: answeringRunId,
        nodeId: answeringNodeId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...original,
          id: answeringRunId,
          ordinal: original.ordinal + 4,
          rootNodeId: answeringNodeId,
          userMessageId: MessageId.make("message:limit-shell:answering"),
          activeAttemptId: answeringAttempt.id,
          status: "running",
          startedAt: answeringAttempt.startedAt,
          completedAt: null,
        },
      });
      yield* store.apply({
        id: EventId.make("event:limit-shell:answering:attempt"),
        type: "run-attempt.created",
        threadId,
        runId: answeringRunId,
        nodeId: answeringNodeId,
        driver,
        occurredAt: now,
        payload: answeringAttempt,
      });
      yield* store.apply({
        id: EventId.make("event:limit-shell:answering:turn"),
        type: "provider-turn.updated",
        threadId,
        runId: answeringRunId,
        nodeId: answeringNodeId,
        driver,
        occurredAt: now,
        payload: answeringTurn,
      });
      assert.isTrue(
        (yield* store.getUsageLimitedProviderInstances(now, coversScope)).has(providerInstanceId),
      );
      yield* store.apply({
        id: EventId.make("event:limit-shell:answering:usage"),
        type: "provider-turn.updated",
        threadId,
        runId: answeringRunId,
        nodeId: answeringNodeId,
        driver,
        occurredAt: now,
        payload: {
          ...answeringTurn,
          tokenUsage: {
            usedTokens: 1_200,
            inputTokens: 1_000,
            outputTokens: 200,
            updatedAt: DateTime.formatIso(answeringAttempt.startedAt),
          },
        },
      });
      assert.deepEqual([...(yield* store.getUsageLimitedProviderInstances(now, coversScope))], []);
      // An attempt that started before the refusal shows nothing about it, answered or not.
      yield* sql`UPDATE orchestration_v2_projection_run_attempts
        SET payload_json = json_set(payload_json, '$.startedAt', ${DateTime.formatIso(DateTime.subtract(now, { minutes: 1 }))})
        WHERE attempt_id = ${answeringAttempt.id}`;
      assert.isTrue(
        (yield* store.getUsageLimitedProviderInstances(now, coversScope)).has(providerInstanceId),
      );
      yield* sql`DELETE FROM orchestration_v2_projection_provider_turns WHERE provider_turn_id = ${answeringTurn.id}`;
      yield* sql`DELETE FROM orchestration_v2_projection_run_attempts WHERE attempt_id = ${answeringAttempt.id}`;
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${answeringRunId}`;
      yield* store.apply({
        id: EventId.make("event:limit-shell:restore-after-success"),
        type: "turn-item.updated",
        threadId,
        runId: original.id,
        nodeId: original.rootNodeId!,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: limitItem,
      });
      const recovery = {
        runId: original.id,
        resetAt: limitItem.failure.resetAt,
        autoResume: true,
        requestId: CommandId.make("recovery:choice"),
      };
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.limitRecovery', json(${encodeUnknownJsonString(recovery)}))
        WHERE thread_id = ${threadId}`;
      // Waiting for the reset, it can still continue where its next turn has room.
      assert.isDefined(
        (yield* store.getLimitRecoveryCandidates({ ...recoveryOptions, autoResume: true })).find(
          (row) => row.id === threadId,
        ),
      );
      assert.isDefined(
        (yield* store.getLimitRecoveryCandidates({ ...recoveryOptions, waiting: true })).find(
          (row) => row.id === threadId,
        ),
      );
      assert.strictEqual(yield* store.getLimitRecoveryWakeAt(now), DateTime.toEpochMillis(reset));
      assert.isNull(yield* store.getLimitRecoveryWakeAt(reset));
      const due = (yield* store.getLimitRecoveryCandidates({
        ...recoveryOptions,
        now: reset,
      })).find((row) => row.id === threadId)!;
      assert.deepEqual(due.limitRecovery, recovery);
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES ('limit-shell:pending-request', ${threadId}, ${original.rootNodeId}, 'approval', 'pending', ${DateTime.formatIso(now)}, '{}')`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ ...recoveryOptions, now: reset })).find(
          (row) => row.id === threadId,
        ),
      );
      yield* sql`DELETE FROM orchestration_v2_projection_runtime_requests WHERE runtime_request_id = 'limit-shell:pending-request'`;
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.snoozedUntil', ${DateTime.formatIso(DateTime.add(reset, { minutes: 1 }))})
        WHERE thread_id = ${threadId}`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ ...recoveryOptions, now: reset })).find(
          (row) => row.id === threadId,
        ),
      );
      assert.strictEqual(
        yield* store.getLimitRecoveryWakeAt(reset),
        DateTime.toEpochMillis(DateTime.add(reset, { minutes: 1 })),
      );
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.snoozedUntil', NULL, '$.limitRecovery.autoResume', json('false'))
        WHERE thread_id = ${threadId}`;
      assert.isNull(yield* store.getLimitRecoveryWakeAt(now));
      // Waking may still move it to another account or spend a reset credit on it.
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.snoozedUntil', ${DateTime.formatIso(reset)})
        WHERE thread_id = ${threadId}`;
      assert.isNull(yield* store.getLimitRecoveryWakeAt(now));
      assert.strictEqual(
        yield* store.getLimitRecoveryWakeAt(now, { waiting: true }),
        DateTime.toEpochMillis(reset),
      );
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.snoozedUntil', NULL)
        WHERE thread_id = ${threadId}`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({
          ...recoveryOptions,
          now: reset,
          autoResume: true,
        })).find((row) => row.id === threadId),
      );
      // Waiting, an armed stop is listed whatever its auto-resume: only its request tells a
      // cancel from an arm that left auto-resume off.
      assert.isDefined(
        (yield* store.getLimitRecoveryCandidates({ ...recoveryOptions, waiting: true })).find(
          (row) => row.id === threadId,
        ),
      );
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({
          ...recoveryOptions,
          now: reset,
          waiting: true,
        })).find((row) => row.id === threadId),
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${originalRow!.payload_json} WHERE thread_id = ${threadId}`;
      const session = {
        id: ProviderSessionId.make("session:limit-shell:shared"),
        driver,
        providerInstanceId,
        status: "ready" as const,
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      for (const boundThreadId of [threadId, otherThreadId]) {
        yield* store.apply({
          id: EventId.make(`event:limit-shell:bind:${boundThreadId}`),
          type: "provider-session.attached",
          threadId: boundThreadId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: session,
        });
      }
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* store.apply({
        id: EventId.make("event:limit-shell:session-failed"),
        type: "provider-session.updated",
        threadId,
        occurredAt: now,
        payload: { ...session, status: "error", lastError: "Provider process exited." },
      });
      yield* assertSummary("Provider process exited.", null);
      yield* store.apply({
        id: EventId.make("event:limit-shell:session-recovered"),
        type: "provider-session.updated",
        threadId,
        occurredAt: now,
        payload: session,
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* store.apply({
        id: EventId.make("event:limit-shell:child-error"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...limitItem,
          id: TurnItemId.make("limit-shell:child-error"),
          nodeId: NodeId.make("child-node"),
          ordinal: 3,
          failure: { ...limitItem.failure, class: "provider_error", message: "Child failed." },
        },
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* store.apply({
        id: EventId.make("event:limit-shell:replacement"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...limitItem,
          id: TurnItemId.make("limit-shell:replacement"),
          ordinal: 4,
          failure: { ...limitItem.failure, class: "provider_error", message: "Provider failed." },
        },
      });
      yield* assertSummary("Provider failed.", "provider_error");
      for (const status of [
        "running",
        "completed",
        "interrupted",
        "cancelled",
        "rolled_back",
      ] as const) {
        yield* applyRun(status);
        yield* assertSummary(null, null);
      }
      yield* applyRun("failed", NodeId.make("new-attempt-root"));
      yield* assertSummary(null, null);
    }),
  );

  it.effect("lifts each model-scoped refusal only by a run in its scope that came after it", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("scoped-refusals");
      const original = (yield* store.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const scopedInstanceId = ProviderInstanceId.make("claude_scoped");
      const opus = "claude-opus-5-5";
      const addRun = Effect.fnUntraced(function* (
        name: string,
        status: "failed" | "completed" | "running",
        startedMinutes: number,
        model = opus,
      ) {
        const runId = RunId.make(`run:scoped-refusals:${name}`);
        const rootNodeId = NodeId.make(`node:scoped-refusals:${name}`);
        yield* store.apply({
          id: EventId.make(`event:scoped-refusals:${name}`),
          type: "run.created",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId: scopedInstanceId,
          occurredAt: now,
          payload: {
            ...original,
            id: runId,
            ordinal: original.ordinal + 1 + startedMinutes,
            rootNodeId,
            userMessageId: MessageId.make(`message:scoped-refusals:${name}`),
            providerInstanceId: scopedInstanceId,
            modelSelection: { instanceId: scopedInstanceId, model },
            status,
            startedAt: DateTime.add(now, { minutes: startedMinutes }),
            completedAt:
              status === "running" ? null : DateTime.add(now, { minutes: startedMinutes + 1 }),
          },
        });
        return { runId, rootNodeId };
      });
      const answer = Effect.fnUntraced(function* (
        run: { readonly runId: RunId; readonly rootNodeId: NodeId },
        startedMinutes: number,
      ) {
        const attemptId = RunAttemptId.make(`attempt:scoped-refusals:${run.runId}`);
        const providerThreadId = ProviderThreadId.make(
          `provider-thread:scoped-refusals:${run.runId}`,
        );
        const startedAt = DateTime.add(now, { minutes: startedMinutes });
        yield* store.apply({
          id: EventId.make(`event:scoped-refusals:${run.runId}:attempt`),
          type: "run-attempt.created",
          threadId,
          runId: run.runId,
          nodeId: run.rootNodeId,
          driver,
          occurredAt: startedAt,
          payload: {
            id: attemptId,
            runId: run.runId,
            attemptOrdinal: 1,
            rootNodeId: run.rootNodeId,
            providerInstanceId: scopedInstanceId,
            providerThreadId,
            providerTurnId: null,
            reason: "initial",
            status: "running",
            startedAt,
            completedAt: null,
          },
        });
        yield* store.apply({
          id: EventId.make(`event:scoped-refusals:${run.runId}:answer`),
          type: "provider-turn.updated",
          threadId,
          runId: run.runId,
          nodeId: run.rootNodeId,
          driver,
          occurredAt: startedAt,
          payload: {
            id: ProviderTurnId.make(`provider-turn:scoped-refusals:${run.runId}`),
            providerThreadId,
            nodeId: run.rootNodeId,
            runAttemptId: attemptId,
            nativeTurnRef: null,
            ordinal: 1,
            status: "running",
            startedAt,
            completedAt: null,
            tokenUsage: { usedTokens: 900, updatedAt: DateTime.formatIso(startedAt) },
          },
        });
      });
      const refuse = Effect.fnUntraced(function* (
        run: { readonly runId: RunId; readonly rootNodeId: NodeId },
        refusedMinutes: number,
        resetAt: string,
      ) {
        const updatedAt = DateTime.add(now, { minutes: refusedMinutes });
        yield* store.apply({
          id: EventId.make(`event:scoped-refusals:${run.runId}:refusal`),
          type: "turn-item.updated",
          threadId,
          runId: run.runId,
          nodeId: run.rootNodeId,
          driver,
          providerInstanceId: scopedInstanceId,
          occurredAt: updatedAt,
          payload: {
            id: TurnItemId.make(`scoped-refusals:${run.runId}:error`),
            threadId,
            runId: run.runId,
            nodeId: run.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "failed",
            title: "Usage limit reached",
            startedAt: updatedAt,
            completedAt: updatedAt,
            updatedAt,
            type: "error",
            failure: {
              class: "usage_limit",
              message: "Opus limit reached.",
              resetAt,
              code: "usageLimitExceeded",
              retryable: null,
              modelScope: "opus",
            },
          },
        });
        return DateTime.formatIso(updatedAt);
      });
      const scoped = () =>
        store
          .getUsageLimitedProviderInstances(now, coversScope)
          .pipe(Effect.map((limited) => limited.get(scopedInstanceId)));
      // The earlier refusal resets later, so only its own row shows that the Opus run lifts it.
      const earlierRun = yield* addRun("earlier", "failed", 0);
      yield* refuse(earlierRun, 0, "2099-02-01T00:00:00.000Z");
      const coveredRun = yield* addRun("covered", "completed", 1);
      const laterRun = yield* addRun("later", "failed", 2);
      const later = yield* refuse(laterRun, 3, "2099-01-01T00:00:00.000Z");
      assert.deepEqual(yield* scoped(), [
        { resetAt: "2099-01-01T00:00:00.000Z", refusedAt: later, modelScope: "opus" },
      ]);
      // More later models than one page, all sorting before the covered one, still find it.
      const otherRuns = [];
      for (let index = 0; index < 32; index++) {
        const variant = String(index).padStart(2, "0");
        otherRuns.push(
          yield* addRun(`other-${variant}`, "completed", 4 + index, `claude-haiku-4-5-${variant}`),
        );
      }
      const { statements, tracer } = traceSqlStatements();
      assert.deepEqual(yield* scoped().pipe(Effect.withTracer(tracer)), [
        { resetAt: "2099-01-01T00:00:00.000Z", refusedAt: later, modelScope: "opus" },
      ]);
      // Both lifts read only the account's runs completed since the refusal, and the later models
      // are read once per account page, not once per refusal.
      const sql = yield* SqlClient.SqlClient;
      const laterReads = statements.filter((statement) =>
        statement.includes("orchestration_v2_projection_runs later"),
      );
      for (const statement of laterReads) {
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${statement}`,
        )).map((row) => row.detail);
        const runLookups = plan.filter((detail) => /^(?:SCAN|SEARCH) later\b/.test(detail));
        assert.isNotEmpty(runLookups);
        for (const lookup of runLookups) {
          assert.strictEqual(
            lookup,
            "SEARCH later USING INDEX orchestration_v2_projection_runs_completed_account_idx (provider_instance_id=? AND completed_at>?)",
          );
        }
      }
      assert.lengthOf(laterReads, 3);
      // Answers come from the account's attempts since the refusal, each probed for a turn with
      // usage, not from a walk over every attempt or turn.
      const answeredReads = statements.filter((statement) =>
        statement.includes("orchestration_v2_projection_run_attempts answered_attempt"),
      );
      assert.lengthOf(answeredReads, 3);
      for (const statement of answeredReads) {
        const lookups = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${statement}`,
        ))
          .map((row) => row.detail)
          .filter((detail) => /^(?:SCAN|SEARCH) answered(?:_attempt)?\b/.test(detail));
        assert.deepEqual(
          new Set(lookups),
          new Set([
            "SEARCH answered_attempt USING INDEX orchestration_v2_projection_run_attempts_account_started_idx (provider_instance_id=? AND <expr>>?)",
            "SEARCH answered EXISTS USING INDEX orchestration_v2_projection_provider_turns_answered_attempt_idx (run_attempt_id=?)",
          ]),
        );
      }
      // Refusals come from the hold-end index range, not a walk over every failed item.
      const refusalRead = statements.find((statement) => statement.includes("WITH refusals AS"));
      assert.isDefined(refusalRead);
      const refusalLookups = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${refusalRead}`,
      ))
        .map((row) => row.detail)
        .filter((detail) => /^(?:SCAN|SEARCH) failure\b/.test(detail));
      assert.deepEqual(refusalLookups, [
        "SEARCH failure USING INDEX orchestration_v2_projection_turn_items_usage_limit_hold_end_idx (<expr>>?)",
      ]);
      // A run still working lifts it once the account answers it, and only in scope.
      const answeredOtherRun = yield* addRun("answered-other", "running", 40, "claude-haiku-4-5");
      yield* answer(answeredOtherRun, 40);
      // A restart onto Opus keeps the run and supersedes the Haiku attempt that answered.
      yield* sql`UPDATE orchestration_v2_projection_runs
        SET payload_json = json_set(payload_json, '$.modelSelection.model', ${opus})
        WHERE run_id = ${answeredOtherRun.runId}`;
      yield* sql`UPDATE orchestration_v2_projection_run_attempts
        SET status = 'superseded', payload_json = json_set(payload_json, '$.status', 'superseded')
        WHERE run_id = ${answeredOtherRun.runId}`;
      const laterCoveredRun = yield* addRun("later-covered", "running", 41);
      assert.deepEqual(yield* scoped(), [
        { resetAt: "2099-01-01T00:00:00.000Z", refusedAt: later, modelScope: "opus" },
      ]);
      yield* answer(laterCoveredRun, 41);
      assert.isUndefined(yield* scoped());

      // A visible failed usage_limit turn item with a stale resetAt <= updatedAt still holds via
      // the 5-hour bounded hold index instead of being dropped by SQL (AB#10745).
      const staleRun = yield* addRun("stale-visible-reset", "failed", 42);
      const staleRefusedAt = yield* refuse(
        staleRun,
        43,
        DateTime.formatIso(DateTime.add(now, { minutes: 38 })),
      );
      const staleTrace = traceSqlStatements();
      assert.deepEqual(
        (yield* store
          .getUsageLimitedProviderInstances(DateTime.add(now, { minutes: 50 }), coversScope)
          .pipe(Effect.withTracer(staleTrace.tracer))).get(scopedInstanceId),
        [{ resetAt: null, refusedAt: staleRefusedAt, modelScope: "opus" }],
      );
      const staleRefusalRead = staleTrace.statements.find((statement) =>
        statement.includes("WITH refusals AS"),
      );
      assert.isDefined(staleRefusalRead);
      assert.deepEqual(
        (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${staleRefusalRead}`))
          .map((row) => row.detail)
          .filter((detail) => /^(?:SCAN|SEARCH) failure\b/.test(detail)),
        [
          "SEARCH failure USING INDEX orchestration_v2_projection_turn_items_usage_limit_hold_end_idx (<expr>>?)",
        ],
      );
      for (const run of [
        earlierRun,
        coveredRun,
        laterRun,
        ...otherRuns,
        answeredOtherRun,
        laterCoveredRun,
        staleRun,
      ]) {
        yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${run.runId}`;
        yield* sql`DELETE FROM orchestration_v2_projection_run_attempts WHERE run_id = ${run.runId}`;
        yield* sql`DELETE FROM orchestration_v2_projection_provider_turns WHERE node_id = ${run.rootNodeId}`;
      }
    }),
  );

  it.effect("does not freshly arm limit recovery for a subagent of a put-away parent", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 1 }));
      type ParentState = "settled" | "archived" | "deleted" | null;
      const threadPayload = (
        threadId: ThreadId,
        parentThreadId: ThreadId | null,
        state: ParentState,
      ) =>
        ({
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:settled-parent-limit"),
          title: "Settled parent limit recovery",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId,
            relationshipToParent: parentThreadId === null ? null : "subagent",
            rootThreadId: parentThreadId ?? threadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: state === "archived" ? now : null,
          settledOverride: state === "settled" ? ("settled" as const) : null,
          settledAt: state === "settled" ? now : null,
          lastVisitedAt: null,
          deletedAt: state === "deleted" ? now : null,
        }) as const;
      const createThread = (
        threadId: ThreadId,
        parentThreadId: ThreadId | null,
        state: ParentState,
      ) =>
        store.apply({
          id: EventId.make(`event:${threadId}:created`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: threadPayload(threadId, parentThreadId, state),
        });
      const addLimitedChild = Effect.fnUntraced(function* (name: string, parentState: ParentState) {
        const parentId = ThreadId.make(`thread:settled-parent-limit:${name}:parent`);
        const childId = ThreadId.make(`thread:settled-parent-limit:${name}:child`);
        const runId = RunId.make(`run:settled-parent-limit:${name}`);
        const rootNodeId = NodeId.make(`node:settled-parent-limit:${name}`);
        yield* createThread(parentId, null, parentState);
        yield* createThread(childId, parentId, null);
        const run = {
          id: runId,
          threadId: childId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`message:settled-parent-limit:${name}`),
          rootNodeId,
          activeAttemptId: null,
          status: "failed" as const,
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        };
        yield* store.apply({
          id: EventId.make(`event:settled-parent-limit:${name}:run`),
          type: "run.created",
          threadId: childId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: run,
        });
        yield* store.apply({
          id: EventId.make(`event:settled-parent-limit:${name}:error`),
          type: "turn-item.updated",
          threadId: childId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:settled-parent-limit:${name}:error`),
            threadId: childId,
            runId,
            nodeId: rootNodeId,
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
              resetAt,
              code: "usageLimitExceeded",
              retryable: null,
            },
          },
        });
        return childId;
      });
      const settledParentChild = yield* addLimitedChild("settled", "settled");
      const archivedParentChild = yield* addLimitedChild("archived", "archived");
      const deletedParentChild = yield* addLimitedChild("deleted", "deleted");
      const activeParentChild = yield* addLimitedChild("active", null);
      const children = [
        settledParentChild,
        archivedParentChild,
        deletedParentChild,
        activeParentChild,
      ];
      for (const options of [
        { now, autoResume: true, snooze: false },
        { now, autoResume: false, snooze: true },
      ]) {
        const armed = (yield* store.getLimitRecoveryCandidates(options))
          .filter((row) => children.includes(row.id))
          .filter(
            (row) =>
              limitRecoveryCommand(
                row,
                options.autoResume,
                DateTime.toEpochMillis(now),
                options.snooze,
              )?.type === "thread.limit-recovery.arm",
          )
          .map((row) => row.id);
        assert.deepEqual(
          armed,
          [activeParentChild],
          `only the child of the open parent is armed (${JSON.stringify(options)})`,
        );
      }
      // A recovery armed before the parent settled still resumes at its reset.
      yield* store.apply({
        id: EventId.make("event:settled-parent-limit:settled:armed"),
        type: "thread.metadata-updated",
        threadId: settledParentChild,
        occurredAt: now,
        payload: {
          ...threadPayload(
            settledParentChild,
            ThreadId.make("thread:settled-parent-limit:settled:parent"),
            null,
          ),
          limitRecovery: {
            runId: RunId.make("run:settled-parent-limit:settled"),
            resetAt,
            autoResume: true,
          },
        },
      });
      const afterReset = DateTime.add(now, { hours: 2 });
      const resumed = (yield* store.getLimitRecoveryCandidates({
        now: afterReset,
        autoResume: true,
        snooze: false,
      })).find((row) => row.id === settledParentChild);
      assert.isDefined(resumed);
      assert.isTrue(
        limitRecoveryCommand(
          resumed,
          true,
          DateTime.toEpochMillis(afterReset),
          false,
        )?.commandId.startsWith("limit-resume:"),
      );
    }),
  );

  it.effect("projects one shared provider session into multiple thread bindings", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:projection-shared-provider-session");
      const firstThreadId = ThreadId.make("thread:projection-shared-provider-session:first");
      const secondThreadId = ThreadId.make("thread:projection-shared-provider-session:second");
      const providerSessionId = ProviderSessionId.make(
        "provider-session:projection-shared-provider-session",
      );
      const makeThread = (threadId: ThreadId) => ({
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: "Shared provider session",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      });
      const session = {
        id: providerSessionId,
        driver,
        providerInstanceId,
        status: "error" as const,
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: "provider process exited",
      };

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shared-provider-session:first-thread"),
        type: "thread.created",
        threadId: firstThreadId,
        occurredAt: now,
        payload: makeThread(firstThreadId),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-shared-provider-session:second-thread"),
        type: "thread.created",
        threadId: secondThreadId,
        occurredAt: now,
        payload: makeThread(secondThreadId),
      });
      for (const [threadId, suffix] of [
        [firstThreadId, "first"],
        [secondThreadId, "second"],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shared-provider-session:${suffix}-binding`),
          type: "provider-session.attached",
          threadId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: session,
        });
      }

      assert.deepEqual(
        (yield* projectionStore.getThreadProjection(firstThreadId)).providerSessions.map(
          (value) => value.id,
        ),
        [providerSessionId],
      );
      assert.deepEqual(
        (yield* projectionStore.getThreadProjection(secondThreadId)).providerSessions.map(
          (value) => value.id,
        ),
        [providerSessionId],
      );
      assert.deepEqual(
        (yield* projectionStore.getShellSnapshot()).threads
          .filter((thread) => thread.id === firstThreadId || thread.id === secondThreadId)
          .map((thread) => ({
            id: thread.id,
            lastError: thread.lastError,
          })),
        [
          { id: firstThreadId, lastError: "provider process exited" },
          { id: secondThreadId, lastError: "provider process exited" },
        ],
      );

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shared-provider-session:first-detached"),
        type: "provider-session.detached",
        threadId: firstThreadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { providerSessionId, detachedAt: now },
      });

      assert.lengthOf(
        (yield* projectionStore.getThreadProjection(firstThreadId)).providerSessions,
        0,
      );
      assert.lengthOf(
        (yield* projectionStore.getThreadProjection(secondThreadId)).providerSessions,
        1,
      );
    }),
  );

  it.effect("looks up a thread's last provider error through its own session bindings", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const later = DateTime.add(now, { minutes: 1 });
      const projectId = ProjectId.make("project:projection-session-error-lookup");
      const attachErroredSession = Effect.fnUntraced(function* (
        name: string,
        lastError: string,
        updatedAt: DateTime.Utc,
      ) {
        const threadId = ThreadId.make(`thread:projection-session-error-lookup:${name}`);
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-session-error-lookup:${name}:thread`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId,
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
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-session-error-lookup:${name}:session`),
          type: "provider-session.attached",
          threadId,
          driver,
          providerInstanceId,
          occurredAt: updatedAt,
          payload: {
            id: ProviderSessionId.make(`provider-session:projection-session-error-lookup:${name}`),
            driver,
            providerInstanceId,
            status: "error",
            cwd: "/workspace",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: updatedAt,
            updatedAt,
            lastError,
          },
        });
        return threadId;
      });

      const failure = {
        class: "usage_limit" as const,
        message: "Plan limit reached.",
        resetAt: "2099-01-01T00:00:00.000Z",
        code: "usageLimitExceeded",
        retryable: null,
      };
      const threadId = yield* attachErroredSession("own", failure.message, now);
      const runId = RunId.make("run:projection-session-error-lookup:own");
      const rootNodeId = NodeId.make("node:projection-session-error-lookup:own");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-session-error-lookup:own:run"),
        type: "run.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:projection-session-error-lookup:own"),
          rootNodeId,
          activeAttemptId: null,
          status: "failed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-session-error-lookup:own:error"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("projection-session-error-lookup:own:error"),
          threadId,
          runId,
          nodeId: rootNodeId,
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
          failure,
        },
      });
      for (let index = 0; index < 24; index++) {
        yield* attachErroredSession(`other-${index}`, "other session failed", later);
      }

      const { statements, tracer } = traceSqlStatements();
      const shell = yield* projectionStore.getShellSnapshot().pipe(Effect.withTracer(tracer));
      assert.equal(
        shell.threads.find((thread) => thread.id === threadId)?.lastError,
        failure.message,
      );
      const candidates = yield* projectionStore
        .getLimitRecoveryCandidates({ now, autoResume: true, snooze: false })
        .pipe(Effect.withTracer(tracer));
      const candidate = candidates.find((row) => row.id === threadId);
      assert.isDefined(candidate);
      assert.include(candidate, {
        status: "failed",
        lastErrorClass: "usage_limit",
        usageLimitResetAt: failure.resetAt,
        latestRunId: runId,
      });

      for (const marker of ["AS blocking_failure_payload_json", "AS failure_payload_json"]) {
        const statement = statements.find((query) => query.includes(marker));
        assert.isDefined(statement, marker);
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${statement}`,
        )).map((row) => row.detail);
        if (marker === "AS failure_payload_json") {
          assert.include(
            plan.join("\n"),
            "orchestration_v2_projection_turn_items_usage_limit_idx",
            marker,
          );
        }
        const bindingLookup = plan.findIndex((detail) => detail.startsWith("SEARCH binding "));
        const sessionLookup = plan.findIndex((detail) => detail.startsWith("SEARCH session "));
        assert.isAtLeast(bindingLookup, 0, marker);
        assert.include(
          plan[bindingLookup],
          "orchestration_v2_projection_provider_session_bindings_thread_idx (thread_id=?)",
        );
        assert.isAbove(sessionLookup, bindingLookup, marker);
        assert.include(plan[sessionLookup], "(provider_session_id=?)");
        const errorLookups = plan.filter(
          (detail) =>
            /^SEARCH (?:item|error) /.test(detail) && !detail.includes("(turn_item_id=?)"),
        );
        assert.lengthOf(errorLookups, marker.includes("blocking") ? 2 : 1, marker);
        for (const errorLookup of errorLookups) {
          assert.include(errorLookup, "turn_items_failed_error_idx");
          assert.include(errorLookup, "(thread_id=? AND run_id=? AND node_id=?)");
        }
        // The recovery sweep lists usage-limit threads from migration 099’s thread index alone.
        assert.deepEqual(
          plan.filter((detail) => /^(?:SCAN|SEARCH) failure\b/.test(detail)),
          marker.includes("blocking")
            ? []
            : ["SCAN failure USING INDEX orchestration_v2_projection_turn_items_usage_limit_idx"],
          marker,
        );
      }
    }),
  );

  it.effect("selects the latest waiting secret only from active runs", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const suffix = "shell-pending-secret";
      const threadId = yield* addRolledBackRecoveryCandidate(suffix);
      const runId = RunId.make(`run:${suffix}:rolled-back`);
      const nodeId = NodeId.make(`node:${suffix}:rolled-back`);
      const now = yield* DateTime.now;
      const addSecret = (id: string, ordinal: number, status: "waiting" | "completed") =>
        projectionStore.apply({
          id: EventId.make(`event:${id}`),
          type: "turn-item.updated",
          threadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(id),
            threadId,
            runId,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status,
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: DateTime.add(now, { seconds: ordinal }),
            type: "secret_request",
            label: "Test credential",
            reason: "Test pending input",
            secretStatus: status === "waiting" ? "pending" : "saved",
          },
        });
      yield* addSecret("secret:a", 2, "waiting");
      yield* addSecret("secret:b", 3, "waiting");
      yield* addSecret("secret:c", 4, "completed");

      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET status = 'running', payload_json = json_set(payload_json, '$.status', 'running')
        WHERE run_id = ${runId}
      `;
      yield* assertShellIndexCoversShells();
      const secretOnlyShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      const secretOnlyProjection = yield* projectionStore.getThreadProjection(threadId);
      for (const shell of [
        secretOnlyShell,
        ProjectionStore.threadShellFromProjection(secretOnlyProjection),
      ]) {
        assert.equal(shell?.pendingRuntimeRequest?.id, "secret:b");
        assert.isTrue(shell?.pendingRuntimeRequest?.blocking);
        assert.isTrue(shell?.pendingRuntimeRequest?.userOnly);
      }

      const requestId = RuntimeRequestId.make(`request:${suffix}:async`);
      yield* projectionStore.apply({
        id: EventId.make(`event:${suffix}:async`),
        type: "runtime-request.updated",
        threadId,
        runId,
        nodeId,
        driver,
        occurredAt: now,
        payload: {
          id: requestId,
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: DateTime.subtract(now, { seconds: 1 }),
          resolvedAt: null,
        },
      });

      for (const responseCapability of [
        { type: "live", providerSessionId: ProviderSessionId.make("session:pending-secret") },
        { type: "message" },
      ] as const) {
        for (const fresh of [true, false]) {
          yield* projectionStore.apply({
            id: EventId.make("event:" + suffix + ":fresh-" + fresh),
            type: "runtime-request.updated",
            threadId,
            runId,
            nodeId,
            driver,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability,
              createdAt: fresh
                ? DateTime.add(now, { seconds: 5 })
                : DateTime.subtract(now, { seconds: 1 }),
              resolvedAt: null,
            },
          });
          for (const shell of [
            (yield* projectionStore.getShellSnapshot()).threads.find(
              (thread) => thread.id === threadId,
            ),
            ProjectionStore.threadShellFromProjection(
              yield* projectionStore.getThreadProjection(threadId),
            ),
          ]) {
            assert.equal(shell?.pendingRuntimeRequest?.id, fresh ? requestId : "secret:b");
          }
        }
      }

      for (const status of [
        "preparing",
        "starting",
        "running",
        "waiting",
        "completed",
        "rolled_back",
      ]) {
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status})
          WHERE run_id = ${runId}
        `;
        const shell = yield* projectionStore.getShellSnapshot();
        const thread = shell.threads.find((candidate) => candidate.id === threadId);
        assert.isDefined(thread);
        const projection = yield* projectionStore.getThreadProjection(threadId);
        const memoryShell = ProjectionStore.threadShellFromProjection(projection);
        const terminal = status === "completed" || status === "rolled_back";
        assert.deepEqual(
          [thread?.pendingRuntimeRequest?.id, memoryShell.pendingRuntimeRequest?.id],
          terminal ? [requestId, requestId] : ["secret:b", "secret:b"],
        );
        assert.deepEqual(
          [thread?.pendingRuntimeRequest?.blocking, memoryShell.pendingRuntimeRequest?.blocking],
          terminal ? [false, false] : [true, true],
        );
        assert.deepEqual(
          [thread?.pendingRuntimeRequest?.userOnly, memoryShell.pendingRuntimeRequest?.userOnly],
          terminal ? [undefined, undefined] : [true, true],
        );
      }
    }),
  );

  it.effect("counts history inherited by fork shells, but not by side chats", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:projection-imported-fork-shell");
      const sourceThreadId = ThreadId.make("thread:projection-imported-fork-shell:source");
      const targetThreadId = ThreadId.make("thread:projection-imported-fork-shell:target");
      const sideChatThreadId = ThreadId.make("thread:projection-imported-fork-shell:side-chat");
      const sourceRunId = RunId.make("run:projection-imported-fork-shell:source");
      const rootNodeId = NodeId.make("node:projection-imported-fork-shell:source");

      yield* projectionStore.apply({
        id: EventId.make("event:projection-imported-fork-shell:source-thread"),
        type: "thread.created",
        threadId: sourceThreadId,
        occurredAt: now,
        payload: {
          createdBy: "system",
          creationSource: "server",
          id: sourceThreadId,
          projectId,
          title: "Imported fork source",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          historyOrigin: "v1_import",
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: sourceThreadId,
          },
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
      yield* projectionStore.apply({
        id: EventId.make("event:projection-imported-fork-shell:source-run"),
        type: "run.created",
        threadId: sourceThreadId,
        runId: sourceRunId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: sourceRunId,
          threadId: sourceThreadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:projection-imported-fork-shell:run"),
          rootNodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });

      for (const [threadId, sideChat] of [
        [targetThreadId, false],
        [sideChatThreadId, true],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-imported-fork-shell:created:${threadId}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId,
            title: "Imported fork target",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: sourceThreadId,
              relationshipToParent: "fork",
              rootThreadId: sourceThreadId,
              sideChat,
            },
            forkedFrom: {
              type: "run",
              threadId: sourceThreadId,
              runId: sourceRunId,
            },
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
      }

      const applyAssistantItem = (suffix: string, runId: RunId | null, ordinal: number) =>
        projectionStore.apply({
          id: EventId.make(`event:projection-imported-fork-shell:item:${suffix}`),
          type: "turn-item.updated",
          threadId: sourceThreadId,
          ...(runId === null ? {} : { runId }),
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`turn-item:projection-imported-fork-shell:${suffix}`),
            threadId: sourceThreadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(`message:projection-imported-fork-shell:${suffix}`),
            text: suffix,
            streaming: false,
          },
        });

      yield* applyAssistantItem("imported-one", null, 1);
      yield* applyAssistantItem("imported-two", null, 2);
      yield* applyAssistantItem("native-run", sourceRunId, 3);

      const shell = yield* projectionStore.getShellSnapshot();
      const targetShell = shell.threads.find((thread) => thread.id === targetThreadId);
      const targetProjection = yield* projectionStore.getThreadProjection(targetThreadId);

      assert.isDefined(targetShell);
      assert.equal(targetShell.itemCount, 0);
      assert.equal(targetShell.visibleItemCount, 4);
      assert.equal(targetProjection.visibleTurnItems.length, 4);

      const sideChatShell = shell.threads.find((thread) => thread.id === sideChatThreadId);
      assert.equal(sideChatShell?.visibleItemCount, 0);
      const sideChatProjection = yield* projectionStore.getThreadProjection(sideChatThreadId);
      assert.deepEqual(sideChatProjection.visibleTurnItems, []);
      const sideChatTimeline = yield* projectionStore.getTimelinePage(sideChatThreadId, {
        limit: 20,
        view: "activity",
      });
      assert.equal(sideChatTimeline.totalItems, 0);
    }),
  );

  it.effect("removes rolled back runs from the active visible projection", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:projection-rollback-prune");
      const projectId = ProjectId.make("project:projection-rollback-prune");
      const runId = RunId.make("run:projection-rollback-prune");
      const attemptId = RunAttemptId.make("attempt:projection-rollback-prune");
      const rootNodeId = NodeId.make("node:projection-rollback-prune:root");
      const assistantNodeId = NodeId.make("node:projection-rollback-prune:assistant");
      const providerThreadId = ProviderThreadId.make("provider-thread:projection-rollback-prune");
      const providerTurnId = ProviderTurnId.make("provider-turn:projection-rollback-prune");
      const userMessageId = MessageId.make("message:projection-rollback-prune:user");
      const assistantMessageId = MessageId.make("message:projection-rollback-prune:assistant");
      const userTurnItemId = TurnItemId.make("turn-item:projection-rollback-prune:user");
      const assistantTurnItemId = TurnItemId.make("turn-item:projection-rollback-prune:assistant");
      const backgroundTurnItemId = TurnItemId.make(
        "turn-item:projection-rollback-prune:background",
      );

      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:thread-created"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Projection rollback prune",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThreadId,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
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
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        driver,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          driver,
          providerInstanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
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
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:run-created"),
        type: "run.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId,
          rootNodeId,
          activeAttemptId: attemptId,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:attempt-created"),
        type: "run-attempt.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId,
          providerInstanceId,
          providerThreadId,
          providerTurnId,
          reason: "initial",
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:root-node"),
        type: "node.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: rootNodeId,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: "completed",
          countsForRun: true,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:assistant-node"),
        type: "node.updated",
        threadId,
        runId,
        nodeId: assistantNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: assistantNodeId,
          threadId,
          runId,
          parentNodeId: rootNodeId,
          rootNodeId,
          kind: "assistant_message",
          status: "completed",
          countsForRun: false,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:provider-turn"),
        type: "provider-turn.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId: rootNodeId,
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:user-message"),
        type: "message.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: userMessageId,
          threadId,
          runId,
          nodeId: rootNodeId,
          role: "user",
          text: "rolled back user",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:assistant-message"),
        type: "message.updated",
        threadId,
        runId,
        nodeId: assistantNodeId,
        driver,
        occurredAt: now,
        payload: {
          createdBy: "agent",
          creationSource: "provider",
          id: assistantMessageId,
          threadId,
          runId,
          nodeId: assistantNodeId,
          role: "assistant",
          text: "rolled back assistant",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:user-item"),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: userTurnItemId,
          threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 100,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          messageId: userMessageId,
          inputIntent: "turn_start",
          text: "rolled back user",
          attachments: [],
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:assistant-item"),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId: assistantNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: assistantTurnItemId,
          threadId,
          runId,
          nodeId: assistantNodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 101,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId: assistantMessageId,
          text: "rolled back assistant",
          streaming: false,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:background-item"),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: backgroundTurnItemId,
          threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 300,
          status: "running",
          title: "rolled back background command",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "command_execution",
          input: "sleep 60",
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:run-rolled-back"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId,
          rootNodeId,
          activeAttemptId: attemptId,
          status: "rolled_back",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:root-rolled-back"),
        type: "node.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: rootNodeId,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: "rolled_back",
          countsForRun: true,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: now,
        },
      });

      const { statements, tracer } = traceSqlStatements();
      assert.deepEqual(
        yield* projectionStore
          .getMessageIdsInRuns(threadId, [userMessageId, userMessageId], [runId])
          .pipe(Effect.withTracer(tracer)),
        [userMessageId],
      );
      const [query] = statements.filter((statement) =>
        statement.includes("orchestration_v2_projection_messages"),
      );
      assert.isDefined(query);
      const sql = yield* SqlClient.SqlClient;
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, [
        "[]",
        "[]",
        "[]",
      ]);
      assert.deepEqual(
        plan.map((row) => row.detail).filter((detail) => detail.includes(" USING INDEX ")),
        [
          "SEARCH message USING INDEX sqlite_autoindex_orchestration_v2_projection_messages_1 (message_id=?)",
        ],
      );

      const projection = yield* projectionStore.getThreadProjection(threadId);

      assert.deepEqual(
        projection.runs.map((run) => run.status),
        ["rolled_back"],
      );
      assert.deepEqual(
        projection.nodes.map((node) => [node.id, node.status]),
        [
          [assistantNodeId, "completed"],
          [rootNodeId, "rolled_back"],
        ],
      );
      assert.lengthOf(projection.providerTurns, 1);
      assert.lengthOf(projection.messages, 2);
      assert.lengthOf(projection.turnItems, 3);
      assert.lengthOf(projection.visibleTurnItems, 0);

      const shell = yield* projectionStore.getShellSnapshot();
      const rolledBackShellThread = shell.threads.find((entry) => entry.id === threadId);
      assert.isDefined(rolledBackShellThread);
      assert.isNull(rolledBackShellThread.latestVisibleMessage);
      assert.deepEqual(rolledBackShellThread?.pendingBackgroundTasks ?? [], []);
    }),
  );

  it.effect("keeps fork visible items stable after a source run is rolled back", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:projection-fork-source-rollback");
      const sourceThreadId = ThreadId.make("thread:projection-fork-source-rollback:source");
      const targetThreadId = ThreadId.make("thread:projection-fork-source-rollback:target");
      const sourceProviderThreadId = ProviderThreadId.make(
        "provider-thread:projection-fork-source-rollback:source",
      );
      const targetProviderThreadId = ProviderThreadId.make(
        "provider-thread:projection-fork-source-rollback:target",
      );
      const sourceRun1Id = RunId.make("run:projection-fork-source-rollback:source:1");
      const sourceRun2Id = RunId.make("run:projection-fork-source-rollback:source:2");
      const sourceRun3Id = RunId.make("run:projection-fork-source-rollback:source:3");
      const sourceRun1NodeId = NodeId.make("node:projection-fork-source-rollback:source:1");
      const sourceRun2NodeId = NodeId.make("node:projection-fork-source-rollback:source:2");
      const sourceRun3NodeId = NodeId.make("node:projection-fork-source-rollback:source:3");

      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:source-thread"),
        type: "thread.created",
        threadId: sourceThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: sourceThreadId,
          projectId,
          title: "Projection fork source rollback source",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: sourceProviderThreadId,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: sourceThreadId,
          },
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

      for (const [ordinal, runId, nodeId, promptText, responseText] of [
        [1, sourceRun1Id, sourceRun1NodeId, "source one", "one"],
        [2, sourceRun2Id, sourceRun2NodeId, "source two", "two"],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-fork-source-rollback:run-${ordinal}`),
          type: "run.created",
          threadId: sourceThreadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            id: runId,
            threadId: sourceThreadId,
            ordinal: ordinal === 1 ? 1 : 3,
            providerInstanceId,
            modelSelection,
            providerThreadId: sourceProviderThreadId,
            userMessageId: MessageId.make(
              `message:projection-fork-source-rollback:user:${ordinal}`,
            ),
            rootNodeId: nodeId,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-fork-source-rollback:user-item-${ordinal}`),
          type: "turn-item.updated",
          threadId: sourceThreadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: TurnItemId.make(`turn-item:projection-fork-source-rollback:user:${ordinal}`),
            threadId: sourceThreadId,
            runId,
            nodeId,
            providerThreadId: sourceProviderThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: ordinal * 100,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            messageId: MessageId.make(`message:projection-fork-source-rollback:user:${ordinal}`),
            inputIntent: "turn_start",
            text: promptText,
            attachments: [],
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-fork-source-rollback:assistant-item-${ordinal}`),
          type: "turn-item.updated",
          threadId: sourceThreadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`turn-item:projection-fork-source-rollback:assistant:${ordinal}`),
            threadId: sourceThreadId,
            runId,
            nodeId,
            providerThreadId: sourceProviderThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: ordinal * 100 + 1,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(
              `message:projection-fork-source-rollback:assistant:${ordinal}`,
            ),
            text: responseText,
            streaming: false,
          },
        });
      }

      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:target-thread"),
        type: "thread.created",
        threadId: targetThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: targetThreadId,
          projectId,
          title: "Projection fork source rollback target",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: targetProviderThreadId,
          lineage: {
            parentThreadId: sourceThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: {
            type: "run",
            threadId: sourceThreadId,
            runId: sourceRun2Id,
          },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });

      const targetBeforeRollback = yield* projectionStore.getThreadProjection(targetThreadId);
      assert.deepEqual(
        targetBeforeRollback.visibleTurnItems.map((row) => row.item.type),
        ["user_message", "assistant_message", "user_message", "assistant_message", "fork"],
      );

      const rolledBackReply = MessageId.make("message:projection-fork-source-rollback:assistant:2");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:source-reply"),
        type: "message.updated",
        threadId: sourceThreadId,
        runId: sourceRun2Id,
        nodeId: sourceRun2NodeId,
        driver,
        occurredAt: now,
        payload: {
          createdBy: "agent",
          creationSource: "provider",
          id: rolledBackReply,
          threadId: sourceThreadId,
          runId: sourceRun2Id,
          nodeId: sourceRun2NodeId,
          role: "assistant",
          text: "two",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      assert.isTrue(
        yield* projectionStore.hasStarableMessage(
          yield* projectionStore.getThread(sourceThreadId),
          rolledBackReply,
        ),
      );

      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:run-2-rolled-back"),
        type: "run.updated",
        threadId: sourceThreadId,
        runId: sourceRun2Id,
        nodeId: sourceRun2NodeId,
        driver,
        occurredAt: now,
        payload: {
          id: sourceRun2Id,
          threadId: sourceThreadId,
          ordinal: 3,
          providerInstanceId,
          modelSelection,
          providerThreadId: sourceProviderThreadId,
          userMessageId: MessageId.make("message:projection-fork-source-rollback:user:2"),
          rootNodeId: sourceRun2NodeId,
          activeAttemptId: null,
          status: "rolled_back",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });

      const sourceMessages = (yield* projectionStore.getThreadRecords(sourceThreadId, ["messages"]))
        .messages;
      assert.deepEqual(
        sourceMessages,
        (yield* projectionStore.getThreadProjection(sourceThreadId)).messages,
      );
      const targetAfterRollback = yield* projectionStore.getThreadProjection(targetThreadId);
      const handoff = yield* ContextHandoffService.readInheritedHandoffItems(
        projectionStore,
        targetAfterRollback.thread,
      );
      assert.deepEqual(
        handoff.map((item) => item.id),
        targetAfterRollback.visibleTurnItems
          .filter((row) => row.visibility === "inherited")
          .map((row) => row.item.id),
      );
      const shellSnapshot = yield* projectionStore.getShellSnapshot();
      for (const shell of [
        yield* projectionStore.getThreadShell(sourceThreadId),
        shellSnapshot.threads.find((thread) => thread.id === sourceThreadId),
      ]) {
        assert.equal(shell?.itemCount, 2);
      }
      for (const shell of [
        yield* projectionStore.getThreadShell(targetThreadId),
        shellSnapshot.threads.find((thread) => thread.id === targetThreadId),
      ]) {
        assert.equal(shell?.visibleItemCount, targetAfterRollback.visibleTurnItems.length);
      }
      const forwardPage = yield* projectionStore.getTimelinePage(targetThreadId, {
        view: "activity",
        limit: 2,
      });
      assert.deepEqual(forwardPage.items, targetAfterRollback.visibleTurnItems.slice(0, 2));
      assert.equal(forwardPage.totalItems, targetAfterRollback.visibleTurnItems.length);
      assert.isTrue(forwardPage.hasMore);
      const followingPage = yield* projectionStore.getTimelinePage(targetThreadId, {
        view: "activity",
        limit: 10,
        afterPosition: 1,
      });
      assert.deepEqual(followingPage.items, targetAfterRollback.visibleTurnItems.slice(2));
      assert.isFalse(followingPage.hasMore);
      assert.isTrue(followingPage.hasEarlier);
      const newestPage = yield* projectionStore.getTimelinePage(targetThreadId, {
        view: "activity",
        limit: 2,
        beforePosition: Number.POSITIVE_INFINITY,
      });
      assert.deepEqual(newestPage.items, targetAfterRollback.visibleTurnItems.slice(-2));
      assert.isFalse(newestPage.hasMore);
      assert.isTrue(newestPage.hasEarlier);
      const earlierPage = yield* projectionStore.getTimelinePage(targetThreadId, {
        view: "activity",
        limit: 10,
        beforePosition: newestPage.items[0]!.position,
      });
      assert.deepEqual(earlierPage.items, targetAfterRollback.visibleTurnItems.slice(0, -2));
      assert.isTrue(earlierPage.hasMore);
      assert.isFalse(earlierPage.hasEarlier);
      const tracedTimelinePage = (limit: number) =>
        Effect.gen(function* () {
          const { statements, tracer } = traceSqlStatements();
          const page = yield* projectionStore
            .getTimelinePage(targetThreadId, { view: "activity", limit })
            .pipe(Effect.withTracer(tracer));
          return { page, statements };
        });
      const singleItemPage = yield* tracedTimelinePage(1);
      const fullPage = yield* tracedTimelinePage(10);
      assert.deepEqual(fullPage.page.items, targetAfterRollback.visibleTurnItems);
      assert.lengthOf(fullPage.statements, singleItemPage.statements.length);

      assert.deepEqual(
        targetAfterRollback.visibleTurnItems.map((row) => [
          row.visibility,
          row.item.type,
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? row.item.text
            : row.item.title,
        ]),
        [
          ["inherited", "user_message", "source one"],
          ["inherited", "assistant_message", "one"],
          ["inherited", "user_message", "source two"],
          ["inherited", "assistant_message", "two"],
          ["synthetic", "fork", "Forked from conversation"],
        ],
      );

      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:run-3"),
        type: "run.updated",
        threadId: sourceThreadId,
        runId: sourceRun3Id,
        nodeId: sourceRun3NodeId,
        driver,
        occurredAt: now,
        payload: {
          id: sourceRun3Id,
          threadId: sourceThreadId,
          ordinal: 5,
          providerInstanceId,
          modelSelection,
          providerThreadId: sourceProviderThreadId,
          userMessageId: MessageId.make("message:projection-fork-source-rollback:user:3"),
          rootNodeId: sourceRun3NodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const nowIso = DateTime.formatIso(now);
      for (let index = 0; index < 300; index += 1) {
        const id = `turn-item:projection-fork-source-rollback:post-fork:${index}`;
        const ordinal = index < 10 ? 190 + index : 300 + index;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${sourceThreadId}, ${sourceRun3Id}, ${sourceRun3NodeId},
            ${sourceProviderThreadId}, NULL, NULL, ${ordinal}, 'command_execution',
            'completed', ${nowIso}, ${encodeUnknownJsonString({
              id,
              threadId: sourceThreadId,
              runId: sourceRun3Id,
              nodeId: sourceRun3NodeId,
              providerThreadId: sourceProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "post fork",
              input: "echo later",
              output: "later",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }

      const { statements, tracer } = traceSqlStatements();
      const boundedFork = yield* projectionStore
        .getThreadSnapshotWindow(targetThreadId, { rowLimit: 2 })
        .pipe(Effect.withTracer(tracer));
      const retained = statements.filter((statement) =>
        statement.includes("WITH RECURSIVE retained"),
      );
      assert.lengthOf(retained, 1);
      // The settled-leaf index also starts with thread_id, and through it this lookup fetches
      // every node of the thread to check its status.
      const retainedPlan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${retained[0]}`,
      )).map((row) => row.detail);
      assert.match(
        retainedPlan.find((detail) => detail.startsWith("SEARCH live ")) ?? "",
        /nodes_live_idx/,
        JSON.stringify(retainedPlan),
      );
      assert.lengthOf(
        statements.filter((statement) => statement.includes("json_set(node.payload_json")),
        1,
      );
      assert.lengthOf(boundedFork.projection.turnItems, 0);
      assert.deepEqual(
        boundedFork.projection.visibleTurnItems.map((row) => [row.visibility, row.item.type]),
        [
          ["inherited", "user_message"],
          ["inherited", "assistant_message"],
          ["synthetic", "fork"],
        ],
      );
      const parentPage = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 2,
        anchorItemId: TurnItemId.make("turn-item:projection-fork-source-rollback:assistant:1"),
      });
      assert.deepEqual(
        parentPage.projection.visibleTurnItems.map((row) =>
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? row.item.text
            : row.item.type,
        ),
        ["source one", "one", "fork"],
      );

      const emptyBoundaryRunId = RunId.make(
        "run:projection-fork-source-rollback:source:empty-boundary",
      );
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:empty-boundary-run"),
        type: "run.updated",
        threadId: sourceThreadId,
        runId: emptyBoundaryRunId,
        nodeId: NodeId.make("node:projection-fork-source-rollback:source:empty-boundary"),
        driver,
        occurredAt: now,
        payload: {
          id: emptyBoundaryRunId,
          threadId: sourceThreadId,
          ordinal: 4,
          providerInstanceId,
          modelSelection,
          providerThreadId: sourceProviderThreadId,
          userMessageId: MessageId.make(
            "message:projection-fork-source-rollback:user:empty-boundary",
          ),
          rootNodeId: NodeId.make("node:projection-fork-source-rollback:source:empty-boundary"),
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.forkedFrom.runId', ${emptyBoundaryRunId})
        WHERE thread_id = ${targetThreadId}
      `;
      const emptyBoundaryFork = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 2,
      });
      assert.deepEqual(
        emptyBoundaryFork.projection.visibleTurnItems.map((row) =>
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? row.item.text
            : row.item.type,
        ),
        ["source two", "two", "fork"],
      );
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.forkedFrom.runId', ${sourceRun2Id})
        WHERE thread_id = ${targetThreadId}
      `;

      const targetRunId = RunId.make("run:projection-fork-source-rollback:target:1");
      const targetNodeId = NodeId.make("node:projection-fork-source-rollback:target:1");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:target-run"),
        type: "run.updated",
        threadId: targetThreadId,
        runId: targetRunId,
        nodeId: targetNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: targetRunId,
          threadId: targetThreadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: targetProviderThreadId,
          userMessageId: MessageId.make("message:projection-fork-source-rollback:target:1"),
          rootNodeId: targetNodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      for (let ordinal = 1; ordinal <= 102; ordinal += 1) {
        const id = `turn-item:projection-fork-source-rollback:target:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${targetThreadId}, ${targetRunId}, ${targetNodeId}, ${targetProviderThreadId},
            NULL, NULL, ${ordinal}, 'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId: targetThreadId,
              runId: targetRunId,
              nodeId: targetNodeId,
              providerThreadId: targetProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `target ${ordinal}`,
              input: `echo target ${ordinal}`,
              output: "target",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }
      const nestedThreadId = ThreadId.make("thread:projection-fork-source-rollback:nested");
      for (const ordinal of [
        ...Array.from({ length: 99 }, (_, index) => index + 1),
        ...Array.from({ length: 99 }, (_, index) => index + 101),
      ]) {
        const runId = ordinal < 100 ? sourceRun1Id : sourceRun2Id;
        const id = `turn-item:projection-fork-source-rollback:lineage:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${sourceThreadId}, ${runId}, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId: sourceThreadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `lineage ${ordinal}`,
              input: "echo lineage",
              output: "lineage",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }
      const inheritedSupersededNodeId = NodeId.make(
        "node:projection-fork-source-rollback:inherited-superseded",
      );
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts (
          attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
          provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json
        ) VALUES (
          'attempt:projection-fork-source-rollback:inherited-superseded',
          ${sourceThreadId}, ${sourceRun2Id}, 2, ${inheritedSupersededNodeId}, 'codex',
          ${providerInstanceId}, ${sourceProviderThreadId}, NULL, 'superseded',
          ${encodeUnknownJsonString({
            id: "attempt:projection-fork-source-rollback:inherited-superseded",
            runId: sourceRun2Id,
            attemptOrdinal: 2,
            rootNodeId: inheritedSupersededNodeId,
            providerInstanceId,
            providerThreadId: sourceProviderThreadId,
            providerTurnId: null,
            reason: "retry",
            status: "superseded",
            startedAt: nowIso,
            completedAt: nowIso,
          })}
        )
      `;
      for (let ordinal = 201; ordinal <= 300; ordinal += 1) {
        const id = `turn-item:projection-fork-source-rollback:hidden-interrupt:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${sourceThreadId}, ${sourceRun2Id}, ${inheritedSupersededNodeId},
            ${sourceProviderThreadId}, NULL, NULL, ${ordinal}, 'run_interrupt_result',
            'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId: sourceThreadId,
              runId: sourceRun2Id,
              nodeId: inheritedSupersededNodeId,
              providerThreadId: sourceProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "Stopped",
              message: "Stopped",
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "run_interrupt_result",
            })}
          )
        `;
      }
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:nested-thread"),
        type: "thread.created",
        threadId: nestedThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: nestedThreadId,
          projectId,
          title: "Nested bounded fork",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: targetThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: { type: "run", threadId: targetThreadId, runId: targetRunId },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      const sourceReply = targetBeforeRollback.visibleTurnItems.find(
        ({ item }) => item.type === "assistant_message",
      )?.item;
      assert(sourceReply?.type === "assistant_message");
      const pastFork = MessageId.make("message:projection-fork-source-rollback:past-fork");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:past-fork-message"),
        type: "turn-item.updated",
        threadId: sourceThreadId,
        runId: sourceRun3Id,
        occurredAt: now,
        payload: {
          ...sourceReply,
          id: TurnItemId.make("turn-item:projection-fork-source-rollback:past-fork"),
          messageId: pastFork,
          runId: sourceRun3Id,
          nodeId: sourceRun3NodeId,
          ordinal: 600,
        },
      });
      const nested = yield* projectionStore.getThread(nestedThreadId);
      const { statements: lookupStatements, tracer: lookupTracer } = traceSqlStatements();
      assert.isTrue(
        yield* projectionStore
          .hasStarableMessage(nested, sourceReply.messageId)
          .pipe(Effect.withTracer(lookupTracer)),
      );
      assert.lengthOf(
        lookupStatements.filter((statement) =>
          statement.includes(
            "INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx",
          ),
        ),
        2,
      );
      const target = yield* projectionStore.getThread(targetThreadId);
      const source = yield* projectionStore.getThread(sourceThreadId);
      assert.isTrue(yield* projectionStore.hasStarableMessage(target, rolledBackReply));
      assert.isTrue(yield* projectionStore.hasStarableMessage(nested, rolledBackReply));
      assert.isFalse(yield* projectionStore.hasStarableMessage(source, rolledBackReply));
      assert.isFalse(yield* projectionStore.hasStarableMessage(target, pastFork));
      assert.isFalse(yield* projectionStore.hasStarableMessage(nested, pastFork));

      const boundedNested = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
        rowLimit: 2,
      });
      assert.deepEqual(
        boundedNested.projection.visibleTurnItems.map((row) => row.item.type),
        [
          "user_message",
          "assistant_message",
          "fork",
          "command_execution",
          "command_execution",
          "fork",
        ],
      );

      const nestedInitial = buildBoundedThreadProjection({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
        projection: yield* projectionStore
          .getThreadSnapshotWindow(nestedThreadId, {
            rowLimit: THREAD_HISTORY_PAGE_POLICY.maxItems + 2,
          })
          .pipe(Effect.map((snapshot) => snapshot.projection)),
        snapshotSequence: 1,
      });
      const expectedNestedIds = (yield* projectionStore.getThreadProjection(
        nestedThreadId,
      )).visibleTurnItems.map((row) => String(row.sourceItemId));
      const nestedIds = nestedInitial.projection.visibleTurnItems.map((row) =>
        String(row.sourceItemId),
      );
      let nestedCursor = nestedInitial.historyCursor;
      let nestedPages = 1;
      while (nestedCursor !== null) {
        const decoded = decodeThreadHistoryCursor(nestedCursor);
        const snapshot = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
          rowLimit: THREAD_HISTORY_PAGE_POLICY.maxItems + 2,
          anchorItemId: TurnItemId.make(decoded.si),
          anchorThreadId: ThreadId.make(decoded.st),
        });
        const page = selectHistoryPageFromCursor({
          policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
          items: snapshot.projection.visibleTurnItems,
          cursor: nestedCursor,
          snapshotSequence: snapshot.snapshotSequence,
        });
        nestedIds.unshift(...page.items.map((row) => String(row.sourceItemId)));
        nestedCursor = page.nextCursor;
        nestedPages += 1;
      }
      assert.isAtLeast(nestedPages, 3);
      assert.lengthOf(nestedIds, expectedNestedIds.length);
      assert.deepEqual(nestedIds, expectedNestedIds);

      const nestedTurnWindow = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
        rowLimit: 77,
        userTurnLimit: 10,
      });
      const nestedTurnPage = buildBoundedThreadProjection({
        projection: nestedTurnWindow.projection,
        snapshotSequence: 1,
      });
      const turnPagedIds = nestedTurnPage.projection.visibleTurnItems.map((row) =>
        String(row.sourceItemId),
      );
      let turnCursor = nestedTurnPage.historyCursor;
      while (turnCursor !== null) {
        const anchor = decodeThreadHistoryCursor(turnCursor);
        const snapshot = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
          rowLimit: 77,
          userTurnLimit: 20,
          anchorItemId: TurnItemId.make(anchor.si),
          anchorThreadId: ThreadId.make(anchor.st),
        });
        const page = selectHistoryPageFromCursor({
          items: snapshot.projection.visibleTurnItems,
          cursor: turnCursor,
          snapshotSequence: 1,
        });
        turnPagedIds.unshift(...page.items.map((row) => String(row.sourceItemId)));
        turnCursor = page.nextCursor;
      }
      assert.deepEqual(turnPagedIds, expectedNestedIds);
      const fullNested = yield* projectionStore.getThreadProjection(nestedThreadId);
      const nestedForward = yield* projectionStore.getTimelinePage(nestedThreadId, {
        view: "activity",
        limit: expectedNestedIds.length + 1,
      });
      assert.deepEqual(nestedForward.items, fullNested.visibleTurnItems);
      const messagePage = yield* projectionStore.getTimelinePage(nestedThreadId, {
        view: "messages",
        limit: 2,
      });
      assert.deepEqual(
        messagePage.items,
        fullNested.visibleTurnItems
          .filter((row) =>
            ["user_message", "assistant_message", "proposed_plan"].includes(row.item.type),
          )
          .slice(0, 2),
      );

      const emptyMiddleThreadId = ThreadId.make(
        "thread:projection-fork-source-rollback:empty-middle",
      );
      const emptyMiddleRunId = RunId.make("run:projection-fork-source-rollback:empty-middle");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:empty-middle-thread"),
        type: "thread.created",
        threadId: emptyMiddleThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: emptyMiddleThreadId,
          projectId,
          title: "Empty middle fork",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: sourceThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: { type: "run", threadId: sourceThreadId, runId: sourceRun2Id },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:empty-middle-run"),
        type: "run.updated",
        threadId: emptyMiddleThreadId,
        runId: emptyMiddleRunId,
        nodeId: NodeId.make("node:projection-fork-source-rollback:empty-middle"),
        driver,
        occurredAt: now,
        payload: {
          id: emptyMiddleRunId,
          threadId: emptyMiddleThreadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:projection-fork-source-rollback:empty-middle"),
          rootNodeId: NodeId.make("node:projection-fork-source-rollback:empty-middle"),
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const emptyLeafThreadId = ThreadId.make("thread:projection-fork-source-rollback:empty-leaf");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:empty-leaf-thread"),
        type: "thread.created",
        threadId: emptyLeafThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: emptyLeafThreadId,
          projectId,
          title: "Leaf after empty fork",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: emptyMiddleThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: {
            type: "run",
            threadId: emptyMiddleThreadId,
            runId: emptyMiddleRunId,
          },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      const emptyMiddleSnapshot = yield* projectionStore.getThreadSnapshotWindow(
        emptyLeafThreadId,
        { rowLimit: 2 },
      );
      assert.deepEqual(
        emptyMiddleSnapshot.projection.visibleTurnItems.map((row) => [
          row.sourceThreadId,
          row.item.type,
        ]),
        [
          [sourceThreadId, "user_message"],
          [sourceThreadId, "assistant_message"],
          [sourceThreadId, "fork"],
          [emptyMiddleThreadId, "fork"],
        ],
      );

      const cancelledRunId = RunId.make("run:projection-fork-source-rollback:cancelled");
      const cancelledNodeId = NodeId.make("node:projection-fork-source-rollback:cancelled");
      const queuedPrompt = MessageId.make("message:projection-fork-source-rollback:queued");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:cancelled-run"),
        type: "run.updated",
        threadId: sourceThreadId,
        runId: cancelledRunId,
        nodeId: cancelledNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: cancelledRunId,
          threadId: sourceThreadId,
          ordinal: 2,
          providerInstanceId,
          modelSelection,
          providerThreadId: sourceProviderThreadId,
          userMessageId: queuedPrompt,
          rootNodeId: cancelledNodeId,
          activeAttemptId: null,
          status: "cancelled",
          requestedAt: now,
          startedAt: null,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:queued-prompt"),
        type: "turn-item.updated",
        threadId: sourceThreadId,
        runId: cancelledRunId,
        nodeId: cancelledNodeId,
        driver,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: TurnItemId.make("turn-item:projection-fork-source-rollback:queued-prompt"),
          threadId: sourceThreadId,
          runId: cancelledRunId,
          nodeId: cancelledNodeId,
          providerThreadId: sourceProviderThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 50,
          status: "pending",
          title: null,
          startedAt: null,
          completedAt: null,
          updatedAt: now,
          type: "user_message",
          messageId: queuedPrompt,
          inputIntent: "queued_turn",
          text: "queued prompt",
          attachments: [],
        },
      });
      assert.isFalse(yield* projectionStore.hasStarableMessage(target, queuedPrompt));
      assert.isFalse(yield* projectionStore.hasStarableMessage(nested, queuedPrompt));

      yield* sql`
        DELETE FROM orchestration_v2_projection_turn_items
        WHERE run_id IN (${sourceRun1Id}, ${sourceRun2Id}, ${cancelledRunId})
      `;
      const importedItemId = "turn-item:projection-fork-source-rollback:legacy-import";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${importedItemId}, ${sourceThreadId}, NULL, NULL, NULL, NULL, NULL, 50,
          'assistant_message', 'completed', ${nowIso}, ${encodeUnknownJsonString({
            id: importedItemId,
            threadId: sourceThreadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 50,
            status: "completed",
            title: null,
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "assistant_message",
            messageId: MessageId.make("message:projection-fork-source-rollback:legacy-import"),
            text: "legacy import before empty fork",
            streaming: false,
            historyOrigin: "v1_import",
          })}
        )
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.historyOrigin', 'v1_import')
        WHERE thread_id = ${sourceThreadId}
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.forkedFrom.runId', ${emptyBoundaryRunId})
        WHERE thread_id = ${targetThreadId}
      `;
      const importedEmptyBoundary = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 2,
      });
      assert.deepEqual(
        importedEmptyBoundary.projection.visibleTurnItems.map((row) => [
          row.visibility,
          row.sourceThreadId,
          row.item.type === "assistant_message" ? row.item.text : row.item.type,
        ]),
        [
          ["inherited", sourceThreadId, "legacy import before empty fork"],
          ["synthetic", sourceThreadId, "fork"],
          ["local", targetThreadId, "command_execution"],
          ["local", targetThreadId, "command_execution"],
        ],
      );

      const sourceThread = (yield* projectionStore.getThreadProjection(sourceThreadId)).thread;
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:source-deleted"),
        type: "thread.deleted",
        threadId: sourceThreadId,
        occurredAt: now,
        payload: { ...sourceThread, deletedAt: now },
      });
      const afterSourceDeleted = yield* projectionStore.getShellSnapshot();
      assert.isUndefined(afterSourceDeleted.threads.find((thread) => thread.id === sourceThreadId));
      for (const forkId of [targetThreadId, nestedThreadId]) {
        const expected = (yield* projectionStore.getThreadProjection(forkId)).visibleTurnItems
          .length;
        assert.equal((yield* projectionStore.getThreadShell(forkId))?.visibleItemCount, expected);
        assert.equal(
          afterSourceDeleted.threads.find((thread) => thread.id === forkId)?.visibleItemCount,
          expected,
        );
      }
    }),
  );

  it.effect("keeps undelivered queued input out of forks taken after a later run", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:projection-fork-held-queue");

      for (const heldStatus of ["queued", "cancelled"] as const) {
        const prefix = `projection-fork-held-queue:${heldStatus}`;
        const sourceThreadId = ThreadId.make(`thread:${prefix}:source`);
        const targetThreadId = ThreadId.make(`thread:${prefix}:target`);
        const heldRunId = RunId.make(`run:${prefix}:held`);
        const heldAttemptId = RunAttemptId.make(`attempt:${prefix}:held`);
        const answeredRunId = RunId.make(`run:${prefix}:answered`);

        const createThread = Effect.fn("test.createForkHeldQueueThread")(function* (
          threadId: ThreadId,
        ) {
          const forkedFrom =
            threadId === sourceThreadId
              ? null
              : { type: "run" as const, threadId: sourceThreadId, runId: answeredRunId };
          yield* projectionStore.apply({
            id: EventId.make(`event:${threadId}:created`),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId,
              title: threadId,
              providerInstanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: forkedFrom === null ? null : sourceThreadId,
                relationshipToParent: forkedFrom === null ? null : "fork",
                rootThreadId: sourceThreadId,
              },
              forkedFrom,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });
        });
        yield* createThread(sourceThreadId);

        const applyRun = (
          runId: RunId,
          ordinal: number,
          status: typeof heldStatus | "completed" | "rolled_back",
        ) =>
          projectionStore.apply({
            id: EventId.make(`event:${runId}:${status}`),
            type: "run.updated",
            threadId: sourceThreadId,
            runId,
            nodeId: NodeId.make(`node:${runId}`),
            driver,
            occurredAt: now,
            payload: {
              id: runId,
              threadId: sourceThreadId,
              ordinal,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make(`message:${runId}`),
              rootNodeId: NodeId.make(`node:${runId}`),
              activeAttemptId: runId === heldRunId ? heldAttemptId : null,
              status,
              requestedAt: now,
              startedAt: runId === heldRunId ? null : now,
              completedAt: status === "queued" ? null : now,
              checkpointId: null,
              contextHandoffId: null,
            },
          });
        const applyUserItem = (input: {
          readonly threadId: ThreadId;
          readonly runId: RunId | null;
          readonly ordinal: number;
          readonly text: string;
          readonly inputIntent: "turn_start" | "queued_turn";
        }) =>
          projectionStore.apply({
            id: EventId.make(`event:${input.threadId}:item:${input.ordinal}`),
            type: "turn-item.updated",
            threadId: input.threadId,
            ...(input.runId === null ? {} : { runId: input.runId }),
            occurredAt: now,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: TurnItemId.make(`turn-item:${input.threadId}:${input.ordinal}`),
              threadId: input.threadId,
              runId: input.runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: input.ordinal,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "user_message",
              messageId: MessageId.make(`message:${input.threadId}:${input.ordinal}`),
              inputIntent: input.inputIntent,
              text: input.text,
              attachments: [],
            },
          });

        yield* applyRun(heldRunId, 1, heldStatus);
        yield* projectionStore.apply({
          id: EventId.make(`event:${heldAttemptId}:created`),
          type: "run-attempt.created",
          threadId: sourceThreadId,
          runId: heldRunId,
          nodeId: NodeId.make(`node:${heldRunId}`),
          driver,
          occurredAt: now,
          payload: {
            id: heldAttemptId,
            runId: heldRunId,
            attemptOrdinal: 1,
            rootNodeId: NodeId.make(`node:${heldRunId}`),
            providerInstanceId,
            providerThreadId: ProviderThreadId.make(`provider-thread:${prefix}`),
            providerTurnId: null,
            reason: "initial",
            status: heldStatus === "queued" ? "pending" : "cancelled",
            startedAt: null,
            completedAt: heldStatus === "queued" ? null : now,
          },
        });
        yield* applyRun(answeredRunId, 2, "completed");
        yield* applyUserItem({
          threadId: sourceThreadId,
          runId: heldRunId,
          ordinal: 100,
          text: "held",
          inputIntent: "queued_turn",
        });
        yield* applyUserItem({
          threadId: sourceThreadId,
          runId: answeredRunId,
          ordinal: 200,
          text: "answered",
          inputIntent: "turn_start",
        });
        yield* applyUserItem({
          threadId: sourceThreadId,
          runId: answeredRunId,
          ordinal: 201,
          text: "delivered steer",
          inputIntent: "queued_turn",
        });
        yield* createThread(targetThreadId);
        // Enough local turns for a turn-limited window to count inherited rows in SQL.
        for (let index = 0; index < THREAD_HISTORY_PAGE_POLICY.maxUserTurns; index += 1) {
          yield* applyUserItem({
            threadId: targetThreadId,
            runId: null,
            ordinal: index,
            text: `local ${index}`,
            inputIntent: "turn_start",
          });
        }

        const assertForkHidesHeldInput = Effect.fn("assertForkHidesHeldInput")(function* () {
          const target = yield* projectionStore.getThreadProjection(targetThreadId);
          assert.deepEqual(
            target.visibleTurnItems
              .slice(0, 3)
              .map((row) => (row.item.type === "user_message" ? row.item.text : row.item.type)),
            ["answered", "delivered steer", "fork"],
          );
          const page = yield* projectionStore.getTimelinePage(targetThreadId, {
            view: "activity",
            limit: target.visibleTurnItems.length + 1,
          });
          assert.deepEqual(page.items, target.visibleTurnItems);
          const bounded = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
            rowLimit: target.visibleTurnItems.length + 1,
          });
          assert.deepEqual(bounded.projection.visibleTurnItems, target.visibleTurnItems);
          const shellSnapshot = yield* projectionStore.getShellSnapshot();
          for (const projection of [
            yield* projectionStore.getThreadProjection(sourceThreadId),
            target,
          ]) {
            for (const shell of [
              yield* projectionStore.getThreadShell(projection.thread.id),
              shellSnapshot.threads.find((thread) => thread.id === projection.thread.id),
            ]) {
              assert.equal(shell?.visibleItemCount, projection.visibleTurnItems.length);
            }
          }
          const filledLocalPage = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
            rowLimit: target.visibleTurnItems.length,
            userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          });
          assert.deepEqual(
            filledLocalPage.projection.visibleTurnItems.filter((row) => row.visibility === "local"),
            target.visibleTurnItems.filter((row) => row.visibility === "local"),
          );
        });

        yield* assertForkHidesHeldInput();
        // Forks keep rolled-back source history, but still not undelivered input.
        yield* applyRun(answeredRunId, 2, "rolled_back");
        yield* assertForkHidesHeldInput();
        // Rollback also takes cancelled runs, and overwrites the status that hid their input.
        if (heldStatus === "cancelled") {
          yield* applyRun(heldRunId, 1, "rolled_back");
          yield* assertForkHidesHeldInput();
        }
      }
    }),
  );

  it.effect("hides source turns rewound before the fork from a fork's visible items", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const rewoundAt = DateTime.add(now, { minutes: 1 });
      const forkedAt = DateTime.add(now, { minutes: 2 });
      const prefix = "projection-fork-after-rewind";
      const projectId = ProjectId.make(`project:${prefix}`);
      const sourceThreadId = ThreadId.make(`thread:${prefix}:source`);
      const targetThreadId = ThreadId.make(`thread:${prefix}:target`);
      const sourceProviderThreadId = ProviderThreadId.make(`provider-thread:${prefix}:source`);
      const runIds = [1, 2, 3].map((ordinal) => RunId.make(`run:${prefix}:${ordinal}`));
      const nodeIds = [1, 2, 3].map((ordinal) => NodeId.make(`node:${prefix}:${ordinal}`));
      const threadPayload = (input: {
        readonly id: ThreadId;
        readonly forkedFrom: { type: "run"; threadId: ThreadId; runId: RunId } | null;
        readonly createdAt: DateTime.Utc;
      }) => ({
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: input.id,
        projectId,
        title: input.id,
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: sourceProviderThreadId,
        lineage:
          input.forkedFrom === null
            ? { parentThreadId: null, relationshipToParent: null, rootThreadId: sourceThreadId }
            : {
                parentThreadId: sourceThreadId,
                relationshipToParent: "fork" as const,
                rootThreadId: sourceThreadId,
              },
        forkedFrom: input.forkedFrom,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      });
      const runPayload = (index: number, status: "completed" | "rolled_back") => ({
        id: runIds[index]!,
        threadId: sourceThreadId,
        ordinal: index + 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: sourceProviderThreadId,
        userMessageId: MessageId.make(`message:${prefix}:user:${index + 1}`),
        rootNodeId: nodeIds[index]!,
        activeAttemptId: null,
        status,
        requestedAt: now,
        startedAt: now,
        completedAt: status === "rolled_back" ? rewoundAt : now,
        checkpointId: null,
        contextHandoffId: null,
      });

      yield* projectionStore.apply({
        id: EventId.make(`event:${prefix}:source-thread`),
        type: "thread.created",
        threadId: sourceThreadId,
        occurredAt: now,
        payload: threadPayload({ id: sourceThreadId, forkedFrom: null, createdAt: now }),
      });
      for (const [index, text] of ["one", "two", "three"].entries()) {
        const runId = runIds[index]!;
        const nodeId = nodeIds[index]!;
        const ordinal = index + 1;
        yield* projectionStore.apply({
          id: EventId.make(`event:${prefix}:run-${ordinal}`),
          type: "run.created",
          threadId: sourceThreadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: runPayload(index, "completed"),
        });
        for (const [offset, role] of (["user", "assistant"] as const).entries()) {
          const itemBase = {
            id: TurnItemId.make(`turn-item:${prefix}:${role}:${ordinal}`),
            threadId: sourceThreadId,
            runId,
            nodeId,
            providerThreadId: sourceProviderThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: ordinal * 100 + offset,
            status: "completed" as const,
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            messageId: MessageId.make(`message:${prefix}:${role}:${ordinal}`),
          };
          yield* projectionStore.apply({
            id: EventId.make(`event:${prefix}:${role}-item-${ordinal}`),
            type: "turn-item.updated",
            threadId: sourceThreadId,
            runId,
            nodeId,
            driver,
            occurredAt: now,
            payload:
              role === "user"
                ? {
                    ...itemBase,
                    createdBy: "user",
                    creationSource: "web",
                    type: "user_message",
                    inputIntent: "turn_start",
                    text: `prompt ${text}`,
                    attachments: [],
                  }
                : {
                    ...itemBase,
                    type: "assistant_message",
                    text: `reply ${text}`,
                    streaming: false,
                  },
          });
        }
        // Edit from here on prompt two rewinds run 2 before prompt three is sent.
        if (ordinal === 2) {
          yield* projectionStore.apply({
            id: EventId.make(`event:${prefix}:run-2-rolled-back`),
            type: "run.updated",
            threadId: sourceThreadId,
            runId,
            nodeId,
            driver,
            occurredAt: rewoundAt,
            payload: runPayload(index, "rolled_back"),
          });
        }
      }

      const forkedFrom = { type: "run" as const, threadId: sourceThreadId, runId: runIds[2]! };
      const forkEvent = {
        id: EventId.make(`event:${prefix}:target-thread`),
        type: "thread.created" as const,
        threadId: targetThreadId,
        occurredAt: forkedAt,
        payload: threadPayload({ id: targetThreadId, forkedFrom, createdAt: now }),
      };
      yield* projectionStore.apply(forkEvent);

      const visibleTexts = (rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>) =>
        rows.map((row) =>
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? row.item.text
            : row.item.type,
        );
      const source = yield* projectionStore.getThreadProjection(sourceThreadId);
      assert.deepEqual(visibleTexts(source.visibleTurnItems), [
        "prompt one",
        "reply one",
        "prompt three",
        "reply three",
      ]);
      const expected = ["prompt one", "reply one", "prompt three", "reply three", "fork"];
      const assertHistory = Effect.fn("test.assertForkHistory")(function* () {
        const handoff = yield* ContextHandoffService.readInheritedHandoffItems(
          projectionStore,
          (yield* projectionStore.getThreadRecords(targetThreadId, [])).thread,
        );
        assert.deepEqual(visibleTexts(handoff.map((item) => ({ item }))), expected.slice(0, -1));
        const target = yield* projectionStore.getThreadProjection(targetThreadId);
        assert.deepEqual(visibleTexts(target.visibleTurnItems), expected);
        const page = yield* projectionStore.getTimelinePage(targetThreadId, {
          view: "activity",
          limit: 10,
        });
        assert.deepEqual(visibleTexts(page.items), expected);
        const window = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
          rowLimit: 10,
        });
        assert.deepEqual(visibleTexts(window.projection.visibleTurnItems), expected);
        assert.equal(
          (yield* projectionStore.getThreadShell(targetThreadId))?.visibleItemCount,
          expected.length,
        );
      });
      yield* assertHistory();
      for (const index of [2, 0]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:${prefix}:later-rewind-${index}`),
          type: "run.updated",
          threadId: sourceThreadId,
          runId: runIds[index]!,
          nodeId: nodeIds[index]!,
          driver,
          occurredAt: forkedAt,
          payload: { ...runPayload(index, "rolled_back"), completedAt: now },
        });
        yield* projectionStore.apply(forkEvent);
        yield* assertHistory();
      }
    }),
  );

  it.effect("a pull request watch keeps a finished thread working until it ends", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:watched-pull-request");
      const runId = RunId.make("run:watched-pull-request");
      const at = DateTime.makeUnsafe("2026-10-05T12:00:00.000Z");
      const thread = {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId: ProjectId.make("project:watched-pull-request"),
        title: "Babysit the PR",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: at,
        updatedAt: at,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };
      yield* store.apply({
        id: EventId.make("event:watched-pull-request:thread"),
        type: "thread.created",
        threadId,
        occurredAt: at,
        payload: thread,
      });
      yield* store.apply({
        id: EventId.make("event:watched-pull-request:run"),
        type: "run.created",
        threadId,
        runId,
        driver,
        providerInstanceId,
        occurredAt: at,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:watched-pull-request"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: at,
          startedAt: at,
          completedAt: at,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const link = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 7,
        url: "https://github.com/pingdotgg/t3code/pull/7",
        source: "agent" as const,
        linkedAt: DateTime.formatIso(at),
        snapshot: null,
        stack: null,
      };
      const syncPullRequests = (id: string, pullRequests: ReadonlyArray<ThreadPullRequestLink>) =>
        store.apply({
          id: EventId.make(`event:watched-pull-request:${id}`),
          type: "thread.pull-request-synced",
          threadId,
          occurredAt: at,
          payload: { ...thread, pullRequests },
        });
      const project = { title: "Project" };
      const environmentId = EnvironmentId.make("environment:watched-pull-request");
      const phase = Effect.gen(function* () {
        const shell = yield* store.getThreadShell(threadId);
        const listed = (yield* store.getShellSnapshot()).threads.find(
          (candidate) => candidate.id === threadId,
        );
        assert.deepEqual(listed?.pendingBackgroundTasks, shell?.pendingBackgroundTasks);
        yield* assertShellIndexCoversShells();
        return (
          shell &&
          projectThreadAwarenessV2({ environmentId, nowMs: 0, project, thread: shell })?.phase
        );
      });

      yield* syncPullRequests("watched", [
        {
          ...link,
          watch: {
            startedAt: DateTime.formatIso(at),
            headSha: null,
            failedChecks: [],
            passed: false,
            passedChecks: [],
            remarksThrough: DateTime.formatIso(at),
            remarkIds: [],
            conflicting: false,
            wakes: 0,
          },
        },
      ]);
      assert.deepEqual((yield* store.getThreadShell(threadId))?.pendingBackgroundTasks, [
        {
          taskId: "pull-request-watch:github.com/pingdotgg/t3code#7",
          description: "Watching pull request #7",
          kind: "monitor",
          awaited: true,
        },
      ]);
      assert.equal(yield* phase, "running");

      yield* syncPullRequests("unwatched", [link]);
      assert.deepEqual((yield* store.getThreadShell(threadId))?.pendingBackgroundTasks, []);
      assert.equal(yield* phase, "completed");
    }),
  );

  it.effect(
    "reads a runless thread's pending background work the same in the shell and settlement",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:runless-background");
        const providerThreadId = ProviderThreadId.make("provider-thread:runless-background");
        const at = DateTime.makeUnsafe("2026-09-28T12:00:00.000Z");
        yield* store.apply({
          id: EventId.make("event:runless-background:thread"),
          type: "thread.created",
          threadId,
          occurredAt: at,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:runless-background"),
            title: "Runless",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: at,
            updatedAt: at,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        yield* store.apply({
          id: EventId.make("event:runless-background:provider-thread"),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId,
          occurredAt: at,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle" as const,
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [
              { taskId: "watch", kind: "monitor" as const, awaited: true as const },
            ],
            createdAt: at,
            updatedAt: at,
          },
        });
        const shell = yield* store.getThreadShell(threadId);
        const [candidate] = yield* store.getSettlementCandidates(threadId);
        assert.deepEqual(candidate?.pendingBackgroundTasks, shell?.pendingBackgroundTasks);
        assert.equal(shell?.pendingBackgroundTasks?.length, 1);
      }),
  );

  it.effect("dates a completion released by held background work at the release", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:held-completion");
      const runId = RunId.make("run:held-completion");
      const providerThreadId = ProviderThreadId.make("provider-thread:held-completion");
      const completedAt = DateTime.makeUnsafe("2026-09-28T12:00:00.000Z");
      const releasedAt = DateTime.makeUnsafe("2026-09-28T12:05:00.000Z");
      const providerThread = {
        id: providerThreadId,
        driver,
        providerInstanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle" as const,
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [
          { taskId: "watch", kind: "monitor" as const, awaited: true as const },
        ],
        createdAt: completedAt,
        updatedAt: completedAt,
      };
      yield* store.apply({
        id: EventId.make("event:held-completion:thread"),
        type: "thread.created",
        threadId,
        occurredAt: completedAt,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:held-completion"),
          title: "Watch the build",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: completedAt,
          updatedAt: completedAt,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* store.apply({
        id: EventId.make("event:held-completion:run"),
        type: "run.created",
        threadId,
        runId,
        driver,
        providerInstanceId,
        occurredAt: completedAt,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("message:held-completion"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: completedAt,
          startedAt: completedAt,
          completedAt,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* store.apply({
        id: EventId.make("event:held-completion:monitor-running"),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: completedAt,
        payload: providerThread,
      });
      const project = { title: "Project" };
      const environmentId = EnvironmentId.make("environment:held-completion");
      yield* assertShellIndexCoversShells();
      const held = yield* store.getThreadShell(threadId);
      assert.equal(
        held && projectThreadAwarenessV2({ environmentId, nowMs: 0, project, thread: held })?.phase,
        "running",
      );

      yield* store.apply({
        id: EventId.make("event:held-completion:monitor-ended"),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: releasedAt,
        payload: { ...providerThread, pendingBackgroundTasks: [], updatedAt: releasedAt },
      });
      yield* assertShellIndexCoversShells();
      const released = yield* store.getThreadShell(threadId);
      const state =
        released &&
        projectThreadAwarenessV2({ environmentId, nowMs: 0, project, thread: released });
      assert.equal(state?.phase, "completed");
      assert.equal(state?.updatedAt, DateTime.formatIso(releasedAt));

      yield* store.apply({
        id: EventId.make("event:held-completion:monitor-restarted"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: releasedAt,
        payload: { ...providerThread, updatedAt: releasedAt },
      });
      const newerRunId = RunId.make("run:held-completion:new-provider");
      yield* store.apply({
        id: EventId.make("event:held-completion:new-provider"),
        type: "run.created",
        threadId,
        runId: newerRunId,
        occurredAt: releasedAt,
        payload: {
          ...(yield* store.getThreadProjection(threadId)).runs[0]!,
          id: newerRunId,
          ordinal: 2,
          providerThreadId: ProviderThreadId.make("provider-thread:held-completion:new-provider"),
          requestedAt: releasedAt,
          startedAt: releasedAt,
          completedAt: releasedAt,
        },
      });
      const { statements, tracer } = traceSqlStatements();
      assert.deepEqual(
        (yield* store
          .getRuntimeRecoveryProjection(threadId)
          .pipe(Effect.withTracer(tracer))).runs.map((run) => run.id),
        [runId, newerRunId],
      );
      assert.lengthOf(statements, 2);
      // Live-item filters must hit the active partial indexes, not walk the thread's history.
      const sql = yield* SqlClient.SqlClient;
      for (const statement of statements.filter((query) => query.includes("turn_items"))) {
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${statement}`,
        )).map((row) => row.detail);
        for (const detail of plan) {
          assert.notMatch(detail, /turn_items_(thread_ordinal|thread_run)_idx \(thread_id=\?\)$/);
        }
      }
    }),
  );

  it.effect(
    "remembers silent usage_limit refusals durably without visible error items and honors reset, hold, scope, and lifts",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const refusedAt = DateTime.makeUnsafe("2026-11-27T12:00:00.000Z");
        const resetAt = DateTime.makeUnsafe("2026-11-27T14:00:00.000Z");
        const coversScope = () => true;
        const primary = ProviderInstanceId.make("codex_silent_primary");
        const scoped = ProviderInstanceId.make("claude_silent_scoped");
        const appCapped = ProviderInstanceId.make("codex_silent_app_cap");

        yield* store.recordUsageLimitRefusal({
          providerInstanceId: primary,
          refusedAt,
          resetAt: DateTime.formatIso(resetAt),
          code: "usage_limit_reached",
        });
        yield* store.recordUsageLimitRefusal({
          providerInstanceId: scoped,
          refusedAt,
          modelScope: "opus",
        });
        yield* store.recordUsageLimitRefusal({
          providerInstanceId: appCapped,
          refusedAt,
          resetAt: DateTime.formatIso(resetAt),
          code: "chatgpt_app_cap",
        });

        const active = yield* store.getUsageLimitedProviderInstances(
          DateTime.add(refusedAt, { minutes: 1 }),
          coversScope,
        );
        assert.deepEqual(active.get(primary), [
          {
            resetAt: DateTime.formatIso(resetAt),
            refusedAt: DateTime.formatIso(refusedAt),
          },
        ]);
        assert.deepEqual(active.get(scoped), [
          {
            resetAt: null,
            refusedAt: DateTime.formatIso(refusedAt),
            modelScope: "opus",
          },
        ]);
        assert.deepEqual(active.get(appCapped), [
          {
            resetAt: DateTime.formatIso(resetAt),
            refusedAt: DateTime.formatIso(refusedAt),
            appCap: true,
          },
        ]);

        // Once resetAt passes, explicit-reset refusals expire while the unknown-reset hold stays
        // until usageHoldMs(undefined) elapses.
        const afterReset = yield* store.getUsageLimitedProviderInstances(resetAt, coversScope);
        assert.isFalse(afterReset.has(primary));
        assert.isFalse(afterReset.has(appCapped));
        assert.isTrue(afterReset.has(scoped));

        const holdEnd = DateTime.add(refusedAt, { milliseconds: usageHoldMs(undefined) });
        assert.isFalse(
          (yield* store.getUsageLimitedProviderInstances(holdEnd, coversScope)).has(scoped),
        );

        // Lifting usage-limit holds clears prior silent refusals too.
        yield* store.liftUsageLimitHolds(primary, DateTime.add(refusedAt, { seconds: 1 }));
        assert.isFalse(
          (yield* store.getUsageLimitedProviderInstances(
            DateTime.add(refusedAt, { minutes: 1 }),
            coversScope,
          )).has(primary),
        );

        // A stale/past or unparseable resetAt falls back to a bounded hold (resetAt: null)
        // instead of being silently dropped on the next lookup (AB#10745).
        const staleAccount = ProviderInstanceId.make("claude_silent_stale_reset");
        const invalidAccount = ProviderInstanceId.make("antigravity_silent_invalid_reset");
        yield* store.recordUsageLimitRefusal({
          providerInstanceId: staleAccount,
          refusedAt,
          resetAt: DateTime.formatIso(DateTime.subtract(refusedAt, { minutes: 5 })),
          code: "api_error_429",
        });
        yield* store.recordUsageLimitRefusal({
          providerInstanceId: invalidAccount,
          refusedAt,
          resetAt: "soon",
          code: "RESOURCE_EXHAUSTED",
          modelScope: "third-party",
        });
        const bounded = yield* store.getUsageLimitedProviderInstances(
          DateTime.add(refusedAt, { minutes: 10 }),
          coversScope,
        );
        assert.deepEqual(bounded.get(staleAccount), [
          { resetAt: null, refusedAt: DateTime.formatIso(refusedAt) },
        ]);
        assert.deepEqual(bounded.get(invalidAccount), [
          {
            resetAt: null,
            refusedAt: DateTime.formatIso(refusedAt),
            modelScope: "third-party",
          },
        ]);
      }),
  );

  it.effect("writes the pin only from its own event and hydrates it on adapter-facing reads", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");
      const later = DateTime.makeUnsafe("2026-11-27T00:05:00.000Z");
      const threadId = ThreadId.make("thread:pinned-instructions");
      const providerThreadId = ProviderThreadId.make("provider-thread:pinned-instructions");
      const pinned = {
        key: "pin-key-v1",
        text: "<runtime_info>Pinned system instructions v1</runtime_info>",
      };

      yield* store.apply({
        id: EventId.make("event:pinned-instructions:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:pinned-instructions"),
          title: "Pinned instructions thread",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
          forkedFrom: null,
          activeProviderThreadId: providerThreadId,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });

      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver,
        providerInstanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver,
          nativeId: "native-pinned-1",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        // An updated snapshot never sets the pin, even when it carries one.
        pinnedSystemInstructions: { key: "ignored-key", text: "IGNORED_SNAPSHOT_PIN" },
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      yield* store.apply({
        id: EventId.make("event:pinned-instructions:pt-pin"),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: providerThread,
      });

      const readRawRow = sql<{
        readonly payload_json: string;
        readonly pinned_system_instructions: string | null;
        readonly pinned_system_instructions_key: string | null;
      }>`
        SELECT payload_json, pinned_system_instructions, pinned_system_instructions_key
        FROM orchestration_v2_projection_provider_threads
        WHERE provider_thread_id = ${providerThreadId}
      `;
      const unpinned = yield* readRawRow;
      assert.equal(unpinned.length, 1);
      assert.isNull(unpinned[0]!.pinned_system_instructions);
      assert.notInclude(unpinned[0]!.payload_json, "IGNORED_SNAPSHOT_PIN");
      assert.notInclude(unpinned[0]!.payload_json, "pinnedSystemInstructions");

      yield* store.apply({
        id: EventId.make("event:pinned-instructions:pin-set"),
        type: "provider-thread.pinned-instructions-set",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { providerThreadId, ...pinned },
      });
      const rawRows = yield* readRawRow;
      assert.equal(rawRows[0]!.pinned_system_instructions, pinned.text);
      assert.equal(rawRows[0]!.pinned_system_instructions_key, pinned.key);
      assert.notInclude(rawRows[0]!.payload_json, pinned.text);

      const projection = yield* store.getThreadProjection(threadId);
      assert.deepEqual(projection.providerThreads[0]?.pinnedSystemInstructions, pinned);

      const providerContext = yield* store.getThreadProviderContext(threadId, providerInstanceId);
      assert.deepEqual(providerContext.providerThreads[0]?.pinnedSystemInstructions, pinned);

      const recovery = yield* store.getRuntimeRecoveryProjection(threadId);
      assert.deepEqual(recovery.providerThreads[0]?.pinnedSystemInstructions, pinned);

      yield* store.apply({
        id: EventId.make("event:pinned-instructions:pt-later"),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: later,
        payload: { ...providerThread, pinnedSystemInstructions: null, updatedAt: later },
      });

      const kept = yield* store.getThreadProjection(threadId);
      assert.deepEqual(kept.providerThreads[0]?.pinnedSystemInstructions, pinned);
      assert.deepEqual(
        ProjectionStore.applyToProjection(kept, {
          id: EventId.make("event:pinned-instructions:pt-in-memory"),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId,
          occurredAt: later,
          payload: { ...providerThread, pinnedSystemInstructions: null, updatedAt: later },
        }).providerThreads[0]?.pinnedSystemInstructions,
        pinned,
      );
    }),
  );

  it.effect(
    "returns null-reset zero-work scheduled stops as recovery candidates with fallbackModelSelections and ignores workspace prep",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.makeUnsafe("2026-12-09T08:00:00.000Z");
        const projectId = ProjectId.make("project:null-reset-scheduled");
        const threadId = ThreadId.make("thread:null-reset-scheduled");
        const taskId = ScheduledTaskId.make("scheduled-task:null-reset");
        const run1Id = RunId.make("run:null-reset-scheduled:1");
        const run2Id = RunId.make("run:null-reset-scheduled:2");
        const node1Id = NodeId.make("node:null-reset-scheduled:1");
        const node2Id = NodeId.make("node:null-reset-scheduled:2");
        const msg1Id = MessageId.make("msg:null-reset-scheduled:1");
        const msg2Id = MessageId.make("msg:null-reset-scheduled:2");
        const driver = ProviderDriverKind.make("codex");
        const codexMain = ProviderInstanceId.make("codex");
        const codexSpare = ProviderInstanceId.make("codex_spare");
        const fallbacks = [
          {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-argon",
            options: [{ id: "thinking_level", value: "medium" }],
          },
        ] as const;

        const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
        if (!columns.some((column) => column.name === "fallback_model_selections_json")) {
          yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN fallback_model_selections_json TEXT`;
        }
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
            model_selection_json, fallback_model_selections_json, runtime_mode, interaction_mode,
            created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
            last_run_status, run_count
          ) VALUES (
            ${taskId}, 'Health', 'Check health', 1, '{"type":"interval","everyMs":1800000}', ${projectId},
            '{"type":"worktree"}', '{"instanceId":"codex","model":"gpt-6.1-terra"}',
            ${JSON.stringify(fallbacks)}, 'full-access', 'default', 'agent', 'mcp',
            ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)},
            ${DateTime.formatIso(now)}, 'succeeded', 1
          )
        `;

        yield* store.apply({
          id: EventId.make("event:null-reset:thread"),
          type: "thread.created",
          threadId,
          driver,
          providerInstanceId: codexMain,
          occurredAt: now,
          payload: {
            id: threadId,
            projectId,
            title: "Health",
            providerInstanceId: codexMain,
            modelSelection: { instanceId: codexMain, model: "gpt-6.1-terra" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              rootThreadId: threadId,
              parentThreadId: null,
              relationshipToParent: null,
            },
            forkedFrom: null,
            archivedAt: null,
            deletedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            createdBy: "agent",
            creationSource: "mcp",
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* store.apply({
          id: EventId.make("event:null-reset:msg1"),
          type: "message.updated",
          threadId,
          runId: run1Id,
          driver,
          providerInstanceId: codexMain,
          occurredAt: now,
          payload: {
            id: msg1Id,
            threadId,
            runId: run1Id,
            nodeId: node1Id,
            role: "user",
            text: "Check health",
            attachments: [],
            streaming: false,
            scheduledTaskId: taskId,
            createdBy: "agent",
            creationSource: "mcp",
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* store.apply({
          id: EventId.make("event:null-reset:run1"),
          type: "run.created",
          threadId,
          runId: run1Id,
          driver,
          providerInstanceId: codexMain,
          occurredAt: now,
          payload: {
            id: run1Id,
            threadId,
            ordinal: 1,
            status: "failed",
            rootNodeId: node1Id,
            activeAttemptId: null,
            providerThreadId: null,
            providerInstanceId: codexMain,
            modelSelection: { instanceId: codexMain, model: "gpt-6.1-terra" },
            userMessageId: msg1Id,
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        yield* store.apply({
          id: EventId.make("event:null-reset:user1"),
          type: "turn-item.updated",
          threadId,
          runId: run1Id,
          nodeId: node1Id,
          driver,
          providerInstanceId: codexMain,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:null-reset:user1"),
            type: "user_message",
            threadId,
            runId: run1Id,
            nodeId: node1Id,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            messageId: msg1Id,
            scheduledTaskId: taskId,
            inputIntent: "turn_start",
            text: "Check health",
            attachments: [],
            createdBy: "agent",
            creationSource: "mcp",
          },
        });
        // Workspace preparation emits a server command_execution without a provider turn; it is not agent work.
        yield* store.apply({
          id: EventId.make("event:null-reset:prep1"),
          type: "turn-item.updated",
          threadId,
          runId: run1Id,
          nodeId: node1Id,
          driver,
          providerInstanceId: codexMain,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:null-reset:prep1"),
            type: "command_execution",
            threadId,
            runId: run1Id,
            nodeId: node1Id,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "completed",
            title: "Workspace ready",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            input: "Preparing workspace",
            output: "Workspace preparation completed.",
            exitCode: 0,
          },
        });
        yield* store.apply({
          id: EventId.make("event:null-reset:err1"),
          type: "turn-item.updated",
          threadId,
          runId: run1Id,
          nodeId: node1Id,
          driver,
          providerInstanceId: codexMain,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:null-reset:err1"),
            type: "error",
            threadId,
            runId: run1Id,
            nodeId: node1Id,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 3,
            status: "failed",
            title: "Usage limit reached",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            failure: {
              class: "usage_limit",
              message: "Your ChatGPT usage limit was reached.",
              code: "subscription_sharing_usage_limit_exceeded",
              retryable: null,
              resetAt: null,
            },
          },
        });

        const candidate = (yield* store.getLimitRecoveryCandidates({
          now: DateTime.add(now, { seconds: 5 }),
          autoResume: false,
          snooze: false,
          waiting: true,
        })).find((row) => row.id === threadId);
        assert.isDefined(candidate);
        assert.isUndefined(candidate?.observationOnly);
        assert.isNull(candidate?.usageLimitResetAt);
        assert.isFalse(candidate?.latestRunWorkDone);
        assert.deepEqual(candidate?.scheduledTaskFallbackModelSelections, fallbacks);

        // A chained zero-work failover run still inherits the scheduled task's fallbackModelSelections.
        const later = DateTime.add(now, { seconds: 10 });
        yield* store.apply({
          id: EventId.make("event:null-reset:run2"),
          type: "run.created",
          threadId,
          runId: run2Id,
          driver,
          providerInstanceId: codexSpare,
          occurredAt: later,
          payload: {
            id: run2Id,
            threadId,
            ordinal: 2,
            status: "failed",
            rootNodeId: node2Id,
            activeAttemptId: null,
            providerThreadId: null,
            providerInstanceId: codexSpare,
            modelSelection: { instanceId: codexSpare, model: "gpt-6.1-terra" },
            userMessageId: msg2Id,
            automaticContinuationOfRunId: run1Id,
            requestedAt: later,
            startedAt: later,
            completedAt: later,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        yield* store.apply({
          id: EventId.make("event:null-reset:err2"),
          type: "turn-item.updated",
          threadId,
          runId: run2Id,
          nodeId: node2Id,
          driver,
          providerInstanceId: codexSpare,
          occurredAt: later,
          payload: {
            id: TurnItemId.make("item:null-reset:err2"),
            type: "error",
            threadId,
            runId: run2Id,
            nodeId: node2Id,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "failed",
            title: "Usage limit reached",
            startedAt: later,
            completedAt: later,
            updatedAt: later,
            failure: {
              class: "usage_limit",
              message: "Your ChatGPT usage limit was reached.",
              code: "subscription_sharing_usage_limit_exceeded",
              retryable: null,
              resetAt: null,
            },
          },
        });
        const chained = (yield* store.getLimitRecoveryCandidates({
          now: DateTime.add(later, { seconds: 5 }),
          autoResume: false,
          snooze: false,
          waiting: true,
        })).find((row) => row.id === threadId);
        assert.isDefined(chained);
        assert.isUndefined(chained?.observationOnly);
        assert.isFalse(chained?.latestRunWorkDone);
        assert.deepEqual(chained?.scheduledTaskFallbackModelSelections, fallbacks);

        // Once an earlier run in the chain did real work, scheduledTaskFallbackModelSelections is omitted.
        yield* store.apply({
          id: EventId.make("event:null-reset:work1"),
          type: "turn-item.updated",
          threadId,
          runId: run1Id,
          nodeId: node1Id,
          driver,
          providerInstanceId: codexMain,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:null-reset:work1"),
            type: "file_change",
            threadId,
            runId: run1Id,
            nodeId: node1Id,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 4,
            status: "completed",
            title: "Edited file",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            fileName: "README.md",
          },
        });
        const afterPriorWork = (yield* store.getLimitRecoveryCandidates({
          now: DateTime.add(later, { seconds: 5 }),
          autoResume: false,
          snooze: false,
          waiting: true,
        })).find((row) => row.id === threadId);
        assert.isUndefined(afterPriorWork?.scheduledTaskFallbackModelSelections);
      }),
  );
});
