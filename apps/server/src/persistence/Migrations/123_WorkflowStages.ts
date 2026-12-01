import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The `stage` a step was started in, and the run's stage as of the step that started last.
  yield* sql`ALTER TABLE workflow_steps ADD COLUMN stage TEXT`;
  yield* sql`ALTER TABLE workflow_runs ADD COLUMN stage TEXT`;
});
