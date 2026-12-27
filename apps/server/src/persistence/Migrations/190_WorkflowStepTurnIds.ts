import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Every turn an agent step has started since it last began: its first and its corrections.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE workflow_steps ADD COLUMN turn_ids TEXT`;
});
