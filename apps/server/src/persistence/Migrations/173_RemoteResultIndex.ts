import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_remote_result_idx
    ON orchestration_v2_projection_subagents(
      thread_id,
      json_extract(payload_json, '$.remoteResultRunId'),
      json_extract(payload_json, '$.completionDelivery.sharedRemoteResult')
    )
    WHERE json_valid(payload_json) AND json_extract(payload_json, '$.remoteResultRunId') IS NOT NULL
  `;
});
