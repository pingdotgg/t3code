import type * as SqlClient from "effect/sql/SqlClient";

// Use with orchestration_v2_projection_runs AS run. The outbox owns outstanding checkpoint
// captures, including the gap between a provider finishing and the capture committing.
export const historyRunEligible = (sql: SqlClient.SqlClient, cutoff: string) => sql`
  run.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
  AND julianday(run.completed_at) <= julianday(${cutoff})
  AND EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads
    WHERE thread_id = run.thread_id AND deleted_at IS NULL
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_effect_outbox
    WHERE thread_id = run.thread_id AND status IN ('pending', 'running')
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_runtime_requests
    WHERE thread_id = run.thread_id AND status IN ('pending', 'waiting')
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_context_transfers
    WHERE (source_thread_id = run.thread_id OR target_thread_id = run.thread_id)
      AND status IN ('pending', 'running', 'waiting')
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_provider_threads AS provider
    WHERE provider.provider_thread_id = run.provider_thread_id
      AND CASE WHEN json_valid(provider.payload_json)
        THEN json_array_length(provider.payload_json, '$.pendingBackgroundTasks') > 0
        ELSE 1 END
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_run_attempts AS attempt
    WHERE attempt.run_id = run.run_id AND (
      attempt.thread_id <> run.thread_id
      OR attempt.status NOT IN ('completed','interrupted','failed','cancelled','superseded')
      OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_provider_turns AS turn
        WHERE turn.run_attempt_id = attempt.attempt_id
          AND turn.status IN ('pending','starting','running','waiting')
      )
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_subagents
    WHERE thread_id = run.thread_id AND run_id = run.run_id
      AND (status IN ('idle','pending','starting','running','waiting')
        OR completion_delivery_state IN ('pending','claimed'))
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_nodes INDEXED BY orchestration_v2_projection_nodes_live_idx
    WHERE thread_id = run.thread_id AND run_id = run.run_id
      AND status IN ('pending','starting','running','waiting') AND kind <> 'todo_list'
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_turn_items
    WHERE thread_id = run.thread_id AND run_id = run.run_id
      AND status IN ('pending','running','waiting')
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_messages WHERE run_id = run.run_id AND streaming = 1
  )
`;
