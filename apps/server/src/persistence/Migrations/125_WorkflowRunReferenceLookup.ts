import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Runs are found by the issues and pull requests they touched, by key or by web address.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_run_references_key ON workflow_run_references (key)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_run_references_url ON workflow_run_references (url)
    WHERE url IS NOT NULL
  `;
});
