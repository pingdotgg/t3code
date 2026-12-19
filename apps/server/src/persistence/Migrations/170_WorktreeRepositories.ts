import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Records the owning repository for single-repo worktrees created in a project's tracked Git folder.
  yield* sql`
    CREATE TABLE IF NOT EXISTS worktree_repositories (
      worktree_path TEXT PRIMARY KEY,
      real_worktree_path TEXT NOT NULL,
      project_id TEXT NOT NULL,
      project_root TEXT NOT NULL,
      repository_path TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_worktree_repositories_real_path
    ON worktree_repositories (real_worktree_path)
  `;
});
