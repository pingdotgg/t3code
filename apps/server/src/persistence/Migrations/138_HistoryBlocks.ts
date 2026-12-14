import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE history_blocks (
      block_id INTEGER PRIMARY KEY AUTOINCREMENT,
      family TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      version INTEGER NOT NULL,
      codec TEXT NOT NULL,
      row_count INTEGER NOT NULL,
      raw_bytes INTEGER NOT NULL,
      compressed_bytes INTEGER NOT NULL,
      checksum BLOB NOT NULL,
      payload BLOB NOT NULL
    ) STRICT
  `;
  yield* sql`CREATE INDEX history_blocks_thread_idx ON history_blocks(thread_id, family, run_id)`;
  yield* sql`
    CREATE TABLE history_packing_progress (
      family TEXT PRIMARY KEY,
      cursor TEXT NOT NULL
    ) STRICT
  `;
});
