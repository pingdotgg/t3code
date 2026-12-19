import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE workflow_steps ADD COLUMN stage TEXT`;
  yield* sql`ALTER TABLE workflow_runs ADD COLUMN stage TEXT`;
  // The latest body attempt keeps its stage even while the run displays a wait or pause.
  yield* sql`ALTER TABLE workflow_runs ADD COLUMN body_stage TEXT`;
});
