import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Thread reads use idx_orchestration_events_agent_stream_sequence, and pruning finds each
  // stream's newest event through the unique stream_version index.
  yield* sql`DROP INDEX IF EXISTS idx_orch_events_stream_sequence`;
  // Lookups always name a command, and streamed provider events have none.
  yield* sql`DROP INDEX IF EXISTS idx_orch_events_command_id`;
  yield* sql`
    CREATE INDEX idx_orch_events_command_id
    ON orchestration_events(command_id)
    WHERE command_id IS NOT NULL
  `;
});
