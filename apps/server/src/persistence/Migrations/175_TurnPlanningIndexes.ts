import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { JAVASCRIPT_TRIM_WHITESPACE } from "../../orchestration-v2/deferredCommandMessage.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A sequence of notifications can be thousands of turns long. Index the last visible
  // model change in execution order, even when a queued prompt ran out of ordinal order.
  yield* sql`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN model_anchor INTEGER NOT NULL DEFAULT 0`;
  const anchor = `CASE WHEN json_valid(payload_json) THEN
    json_extract(payload_json, '$.contextHandoffId') IS NOT NULL OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items AS item
        INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
      WHERE item.thread_id = orchestration_v2_projection_runs.thread_id
        AND item.type IN ('user_message', 'assistant_message') AND json_valid(item.payload_json)
        AND json_extract(item.payload_json, '$.messageId') = json_extract(orchestration_v2_projection_runs.payload_json, '$.userMessageId')
        AND item.type = 'user_message'
        AND NOT (json_extract(item.payload_json, '$.inputIntent') IS 'queued_turn' AND item.status = 'pending')
        AND json_extract(item.payload_json, '$.messageId') NOT GLOB 'async-answer:*'
        AND (lower(trim(json_extract(item.payload_json, '$.text'), '${JAVASCRIPT_TRIM_WHITESPACE}')) <> '/compact'
          OR json_array_length(item.payload_json, '$.attachments') > 0)
    ) ELSE 0 END`;
  yield* sql.unsafe(
    `UPDATE orchestration_v2_projection_runs SET model_anchor = 1 WHERE status = 'completed' AND (${anchor})`,
  );
  for (const operation of ["INSERT", "UPDATE OF status, payload_json"]) {
    yield* sql.unsafe(`
      CREATE TRIGGER orchestration_v2_run_anchor_${operation === "INSERT" ? "insert" : "update"}
      AFTER ${operation} ON orchestration_v2_projection_runs WHEN NEW.status = 'completed'
      BEGIN
        UPDATE orchestration_v2_projection_runs SET model_anchor = ${anchor} WHERE run_id = NEW.run_id;
      END
    `);
  }
  // Imports and replay can write the prompt after its run.
  for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
    const rows =
      operation === "INSERT" ? ["NEW"] : operation === "DELETE" ? ["OLD"] : ["OLD", "NEW"];
    yield* sql.unsafe(`
      CREATE TRIGGER orchestration_v2_prompt_anchor_${operation.toLowerCase()}
      AFTER ${operation} ON orchestration_v2_projection_turn_items
      WHEN ${rows.map((row) => `${row}.type = 'user_message'`).join(" OR ")}
      BEGIN
        UPDATE orchestration_v2_projection_runs SET model_anchor = ${anchor}
        WHERE run_id IN (${rows.map((row) => `${row}.run_id`).join(", ")}) AND status = 'completed';
      END
    `);
  }
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_model_anchor_idx
    ON orchestration_v2_projection_runs(thread_id, (completed_at IS NULL), completed_at, ordinal)
    WHERE status = 'completed' AND model_anchor = 1
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_started_idx
    ON orchestration_v2_projection_runs(thread_id, json_extract(payload_json, '$.startedAt'), ordinal)
    WHERE status = 'completed' AND json_valid(payload_json)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_turn_start_idx
    ON orchestration_v2_projection_runs(thread_id, ordinal)
    WHERE status <> 'completed' OR (json_valid(payload_json) AND (
      json_extract(payload_json, '$.freshContext') = 1
      OR json_extract(payload_json, '$.restartCancelledBackgroundWork') IS NOT NULL
      OR json_extract(payload_json, '$.delegatedCompletion.disposition') = 'stopped'
      OR json_extract(payload_json, '$.delegatedCompletion.reopenedAfterStop') = 1
    ))
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_usage_idx
    ON orchestration_v2_projection_provider_turns(
      provider_thread_id,
      (CASE
        WHEN lower(json_extract(payload_json, '$.tokenUsage.updatedAt')) = 'now' THEN NULL
        ELSE julianday(json_extract(payload_json, '$.tokenUsage.updatedAt'))
      END) DESC,
      ordinal
    )
    WHERE json_extract(payload_json, '$.tokenUsage') IS NOT NULL
  `;
});
