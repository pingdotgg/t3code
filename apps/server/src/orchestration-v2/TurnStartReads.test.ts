import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  NodeId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { limitCommandOutput } from "@t3tools/provider-core/server/handoffBudget";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerDatabase = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect.each(["sqlite"] as const)(
  "loads startup state without obsolete transcript payloads in %s",
  (storage) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:completion-reads");
      const runId = RunId.make("run:completion-reads");
      const messageId = MessageId.make("message:completion-reads");
      const instanceId = ProviderInstanceId.make("codex");
      const thread: OrchestrationV2AppThread = {
        id: threadId,
        projectId: ProjectId.make("project:completion-reads"),
        title: "Completion controls",
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "test" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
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
      };
      const run: OrchestrationV2Run = {
        id: runId,
        threadId,
        ordinal: 2,
        providerInstanceId: instanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        userMessageId: messageId,
        rootNodeId: NodeId.make("startup:root"),
        activeAttemptId: null,
        status: "queued",
        requestedAt: now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const putThread = (value: OrchestrationV2AppThread) =>
        store.apply({
          id: EventId.make(`event:thread:${value.id}`),
          type: "thread.created",
          threadId: value.id,
          occurredAt: now,
          payload: value,
        });
      const putRun = (value: OrchestrationV2Run) =>
        store.apply({
          id: EventId.make(`event:run:${value.id}:${value.status}`),
          type: "run.updated",
          threadId,
          runId: value.id,
          occurredAt: now,
          payload: value,
        });
      yield* putThread(thread);
      yield* putRun(run);
      const scopeId = CheckpointScopeId.make("startup:shared-scope");
      yield* store.apply({
        id: EventId.make("startup:root-event"),
        type: "node.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: run.rootNodeId!,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId: run.rootNodeId!,
          kind: "root_turn",
          status: "pending",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: scopeId,
          startedAt: null,
          completedAt: null,
        },
      });
      yield* store.apply({
        id: EventId.make("startup:scope-event"),
        type: "checkpoint-scope.created",
        threadId,
        occurredAt: now,
        payload: {
          id: scopeId,
          threadId,
          runId: RunId.make("run:old"),
          nodeId: NodeId.make("startup:earlier-root"),
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: "/repo/worktree",
          createdAt: now,
        },
      });
      const message = {
        id: messageId,
        threadId,
        runId,
        nodeId: null,
        role: "user" as const,
        text: "Continue",
        attachments: [],
        streaming: false,
        createdBy: "agent" as const,
        creationSource: "server" as const,
        createdAt: now,
        updatedAt: now,
        delegatedCompletion: { parentRunId: RunId.make("parent-run"), generation: 1, taskIds: [] },
      };
      yield* store.apply({
        id: EventId.make("event:input"),
        type: "message.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: message,
      });
      const oldRunId = RunId.make("run:old");
      yield* putRun({ ...run, id: oldRunId, ordinal: 1, status: "completed" });
      const item = {
        id: TurnItemId.make("item:history"),
        threadId,
        runId: oldRunId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed" as const,
        title: "old command",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "command_execution" as const,
        input: "echo history",
        output: "old output\n".repeat(10_000) + "historical result",
      };
      yield* store.apply({
        id: EventId.make("item-event"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: item,
      });
      if (storage === "sqlite") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
          VALUES ('obsolete-history', ${threadId}, NULL, NULL, 'assistant', 0,
            ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            type, status, ordinal, updated_at, payload_json)
          VALUES ('obsolete-tool', ${threadId}, ${oldRunId}, NULL, NULL, NULL,
            'tool_call', 'completed', 2, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
        assert.equal((yield* Effect.exit(store.getThreadProjection(threadId)))._tag, "Failure");
      }
      const selected = yield* store.getThreadRecords(threadId, ["runs", "messages"], {
        runIds: [runId],
        messageIds: [messageId],
      });
      assert.deepEqual(Object.keys(selected).sort(), ["messages", "runs", "thread"]);
      assert.deepEqual(
        selected.runs.map((r) => r.id),
        [runId],
      );
      assert.deepEqual(
        selected.messages.map((m) => m.id),
        [messageId],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["messages"], { messageIds: [] })).messages,
        [],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["command_execution"],
          turnItemRunId: oldRunId,
        })).turnItems,
        [item],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["command_execution"],
          turnItemRunId: runId,
        })).turnItems,
        [],
      );
      assert.equal(yield* store.getNextTurnItemOrdinal(threadId), storage === "sqlite" ? 3 : 2);
      assert.equal(yield* store.getMessageCount(threadId), storage === "sqlite" ? 2 : 1);
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["messages"], {
          messageRunIds: [runId],
        })).messages.map((message) => message.id),
        [messageId],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["messages"], { messageRunIds: [] })).messages,
        [],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["command_execution"],
          turnItemRunIds: [oldRunId],
        })).turnItems,
        [item],
      );
      assert.deepEqual(
        (yield* store.getThreadRecords(threadId, ["turnItems"], { turnItemRunIds: [] })).turnItems,
        [],
      );
      assert.deepEqual(yield* store.getThreadAttachmentIds(threadId), []);
      if (storage === "sqlite") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_object('text', ${"x".repeat(512_000)}, 'attachments', json_array(json_object('id', 'attachment:old'))) WHERE message_id = 'obsolete-history'`;
        assert.deepEqual(yield* store.getThreadAttachmentIds(threadId), ["attachment:old"]);
      }
      const page = yield* store.getTimelinePage(threadId, { view: "activity", limit: 1 });
      assert.deepEqual(
        page.items.map((row) => row.item),
        [item],
      );
      assert.equal(page.hasMore, storage === "sqlite");
      assert.equal(page.totalItems, storage === "sqlite" ? 2 : 1);
      assert.deepEqual(
        (yield* store.getTimelinePage(threadId, { view: "messages", limit: 1 })).items,
        [],
      );
      const context = yield* store.getTurnStartContext(threadId, runId);
      assert.equal(context.thread.id, threadId);
      assert.deepEqual(
        context.checkpointScopes.map((scope) => scope.id),
        [scopeId],
      );
      assert.equal(context.messages.find((m) => m.id === messageId)?.text, "Continue");
      assert.isTrue(context.hasConversation);
      assert.deepEqual(context.turnItems, []);
      const [history] = yield* store.getTurnStartHistory(threadId);
      assert.ok(history?.type === "command_execution" && history.output !== undefined);
      assert.isBelow(history.output.length, 3_000);
      assert.deepEqual(limitCommandOutput(history), limitCommandOutput(item));
      assert.deepEqual(yield* store.getTurnStartHistory(threadId, [oldRunId]), [history]);
      assert.deepEqual((yield* store.getProviderSwitchHistory(threadId))[0], history);
      assert.equal(
        yield* store.sumTurnStartHistory(threadId, (row) =>
          row.type === "command_execution" ? (row.output?.length ?? 0) : 0,
        ),
        item.output.length,
      );
      assert.deepEqual(yield* store.getTurnStartHistory(threadId, [runId]), []);
      assert.deepEqual(yield* store.getTurnStartHistory(threadId, []), []);
      const resultId = TurnItemId.make("interrupt-result");
      assert.isTrue(yield* store.hasUnpairedRunInterruptRequest(threadId, item.id, resultId));
      assert.isFalse(yield* store.hasUnpairedRunInterruptRequest(threadId, resultId, item.id));
      assert.isFalse(
        yield* store.hasUnpairedRunInterruptRequest(
          ThreadId.make("other-thread"),
          item.id,
          resultId,
        ),
      );
      yield* store.apply({
        id: EventId.make("interrupt-result-event"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: { ...item, id: resultId },
      });
      assert.isFalse(yield* store.hasUnpairedRunInterruptRequest(threadId, item.id, resultId));
      if (storage === "sqlite") {
        const sql = yield* SqlClient.SqlClient;
        const original = yield* sql<{ payload_json: string }>`SELECT payload_json
          FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${item.id}`;
        yield* sql`UPDATE orchestration_v2_projection_turn_items
          SET payload_json = 'invalid JSON' WHERE turn_item_id = ${item.id}`;
        assert.isTrue(
          yield* store.hasUnpairedRunInterruptRequest(
            threadId,
            item.id,
            TurnItemId.make("absent-result"),
          ),
        );
        yield* sql`UPDATE orchestration_v2_projection_turn_items
          SET payload_json = ${original[0]!.payload_json} WHERE turn_item_id = ${item.id}`;
      }
      yield* store.apply({
        id: EventId.make("cancel-interrupt-result"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: { ...item, id: resultId, status: "cancelled" },
      });
      assert.isTrue(yield* store.hasUnpairedRunInterruptRequest(threadId, item.id, resultId));
      yield* store.apply({
        id: EventId.make("cancel-interrupt-request"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: { ...item, status: "cancelled" },
      });
      assert.isFalse(yield* store.hasUnpairedRunInterruptRequest(threadId, item.id, resultId));
      for (const text of ["/compact", " \t/COMPACT\n", "\u00a0/compact\u3000"]) {
        yield* store.apply({
          id: EventId.make("compact-input"),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: { ...message, text },
        });
        assert.isFalse((yield* store.getTurnStartContext(threadId, runId)).hasConversation);
      }
      const marker = {
        ...message,
        id: MessageId.make("old-compact"),
        runId: oldRunId,
        text: "\t/COMPACT\n",
      };
      yield* store.apply({
        id: EventId.make("old-compact-input"),
        type: "message.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: marker,
      });
      assert.include(
        (yield* store.getTurnStartContext(threadId, runId)).messages.map((m) => m.id),
        marker.id,
      );
      const originalId = MessageId.make("unsent-original");
      yield* store.apply({
        id: EventId.make("unsent-original-event"),
        type: "message.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: { ...message, id: originalId, runId: oldRunId, text: "Original request" },
      });
      yield* putRun({
        ...run,
        id: oldRunId,
        ordinal: 1,
        status: "interrupted",
        userMessageId: originalId,
      });
      const retryId = RunId.make("unsent-retry");
      yield* putRun({ ...run, ordinal: 3, manualContinuationOfRunId: retryId });
      yield* putRun({
        ...run,
        id: retryId,
        ordinal: 2,
        status: "interrupted",
        manualContinuationOfRunId: oldRunId,
      });
      assert.equal(
        (yield* store.getTurnStartContext(threadId, runId)).messages.find(
          (m) => m.id === originalId,
        )?.text,
        "Original request",
      );
      const runsBefore = (yield* store.getTurnStartContext(threadId, runId)).runs;
      yield* putRun({
        ...run,
        id: retryId,
        ordinal: 2,
        status: "failed",
        manualContinuationOfRunId: oldRunId,
      });
      const runsAfter = (yield* store.getTurnStartContext(threadId, runId)).runs;
      assert.equal(runsAfter.find((r) => r.id === retryId)?.status, "failed");
      assert.strictEqual(
        runsAfter.find((r) => r.id === oldRunId),
        runsBefore.find((r) => r.id === oldRunId),
      );
      const other = ThreadId.make("other");
      yield* putThread({ ...thread, id: other });
      assert.deepEqual((yield* store.getTurnStartContext(other, runId)).messages, []);
      assert.deepEqual(yield* store.getTurnStartHistory(other, [oldRunId]), []);
      assert.isFalse((yield* store.getTurnStartContext(other, runId)).hasConversation);
      assert.instanceOf(
        yield* store.getTurnStartContext(ThreadId.make("missing"), runId).pipe(Effect.flip),
        ProjectionStore.ProjectionStoreThreadNotFoundError,
      );
      const file = {
        type: "file" as const,
        id: "message-file",
        name: "notes.pdf",
        mimeType: "application/pdf",
        sizeBytes: 12,
      };
      yield* store.apply({
        id: EventId.make("attachment:message-event"),
        type: "message.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: { ...message, attachments: [file] },
      });
      yield* store.apply({
        id: EventId.make("attachment:question-event"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: {
          ...item,
          id: TurnItemId.make("attachment:question"),
          type: "user_input_request",
          requestId: RuntimeRequestId.make("attachment:request"),
          questions: [],
          questionAnswer: {
            requestId: "attachment:request",
            answers: { document: ["See document"], image: ["See image"] },
            attachmentsByQuestionId: {
              document: [{ ...file, id: "answer-document" }],
              image: [
                {
                  type: "image",
                  id: "answer-image",
                  name: "photo.png",
                  mimeType: "image/png",
                  sizeBytes: 8,
                },
              ],
            },
          },
        },
      });
      const recordingId = "thread-completion-reads-0b9f6c1e-3c1d-4f7a-9d2e-5a6b7c8d9e0f-webm";
      yield* store.apply({
        id: EventId.make("attachment:recording-event"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: {
          ...item,
          id: TurnItemId.make("attachment:recording"),
          type: "dynamic_tool",
          toolName: "mcp__t3-code__preview_recording_stop",
          input: {},
          output: [
            { type: "text", text: JSON.stringify({ id: recordingId, mimeType: "video/webm" }) },
          ],
        },
      });
      yield* store.apply({
        id: EventId.make("attachment:fetch-event"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: {
          ...item,
          id: TurnItemId.make("attachment:fetch"),
          type: "web_search",
          results: [{ url: "https://example.com/docs", snippet: "page body" }],
        },
      });
      const switchItems = yield* store.getProviderSwitchHistory(threadId, [oldRunId]);
      const tool = switchItems.find((entry) => entry.id === "attachment:recording");
      assert.ok(tool && !("skipped" in tool) && tool.type === "dynamic_tool");
      assert.equal(tool.toolName, "mcp__t3-code__preview_recording_stop");
      assert.isUndefined(tool.output);
      const fetch = switchItems.find((entry) => entry.id === "attachment:fetch");
      assert.ok(fetch && !("skipped" in fetch) && fetch.type === "web_search");
      assert.deepEqual(fetch.results, [{ url: "https://example.com/docs" }]);
      assert.deepEqual((yield* store.getThreadAttachmentIds(threadId)).toSorted(), [
        "answer-document",
        "answer-image",
        "attachment:old",
        "message-file",
        recordingId,
      ]);
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect.each(["sqlite"] as const)(
  "loads the root manual-continuation request after earlier turns were delivered in %s",
  (_storage) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:delivered-continuation");
      const instanceId = ProviderInstanceId.make("codex");
      const providerThreadId = ProviderThreadId.make("provider-thread:delivered-continuation");
      const providerTurnId = ProviderTurnId.make("provider-turn:delivered-continuation");
      const rootAttemptId = RunAttemptId.make("run-attempt:delivered-continuation-root");
      const rootRunId = RunId.make("run:delivered-continuation-root");
      const middleRunId = RunId.make("run:delivered-continuation-middle");
      const latestRunId = RunId.make("run:delivered-continuation-latest");
      const rootNodeId = NodeId.make("delivered-continuation:root");
      const rootMessageId = MessageId.make("message:delivered-continuation-root");
      const thread: OrchestrationV2AppThread = {
        id: threadId,
        projectId: ProjectId.make("project:delivered-continuation"),
        title: "Delivered continuation",
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "test" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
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
      };
      const baseRun: OrchestrationV2Run = {
        id: rootRunId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        userMessageId: rootMessageId,
        rootNodeId,
        activeAttemptId: rootAttemptId,
        status: "failed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      };
      yield* store.apply({
        id: EventId.make("event:delivered-continuation:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      });
      const putRun = (value: OrchestrationV2Run) =>
        store.apply({
          id: EventId.make(`event:delivered-continuation:run:${value.id}`),
          type: "run.updated",
          threadId,
          runId: value.id,
          occurredAt: now,
          payload: value,
        });
      yield* putRun(baseRun);
      yield* putRun({
        ...baseRun,
        id: middleRunId,
        ordinal: 2,
        userMessageId: MessageId.make("message:delivered-continuation-middle"),
        activeAttemptId: null,
        manualContinuationOfRunId: rootRunId,
      });
      yield* putRun({
        ...baseRun,
        id: latestRunId,
        ordinal: 3,
        userMessageId: MessageId.make("message:delivered-continuation-latest"),
        activeAttemptId: null,
        status: "starting",
        startedAt: now,
        completedAt: null,
        manualContinuationOfRunId: middleRunId,
      });
      // The chain's root request reached the provider, so no unsent source remains.
      yield* store.apply({
        id: EventId.make("event:delivered-continuation:attempt"),
        type: "run-attempt.created",
        threadId,
        runId: rootRunId,
        nodeId: rootNodeId,
        occurredAt: now,
        payload: {
          id: rootAttemptId,
          runId: rootRunId,
          attemptOrdinal: 1,
          rootNodeId,
          providerInstanceId: instanceId,
          providerThreadId,
          providerTurnId,
          reason: "initial",
          status: "failed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* store.apply({
        id: EventId.make("event:delivered-continuation:turn"),
        type: "provider-turn.updated",
        threadId,
        nodeId: rootNodeId,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId: rootNodeId,
          runAttemptId: rootAttemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "failed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* store.apply({
        id: EventId.make("event:delivered-continuation:root-message"),
        type: "message.updated",
        threadId,
        runId: rootRunId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: rootMessageId,
          threadId,
          runId: rootRunId,
          nodeId: null,
          role: "user",
          text: "Original request",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      assert.equal(
        (yield* store.getTurnStartContext(threadId, latestRunId)).messages.find(
          (message) => message.id === rootMessageId,
        )?.text,
        "Original request",
      );
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect("reads only a run node's errors for the rejected-input check", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:node-errors");
    const runId = RunId.make("run:node-errors");
    const otherRunId = RunId.make("run:node-errors-other");
    const rootNodeId = NodeId.make("node:node-errors-root");
    const childNodeId = NodeId.make("node:node-errors-child");
    const base = {
      threadId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    const error = (id: string, runId: RunId, nodeId: NodeId, ordinal: number) => ({
      ...base,
      id: TurnItemId.make(id),
      runId,
      nodeId,
      ordinal,
      status: "failed" as const,
      title: "Rejected",
      type: "error" as const,
      failure: {
        class: "provider_error" as const,
        message: "invalid_encrypted_content",
        code: "invalid_encrypted_content",
        retryable: null,
      },
    });
    const wanted = error("item:root-error", runId, rootNodeId, 1);
    const items = [
      wanted,
      error("item:child-error", runId, childNodeId, 2),
      error("item:other-run-error", otherRunId, rootNodeId, 3),
      {
        ...base,
        id: TurnItemId.make("item:root-command"),
        runId,
        nodeId: rootNodeId,
        ordinal: 4,
        status: "completed" as const,
        title: "cmd",
        type: "command_execution" as const,
        input: "ls",
        output: "",
      },
    ];
    for (const payload of items) {
      yield* store.apply({
        id: EventId.make(`event:${payload.id}`),
        type: "turn-item.updated",
        threadId,
        runId: payload.runId,
        occurredAt: now,
        payload,
      });
    }
    assert.deepEqual(yield* store.getNodeErrorItems(threadId, runId, rootNodeId), [wanted]);
  }).pipe(Effect.provide(layerDatabase)),
);
