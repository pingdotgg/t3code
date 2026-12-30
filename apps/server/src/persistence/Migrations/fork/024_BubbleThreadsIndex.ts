import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Thread lists leave out the Tandem live session's bubbles. This index holds only those, so the
// lists learn which threads they are without parsing payloads, at no cost while there are none.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_bubble_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.kind') END = 'bubble'
  `;
});
