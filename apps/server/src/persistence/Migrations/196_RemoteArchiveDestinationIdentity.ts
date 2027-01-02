import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE orchestration_v2_remote_archives ADD COLUMN url TEXT`;
  yield* sql`ALTER TABLE orchestration_v2_remote_archives ADD COLUMN username TEXT`;
  yield* sql`ALTER TABLE orchestration_v2_remote_archives ADD COLUMN cleanup_paths_json TEXT`;
  yield* sql`
    ALTER TABLE orchestration_v2_remote_archives
    ADD COLUMN worktree_included INTEGER NOT NULL DEFAULT 0
  `;
});
