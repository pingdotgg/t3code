import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The sweep for finished children looks each open wait's child up by parent and wait; on the
// parent alone it reads every sibling for every wait. Lookups by parent alone use the prefix.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`DROP INDEX IF EXISTS workflow_runs_parent`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_runs_parent_wait
    ON workflow_runs (parent_run_id, parent_wait)
  `;
});
