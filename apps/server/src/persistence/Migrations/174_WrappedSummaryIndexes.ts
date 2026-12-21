import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_wrapped_idx
    ON orchestration_v2_projection_runs(requested_at, completed_at, thread_id, status)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_turns_wrapped_idx
    ON orchestration_v2_projection_provider_turns(started_at, completed_at)
    WHERE started_at IS NOT NULL AND completed_at IS NOT NULL
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_wrapped_idx
    ON orchestration_v2_projection_threads(created_at, deleted_at, thread_id, project_id, runtime_mode, interaction_mode)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_context_transfers_wrapped_idx
    ON orchestration_v2_projection_context_transfers(updated_at, type)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runtime_requests_wrapped_idx
    ON orchestration_v2_projection_runtime_requests(created_at, status, kind)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_checkpoints_wrapped_idx
    ON orchestration_v2_projection_checkpoints(captured_at)
    WHERE status = 'ready'
  `;
});
