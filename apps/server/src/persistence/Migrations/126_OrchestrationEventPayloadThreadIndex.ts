import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The downstream Macs Connect event-log reader pages by payload thread ID.
  // Legacy payloads can name a thread other than the event's storage stream.
  yield* sql`
    CREATE INDEX idx_orchestration_events_payload_thread_sequence
    ON orchestration_events(json_extract(payload_json, '$.threadId'), sequence)
    WHERE json_valid(payload_json)
  `;
  // The same reader probes for malformed payloads to report incomplete history.
  // Its predicate matches the partial index so the probe can use it.
  yield* sql`
    CREATE INDEX idx_orchestration_events_invalid_payload_sequence
    ON orchestration_events(sequence)
    WHERE NOT json_valid(payload_json)
  `;
});
