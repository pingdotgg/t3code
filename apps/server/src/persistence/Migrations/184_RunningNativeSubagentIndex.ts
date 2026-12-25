import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Keep-awake finds the few running subagents here on every work event instead of scanning every
 * stored one. The predicate must match `KeepAwake`'s read.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_native_running_idx
    ON orchestration_v2_projection_subagents(thread_id)
    WHERE origin = 'provider_native' AND status IN ('pending', 'running')
  `;
});
