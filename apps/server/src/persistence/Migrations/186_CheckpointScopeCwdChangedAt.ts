import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// A thread keeps one root scope across folders, so its row only names the latest. This is when
// that last changed: a checkpoint from before it holds another folder's files.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE orchestration_v2_projection_checkpoint_scopes ADD COLUMN cwd_changed_at TEXT`;
});
