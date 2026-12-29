import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // V2 sequence queries use idx_orchestration_events_application_high_water, so the full
  // (application_event_version, sequence) index only duplicated writes on every V2 event.
  // Keep a partial index solely for legacy V1 rows so pruning stays indexed with zero V2 writes.
  yield* sql`DROP INDEX IF EXISTS idx_orchestration_events_application_sequence`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orchestration_events_legacy_v1_sequence
    ON orchestration_events(application_event_version, sequence)
    WHERE application_event_version = 1
  `;
});
