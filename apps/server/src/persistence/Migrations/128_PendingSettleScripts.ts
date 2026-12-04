import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Settle scripts queued but not yet started, so a restart can still run them.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE pending_settle_scripts (
      thread_id TEXT PRIMARY KEY
    )
  `;
});
