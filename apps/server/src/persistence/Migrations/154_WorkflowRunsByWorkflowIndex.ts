import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// A page of one workflow's runs, newest first, otherwise sorts every run that workflow ever had.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_runs_workflow_started
    ON workflow_runs (workflow, started_at)
  `;
});
