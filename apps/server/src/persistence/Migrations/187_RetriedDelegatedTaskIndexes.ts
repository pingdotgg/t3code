import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { RETRYABLE_REMOTE_DELEGATED_TASK_CONDITION } from "../../orchestration-v2/remoteDelegatedTask.ts";

/**
 * Startup recovery skips results a Retry superseded, so the index carries the status and still
 * answers alone. The other index holds the few remote tasks it listens to for a Retry there.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_context_transfers_subagent_result_idx`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_context_transfers_subagent_result_idx
    ON orchestration_v2_projection_context_transfers(source_thread_id, target_thread_id, status)
    WHERE type = 'subagent_result'
  `;
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_remote_retryable_idx
    ON orchestration_v2_projection_subagents(thread_id, subagent_id)
    WHERE ${RETRYABLE_REMOTE_DELEGATED_TASK_CONDITION}
  `);
});
