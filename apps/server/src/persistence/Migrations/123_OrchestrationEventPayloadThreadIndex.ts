import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Legacy event payloads can name a thread other than the event's storage stream.
  yield* sql`
    CREATE INDEX idx_orchestration_events_payload_thread_sequence
    ON orchestration_events(json_extract(payload_json, '$.threadId'), sequence)
  `;
});
