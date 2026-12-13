import type {
  MessageId,
  NodeId,
  OrchestrationV2DomainEvent,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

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

function isClaudeTranscriptEvent(event: OrchestrationV2DomainEvent): event is TranscriptEvent {
  return (
    (event.type === "turn-item.updated" ||
      event.type === "message.updated" ||
      event.type === "node.updated") &&
    (event.payload.id.startsWith("workflow:") || event.driver === "claudeAgent") &&
    (isClaudeItemId(event.payload.id) ||
      (event.type === "node.updated" && isClaudeItemId(event.payload.parentNodeId)))
  );
}

export const makeWorkflowTranscriptResolver = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const roots = new Map<string, { threadId: ThreadId; runId: RunId }>();

  // Only committed root rows can skip the ownership lookup on the next streaming delta.
  // A child cannot take those IDs, even from another process, while the triggers are in place.
  const committed = (event: OrchestrationV2DomainEvent) => {
    if (!isClaudeTranscriptEvent(event)) return;
    const { id, threadId, runId } = event.payload;
    if (runId === null || id.startsWith("workflow:")) return;
    if (roots.size >= 256) roots.clear();
    roots.set(id, { threadId, runId });
  };

  // Resolve inside the event write so subscribers, stored events and projections agree.
  const resolveEvent = Effect.fnUntraced(function* (
    event: TranscriptEvent,
  ): Effect.fn.Return<TranscriptEvent, SqlError> {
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
    if (event.type === "node.updated") {
      const { id, parentNodeId, rootNodeId } = event.payload;
      const [row] = yield* sql<{ id: NodeId; parentNodeId: NodeId | null; rootNodeId: NodeId }>`
        SELECT ${node(id)} AS id, ${node(parentNodeId)} AS parentNodeId, ${node(rootNodeId)} AS rootNodeId
      `;
      if (
        !row ||
        (row.id === id && row.parentNodeId === parentNodeId && row.rootNodeId === rootNodeId)
      )
        return event;
      return { ...event, nodeId: row.id, payload: { ...event.payload, ...row } };
    }
    if (event.type === "message.updated") {
      const item = event.payload;
      const [row] = yield* sql<{ id: MessageId; nodeId: NodeId | null }>`
        SELECT ${message(item.id)} AS id, ${node(item.nodeId)} AS nodeId
      `;
      if (!row || (row.id === item.id && row.nodeId === item.nodeId)) return event;
      return {
        ...event,
        ...(row.nodeId === null ? {} : { nodeId: row.nodeId }),
        payload: { ...event.payload, ...row },
      };
    }

    const item = event.payload;
    const messageId = "messageId" in item ? item.messageId : null;
    const [row] = yield* sql<{
      id: TurnItemId;
      nodeId: NodeId | null;
      messageId: MessageId | null;
    }>`
      SELECT ${resolve("orchestration_v2_projection_turn_items", "turn_item_id", item.id)} AS id,
        ${node(item.nodeId)} AS nodeId, ${message(messageId)} AS messageId
    `;
    if (!row) return event;
    const legacy = legacyWorkflowTranscriptId(threadId, row.id);
    if (legacy !== null) {
      // A previous writer may have moved the row but left this member's ordinal behind.
      // Only a matching transcript line can reclaim that position.
      yield* sql`
        UPDATE orchestration_v2_turn_item_positions SET turn_item_id = ${row.id}
        WHERE thread_id = ${threadId} AND turn_item_id = ${legacy}
          AND NOT EXISTS (SELECT 1 FROM orchestration_v2_turn_item_positions WHERE thread_id = ${threadId} AND turn_item_id = ${row.id})
      `;
    }
    if (row.id === item.id && row.nodeId === item.nodeId && row.messageId === messageId)
      return event;
    return {
      ...event,
      ...(row.nodeId === null ? {} : { nodeId: row.nodeId }),
      payload: {
        ...event.payload,
        id: row.id,
        nodeId: row.nodeId,
        ...(row.messageId === null ? {} : { messageId: row.messageId }),
      },
    };
  });

  const normalize = (event: OrchestrationV2DomainEvent) => {
    if (!isClaudeTranscriptEvent(event)) return undefined;
    const { id, threadId, runId } = event.payload;
    const known = (key: string | null) => {
      if (key === null || !isClaudeItemId(key)) return true;
      const owner = roots.get(key);
      return owner?.runId === runId && owner.threadId === threadId;
    };
    if (
      runId !== null &&
      known(id) &&
      (event.type === "node.updated"
        ? known(event.payload.parentNodeId) && known(event.payload.rootNodeId)
        : known(event.payload.nodeId) &&
          (!("messageId" in event.payload) || known(event.payload.messageId)))
    )
      return undefined;
    return resolveEvent(event);
  };
  return { committed, normalize };
});
