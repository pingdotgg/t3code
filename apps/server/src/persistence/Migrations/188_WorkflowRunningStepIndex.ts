import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Resuming a run looks up its earliest running step, which otherwise reads and sorts every step
// the run has completed.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_steps_running
    ON workflow_steps (run_id, started_at)
    WHERE status = 'running'
  `;
});
