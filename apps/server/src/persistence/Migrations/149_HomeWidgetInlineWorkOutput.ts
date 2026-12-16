import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Clients now draw t3_widget_set calls as a card, so their output ships with thread history.
  // Keep the predicate in step with ProjectionStore. The tool first shipped on 2026-12-15, and
  // updated_at is an ISO UTC string, so the date term skips older rows before LIKE reads their
  // payload. The date keeps one day of margin.
  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET inline_work_output = 1
    WHERE updated_at >= '2026-12-14' AND type = 'dynamic_tool' AND payload_json LIKE '%"toolName":"%t3_widget_set"%'
  `;
});
