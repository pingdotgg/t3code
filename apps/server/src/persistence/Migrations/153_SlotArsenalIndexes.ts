import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The slot arsenal counts active runs and picks the oldest waiting one across threads on every
  // dispatch and run end. These partial indexes keep both reads an index seek on a large history.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_active_slot_idx
      ON orchestration_v2_projection_runs(thread_id)
      WHERE status IN ('preparing', 'starting', 'running', 'waiting')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_queued_slot_idx
      ON orchestration_v2_projection_runs(requested_at)
      WHERE status = 'queued'
  `;
});
