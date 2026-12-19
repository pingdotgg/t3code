import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_checkpoint_deferred_refs (
      scope_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      source_ordinal INTEGER NOT NULL,
      last_ordinal INTEGER NOT NULL
    )
  `;
});
