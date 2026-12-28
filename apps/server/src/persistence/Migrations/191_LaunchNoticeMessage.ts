import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The message a `t3_thread_send` notice follows; null for a launch.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE launch_notices ADD COLUMN message_id TEXT`;
});
