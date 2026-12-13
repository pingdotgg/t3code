import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS project_instructions (
      project_id TEXT PRIMARY KEY NOT NULL,
      instructions TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
});
