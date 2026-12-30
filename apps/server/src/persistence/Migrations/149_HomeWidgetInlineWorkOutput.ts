import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Clients now draw dume_widget_set calls as a card, so their output ships with thread history.
  // Keep the predicate in step with ProjectionStore. The tool first shipped on 2026-12-15 (UTC).
  // Each item event also moves its thread's updated_at, so the thread term finds candidates by index.
  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET inline_work_output = 1
    WHERE thread_id IN (
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE updated_at >= '2026-12-15'
      )
      AND updated_at >= '2026-12-15' AND type = 'dynamic_tool' AND inline_work_output = 0
      AND payload_json LIKE '%"toolName":"%dume_widget_set"%'
  `;
});
