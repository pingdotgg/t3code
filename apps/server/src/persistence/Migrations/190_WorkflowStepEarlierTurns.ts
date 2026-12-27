import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The turns an agent step had on its thread before `turn_id`: cancelling stops what they delegated too.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE workflow_steps ADD COLUMN earlier_turns_json TEXT`;
});
