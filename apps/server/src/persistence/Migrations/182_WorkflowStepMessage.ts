import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The message an agent step is about to send, known before the turn it starts.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE workflow_steps ADD COLUMN message_id TEXT`;
});
