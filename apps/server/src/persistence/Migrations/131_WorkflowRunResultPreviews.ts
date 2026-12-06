import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE workflow_run_result_previews (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
      preview_json TEXT NOT NULL
    ) WITHOUT ROWID
  `;
});
