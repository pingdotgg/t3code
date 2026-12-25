import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // thread_id and project_id name where an artifact came from. Neither is a foreign key: the
  // artifact has to outlive both.
  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_artifacts (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      thread_id TEXT,
      project_id TEXT,
      source_path TEXT,
      latest_version INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS t4_artifacts_updated_idx ON t4_artifacts(updated_at DESC, id DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS t4_artifacts_thread_idx ON t4_artifacts(thread_id, updated_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_artifact_versions (
      artifact_id TEXT NOT NULL REFERENCES t4_artifacts(id),
      version INTEGER NOT NULL,
      attachment_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      author TEXT NOT NULL CHECK (author IN ('agent', 'user')),
      note TEXT,
      edit_id TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (artifact_id, version)
    )
  `;
});
