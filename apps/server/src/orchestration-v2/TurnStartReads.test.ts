import * as NodeSqlite from "node:sqlite";
import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointScopeId,
  ContextHandoffId,
  ContextTransferId,
  NodeId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { limitCommandOutput } from "@t3tools/provider-core/server/handoffBudget";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  makeProviderThread,
  providerThreadUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { joinWaitingSteers } from "./restartSteerPrompt.ts";

const layerDatabase = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(SqlitePersistence.layerMemory),
  ),
);

it.effect(
  "loads turn startup state from SQLite without decoding obsolete message and tool payloads",
  () =>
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
      assert.equal(yield* store.getNextTurnItemOrdinal(threadId), 3);
      assert.equal(yield* store.getMessageCount(threadId), 2);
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
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_object('text', ${"x".repeat(512_000)}, 'attachments', json_array(json_object('id', 'attachment:old'))) WHERE message_id = 'obsolete-history'`;
      assert.deepEqual(yield* store.getThreadAttachmentIds(threadId), ["attachment:old"]);
      const page = yield* store.getTimelinePage(threadId, { view: "activity", limit: 1 });
      assert.deepEqual(
        page.items.map((row) => row.item),
        [item],
      );
      assert.equal(page.hasMore, true);
      assert.equal(page.totalItems, 2);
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
      // Past its limit the sum no longer matters, so later items stay unread.
      let visited = 0;
      yield* store.sumTurnStartHistory(threadId, () => ++visited, 1);
      assert.equal(visited, 1);
      assert.isFalse(yield* store.hasUnpairedRunInterruptRequest(threadId, item.id, resultId));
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
      const largeInputId = TurnItemId.make("large-command-input");
      yield* store.apply({
        id: EventId.make("large-command-input-event"),
        type: "turn-item.updated",
        threadId,
        runId: oldRunId,
        occurredAt: now,
        payload: { ...item, id: largeInputId, input: "x".repeat(100_000), output: "ok" },
      });
      const switchItems = yield* store.getProviderSwitchHistory(threadId, [oldRunId]);
      const largeInput = switchItems.find((entry) => entry.id === largeInputId);
      assert.ok(largeInput && "type" in largeInput && largeInput.type === "command_execution");
      assert.isBelow(largeInput.input.length, 10_000);
      const tool = switchItems.find((entry) => entry.id === "attachment:recording");
      assert.ok(tool && "type" in tool && tool.type === "dynamic_tool");
      assert.equal(tool.toolName, "mcp__t3-code__preview_recording_stop");
      assert.isUndefined(tool.output);
      const fetch = switchItems.find((entry) => entry.id === "attachment:fetch");
      assert.ok(fetch && "type" in fetch && fetch.type === "web_search");
      assert.deepEqual(fetch.results, [{ url: "https://example.com/docs" }]);
      assert.deepEqual((yield* store.getThreadAttachmentIds(threadId)).toSorted(), [
        "answer-document",
        "answer-image",
        "attachment:old",
        "message-file",
        recordingId,
      ]);

      // Omitted IDs reach the start only from a handoff it can deliver, count as covered or write back.
      const here = ProviderThreadId.make("provider-thread:here");
      const elsewhere = ProviderThreadId.make("provider-thread:elsewhere");
      yield* store.apply(
        providerThreadUpdatedEvent(
          "event:provider-thread:here",
          makeProviderThread(threadId, here, now, {
            nativeThreadRef: {
              driver: ProviderDriverKind.make("codex"),
              nativeId: "native:here",
              strength: "strong",
            },
          }),
        ),
      );
      const earlierRunId = RunId.make("run:earlier");
      const forkTransferId = ContextTransferId.make("transfer:fork");
      yield* store.apply({
        id: EventId.make("event:transfer:fork"),
        type: "context-transfer.created",
        threadId,
        occurredAt: now,
        payload: {
          id: forkTransferId,
          type: "fork",
          sourceThreadId: other,
          targetThreadId: threadId,
          sourcePoint: { threadId: other },
          basePoint: null,
          sourceProviderInstanceId: instanceId,
          targetProviderInstanceId: instanceId,
          targetRunId: earlierRunId,
          status: "resolved_portable",
          resolution: null,
          createdBy: "user",
          error: null,
          createdAt: now,
          updatedAt: now,
          consumedAt: null,
        },
      });
      const omitted = [TurnItemId.make("item:omitted")];
      const taken = (nativeThreadId = "native:earlier") => ({
        nativeThreadId,
        status: "inline" as const,
        itemIds: [item.id],
        omittedItemIds: omitted,
      });
      const handoffCases = [
        ["elsewhere", earlierRunId, elsewhere, taken()],
        ["here", earlierRunId, here, taken()],
        ["for this run", runId, elsewhere, taken()],
        ["undelivered", earlierRunId, elsewhere, undefined],
        ["fork history", earlierRunId, elsewhere, taken(), forkTransferId],
        ["in this session", earlierRunId, elsewhere, taken("native:here")],
      ] as const;
      for (const [name, targetRunId, toProviderThreadId, delivery, transferId] of handoffCases) {
        yield* store.apply({
          id: EventId.make(`event:handoff:${name}`),
          type: "context-handoff.updated",
          threadId,
          runId: targetRunId,
          occurredAt: now,
          payload: {
            id: ContextHandoffId.make(name),
            transferId,
            threadId,
            targetRunId,
            fromProviderThreadIds: [],
            toProviderThreadId,
            coveredRunOrdinals: { from: 1, to: 1 },
            strategy: "full_thread_summary",
            status: "ready",
            summaryMessageId: null,
            summaryText: "Earlier work",
            history: { messages: [], coverage: "", omittedItems: 1, omittedItemIds: omitted },
            delivery,
            createdByProviderInstanceId: null,
            createdAt: now,
            updatedAt: now,
          },
        });
      }
      yield* putRun({ ...run, ordinal: 3, providerThreadId: here });
      const { contextHandoffs } = yield* store.getTurnStartContext(threadId, runId);
      for (const [name, , , delivery] of handoffCases) {
        const read = contextHandoffs.find((handoff) => handoff.id === name)!;
        const ids = name === "elsewhere" ? undefined : omitted;
        assert.equal(read.history?.omittedItems, 1, name);
        assert.deepEqual(read.history?.omittedItemIds, ids, name);
        assert.deepEqual(read.delivery?.omittedItemIds, delivery && ids, name);
        assert.deepEqual(read.delivery?.itemIds, delivery && [item.id], name);
      }
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect(
  "finds a thread's attachments without loading every tool output that names a marker",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:marker-text");
      const pageId = "thread-marker-text-0b9f6c1e-3c1d-4f7a-9d2e-5a6b7c8d9e0f";
      const putTool = (ordinal: number, toolName: string, output: unknown) =>
        store.apply({
          id: EventId.make(`marker-text:event:${ordinal}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`marker-text:${ordinal}`),
            threadId,
            runId: null,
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
            type: "dynamic_tool",
            toolName,
            input: {},
            output,
          },
        });
      // Source code an agent read, which names the marker but renders nothing.
      const content = `const htmlRender = 1;${"x".repeat(120_000)}`;
      yield* Effect.forEach(
        Array.from({ length: 200 }, (_, index) => index + 1),
        (ordinal) => putTool(ordinal, "Read", { type: "text", file: { content } }),
        { discard: true },
      );
      yield* putTool(201, "mcp__t3-code__html_render", {
        htmlRender: { attachmentId: pageId, title: "Page", height: 400 },
      });

      const all = NodeSqlite.StatementSync.prototype.all;
      let largestRead = 0;
      const spy = vi.spyOn(NodeSqlite.StatementSync.prototype, "all").mockImplementation(function (
        this: NodeSqlite.StatementSync,
        ...params
      ) {
        const rows = Reflect.apply(all, this, params);
        largestRead = Math.max(largestRead, JSON.stringify(rows).length);
        return rows;
      });
      const attachmentIds = yield* store
        .getThreadAttachmentIds(threadId)
        .pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));

      assert.deepEqual(attachmentIds, [pageId]);
      // The outputs total 24 MB. A page of them may be in memory, never all of them.
      assert.isBelow(largestRead, 10_000_000);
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

it.effect(
  "turn start reads keep a thread's decoded runs when another thread starts in between",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const instanceId = ProviderInstanceId.make("codex");
      const seed = Effect.fn(function* (name: string) {
        const threadId = ThreadId.make(`thread:${name}`);
        const runId = RunId.make(`run:${name}`);
        yield* store.apply({
          id: EventId.make(`event:thread:${name}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            id: threadId,
            projectId: ProjectId.make("project:alternating"),
            title: name,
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
          },
        });
        yield* store.apply({
          id: EventId.make(`event:run:${name}`),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "test" },
            providerThreadId: null,
            userMessageId: MessageId.make(`message:${name}`),
            rootNodeId: NodeId.make(`root:${name}`),
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        return { threadId, runId };
      });
      const a = yield* seed("alternating-a");
      const b = yield* seed("alternating-b");

      const first = yield* store.getTurnStartContext(a.threadId, a.runId);
      yield* store.getTurnStartContext(b.threadId, b.runId);
      const again = yield* store.getTurnStartContext(a.threadId, a.runId);

      assert.strictEqual(again.runs[0], first.runs[0]);
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect(
  "joinWaitingSteers checks expanded assistant citation comments before joining a Claude steer",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:join-steer-citation");
      const activeRunId = RunId.make("run:active");
      const activeMessageId = MessageId.make("message:active");
      const steerRunId = RunId.make("run:steer");
      const steerMessageId = MessageId.make("message:steer");
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const modelSelection = { instanceId, model: "claude-sonnet-4-6" };

      yield* store.apply({
        id: EventId.make("event:thread:join-steer-citation"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          id: threadId,
          projectId: ProjectId.make("project:join-steer-citation"),
          title: "Join steer citation",
          providerInstanceId: instanceId,
          modelSelection,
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
        },
      });

      const activeMessage = {
        id: activeMessageId,
        threadId,
        runId: activeRunId,
        nodeId: null,
        role: "user" as const,
        text: "Start working",
        attachments: [],
        streaming: false,
        createdBy: "user" as const,
        creationSource: "web" as const,
        createdAt: now,
        updatedAt: now,
      };
      const activeRun: OrchestrationV2Run = {
        id: activeRunId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: activeMessageId,
        rootNodeId: NodeId.make("root:active"),
        activeAttemptId: null,
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const citedSkillComment = serializeAssistantCitation({
        version: 1,
        environmentId: "environment:test" as never,
        threadId,
        messageId: MessageId.make("message:assistant"),
        text: "Quoted line.",
        start: 0,
        end: 12,
        prefix: "",
        suffix: "",
        comment: "$review this",
      });
      yield* store.apply({
        id: EventId.make("event:msg:steer"),
        type: "message.updated",
        threadId,
        runId: steerRunId,
        occurredAt: now,
        payload: {
          id: steerMessageId,
          threadId,
          runId: steerRunId,
          nodeId: null,
          role: "user",
          text: citedSkillComment,
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* store.apply({
        id: EventId.make("event:run:steer"),
        type: "run.updated",
        threadId,
        runId: steerRunId,
        occurredAt: now,
        payload: {
          id: steerRunId,
          threadId,
          ordinal: 2,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: steerMessageId,
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
          steerWhenReadyRunId: activeRunId,
        },
      });

      const joined = yield* joinWaitingSteers({
        run: activeRun,
        providerMessage: activeMessage,
        promptText: activeMessage.text,
        attachments: [],
        session: { driver: "claudeAgent" } as never,
      });
      assert.strictEqual(joined.steers.length, 0);
      assert.strictEqual(joined.promptText, "Start working");

      const quotedOnlyRunId = RunId.make("run:steer-quoted");
      const quotedOnlyMessageId = MessageId.make("message:steer-quoted");
      const citedQuotedOnly = serializeAssistantCitation({
        version: 1,
        environmentId: "environment:test" as never,
        threadId,
        messageId: MessageId.make("message:assistant-2"),
        text: "You can run $review to check this.",
        start: 0,
        end: 34,
        prefix: "",
        suffix: "",
      });
      yield* store.apply({
        id: EventId.make("event:run:steer:cancelled"),
        type: "run.updated",
        threadId,
        runId: steerRunId,
        occurredAt: now,
        payload: {
          id: steerRunId,
          threadId,
          ordinal: 2,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: steerMessageId,
          rootNodeId: null,
          activeAttemptId: null,
          status: "cancelled",
          requestedAt: now,
          startedAt: null,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* store.apply({
        id: EventId.make("event:msg:steer-quoted"),
        type: "message.updated",
        threadId,
        runId: quotedOnlyRunId,
        occurredAt: now,
        payload: {
          id: quotedOnlyMessageId,
          threadId,
          runId: quotedOnlyRunId,
          nodeId: null,
          role: "user",
          text: `${citedQuotedOnly} [Terminal](t3-context://v1/terminal/terminal_1)`,
          context: {
            version: 1,
            records: [
              {
                version: 1,
                kind: "terminal",
                contextId: ComposerContextId.make("terminal_1"),
                label: "Terminal",
                terminalId: "term-1",
                terminalLabel: "zsh",
                lineStart: 1,
                lineEnd: 1,
                text: "cd $HOME now",
              },
            ],
          },
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* store.apply({
        id: EventId.make("event:run:steer-quoted"),
        type: "run.updated",
        threadId,
        runId: quotedOnlyRunId,
        occurredAt: now,
        payload: {
          id: quotedOnlyRunId,
          threadId,
          ordinal: 3,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: quotedOnlyMessageId,
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
          steerWhenReadyRunId: activeRunId,
        },
      });

      const joinedQuotedOnly = yield* joinWaitingSteers({
        run: activeRun,
        providerMessage: activeMessage,
        promptText: activeMessage.text,
        attachments: [],
        session: { driver: "claudeAgent" } as never,
      });
      assert.strictEqual(joinedQuotedOnly.steers.length, 1);
      assert.include(joinedQuotedOnly.promptText, "<assistant_citations>");
      assert.include(joinedQuotedOnly.promptText, "cd $HOME now");
    }).pipe(Effect.provide(layerDatabase)),
);
