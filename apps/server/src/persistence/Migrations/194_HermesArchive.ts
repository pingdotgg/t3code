import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Imported records never enter the orchestration event stream, provider sessions or tool registry.
  yield* sql`
    CREATE TABLE hermes_archive (
      profile_id TEXT NOT NULL REFERENCES workspace_profiles(id) ON DELETE RESTRICT,
      kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      body TEXT NOT NULL,
      recorded_at REAL,
      PRIMARY KEY(profile_id, kind, source_id)
    )
  `;
});
