import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// StorageCleanup's checkpoint and provider log sweeps find the few deleted threads here instead of
// reading the whole threads table.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_deleted_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NOT NULL
  `;
});
