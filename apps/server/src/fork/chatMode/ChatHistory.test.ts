import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  CHAT_THREAD_TAG,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../../orchestration-v2/TurnItemPositionStore.ts";
import * as OrchestrationCommandReceipts from "../../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ChatHistory from "./ChatHistory.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const at = (seconds: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 3, 0, 0, seconds));

const makeLayer = () => {
  const databaseLayer = SqlitePersistence.layerMemory;
  const infraLayer = Layer.mergeAll(
    OrchestrationEventStore.layer,
    OrchestrationCommandReceipts.layer,
  ).pipe(Layer.provide(databaseLayer));
  const storesLayer = Layer.mergeAll(
    databaseLayer,
    infraLayer,
    EventStore.layerFromOrchestrationEventStore.pipe(Layer.provide(infraLayer)),
    CommandReceiptStore.layerFromApplicationReceipts.pipe(Layer.provide(infraLayer)),
    ProjectionStore.layer.pipe(Layer.provide(databaseLayer), Layer.provide(NodeCrypto.layerDigest)),
    ProjectStore.layer.pipe(Layer.provide(databaseLayer)),
    EffectOutbox.layer.pipe(Layer.provide(databaseLayer)),
    ThreadSearch.layer.pipe(Layer.provide(databaseLayer)),
    TurnItemPositionStore.layer.pipe(Layer.provide(databaseLayer)),
    ThreadViewers.layer,
  );
  return EventSink.layerFromStores.pipe(Layer.provideMerge(storesLayer));
};

const createChatThread = (
  threadId: ThreadId,
  projectId: ProjectId,
  forkedFrom: { readonly type: "run"; readonly threadId: ThreadId; readonly runId: RunId } | null = null,
) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    yield* projects.apply({
      sequence: 0,
      eventId: EventId.make(`proj:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(at(0)),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(at(0)),
        updatedAt: DateTime.formatIso(at(0)),
      },
    });
    yield* sink.write({
      events: [
        {
          id: EventId.make(`ev:thread:${threadId}`),
          threadId,
          occurredAt: at(1),
          type: "thread.created",
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId,
            title: "Chat",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            tags: [CHAT_THREAD_TAG],
            activeProviderThreadId: ProviderThreadId.make(`pthread:${threadId}`),
            lineage: {
              parentThreadId: forkedFrom?.threadId ?? null,
              relationshipToParent: forkedFrom === null ? null : "fork",
              rootThreadId: forkedFrom?.threadId ?? threadId,
            },
            forkedFrom,
            createdAt: at(1),
            updatedAt: at(1),
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
      ],
    });
  });

const seedUserAndPublishedReply = (input: {
  readonly threadId: ThreadId;
  readonly runIndex: number;
  readonly status?: "completed" | "rolled_back";
  readonly extraItems?: ReadonlyArray<OrchestrationV2TurnItem>;
}) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const status = input.status ?? "completed";
    const runId = RunId.make(`run:${input.threadId}:${input.runIndex}`);
    const nodeId = NodeId.make(`node:${runId}`);
    const attemptId = RunAttemptId.make(`attempt:${runId}`);
    const userMessageId = MessageId.make(`msg:${input.threadId}:u:${input.runIndex}`);
    const replyMessageId = MessageId.make(`chat-reply:${input.threadId}:${input.runIndex}`);
    const occurredAt = at(10 + input.runIndex * 2);
    const ordinalBase = input.runIndex * 10;

    const userMsg: OrchestrationV2ConversationMessage = {
      createdBy: "user",
      creationSource: "web",
      id: userMessageId,
      threadId: input.threadId,
      runId,
      nodeId,
      role: "user",
      text: `User ${input.runIndex}`,
      attachments: [],
      streaming: false,
      createdAt: occurredAt,
      updatedAt: occurredAt,
    };
    const replyMsg: OrchestrationV2ConversationMessage = {
      createdBy: "agent",
      creationSource: "mcp",
      id: replyMessageId,
      threadId: input.threadId,
      runId,
      nodeId,
      role: "assistant",
      text: `Reply ${input.runIndex}`,
      attachments: [],
      streaming: false,
      createdAt: occurredAt,
      updatedAt: occurredAt,
    };

    const events: Array<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make(`ev:run:${runId}`),
        threadId: input.threadId,
        runId,
        nodeId,
        providerInstanceId: instanceId,
        occurredAt,
        type: "run.created",
        payload: {
          id: runId,
          threadId: input.threadId,
          ordinal: input.runIndex,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: ProviderThreadId.make(`pthread:${input.threadId}`),
          userMessageId,
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          status,
          requestedAt: occurredAt,
          startedAt: occurredAt,
          completedAt: occurredAt,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
      {
        id: EventId.make(`ev:attempt:${runId}`),
        threadId: input.threadId,
        runId,
        nodeId,
        providerInstanceId: instanceId,
        occurredAt,
        type: "run-attempt.created",
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId: instanceId,
          providerThreadId: ProviderThreadId.make(`pthread:${input.threadId}`),
          providerTurnId: ProviderTurnId.make(`pturn:${runId}`),
          reason: "initial",
          status: status === "rolled_back" ? "cancelled" : "completed",
          startedAt: occurredAt,
          completedAt: occurredAt,
        },
      },
      {
        id: EventId.make(`ev:umsg:${runId}`),
        threadId: input.threadId,
        runId,
        nodeId,
        occurredAt,
        type: "message.updated",
        payload: userMsg,
      },
      {
        id: EventId.make(`ev:uti:${runId}`),
        threadId: input.threadId,
        runId,
        nodeId,
        occurredAt,
        type: "turn-item.updated",
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: TurnItemId.make(`turn-item:${userMessageId}`),
          threadId: input.threadId,
          runId,
          nodeId,
          providerThreadId: ProviderThreadId.make(`pthread:${input.threadId}`),
          providerTurnId: ProviderTurnId.make(`pturn:${runId}`),
          nativeItemRef: null,
          parentItemId: null,
          ordinal: ordinalBase,
          status: "completed",
          title: null,
          startedAt: occurredAt,
          completedAt: occurredAt,
          updatedAt: occurredAt,
          type: "user_message",
          messageId: userMessageId,
          inputIntent: "turn_start",
          text: `User ${input.runIndex}`,
          attachments: [],
        },
      },
      {
        id: EventId.make(`ev:rmsg:${runId}`),
        threadId: input.threadId,
        runId,
        nodeId,
        occurredAt,
        type: "message.updated",
        payload: replyMsg,
      },
      {
        id: EventId.make(`ev:rti:${runId}`),
        threadId: input.threadId,
        runId,
        nodeId,
        occurredAt,
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make(`turn-item:${replyMessageId}`),
          threadId: input.threadId,
          runId,
          nodeId,
          providerThreadId: ProviderThreadId.make(`pthread:${input.threadId}`),
          providerTurnId: ProviderTurnId.make(`pturn:${runId}`),
          nativeItemRef: null,
          parentItemId: null,
          ordinal: ordinalBase + 1,
          status: "completed",
          title: null,
          startedAt: occurredAt,
          completedAt: occurredAt,
          updatedAt: occurredAt,
          type: "assistant_message",
          messageId: replyMessageId,
          text: `Reply ${input.runIndex}`,
          streaming: false,
        },
      },
      ...(input.extraItems ?? []).map((item, idx) => ({
        id: EventId.make(`ev:extra:${runId}:${idx}`),
        threadId: input.threadId,
        runId,
        nodeId,
        occurredAt,
        type: "turn-item.updated" as const,
        payload: item,
      })),
    ];

    yield* sink.write({ events });
    return { runId, userMessageId, replyMessageId };
  });

function wrapSqlRowCounter(sql: SqlClient.SqlClient) {
  let turnItemRowsRead = 0;
  const wrapped = new Proxy(sql, {
    apply(target, thisArg, argArray) {
      const statement = Reflect.apply(target, thisArg, argArray);
      const rawText = Array.isArray(argArray[0]) ? (argArray[0] as ReadonlyArray<string>).join("?") : "";
      if (!rawText.includes("orchestration_v2_projection_turn_items")) {
        return statement;
      }
      return Effect.tap(statement as Effect.Effect<ReadonlyArray<unknown>, unknown, unknown>, (rows) =>
        Effect.sync(() => {
          turnItemRowsRead += rows.length;
        }),
      );
    },
  });
  return {
    sql: wrapped,
    get turnItemRowsRead() {
      return turnItemRowsRead;
    },
    reset() {
      turnItemRowsRead = 0;
    },
  };
}

describe("ChatHistory regressions", () => {
  it.effect(
    "#507: retains completed user_input_request cards with submitted answers in Chat snapshots",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const projectId = ProjectId.make("project:507");
        const threadId = ThreadId.make("thread:507");
        yield* createChatThread(threadId, projectId);

        const completedCard: OrchestrationV2TurnItem = {
          id: TurnItemId.make("ti:user-input:completed"),
          threadId,
          runId: RunId.make(`run:${threadId}:1`),
          nodeId: NodeId.make(`node:run:${threadId}:1`),
          providerThreadId: ProviderThreadId.make(`pthread:${threadId}`),
          providerTurnId: ProviderTurnId.make(`pturn:run:${threadId}:1`),
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 12,
          status: "completed",
          title: null,
          startedAt: at(12),
          completedAt: at(13),
          updatedAt: at(13),
          type: "user_input_request",
          requestId: RuntimeRequestId.make("req:507:done"),
          questions: [],
          questionAnswer: {
            requestId: "req:507:done",
            answers: { q1: "Ship it" },
            attachmentsByQuestionId: {},
          },
        };
        const cancelledCard: OrchestrationV2TurnItem = {
          ...completedCard,
          id: TurnItemId.make("ti:user-input:cancelled"),
          ordinal: 13,
          status: "cancelled",
          requestId: RuntimeRequestId.make("req:507:cancelled"),
          questionAnswer: undefined,
        };
        yield* seedUserAndPublishedReply({
          threadId,
          runIndex: 1,
          extraItems: [completedCard, cancelledCard],
        });

        const snapshot = yield* projections.getThreadSnapshotWindow(threadId, { rowLimit: 40 });
        const ids = snapshot.projection.visibleTurnItems.map((row) => row.item.id);
        assert.include(ids, completedCard.id);
        assert.notInclude(ids, cancelledCard.id);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "#497: syncChatMessageSearchTriggers recovers when insert trigger is missing after a crash",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const projectId = ProjectId.make("project:497");
        const threadId = ThreadId.make("thread:497");
        yield* createChatThread(threadId, projectId);
        const { runId } = yield* seedUserAndPublishedReply({ threadId, runIndex: 1 });

        // Simulate crash after DROP TRIGGER orchestration_v2_message_search_insert.
        yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
        yield* ChatHistory.syncChatMessageSearchTriggers(sql);

        const triggers = yield* sql<{ readonly name: string; readonly sql: string }>`
          SELECT name, sql FROM sqlite_schema
          WHERE type = 'trigger' AND name = 'orchestration_v2_message_search_insert'
        `;
        assert.equal(triggers.length, 1);
        assert.include(triggers[0]?.sql ?? "", CHAT_THREAD_TAG);

        // New published reply must be indexed; new raw assistant message must NOT be indexed.
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:497:raw"),
              threadId,
              runId,
              nodeId: NodeId.make(`node:${runId}`),
              occurredAt: at(30),
              type: "message.updated",
              payload: {
                createdBy: "agent",
                creationSource: "provider",
                id: MessageId.make("msg:497:raw"),
                threadId,
                runId,
                nodeId: NodeId.make(`node:${runId}`),
                role: "assistant",
                text: "CRASH_RECOVERY_PRIVATE_TOKEN",
                attachments: [],
                streaming: false,
                createdAt: at(30),
                updatedAt: at(30),
              },
            },
            {
              id: EventId.make("ev:497:pub"),
              threadId,
              runId,
              nodeId: NodeId.make(`node:${runId}`),
              occurredAt: at(31),
              type: "message.updated",
              payload: {
                createdBy: "agent",
                creationSource: "mcp",
                id: MessageId.make("chat-reply:497:pub"),
                threadId,
                runId,
                nodeId: NodeId.make(`node:${runId}`),
                role: "assistant",
                text: "CRASH_RECOVERY_PUBLIC_TOKEN",
                attachments: [],
                streaming: false,
                createdAt: at(31),
                updatedAt: at(31),
              },
            },
          ],
        });

        assert.equal(
          (yield* search.searchThreads({ query: "CRASH_RECOVERY_PRIVATE_TOKEN" })).matches.length,
          0,
        );
        assert.equal(
          (yield* search.searchThreads({ query: "CRASH_RECOVERY_PUBLIC_TOKEN" })).matches.length,
          1,
        );
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "#502: locateTarget ignores rolled-back and false-positive hidden items instead of walking 2,000 rows",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const projectId = ProjectId.make("project:502");
        const threadId = ThreadId.make("thread:502");
        yield* createChatThread(threadId, projectId);

        const rolledBack = yield* seedUserAndPublishedReply({
          threadId,
          runIndex: 1,
          status: "rolled_back",
        });
        const fakeHtmlTool: OrchestrationV2TurnItem = {
          id: TurnItemId.make("ti:502:fake-html"),
          threadId,
          runId: RunId.make(`run:${threadId}:2`),
          nodeId: NodeId.make(`node:run:${threadId}:2`),
          providerThreadId: ProviderThreadId.make(`pthread:${threadId}`),
          providerTurnId: ProviderTurnId.make(`pturn:run:${threadId}:2`),
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 22,
          status: "completed",
          title: null,
          startedAt: at(22),
          completedAt: at(22),
          updatedAt: at(22),
          type: "dynamic_tool",
          toolName: "custom_tool",
          input: { note: "mentions htmlRender in input only" },
          output: { ok: true },
        };
        yield* seedUserAndPublishedReply({
          threadId,
          runIndex: 2,
          extraItems: [fakeHtmlTool],
        });
        // Add 30 more runs (= 60 visible items > CHAT_HISTORY_PAGE_SIZE=40).
        for (let i = 3; i <= 32; i += 1) {
          yield* seedUserAndPublishedReply({ threadId, runIndex: i });
        }

        const rolledBackWalk = yield* ChatHistory.selectChatSnapshotWindow(
          sql,
          threadId,
          {
            rowLimit: ChatHistory.CHAT_HISTORY_PAGE_SIZE,
            anchorItemId: TurnItemId.make(`turn-item:${rolledBack.userMessageId}`),
          },
          () => null,
          (id) => projections.getForkSourceRunIds(id),
        );
        assert.isNotNull(rolledBackWalk);
        assert.isAtMost(rolledBackWalk!.rows.length, ChatHistory.CHAT_HISTORY_PAGE_SIZE);

        const fakeToolWalk = yield* ChatHistory.selectChatSnapshotWindow(
          sql,
          threadId,
          {
            rowLimit: ChatHistory.CHAT_HISTORY_PAGE_SIZE,
            anchorItemId: fakeHtmlTool.id,
          },
          () => null,
          (id) => projections.getForkSourceRunIds(id),
        );
        assert.isNotNull(fakeToolWalk);
        assert.isAtMost(fakeToolWalk!.rows.length, ChatHistory.CHAT_HISTORY_PAGE_SIZE);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "#504: chatTimelineMessagePage bounds SQL payload reads to position window and limit",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projectId = ProjectId.make("project:504");
        const threadId = ThreadId.make("thread:504");
        yield* createChatThread(threadId, projectId);

        const visibleRows: Array<ChatHistory.ChatTimelineIndexRow> = [];
        for (let i = 1; i <= 40; i += 1) {
          const { userMessageId, replyMessageId } = yield* seedUserAndPublishedReply({
            threadId,
            runIndex: i,
          });
          visibleRows.push(
            {
              sourceThreadId: threadId,
              sourceItemId: TurnItemId.make(`turn-item:${userMessageId}`),
              visibility: "local",
              item: { type: "user_message", messageId: userMessageId },
            },
            {
              sourceThreadId: threadId,
              sourceItemId: TurnItemId.make(`turn-item:${replyMessageId}`),
              visibility: "local",
              item: { type: "assistant_message", messageId: replyMessageId },
            },
          );
        }

        const counter = wrapSqlRowCounter(sql);
        const forward = yield* ChatHistory.chatTimelineMessagePage(counter.sql, visibleRows, {
          afterPosition: 30,
          limit: 2,
        });
        assert.deepEqual(
          forward.items.map((item) => item.position),
          [31, 32],
        );
        assert.isTrue(forward.hasMore);
        assert.isTrue(forward.hasEarlier);
        assert.isAtMost(counter.turnItemRowsRead, 16);

        counter.reset();
        const backward = yield* ChatHistory.chatTimelineMessagePage(counter.sql, visibleRows, {
          beforePosition: 50,
          limit: 2,
        });
        assert.deepEqual(
          backward.items.map((item) => item.position),
          [48, 49],
        );
        assert.isTrue(backward.hasMore);
        assert.isTrue(backward.hasEarlier);
        assert.isAtMost(counter.turnItemRowsRead, 16);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "#527: listChatPublishedMessages resolves cursors and scans in bounded SQL batches",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projectId = ProjectId.make("project:527");
        const threadId = ThreadId.make("thread:527");
        yield* createChatThread(threadId, projectId);

        const messageIds: Array<MessageId> = [];
        for (let i = 1; i <= 40; i += 1) {
          const { userMessageId, replyMessageId } = yield* seedUserAndPublishedReply({
            threadId,
            runIndex: i,
          });
          messageIds.push(userMessageId, replyMessageId);
        }

        const counter = wrapSqlRowCounter(sql);
        const missing = yield* ChatHistory.listChatPublishedMessages(counter.sql, threadId, {
          limit: 5,
          before: "msg:does-not-exist",
        });
        assert.equal(missing.kind, "chat");
        if (missing.kind === "chat") {
          assert.deepEqual(missing.messages, []);
        }
        assert.equal(counter.turnItemRowsRead, 0);

        counter.reset();
        const latest = yield* ChatHistory.listChatPublishedMessages(counter.sql, threadId, {
          limit: 2,
        });
        assert.equal(latest.kind, "chat");
        if (latest.kind === "chat") {
          assert.deepEqual(
            latest.messages.map((m) => m.id),
            messageIds.slice(-2),
          );
        }
        assert.isAtMost(counter.turnItemRowsRead, 16);

        counter.reset();
        const afterPage = yield* ChatHistory.listChatPublishedMessages(counter.sql, threadId, {
          limit: 2,
          after: messageIds[10],
          before: messageIds[20],
        });
        assert.equal(afterPage.kind, "chat");
        if (afterPage.kind === "chat") {
          assert.deepEqual(
            afterPage.messages.map((m) => m.id),
            messageIds.slice(11, 13),
          );
        }
        assert.isAtMost(counter.turnItemRowsRead, 16);
      }).pipe(Effect.provide(makeLayer())),
  );
});
