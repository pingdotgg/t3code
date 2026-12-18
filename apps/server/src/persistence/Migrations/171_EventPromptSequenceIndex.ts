import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Serves ProjectionMaintenance.readPromptReferences and offline event pruning without
  // full-scanning orchestration_events payloads.
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orchestration_events_prompt_sequence
    ON orchestration_events(
      sequence,
      CASE
        WHEN json_type(payload_json, '$.promptSequence') = 'integer'
          THEN json_extract(payload_json, '$.promptSequence')
      END
    )
    WHERE event_type IN ('subagent.updated', 'turn-item.updated')
      AND json_type(payload_json, '$.promptSequence') = 'integer'
  `;
});
