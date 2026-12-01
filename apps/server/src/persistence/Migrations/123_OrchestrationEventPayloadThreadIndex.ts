import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Legacy event payloads can name a thread other than the event's storage stream.
  yield* sql`
    CREATE INDEX idx_orchestration_events_payload_thread_sequence
    ON orchestration_events(json_extract(payload_json, '$.threadId'), sequence)
    WHERE json_valid(payload_json)
  `;
  // Readers can report incomplete history without scanning the excluded payloads.
  // The gateway integrity probe queries this exact expression; SQLite matches a
  // partial index only when the query predicate is identical.
  yield* sql`
    CREATE INDEX idx_orchestration_events_invalid_payload_sequence
    ON orchestration_events(sequence)
    WHERE NOT json_valid(payload_json)
  `;
});
