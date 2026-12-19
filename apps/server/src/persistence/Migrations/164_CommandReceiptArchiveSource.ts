import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE orchestration_command_receipts ADD COLUMN archive_source_command_id TEXT
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_parent_idx
    ON orchestration_v2_projection_threads (
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
      project_id, created_at, thread_id
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_effect_outbox_failed_cascade_idx
    ON orchestration_v2_effect_outbox (effect_type)
    WHERE status = 'failed' AND effect_type = 'subagent-threads.cascade'
  `;
});
