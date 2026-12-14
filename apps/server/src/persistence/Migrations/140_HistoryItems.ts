import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE history_items (
      block_id INTEGER NOT NULL REFERENCES history_blocks(block_id) ON DELETE CASCADE,
      row_index INTEGER NOT NULL,
      turn_item_id TEXT NOT NULL UNIQUE,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      node_id TEXT,
      parent_item_id TEXT,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      inline_work_output INTEGER NOT NULL,
      payload_bytes INTEGER NOT NULL,
      output_bytes INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (block_id, row_index)
    ) STRICT, WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX history_items_thread ON history_items(thread_id, ordinal, turn_item_id)`;
  yield* sql`CREATE INDEX history_items_run ON history_items(run_id, ordinal)`;
  yield* sql`CREATE INDEX history_items_node ON history_items(node_id) WHERE node_id IS NOT NULL`;

  // A foreign key validates the block ID, but a cascade must never retire another family's keys.
  yield* sql`
    CREATE TRIGGER history_block_delete_family BEFORE DELETE ON history_blocks
    WHEN (old.family <> 'items' AND EXISTS (SELECT 1 FROM history_items WHERE block_id = old.block_id))
      OR (old.family <> 'nodes' AND EXISTS (SELECT 1 FROM history_node_groups WHERE block_id = old.block_id))
    BEGIN
      SELECT RAISE(ABORT, 'history block has lookups from another family');
    END
  `;

  // Position counts and offsets must stay on covering indexes in both tables.
  yield* sql`
    CREATE VIEW timeline_keys AS
      SELECT thread_id, ordinal, turn_item_id FROM orchestration_v2_projection_turn_items
      UNION ALL
      SELECT thread_id, ordinal, turn_item_id FROM history_items
  `;

  // Match both arms’ column affinities so SQLite can push key lookups through joins.
  // Packed payload_json contains just the fields used to fold work. Read the original
  // with readItemPayloads before decoding, exporting or comparing an item.
  yield* sql`
    CREATE VIEW timeline_items AS
      SELECT turn_item_id, thread_id, run_id, node_id, parent_item_id, ordinal, type, status,
        inline_work_output, payload_json, CAST(NULL AS INTEGER) AS block_id, CAST(NULL AS INTEGER) AS row_index,
        CAST(octet_length(payload_json) AS INTEGER) AS payload_bytes
      FROM orchestration_v2_projection_turn_items
      UNION ALL
      SELECT turn_item_id, thread_id, run_id, node_id, parent_item_id, ordinal, type, status,
        inline_work_output, payload_json, block_id, row_index, payload_bytes
      FROM history_items
  `;

  // A progress batch must roll back before it can retry a packed key on the late-write path.
  for (const [target, other] of [
    ["orchestration_v2_projection_turn_items", "history_items"],
    ["history_items", "orchestration_v2_projection_turn_items"],
  ] as const) {
    for (const operation of ["INSERT", "UPDATE OF turn_item_id"] as const) {
      const name = `${target}_unique_${operation === "INSERT" ? "insert" : "update"}`;
      yield* sql`
        CREATE TRIGGER ${sql(name)} BEFORE ${sql.literal(operation)} ON ${sql(target)}
        WHEN EXISTS (SELECT 1 FROM ${sql(other)} WHERE turn_item_id = new.turn_item_id)
        BEGIN
          SELECT RAISE(ABORT, 'turn item already stored');
        END
      `;
    }
  }

  // Feed the same per-run counts as migration 85. Migration 102 maintains thread totals
  // from these, except when the run itself appears or disappears.
  yield* sql`
    CREATE TRIGGER history_items_insert AFTER INSERT ON history_items
    BEGIN
      INSERT INTO orchestration_v2_projection_turn_item_counts (thread_id, run_key, item_count)
      VALUES (new.thread_id, new.run_id, 1)
      ON CONFLICT (thread_id, run_key) DO UPDATE SET item_count = item_count + 1;
    END
  `;
  yield* sql`
    CREATE TRIGGER history_items_delete AFTER DELETE ON history_items
    BEGIN
      UPDATE orchestration_v2_projection_turn_item_counts SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND run_key = old.run_id;
      DELETE FROM orchestration_v2_projection_turn_item_counts
      WHERE thread_id = old.thread_id AND run_key = old.run_id AND item_count <= 0;
    END
  `;
  yield* sql`
    CREATE TRIGGER history_items_run_insert AFTER INSERT ON orchestration_v2_projection_runs
    BEGIN
      INSERT INTO orchestration_v2_projection_thread_item_counts (thread_id, item_count)
      SELECT thread_id, COUNT(*) FROM history_items WHERE run_id = new.run_id GROUP BY thread_id
      ON CONFLICT (thread_id) DO UPDATE SET item_count = item_count + excluded.item_count;
    END
  `;
  yield* sql`
    CREATE TRIGGER history_items_run_delete AFTER DELETE ON orchestration_v2_projection_runs
    BEGIN
      UPDATE orchestration_v2_projection_thread_item_counts SET item_count = item_count - (
        SELECT COUNT(*) FROM history_items item WHERE item.run_id = old.run_id
          AND item.thread_id = orchestration_v2_projection_thread_item_counts.thread_id
      )
      WHERE thread_id IN (SELECT thread_id FROM history_items WHERE run_id = old.run_id);
      DELETE FROM orchestration_v2_projection_thread_item_counts
      WHERE item_count <= 0 AND thread_id IN (SELECT thread_id FROM history_items WHERE run_id = old.run_id);
    END
  `;
});
