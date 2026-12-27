import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE profile_memory_entries (
      id TEXT PRIMARY KEY NOT NULL,
      profile_id TEXT NOT NULL REFERENCES workspace_profiles(id) ON DELETE RESTRICT,
      text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 4096),
      normalized_text TEXT NOT NULL,
      source_thread_id TEXT NOT NULL,
      source_message_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(profile_id, normalized_text),
      UNIQUE(profile_id, source_thread_id, source_message_id)
    )
  `;
  yield* sql`
    CREATE INDEX profile_memory_recent ON profile_memory_entries(profile_id, updated_at DESC, id)
  `;
});
