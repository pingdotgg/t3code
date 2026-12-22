import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Keep the partial-index predicate identical to unsettledSubagentRowids in ProjectionStore.ts.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_unsettled_idx
    ON orchestration_v2_projection_subagents(thread_id)
    WHERE NOT (
      status IN ('completed', 'failed', 'cancelled', 'interrupted')
      AND COALESCE(completion_delivery_state, '') IN ('acknowledged', 'delivered', 'disposed')
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_thread_run_idx
    ON orchestration_v2_projection_subagents(thread_id, run_id)
  `;
});
