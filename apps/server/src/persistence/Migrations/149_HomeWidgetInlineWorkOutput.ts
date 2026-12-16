import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Clients now draw t3_widget_set calls as a card, so their output ships with thread history.
  // Keep the predicate in step with ProjectionStore.
  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET inline_work_output = 1
    WHERE type = 'dynamic_tool' AND payload_json LIKE '%"toolName":"%t3_widget_set"%'
  `;
});
