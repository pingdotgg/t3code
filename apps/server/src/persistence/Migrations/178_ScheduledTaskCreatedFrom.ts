import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** The thread whose agent scheduled a task. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN created_from_json TEXT`;
});
