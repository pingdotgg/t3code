import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_agent_compaction_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pendingAgentCompaction') END = 'object'
  `;
  // Turn start reads only the current run's items. Retain the last completed compaction with the provider thread it already loads.
  yield* sql`ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN last_compaction_at TEXT`;
  yield* sql`UPDATE orchestration_v2_projection_provider_threads AS thread
    SET last_compaction_at = compactions.latest
    FROM (
      SELECT provider_thread_id, MAX(COALESCE(json_extract(payload_json, '$.completedAt'), updated_at)) AS latest
      FROM orchestration_v2_projection_turn_items
      WHERE type = 'compaction' AND status = 'completed' AND json_valid(payload_json)
      GROUP BY provider_thread_id
    ) AS compactions WHERE thread.provider_thread_id = compactions.provider_thread_id`;
});
