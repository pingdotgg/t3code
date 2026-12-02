import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Every streamed provider event pays one write per index. Agent streams are read through
  // idx_orchestration_events_agent_stream_sequence and stream heads through the unique
  // stream_version index, so the general stream/sequence index has no reader left.
  yield* sql`DROP INDEX IF EXISTS idx_orch_events_stream_sequence`;
  // Provider events carry no command id; command lookups only ever ask for a non-null one.
  yield* sql`DROP INDEX IF EXISTS idx_orch_events_command_id`;
  yield* sql`
    CREATE INDEX idx_orch_events_command_id
    ON orchestration_events(command_id)
    WHERE command_id IS NOT NULL
  `;
});
