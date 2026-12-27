// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS swarms (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    status TEXT NOT NULL,
    snapshot TEXT NOT NULL CHECK(json_valid(snapshot))
  ) STRICT`;
  yield* sql`CREATE INDEX IF NOT EXISTS swarms_thread ON swarms(thread_id)`;
});
