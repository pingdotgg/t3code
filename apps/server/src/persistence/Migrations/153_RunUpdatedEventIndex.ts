import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Codex usage looks up each attempt's first running run.updated event. Without this index
  // that reads every event of the thread, mostly streaming item updates.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_events_v2_run_updated_idx
    ON orchestration_events(stream_id, sequence)
    WHERE application_event_version = 2
      AND aggregate_kind = 'thread'
      AND event_type = 'run.updated'
  `;
});
