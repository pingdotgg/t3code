import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Stored handoffs reach megabytes each. This holds the small record a thread window sends, so an
 * open never reads them. The expression must match `ProjectionStore`'s window read.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_context_handoffs_window_idx
    ON orchestration_v2_projection_context_handoffs(
      thread_id,
      status,
      context_handoff_id,
      CASE WHEN json_valid(payload_json) THEN json_replace(
        json_remove(payload_json, '$.history', '$.delivery.omittedItemIds', '$.delivery.runId'),
        '$.summaryText', '', '$.delivery.itemIds', json('[]')
      ) END
    )
  `;
});
