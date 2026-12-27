import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// A row with text_prefix_sequence stores only the end of its text; the start is in that earlier
// event of the same thread. restored_payload_bytes is the size of the whole payload.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE orchestration_events ADD COLUMN text_prefix_sequence INTEGER`;
  yield* sql`ALTER TABLE orchestration_events ADD COLUMN restored_payload_bytes INTEGER`;
});
