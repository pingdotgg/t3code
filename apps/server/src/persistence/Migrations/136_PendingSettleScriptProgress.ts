import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// How many of the settlement's scripts have reached a shell, so a restart runs only the rest.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE pending_settle_scripts ADD COLUMN next_index INTEGER NOT NULL DEFAULT 0`;
});
