import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Siblings share the same parent and attempt. Window reads need both before loading any bodies.
  yield* sql`
    CREATE TABLE history_node_groups (
      block_id INTEGER PRIMARY KEY REFERENCES history_blocks(block_id) ON DELETE CASCADE,
      parent_node_id TEXT,
      root_node_id TEXT NOT NULL
    ) STRICT
  `;
  yield* sql`
    CREATE TABLE history_nodes (
      block_id INTEGER NOT NULL REFERENCES history_node_groups(block_id) ON DELETE CASCADE,
      row_index INTEGER NOT NULL,
      node_id TEXT NOT NULL UNIQUE,
      started_at TEXT,
      PRIMARY KEY(block_id, row_index)
    ) STRICT, WITHOUT ROWID
  `;
});
