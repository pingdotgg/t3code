import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Rows hold payloads inline, so thread windows read these indexes instead of rows.
  // Every row has a turn_item_id; only queries that state it can use the window index.
  // Its expressions must match ProjectionStore's turn fold text, or SQLite reads rows.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_window_idx
    ON orchestration_v2_projection_turn_items(
      thread_id, ordinal, turn_item_id, run_id, node_id, type, status, inline_work_output,
      parent_item_id,
      (CASE WHEN type = 'dynamic_tool' AND json_valid(payload_json)
        THEN json_extract(payload_json, '$.toolName') END),
      (CASE WHEN type = 'command_execution' AND json_valid(payload_json)
        AND json_extract(payload_json, '$.input') = 'Preparing workspace' THEN 1 ELSE 0 END)
    )
    WHERE turn_item_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_run_marker_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id, type, status, parent_item_id)
    WHERE type IN ('run_interrupt_request', 'run_interrupt_result', 'error')
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_nodes_root_idx
    ON orchestration_v2_projection_nodes(node_id, root_node_id)
  `;
});
