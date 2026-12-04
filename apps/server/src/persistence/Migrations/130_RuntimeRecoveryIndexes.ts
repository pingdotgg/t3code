import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// ProjectionStore.getRecoveryThreadIds("runtime") gates startup. Without these its live-session,
// active provider-thread and native-subagent arms scan whole tables, which takes minutes
// from a cold cache on a large database. Keep each WHERE spelled as that query's.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_sessions_live_idx
    ON orchestration_v2_projection_provider_sessions(provider_session_id, thread_id)
    WHERE status NOT IN ('stopped', 'error')
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_sessions_extension_error_idx
    ON orchestration_v2_projection_provider_sessions(provider_session_id)
    WHERE status = 'error' AND CASE WHEN json_valid(payload_json)
      THEN json_array_length(payload_json, '$.extensionStatuses') > 0
      ELSE 0 END
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_threads_active_idx
    ON orchestration_v2_projection_provider_threads(provider_thread_id, thread_id, owner_node_id)
    WHERE status = 'active'
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_subagents_live_native_idx
    ON orchestration_v2_projection_subagents(thread_id)
    WHERE origin = 'provider_native' AND status IN ('pending', 'running', 'waiting')
  `;
});
