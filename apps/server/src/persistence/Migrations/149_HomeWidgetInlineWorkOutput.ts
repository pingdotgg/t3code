import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Clients now draw t3_widget_set calls as a card, so their output ships with thread history.
  // Keep the predicate in step with ProjectionStore. The tool first shipped on 2026-12-15 (UTC);
  // updated_at is an ISO UTC string, so the date and inline terms skip older or already-inline rows
  // before LIKE reads their payload. An earlier date read weeks of tool output on busy databases.
  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET inline_work_output = 1
    WHERE updated_at >= '2026-12-15' AND type = 'dynamic_tool' AND inline_work_output = 0
      AND payload_json LIKE '%"toolName":"%t3_widget_set"%'
  `;
});
