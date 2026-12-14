import {
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

// Claude can give multiple workflow members the same transcript, including tool IDs.
export const workflowTranscriptPrefix = (threadId: ThreadId) => `workflow:${threadId}:`;

export function legacyWorkflowTranscriptId(threadId: ThreadId, id: string | null) {
  if (!id?.startsWith("workflow:")) return null;
  const prefix = workflowTranscriptPrefix(threadId);
  return id.startsWith(prefix) ? id.slice(prefix.length) : null;
}

type TranscriptEvent = Extract<
  OrchestrationV2DomainEvent,
  { type: "turn-item.updated" | "message.updated" | "node.updated" }
>;

const isClaudeItemId = (id: string | null) =>
  id !== null && id.includes(":provider:claudeAgent:native-item:");

export function isClaudeTranscriptEvent(
  event: OrchestrationV2DomainEvent,
): event is TranscriptEvent {
  return (
    (event.type === "turn-item.updated" ||
      event.type === "message.updated" ||
      event.type === "node.updated") &&
    (event.payload.id.startsWith("workflow:") || event.driver === "claudeAgent") &&
    (isClaudeItemId(event.payload.id) ||
      (event.type === "node.updated" && isClaudeItemId(event.payload.parentNodeId)))
  );
}

// Only changes are returned. The left join for an unchanged snapshot yields nulls.
export interface TranscriptRow {
  readonly id?: string | null;
  readonly nodeId?: NodeId | null;
  readonly parentNodeId?: NodeId | null;
  readonly rootNodeId?: NodeId | null;
  readonly messageId?: MessageId | null;
}

export function withTranscriptIds(
  event: OrchestrationV2DomainEvent,
  row: TranscriptRow | undefined,
) {
  if (row?.id == null) return event;
  if (event.type === "node.updated") {
    const id = NodeId.make(row.id);
    return {
      ...event,
      nodeId: id,
      payload: {
        ...event.payload,
        id,
        parentNodeId: row.parentNodeId ?? null,
        rootNodeId: row.rootNodeId ?? event.payload.rootNodeId,
      },
    };
  }
  const { nodeId = null, messageId } = row;
  if (event.type === "message.updated") {
    return {
      ...event,
      ...(nodeId && { nodeId }),
      payload: { ...event.payload, id: MessageId.make(row.id), nodeId },
    };
  }
  if (event.type !== "turn-item.updated") return event;
  return {
    ...event,
    ...(nodeId && { nodeId }),
    payload: {
      ...event.payload,
      id: TurnItemId.make(row.id),
      nodeId,
      ...(messageId && { messageId }),
    },
  };
}

export type TranscriptKeys = NonNullable<ReturnType<typeof prepareTranscriptKeys>>;

// Resolve every key under the writer lock. Even a committed owner can disappear
// if another connection purges and reimports a thread before this write.
export function prepareTranscriptKeys(sql: SqlClient.SqlClient, event: OrchestrationV2DomainEvent) {
  if (!isClaudeTranscriptEvent(event)) return undefined;
  const { threadId, runId } = event.payload;
  const prefix = workflowTranscriptPrefix(threadId);

  // A crash can leave a message or node without its item. Resolve each key independently.
  // Keep unscoped root and standalone IDs unless they collide with a child transcript.
  const resolve = (table: string, key: string, id: string | null) => {
    if (id === null || !isClaudeItemId(id)) return sql`${id}`;
    const legacy = legacyWorkflowTranscriptId(threadId, id);
    if (legacy !== null) {
      return sql`CASE WHEN EXISTS (
          SELECT 1 FROM ${sql(table)} WHERE ${sql(key)} = ${legacy} AND thread_id = ${threadId}
        ) THEN ${legacy} ELSE ${id} END`;
    }
    const scoped = prefix + id;
    return sql`CASE WHEN EXISTS (
        SELECT 1 FROM ${sql(table)} WHERE ${sql(key)} = ${scoped}
      ) OR EXISTS (
        SELECT 1 FROM ${sql(table)} WHERE ${sql(key)} = ${id} AND thread_id <> ${threadId}
          AND (run_id IS NULL OR ${runId} IS NULL)
      ) THEN ${scoped} ELSE ${id} END`;
  };
  const node = (id: string | null) => resolve("orchestration_v2_projection_nodes", "node_id", id);
  const message = (id: string | null) =>
    resolve("orchestration_v2_projection_messages", "message_id", id);
  const { id } = event.payload;
  if (event.type === "node.updated") {
    const { parentNodeId, rootNodeId } = event.payload;
    return {
      changes: sql<TranscriptRow>`
        SELECT * FROM (SELECT ${node(id)} AS id, ${node(parentNodeId)} AS parentNodeId,
          ${node(rootNodeId)} AS rootNodeId)
        WHERE id IS NOT ${id} OR parentNodeId IS NOT ${parentNodeId} OR rootNodeId IS NOT ${rootNodeId}`,
      update: sql`json_set(original, '$.id', id, '$.parentNodeId', parentNodeId, '$.rootNodeId', rootNodeId)`,
      nodeId: sql`id`,
      returning: sql`(SELECT id FROM resolved) AS id,
        (SELECT parentNodeId FROM resolved) AS parentNodeId,
        (SELECT rootNodeId FROM resolved) AS rootNodeId`,
    };
  }
  const { nodeId } = event.payload;
  const messageId = "messageId" in event.payload ? event.payload.messageId : null;
  const key =
    event.type === "message.updated"
      ? message(id)
      : resolve("orchestration_v2_projection_turn_items", "turn_item_id", id);
  const legacy = legacyWorkflowTranscriptId(threadId, id) ?? id;
  const scoped = prefix + legacy;
  return {
    changes: sql<TranscriptRow>`
      SELECT * FROM (SELECT ${key} AS id, ${node(nodeId)} AS nodeId, ${message(messageId)} AS messageId)
      WHERE id IS NOT ${id} OR nodeId IS NOT ${nodeId} OR messageId IS NOT ${messageId}`,
    update:
      messageId === null
        ? sql`json_set(original, '$.id', id, '$.nodeId', nodeId)`
        : sql`json_set(original, '$.id', id, '$.nodeId', nodeId, '$.messageId', messageId)`,
    nodeId: sql`nodeId`,
    returning: sql`(SELECT id FROM resolved) AS id,
      (SELECT nodeId FROM resolved) AS nodeId,
      (SELECT messageId FROM resolved) AS messageId`,
    ...(event.type === "turn-item.updated" && {
      turnItemId: key,
      // A previous writer may have moved the row but left this thread's ordinal behind.
      reclaim: sql`UPDATE orchestration_v2_turn_item_positions SET turn_item_id = ${scoped}
          WHERE thread_id = ${threadId} AND turn_item_id = ${legacy} AND ${key} = ${scoped}
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_turn_item_positions WHERE thread_id = ${threadId} AND turn_item_id = ${scoped})`,
    }),
  };
}

// Multi-event and dependent writes resolve before applying the rest of the transaction.
export const normalizeTranscript = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  event: OrchestrationV2DomainEvent,
) {
  const keys = prepareTranscriptKeys(sql, event);
  if (!keys) return event;
  const changes = keys.reclaim
    ? (yield* sql.batch([keys.reclaim, keys.changes]))[1]
    : yield* keys.changes;
  return withTranscriptIds(event, changes[0]);
});
