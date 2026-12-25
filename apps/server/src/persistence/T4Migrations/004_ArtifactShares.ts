import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // One public link per artifact. share_id is no secret: a link also carries a signature made from
  // it with a key kept outside the database. title and version are what the owner chose to show.
  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_artifact_shares (
      artifact_id TEXT PRIMARY KEY REFERENCES t4_artifacts(id),
      share_id TEXT NOT NULL UNIQUE,
      host TEXT NOT NULL,
      title TEXT NOT NULL,
      version INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )
  `;
});
