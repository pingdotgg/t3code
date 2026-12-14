import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Thread windows walk a thread's items; rows hold payloads inline, so each table seek
  // is a disk read on a cold open. These indexes carry what the window reads.
  // Every row has a turn_item_id: the partial predicate keeps queries that never state
  // it on the indexes they use today.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_turn_items_window_idx
    ON orchestration_v2_projection_turn_items(
      thread_id, ordinal, turn_item_id, run_id, node_id, type, status, inline_work_output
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
