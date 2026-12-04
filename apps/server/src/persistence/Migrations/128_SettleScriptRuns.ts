import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The settlement whose settle script last started, per thread. A settled worktree thread without
// a row for its current settlement still owes its script, also after a restart.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE settle_script_runs (
      thread_id TEXT PRIMARY KEY,
      settled_at TEXT NOT NULL
    )
  `;
  // Settlements made before this table existed already had their chance to run.
  yield* sql`
    INSERT INTO settle_script_runs (thread_id, settled_at)
    SELECT thread_id, json_extract(payload_json, '$.settledAt')
    FROM orchestration_v2_projection_threads
    WHERE json_valid(payload_json)
      AND json_extract(payload_json, '$.settledOverride') = 'settled'
      AND json_extract(payload_json, '$.settledAt') IS NOT NULL
  `;
});
