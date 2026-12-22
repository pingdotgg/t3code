import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Opening a thread reads its few live attempts, provider turns and checkpoints plus those of the
 * window's runs. Each seeks here; a thread index alone visits every row the thread ever wrote.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_run_attempts_live_idx
    ON orchestration_v2_projection_run_attempts(thread_id, root_node_id)
    WHERE status IN ('pending','starting','running','waiting')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_live_idx
    ON orchestration_v2_projection_provider_turns(thread_id, node_id)
    WHERE status IN ('starting','running','waiting')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_node_idx
    ON orchestration_v2_projection_provider_turns(node_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_checkpoints_live_idx
    ON orchestration_v2_projection_checkpoints(thread_id)
    WHERE status IN ('pending','capturing')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_checkpoints_baseline_idx
    ON orchestration_v2_projection_checkpoints(thread_id)
    WHERE run_id IS NULL AND ordinal_within_scope = 0 AND status = 'ready'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_checkpoints_latest_ready_idx
    ON orchestration_v2_projection_checkpoints(thread_id, app_run_ordinal)
    WHERE status = 'ready' AND app_run_ordinal IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_checkpoints_run_idx
    ON orchestration_v2_projection_checkpoints(run_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_checkpoints_node_idx
    ON orchestration_v2_projection_checkpoints(node_id)
  `;
});
