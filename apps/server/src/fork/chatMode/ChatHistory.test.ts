import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  CHAT_THREAD_TAG,
  ChatAttachmentId,
  CheckpointId,
  CheckpointScopeId,
  ContextHandoffId,
  EventId,
  MessageId,
  NodeId,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson,
  OrchestrationV2TurnItemStatus,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  WHILE_IDLE_COMPACTION_ID_PREFIX,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../../orchestration-v2/TurnItemPositionStore.ts";
import {
  buildBoundedThreadProjection,
  THREAD_HISTORY_DETACH_MIN_ROWS,
} from "../../orchestration-v2/threadHistoryPaging.ts";
import * as OrchestrationCommandReceipts from "../../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { syncChatMessageSearchTriggers } from "../sqliteStartup.ts";
import { isChatVisibleTurnItem } from "./ChatFilter.ts";
import * as ChatHistory from "./ChatHistory.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const at = (seconds: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 3, 0, 0, seconds));
const encodeTurnItemJson = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));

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
  forkedFrom: {
    readonly type: "run";
    readonly threadId: ThreadId;
    readonly runId: RunId;
  } | null = null,
) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    yield* projects.apply({
      sequence: 0,
      eventId: EventId.make(`proj:${projectId}:${threadId}`),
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
  readonly userAttachmentId?: ChatAttachmentId;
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
    const attachments =
      input.userAttachmentId === undefined
        ? []
        : [
            {
              type: "image" as const,
              id: input.userAttachmentId,
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: 128,
            },
          ];

    const userMsg: OrchestrationV2ConversationMessage = {
      createdBy: "user",
      creationSource: "web",
      id: userMessageId,
      threadId: input.threadId,
      runId,
      nodeId,
      role: "user",
      text: `User ${input.runIndex}`,
      attachments,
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
          attachments,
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
      const rawText = Array.isArray(argArray[0])
        ? (argArray[0] as ReadonlyArray<string>).join("?")
        : "";
      if (!rawText.includes("orchestration_v2_projection_turn_items")) {
        return statement;
      }
      return Effect.tap(
        statement as Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError>,
        (rows) =>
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

function buildCanonicalTurnItemByType(
  threadId: ThreadId,
  runId: RunId,
  status: OrchestrationV2TurnItemStatus,
): Record<OrchestrationV2TurnItem["type"], OrchestrationV2TurnItem> {
  const nodeId = NodeId.make(`node:${runId}`);
  const providerThreadId = ProviderThreadId.make(`pthread:${threadId}`);
  const providerTurnId = ProviderTurnId.make(`pturn:${runId}`);
  const base = (id: string, ordinal: number) => ({
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId,
    providerThreadId,
    providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status,
    title: null,
    startedAt: at(10),
    completedAt: at(11),
    updatedAt: at(11),
  });

  return {
    notification: {
      ...base(`ti:notification:${status}`, 1),
      type: "notification",
      source: { kind: "command" },
      outcome: "completed",
      summary: "Done",
    },
    user_message: {
      ...base(`turn-item:msg:user:${status}`, 2),
      createdBy: "user",
      creationSource: "web",
      type: "user_message",
      messageId: MessageId.make(`msg:user:${status}`),
      inputIntent: "turn_start",
      text: "Hello",
      attachments: [],
    },
    assistant_message: {
      ...base(`turn-item:chat-reply:${status}`, 3),
      type: "assistant_message",
      messageId: MessageId.make(`chat-reply:${status}`),
      text: "Published",
      streaming: false,
    },
    reasoning: {
      ...base(`ti:reasoning:${status}`, 4),
      type: "reasoning",
      text: "Private thought",
      streaming: false,
    },
    proposed_plan: {
      ...base(`ti:proposed_plan:${status}`, 5),
      type: "proposed_plan",
      planId: PlanId.make("plan:1"),
      markdown: "# Plan",
      streaming: false,
    },
    todo_list: {
      ...base(`ti:todo_list:${status}`, 6),
      type: "todo_list",
      planId: PlanId.make("plan:2"),
      steps: [],
    },
    user_input_request: {
      ...base(`ti:user_input_request:${status}`, 7),
      type: "user_input_request",
      requestId: RuntimeRequestId.make(`req:ui:${status}`),
      questions: [],
    },
    file_change: {
      ...base(`ti:file_change:${status}`, 8),
      type: "file_change",
      fileName: "a.ts",
    },
    command_execution: {
      ...base(`ti:command_execution:${status}`, 9),
      type: "command_execution",
      input: "ls",
    },
    file_search: {
      ...base(`ti:file_search:${status}`, 10),
      type: "file_search",
      pattern: "*.ts",
    },
    web_search: {
      ...base(`ti:web_search:${status}`, 11),
      type: "web_search",
      patterns: ["t3"],
    },
    approval_request: {
      ...base(`ti:approval_request:${status}`, 12),
      type: "approval_request",
      requestId: RuntimeRequestId.make(`req:ap:${status}`),
      requestKind: "command",
    },
    checkpoint: {
      ...base(`ti:checkpoint:${status}`, 13),
      type: "checkpoint",
      checkpointId: CheckpointId.make("cp:1"),
      scopeId: CheckpointScopeId.make("scope:1"),
      files: [],
    },
    run_interrupt_request: {
      ...base(`ti:run_interrupt_request:${status}`, 14),
      type: "run_interrupt_request",
      message: "Stopping",
    },
    run_interrupt_result: {
      ...base(`ti:run_interrupt_result:${status}`, 15),
      type: "run_interrupt_result",
      message: "Stopped",
    },
    system_notice: {
      ...base(`ti:system_notice:${status}`, 16),
      type: "system_notice",
      message: "Notice",
    },
    error: {
      ...base(`ti:error:${status}`, 17),
      type: "error",
      failure: {
        class: "provider_error",
        message: "Failed",
        code: null,
        retryable: false,
      },
    },
    compaction: {
      ...base(`ti:compaction:${status}`, 18),
      type: "compaction",
      driver: ProviderDriverKind.make("codex"),
    },
    handoff: {
      ...base(`ti:handoff:${status}`, 19),
      type: "handoff",
      contextHandoffId: ContextHandoffId.make("ho:1"),
      fromProviderThreadIds: [providerThreadId],
      toProviderThreadId: providerThreadId,
      fromProviderInstanceIds: [instanceId],
      toProviderInstanceId: instanceId,
      strategy: "full_thread_summary",
    },
    fork: {
      ...base(`ti:fork:${status}`, 20),
      type: "fork",
      source: { type: "run", threadId, runId },
      targetThreadId: threadId,
    },
    thread_created: {
      ...base(`ti:thread_created:${status}`, 21),
      type: "thread_created",
      targetThreadId: threadId,
      targetRunId: runId,
      targetProviderInstanceId: instanceId,
      targetModel: "gpt-5.1-codex",
    },
    secret_request: {
      ...base(`ti:secret_request:${status}`, 22),
      type: "secret_request",
      label: "Token",
      reason: "Deploy",
      delivery: "file",
      secretStatus: "pending",
    },
    link_request: {
      ...base(`ti:link_request:${status}`, 23),
      type: "link_request",
      reason: "Pair",
      linkStatus: "pending",
      url: "https://example.test",
    },
    feedback_request: {
      ...base(`ti:feedback_request:${status}`, 24),
      type: "feedback_request",
      preview: {
        kind: "bug",
        subject: "Bug",
        expected: "A",
        actual: "B",
        workaround: "",
        trace: null,
      },
      feedbackStatus: "pending",
    },
    handoff_request: {
      ...base(`ti:handoff_request:${status}`, 25),
      type: "handoff_request",
      label: "Peer",
      handoffStatus: "pending",
    },
    subagent: {
      ...base(`ti:subagent:${status}`, 26),
      type: "subagent",
      subagentId: nodeId,
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      childThreadId: null,
      prompt: "work",
      result: null,
    },
    dynamic_tool: {
      ...base(`ti:dynamic_tool:${status}`, 27),
      type: "dynamic_tool",
      toolName: "html_render",
      input: {},
      output: {
        htmlRender: { attachmentId: "att:html:parity", title: "Chart", height: 240 },
      },
    },
  };
}

describe("ChatHistory regressions", () => {
  it.effect(
    "#507: SQL chatCandidateTurnItemSql matches JS isChatVisibleTurnItem across every (type, status) cell",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread:parity");
        const runId = RunId.make("run:parity:1");

        const sampleMap = buildCanonicalTurnItemByType(threadId, runId, "completed");
        const schemaTypes = OrchestrationV2TurnItem.members.map((member) => {
          const typeField = member.fields.type;
          return typeField.literal;
        });
        assert.deepEqual(Object.keys(sampleMap).toSorted(), schemaTypes.toSorted());

        let ordinal = 1;
        const cases: Array<{ readonly label: string; readonly item: OrchestrationV2TurnItem }> = [];
        for (const status of OrchestrationV2TurnItemStatus.literals) {
          const byType = buildCanonicalTurnItemByType(threadId, runId, status);
          for (const [type, item] of Object.entries(byType)) {
            cases.push({
              label: `${type}[${status}]`,
              item: { ...item, id: TurnItemId.make(`${item.id}:${ordinal}`), ordinal },
            });
            ordinal += 1;
          }
        }

        // Add key sub-variants for user_message, assistant_message, and dynamic_tool.
        const variantBase = buildCanonicalTurnItemByType(threadId, runId, "completed");
        const userBase = variantBase.user_message as Extract<
          OrchestrationV2TurnItem,
          { readonly type: "user_message" }
        >;
        const asstBase = variantBase.assistant_message as Extract<
          OrchestrationV2TurnItem,
          { readonly type: "assistant_message" }
        >;
        const toolBase = variantBase.dynamic_tool as Extract<
          OrchestrationV2TurnItem,
          { readonly type: "dynamic_tool" }
        >;
        const variants: ReadonlyArray<{
          readonly label: string;
          readonly item: OrchestrationV2TurnItem;
        }> = [
          {
            label: "user_message[scheduled-agent]",
            item: {
              ...userBase,
              id: TurnItemId.make("ti:var:scheduled-agent"),
              ordinal: ordinal++,
              createdBy: "agent",
              creationSource: "server",
              scheduledTaskId: ScheduledTaskId.make("task:1"),
            },
          },
          {
            label: "user_message[unscheduled-agent]",
            item: {
              ...userBase,
              id: TurnItemId.make("ti:var:unscheduled-agent"),
              ordinal: ordinal++,
              createdBy: "agent",
              creationSource: "server",
            },
          },
          {
            label: "user_message[system]",
            item: {
              ...userBase,
              id: TurnItemId.make("ti:var:system"),
              ordinal: ordinal++,
              createdBy: "system",
              creationSource: "server",
            },
          },
          {
            label: "user_message[senderThreadId]",
            item: {
              ...userBase,
              id: TurnItemId.make("ti:var:sender"),
              ordinal: ordinal++,
              senderThreadId: ThreadId.make("thread:other"),
            },
          },
          {
            label: "user_message[idleCompaction-field]",
            item: {
              ...userBase,
              id: TurnItemId.make("ti:var:idle-field"),
              ordinal: ordinal++,
              idleCompaction: "beforeCacheExpires",
              text: "/compact",
            },
          },
          {
            label: "user_message[idleCompaction-prefix]",
            item: {
              ...userBase,
              id: TurnItemId.make("ti:var:idle-prefix"),
              ordinal: ordinal++,
              messageId: MessageId.make(`${WHILE_IDLE_COMPACTION_ID_PREFIX}1`),
              text: "/compact",
            },
          },
          {
            label: "assistant_message[raw]",
            item: {
              ...asstBase,
              id: TurnItemId.make("ti:var:raw-asst"),
              ordinal: ordinal++,
              messageId: MessageId.make("msg:raw-asst"),
            },
          },
          {
            label: "assistant_message[mismatched-turn-item-id]",
            item: {
              ...asstBase,
              id: TurnItemId.make("ti:var:mismatched-asst"),
              ordinal: ordinal++,
              messageId: MessageId.make("chat-reply:mismatch"),
            },
          },
          {
            label: "dynamic_tool[mcp-app-completed]",
            item: {
              ...toolBase,
              id: TurnItemId.make("ti:var:mcp-app"),
              ordinal: ordinal++,
              toolName: "srv.view",
              output: {
                [MCP_APP_OUTPUT_KEY]: {
                  attachmentId: "att:mcp:1",
                  server: "srv",
                  tool: "view",
                  resourceUri: "ui://srv/view",
                },
              },
            },
          },
          {
            label: "dynamic_tool[generic-completed]",
            item: {
              ...toolBase,
              id: TurnItemId.make("ti:var:generic-tool"),
              ordinal: ordinal++,
              output: { ok: true },
            },
          },
        ];
        cases.push(...variants);

        for (const entry of cases) {
          const payloadJson = encodeTurnItemJson(entry.item);
          yield* sql`
            INSERT INTO orchestration_v2_projection_turn_items (
              turn_item_id, thread_id, run_id, node_id, provider_turn_id,
              ordinal, type, status, updated_at, payload_json
            ) VALUES (
              ${entry.item.id}, ${threadId}, ${runId}, ${entry.item.nodeId}, ${entry.item.providerTurnId},
              ${entry.item.ordinal}, ${entry.item.type}, ${entry.item.status},
              ${DateTime.formatIso(entry.item.updatedAt)}, ${payloadJson}
            )
          `;
        }

        const matchedRows = yield* sql<{ readonly turn_item_id: string }>`
          SELECT item.turn_item_id
          FROM orchestration_v2_projection_turn_items AS item
          WHERE item.thread_id = ${threadId}
            AND ${ChatHistory.chatCandidateTurnItemSql(sql, "item")}
        `;
        const matchedIds = new Set(matchedRows.map((row) => row.turn_item_id));

        for (const entry of cases) {
          const jsVisible = isChatVisibleTurnItem(entry.item, { forLive: false });
          const sqlVisible = matchedIds.has(entry.item.id);
          assert.equal(
            sqlVisible,
            jsVisible,
            `SQL vs JS visibility mismatch for ${entry.label}: sql=${sqlVisible}, js=${jsVisible}`,
          );
        }
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "#507: retains completed user_input_request cards with submitted answers in Chat snapshots and history pages",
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

        // Push the completed card past the 40-item snapshot window and verify history pagination retains it too.
        for (let i = 2; i <= 25; i += 1) {
          yield* seedUserAndPublishedReply({ threadId, runIndex: i });
        }
        const windowed = yield* projections.getThreadSnapshotWindow(threadId, {
          rowLimit: ChatHistory.CHAT_HISTORY_PAGE_SIZE,
        });
        const windowMeta = ChatHistory.chatWindow(windowed);
        assert.isDefined(windowMeta?.nextCursor);
        const olderPage = yield* projections.getThreadHistoryPage(
          threadId,
          windowMeta!.nextCursor!,
        );
        const olderIds = olderPage.items.map((row) => row.item.id);
        assert.include(olderIds, completedCard.id);
        assert.notInclude(olderIds, cancelledCard.id);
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
        yield* syncChatMessageSearchTriggers(sql);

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
    "#502: locateTarget ignores rolled-back, un-inherited, and false-positive hidden items instead of walking 2,000 rows",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const projectId = ProjectId.make("project:502");
        const parentId = ThreadId.make("thread:502:parent");
        const threadId = ThreadId.make("thread:502");
        yield* createChatThread(parentId, projectId);
        const parentRun1 = yield* seedUserAndPublishedReply({ threadId: parentId, runIndex: 1 });
        // Fork after parentRun1, then add a later un-inherited run on parent.
        yield* createChatThread(threadId, projectId, {
          type: "run",
          threadId: parentId,
          runId: parentRun1.runId,
        });
        const parentUninherited = yield* seedUserAndPublishedReply({
          threadId: parentId,
          runIndex: 2,
        });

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
        for (let i = 3; i <= 32; i += 1) {
          yield* seedUserAndPublishedReply({ threadId, runIndex: i });
        }

        const forkOf = (thread: {
          readonly forkedFrom: {
            readonly type: string;
            readonly threadId?: ThreadId;
            readonly runId?: RunId;
          } | null;
        }) =>
          thread.forkedFrom?.type === "run" &&
          thread.forkedFrom.threadId !== undefined &&
          thread.forkedFrom.runId !== undefined
            ? { threadId: thread.forkedFrom.threadId, runId: thread.forkedFrom.runId }
            : null;

        for (const badAnchor of [
          TurnItemId.make(`turn-item:${rolledBack.userMessageId}`),
          fakeHtmlTool.id,
          TurnItemId.make(`turn-item:${parentUninherited.userMessageId}`),
        ]) {
          const walk = yield* ChatHistory.selectChatSnapshotWindow(
            sql,
            threadId,
            {
              rowLimit: ChatHistory.CHAT_HISTORY_PAGE_SIZE,
              anchorItemId: badAnchor,
            },
            forkOf,
            (id) => projections.getForkSourceRunIds(id),
          );
          assert.isNotNull(walk);
          assert.isAtMost(walk!.rows.length, ChatHistory.CHAT_HISTORY_PAGE_SIZE);
        }
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "#504: chatTimelineMessagePage bounds SQL payload reads and preserves boundary/attachment semantics",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projectId = ProjectId.make("project:504");
        const threadId = ThreadId.make("thread:504");
        yield* createChatThread(threadId, projectId);

        const targetAtt = ChatAttachmentId.make("att-504-target");
        const visibleRows: Array<ChatHistory.ChatTimelineIndexRow> = [];
        for (let i = 1; i <= 40; i += 1) {
          const { userMessageId, replyMessageId } = yield* seedUserAndPublishedReply({
            threadId,
            runIndex: i,
            ...(i === 25 ? { userAttachmentId: targetAtt } : {}),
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
        assert.equal(forward.totalItems, visibleRows.length);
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

        // Edge cases: start boundary (no earlier), end boundary (no more), limit=0, inverted bounds, attachmentId.
        const atStart = yield* ChatHistory.chatTimelineMessagePage(sql, visibleRows, {
          limit: 2,
        });
        assert.deepEqual(
          atStart.items.map((item) => item.position),
          [0, 1],
        );
        assert.isFalse(atStart.hasEarlier);
        assert.isTrue(atStart.hasMore);

        const atEnd = yield* ChatHistory.chatTimelineMessagePage(sql, visibleRows, {
          afterPosition: 77,
          limit: 5,
        });
        assert.deepEqual(
          atEnd.items.map((item) => item.position),
          [78, 79],
        );
        assert.isTrue(atEnd.hasEarlier);
        assert.isFalse(atEnd.hasMore);

        const zeroLimit = yield* ChatHistory.chatTimelineMessagePage(sql, visibleRows, {
          afterPosition: 10,
          beforePosition: 20,
          limit: 0,
        });
        assert.deepEqual(zeroLimit.items, []);
        assert.isTrue(zeroLimit.hasEarlier);
        assert.isTrue(zeroLimit.hasMore);

        const inverted = yield* ChatHistory.chatTimelineMessagePage(sql, visibleRows, {
          afterPosition: 20,
          beforePosition: 10,
          limit: 5,
        });
        assert.deepEqual(inverted.items, []);
        assert.isTrue(inverted.hasEarlier);
        assert.isTrue(inverted.hasMore);

        const withAtt = yield* ChatHistory.chatTimelineMessagePage(sql, visibleRows, {
          limit: 10,
          attachmentId: targetAtt,
        });
        assert.deepEqual(
          withAtt.items.map((item) => item.position),
          [48],
        );
        assert.isFalse(withAtt.hasEarlier);
        assert.isFalse(withAtt.hasMore);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "#527 & #526: listChatPublishedMessages resolves cursors, bounds SQL batches, and spans forks cleanly",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const projectId = ProjectId.make("project:527");
        const parentId = ThreadId.make("thread:527:parent");
        const threadId = ThreadId.make("thread:527");
        yield* createChatThread(parentId, projectId);

        const parentIds: Array<MessageId> = [];
        let lastInheritedRunId = RunId.make("run:none");
        for (let i = 1; i <= 5; i += 1) {
          const seeded = yield* seedUserAndPublishedReply({ threadId: parentId, runIndex: i });
          parentIds.push(seeded.userMessageId, seeded.replyMessageId);
          lastInheritedRunId = seeded.runId;
        }
        yield* createChatThread(threadId, projectId, {
          type: "run",
          threadId: parentId,
          runId: lastInheritedRunId,
        });
        // Add an un-inherited run on parent after the fork point.
        const uninherited = yield* seedUserAndPublishedReply({ threadId: parentId, runIndex: 6 });

        const childIds: Array<MessageId> = [];
        for (let i = 1; i <= 35; i += 1) {
          const seeded = yield* seedUserAndPublishedReply({ threadId, runIndex: i });
          childIds.push(seeded.userMessageId, seeded.replyMessageId);
        }
        const allIds = [...parentIds, ...childIds];

        const counter = wrapSqlRowCounter(sql);
        const missing = yield* ChatHistory.listChatPublishedMessages(counter.sql, threadId, {
          limit: 5,
          before: "msg:does-not-exist",
          getForkSourceRunIds: (id) => projections.getForkSourceRunIds(id),
        });
        assert.equal(missing.kind, "chat");
        if (missing.kind === "chat") {
          assert.deepEqual(missing.messages, []);
        }
        assert.equal(counter.turnItemRowsRead, 0);

        // Un-inherited parent message cursor must also miss with 0 rows read.
        counter.reset();
        const uninheritedLookup = yield* ChatHistory.listChatPublishedMessages(
          counter.sql,
          threadId,
          {
            limit: 5,
            before: uninherited.userMessageId,
            getForkSourceRunIds: (id) => projections.getForkSourceRunIds(id),
          },
        );
        assert.equal(uninheritedLookup.kind, "chat");
        if (uninheritedLookup.kind === "chat") {
          assert.deepEqual(uninheritedLookup.messages, []);
        }
        assert.equal(counter.turnItemRowsRead, 0);

        counter.reset();
        const latest = yield* ChatHistory.listChatPublishedMessages(counter.sql, threadId, {
          limit: 2,
          getForkSourceRunIds: (id) => projections.getForkSourceRunIds(id),
        });
        assert.equal(latest.kind, "chat");
        if (latest.kind === "chat") {
          assert.deepEqual(
            latest.messages.map((m) => m.id),
            allIds.slice(-2),
          );
        }
        assert.isAtMost(counter.turnItemRowsRead, 16);

        // Span across the fork boundary (parent -> child) in both ASC (`after`) and DESC (`before`) directions.
        counter.reset();
        const crossForkAsc = yield* ChatHistory.listChatPublishedMessages(counter.sql, threadId, {
          limit: 4,
          after: parentIds[7],
          before: childIds[5],
          getForkSourceRunIds: (id) => projections.getForkSourceRunIds(id),
        });
        assert.equal(crossForkAsc.kind, "chat");
        if (crossForkAsc.kind === "chat") {
          assert.deepEqual(
            crossForkAsc.messages.map((m) => m.id),
            [parentIds[8], parentIds[9], childIds[0], childIds[1]],
          );
        }
        assert.isAtMost(counter.turnItemRowsRead, 16);

        counter.reset();
        const crossForkDesc = yield* ChatHistory.listChatPublishedMessages(counter.sql, threadId, {
          limit: 4,
          before: childIds[2],
          getForkSourceRunIds: (id) => projections.getForkSourceRunIds(id),
        });
        assert.equal(crossForkDesc.kind, "chat");
        if (crossForkDesc.kind === "chat") {
          assert.deepEqual(
            crossForkDesc.messages.map((m) => m.id),
            [parentIds[8], parentIds[9], childIds[0], childIds[1]],
          );
        }
        assert.isAtMost(counter.turnItemRowsRead, 16);

        // Inverted cursors return empty immediately.
        const inverted = yield* ChatHistory.listChatPublishedMessages(sql, threadId, {
          limit: 5,
          after: childIds[5],
          before: parentIds[2],
          getForkSourceRunIds: (id) => projections.getForkSourceRunIds(id),
        });
        assert.equal(inverted.kind, "chat");
        if (inverted.kind === "chat") {
          assert.deepEqual(inverted.messages, []);
        }
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "#564: EXPLAIN QUERY PLAN uses message_ordinal_idx in locatePublishedMessageCursor and second UNION ALL arm of locateTarget",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread:eqp-564");
        const cursorId = "chat-reply:eqp:1";

        const cursorPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT item.ordinal, item.turn_item_id, item.payload_json AS item_payload_json,
            msg.payload_json AS message_payload_json
          FROM orchestration_v2_projection_turn_items AS item
            INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
          LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
          LEFT JOIN orchestration_v2_projection_messages AS msg
            ON msg.thread_id = item.thread_id
            AND msg.message_id = json_extract(item.payload_json, '$.messageId')
          WHERE item.thread_id = ${threadId}
            AND item.type IN ('user_message', 'assistant_message')
            AND json_valid(item.payload_json)
            AND json_extract(item.payload_json, '$.messageId') = ${cursorId}
            AND (${ChatHistory.chatVisibleUserTurnItemSql(sql, "item")} OR ${ChatHistory.chatVisibleAssistantTurnItemSql(sql, "item")})
            AND (run.status IS NULL OR run.status <> 'rolled_back')
          ORDER BY item.ordinal ASC, item.turn_item_id ASC
        `;
        assert.include(
          cursorPlan.map((row) => row.detail).join(" | "),
          "orchestration_v2_projection_turn_items_message_ordinal_idx",
        );

        const targetPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT item.ordinal, item.turn_item_id, item.payload_json
          FROM orchestration_v2_projection_turn_items AS item
          LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
          WHERE item.thread_id = ${threadId}
            AND item.turn_item_id = ${cursorId}
            AND ${ChatHistory.chatCandidateTurnItemSql(sql, "item")}
            AND (run.status IS NULL OR run.status <> 'rolled_back')
          UNION ALL
          SELECT item.ordinal, item.turn_item_id, item.payload_json
          FROM orchestration_v2_projection_turn_items AS item
            INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
          LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
          WHERE item.thread_id = ${threadId}
            AND item.type IN ('user_message', 'assistant_message')
            AND json_valid(item.payload_json)
            AND json_extract(item.payload_json, '$.messageId') = ${cursorId}
            AND ${ChatHistory.chatCandidateTurnItemSql(sql, "item")}
            AND (run.status IS NULL OR run.status <> 'rolled_back')
        `;
        const targetDetails = targetPlan.map((row) => row.detail).join(" | ");
        assert.include(targetDetails, "orchestration_v2_projection_turn_items_message_ordinal_idx");
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "#565: listChatPublishedMessages deduplicates duplicate messageIds by earliest chronological occurrence across ASC and DESC pages",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const projectId = ProjectId.make("project:dedup-565");
        const threadId = ThreadId.make("thread:dedup-565");
        yield* createChatThread(threadId, projectId);
        const run1 = yield* seedUserAndPublishedReply({ threadId, runIndex: 1 });
        const run2 = yield* seedUserAndPublishedReply({ threadId, runIndex: 2 });
        const run3 = yield* seedUserAndPublishedReply({ threadId, runIndex: 3 });

        // Insert a second turn item reusing run1's reply messageId AFTER run2 (ProjectionStore scales ordinals by 1_000_000 per run).
        const dupIso = DateTime.formatIso(at(500));
        const dupItem: OrchestrationV2TurnItem = {
          id: TurnItemId.make("turn-item:chat-reply:dup-later"),
          threadId,
          runId: run2.runId,
          nodeId: NodeId.make(`node:${run2.runId}`),
          providerThreadId: ProviderThreadId.make(`pthread:${threadId}`),
          providerTurnId: ProviderTurnId.make(`pturn:${run2.runId}`),
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2_500_000,
          status: "completed",
          title: null,
          startedAt: at(500),
          completedAt: at(500),
          updatedAt: at(500),
          type: "assistant_message",
          messageId: run1.replyMessageId,
          text: "Duplicate later occurrence",
          streaming: false,
        };
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_turn_id,
            ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${dupItem.id}, ${threadId}, ${run2.runId}, ${dupItem.nodeId}, ${dupItem.providerTurnId},
            ${dupItem.ordinal}, 'assistant_message', 'completed', ${dupIso}, ${encodeTurnItemJson(dupItem)}
          )
        `;

        const expectedOrder = [
          run1.userMessageId,
          run1.replyMessageId,
          run2.userMessageId,
          run2.replyMessageId,
          run3.userMessageId,
          run3.replyMessageId,
        ];

        // Full DESC read: duplicate at ordinal 2_500_000 must be skipped, earliest occurrence kept.
        const latestAll = yield* ChatHistory.listChatPublishedMessages(sql, threadId, {
          limit: 10,
          getForkSourceRunIds: (id) => projections.getForkSourceRunIds(id),
        });
        assert.equal(latestAll.kind, "chat");
        if (latestAll.kind === "chat") {
          assert.deepEqual(
            latestAll.messages.map((m) => m.id),
            expectedOrder,
          );
        }

        // Cross-page DESC pagination (limit 2): union of pages must equal expectedOrder with zero duplicates.
        const descPages: Array<MessageId> = [];
        let before: string | undefined;
        while (true) {
          const page = yield* ChatHistory.listChatPublishedMessages(sql, threadId, {
            limit: 2,
            ...(before === undefined ? {} : { before }),
            getForkSourceRunIds: (id) => projections.getForkSourceRunIds(id),
          });
          assert.equal(page.kind, "chat");
          if (page.kind !== "chat" || page.messages.length === 0) break;
          descPages.unshift(...page.messages.map((m) => m.id));
          before = page.messages[0]!.id;
        }
        assert.deepEqual(descPages, expectedOrder);

        // Cross-page ASC pagination from run1.userMessageId (limit 2): duplicate after run2 must never reappear.
        const ascPages: Array<MessageId> = [run1.userMessageId];
        let after: string = run1.userMessageId;
        while (true) {
          const page = yield* ChatHistory.listChatPublishedMessages(sql, threadId, {
            limit: 2,
            after,
            getForkSourceRunIds: (id) => projections.getForkSourceRunIds(id),
          });
          assert.equal(page.kind, "chat");
          if (page.kind !== "chat" || page.messages.length === 0) break;
          ascPages.push(...page.messages.map((m) => m.id));
          after = page.messages.at(-1)!.id;
        }
        assert.deepEqual(ascPages, expectedOrder);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "1.3 detached jump respects conversationOnly and verified visible row count before detaching",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const projectId = ProjectId.make("project:detach-verify");
        const threadId = ThreadId.make("thread:detach-verify");
        yield* createChatThread(threadId, projectId);
        const first = yield* seedUserAndPublishedReply({ threadId, runIndex: 1 });

        // Seed > THREAD_HISTORY_DETACH_MIN_ROWS completed dynamic_tool rows whose input mentions "htmlRender"
        // (so coarse SQL matches them) plus valid htmlRender cards (excluded by conversationOnly).
        const iso = DateTime.formatIso(at(100));
        const fakeCount = THREAD_HISTORY_DETACH_MIN_ROWS + 20;
        const runId = first.runId;
        const nodeId = NodeId.make(`node:${runId}`);
        const providerThreadId = ProviderThreadId.make(`pthread:${threadId}`);
        const providerTurnId = ProviderTurnId.make(`pturn:${runId}`);
        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (let i = 0; i < fakeCount; i += 1) {
              const id = TurnItemId.make(`ti:coarse-tool:${i}`);
              const isValidCard = i === 0;
              const item: OrchestrationV2TurnItem = {
                id,
                threadId,
                runId,
                nodeId,
                providerThreadId,
                providerTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1_500_000 + i,
                status: "completed",
                title: null,
                startedAt: at(100),
                completedAt: at(100),
                updatedAt: at(100),
                type: "dynamic_tool",
                toolName: "html_render",
                input: { note: "htmlRender false positive" },
                output: isValidCard
                  ? {
                      htmlRender: {
                        attachmentId: "att:card:0",
                        title: "Card",
                        height: 200,
                      },
                    }
                  : { plain: "not an htmlRender card" },
              };
              yield* sql`
                INSERT INTO orchestration_v2_projection_turn_items (
                  turn_item_id, thread_id, run_id, node_id, provider_turn_id,
                  ordinal, type, status, updated_at, payload_json
                ) VALUES (
                  ${id}, ${threadId}, ${runId}, ${nodeId}, ${providerTurnId},
                  ${item.ordinal}, 'dynamic_tool', 'completed', ${iso}, ${encodeTurnItemJson(item)}
                )
              `;
            }
          }),
        );
        // Seed a recent reply after the fake tools so bounded snapshot has a historyCursor.
        for (let r = 2; r <= ChatHistory.CHAT_HISTORY_PAGE_SIZE + 5; r += 1) {
          yield* seedUserAndPublishedReply({ threadId, runIndex: r });
        }

        const windowed = yield* projections.getThreadSnapshotWindow(threadId, {
          rowLimit: ChatHistory.CHAT_HISTORY_PAGE_SIZE,
        });
        const bounded = buildBoundedThreadProjection({
          projection: windowed.projection,
          snapshotSequence: windowed.snapshotSequence,
          window: ChatHistory.chatWindow(windowed),
        });
        assert.isNotNull(bounded.historyCursor);

        // Even though >1000 coarse-SQL rows lie between target and cursor, only ~20 are verified visible -> must NOT detach.
        const jump = yield* projections.getThreadHistoryPage(
          threadId,
          bounded.historyCursor!,
          first.userMessageId,
          false,
          "detached",
        );
        assert.isUndefined(jump.detached);
        assert.isTrue(
          jump.items.some(
            (row) => row.item.type === "user_message" && row.item.messageId === first.userMessageId,
          ),
        );

        // With conversationOnly=true, targeting a dynamic_tool card must NOT locate it or return it.
        const convJump = yield* projections.getThreadHistoryPage(
          threadId,
          bounded.historyCursor!,
          "ti:coarse-tool:0",
          true,
          "detached",
        );
        assert.isUndefined(convJump.detached);
        assert.isFalse(convJump.items.some((row) => row.item.type === "dynamic_tool"));
      }).pipe(Effect.provide(makeLayer())),
  );
});
