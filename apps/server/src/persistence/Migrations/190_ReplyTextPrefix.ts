import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE orchestration_events ADD COLUMN text_prefix_sequence INTEGER`;
  yield* sql`ALTER TABLE orchestration_events ADD COLUMN restored_payload_bytes INTEGER`;
});
