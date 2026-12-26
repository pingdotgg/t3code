import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Lets StorageCleanup's worktree sweep read only deleted threads that still name a worktree,
  // instead of scanning and decoding every tombstone.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_deleted_worktree_idx
    ON orchestration_v2_projection_threads(project_id)
    WHERE deleted_at IS NOT NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END IS NOT NULL
  `;
});
