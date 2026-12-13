import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS project_library_items (
      id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      origin TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT,
      file_path TEXT,
      url TEXT,
      environment_id TEXT,
      thread_id TEXT,
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_project_library_project_updated
    ON project_library_items (project_id, updated_at DESC)
  `;
});
