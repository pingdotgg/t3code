import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS meituan_external_status_cache (
      kind TEXT NOT NULL,
      canonical_key TEXT NOT NULL,
      state TEXT NOT NULL,
      is_terminal INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL,
      fetched_at INTEGER NOT NULL,
      last_accessed_at INTEGER NOT NULL,
      PRIMARY KEY (kind, canonical_key)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS meituan_external_status_cache_last_accessed_idx
      ON meituan_external_status_cache (last_accessed_at)
  `;
});
