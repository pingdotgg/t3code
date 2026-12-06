import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE issue_tracker_bindings ADD COLUMN sub_scopes TEXT NOT NULL DEFAULT '[]'
  `;
});
