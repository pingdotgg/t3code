import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE orchestration_v2_projection_threads ADD COLUMN last_sequence INTEGER NOT NULL DEFAULT 0`;
  yield* sql`
    UPDATE orchestration_v2_projection_threads SET last_sequence = COALESCE((
      SELECT MAX(sequence) FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
      WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        AND stream_id = orchestration_v2_projection_threads.thread_id
    ), 0)
  `;

  yield* sql`DROP TABLE orchestration_v2_turn_item_positions`;
});
