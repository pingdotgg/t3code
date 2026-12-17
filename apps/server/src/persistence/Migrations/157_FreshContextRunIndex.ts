import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Every send and steer with an MCP app note looks up the thread's newest /clear run
  // (McpAppModelContext.forThread). Without this index that decodes every run of the thread;
  // the query must spell the same WHERE terms.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_fresh_context_idx
    ON orchestration_v2_projection_runs(thread_id, ordinal)
    WHERE json_valid(payload_json)
      AND json_extract(payload_json, '$.freshContext') = 1
  `;
});
