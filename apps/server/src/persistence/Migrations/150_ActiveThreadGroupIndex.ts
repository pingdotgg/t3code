import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_active_group_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.group.id') END,
      updated_at, thread_id
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.group.id') END IS NOT NULL
  `;
});
