import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS kin_client_builds (
    session_id TEXT PRIMARY KEY,
    surface TEXT NOT NULL,
    build TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS kin_client_builds_seen ON kin_client_builds(last_seen_at)`;
});
