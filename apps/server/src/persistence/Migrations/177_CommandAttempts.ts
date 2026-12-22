import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_command_attempts (
      command_id TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL
    )
  `;
});
