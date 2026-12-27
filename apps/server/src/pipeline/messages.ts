import type * as SqlClient from "effect/sql/SqlClient";
import * as Effect from "effect/Effect";

export interface KnowledgeMessage {
  readonly id: string;
  readonly threadId: string;
  readonly role: "user" | "assistant";
  readonly createdAt: string;
  readonly text: string;
}

export function messageRows(sql: SqlClient.SqlClient) {
  return sql`
    SELECT m.message_id AS id, m.thread_id AS threadId, m.role, m.created_at AS createdAt,
           coalesce(json_extract(m.payload_json, '$.text'), '') AS text
    FROM orchestration_v2_projection_messages m
    JOIN orchestration_v2_projection_threads t USING (thread_id)
    WHERE t.deleted_at IS NULL AND m.role IN ('user', 'assistant') AND m.streaming = 0
  `;
}

export const getKnowledgeMessage = Effect.fn("PipelineKnowledge.getMessage")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  id: string,
) {
  const [row] = yield* sql<KnowledgeMessage>`
    ${messageRows(sql)} AND m.thread_id = ${threadId} AND m.message_id = ${id}
  `;
  return row ?? null;
});
