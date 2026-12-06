import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The event log can already be pruned, so leave earlier writes unordered.
  yield* sql`ALTER TABLE orchestration_v2_projection_messages ADD COLUMN event_sequence INTEGER`;
  yield* sql`ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN event_sequence INTEGER`;
});
