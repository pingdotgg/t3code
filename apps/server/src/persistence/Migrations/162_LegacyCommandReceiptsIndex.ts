import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Lets ProjectionMaintenance skip non-legacy command receipts during online and offline pruning.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_command_receipts_legacy_thread_idx
    ON orchestration_command_receipts(command_type)
    WHERE command_type = 'legacy'
      AND aggregate_kind = 'thread'
  `;
});
