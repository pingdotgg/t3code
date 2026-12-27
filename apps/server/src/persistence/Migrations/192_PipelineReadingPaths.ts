import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE pipeline_reading_paths (
      target_key TEXT PRIMARY KEY NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('local', 'pr')),
      title TEXT NOT NULL,
      project_id TEXT,
      repo_path TEXT,
      repo_slug TEXT,
      pull_number INTEGER,
      base_ref TEXT NOT NULL,
      head_ref TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      observed_sha TEXT NOT NULL,
      version_json TEXT NOT NULL CHECK (json_valid(version_json)),
      read_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(read_json)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (
        (kind = 'local' AND project_id IS NOT NULL AND repo_path IS NOT NULL AND pull_number IS NULL)
        OR (kind = 'pr' AND repo_slug IS NOT NULL AND pull_number IS NOT NULL AND pull_number > 0)
      )
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX pipeline_reading_paths_project ON pipeline_reading_paths(project_id, updated_at DESC)`;
  yield* sql`CREATE INDEX pipeline_reading_paths_updated ON pipeline_reading_paths(updated_at DESC)`;
});
