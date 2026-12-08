import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS runtime_start_approvals (
      project_id TEXT NOT NULL,
      runtime_id TEXT NOT NULL,
      approved_at TEXT NOT NULL,
      PRIMARY KEY (project_id, runtime_id)
    )
  `;
});
