import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE workflow_turn_stops (
      run_id TEXT NOT NULL REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
      step_name TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      environment_id TEXT,
      turn_id TEXT NOT NULL,
      PRIMARY KEY (run_id, step_name, turn_id)
    )
  `;
});
