import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Records which thread scheduled a task, and backfills which thread launched each thread an agent
 * started before launches kept it: the sender of the message it was launched with.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN created_from_json TEXT`;
  // CASE keeps json_extract off a payload that is not JSON, which would fail startup.
  yield* sql`
    WITH launched AS (
      SELECT thread.thread_id, (
        SELECT CASE
          WHEN NOT json_valid(message.payload_json) THEN NULL
          -- A thread with a reference that does not decode could not be read at all.
          WHEN json_type(message.payload_json, '$.linkedSender.threadId') = 'text'
            AND json_type(message.payload_json, '$.linkedSender.environmentId') = 'text'
            AND json_type(message.payload_json, '$.linkedSender.title') = 'text'
            AND trim(json_extract(message.payload_json, '$.linkedSender.threadId'), char(9, 10, 13, 32)) <> ''
            AND trim(json_extract(message.payload_json, '$.linkedSender.environmentId'), char(9, 10, 13, 32)) <> ''
            THEN json_extract(message.payload_json, '$.linkedSender')
          WHEN json_type(message.payload_json, '$.senderThreadId') = 'text'
            AND trim(json_extract(message.payload_json, '$.senderThreadId'), char(9, 10, 13, 32)) <> ''
            THEN json_object('threadId', json_extract(message.payload_json, '$.senderThreadId'))
        END
        FROM orchestration_v2_projection_messages AS message
        -- A launch derives both ids from one command. A thread launched with no message may get its
        -- first one from another thread later, under an unrelated id.
        WHERE message.message_id = CASE
            WHEN thread.thread_id LIKE 'thread:mcp:%' THEN 'message' || substr(thread.thread_id, 7)
            ELSE thread.thread_id
          END
          AND message.thread_id = thread.thread_id
      ) AS origin
      FROM orchestration_v2_projection_threads AS thread
      WHERE CASE WHEN json_valid(thread.payload_json) THEN
          json_extract(thread.payload_json, '$.creationSource') = 'mcp'
          AND json_extract(thread.payload_json, '$.lineage.parentThreadId') IS NULL
          AND json_extract(thread.payload_json, '$.delegatedFrom') IS NULL
        END
    )
    UPDATE orchestration_v2_projection_threads AS thread
    SET payload_json = json_set(thread.payload_json, '$.launchedFrom', json(launched.origin))
    FROM launched
    WHERE thread.thread_id = launched.thread_id AND launched.origin IS NOT NULL
  `;
});
