import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Recovery can reuse a provider thread. Match the native session saved on each
// completed root attempt, and reject superseded attempts and rolled-back runs.
export const compactedToolOutput = Effect.fn("ProjectionMaintenance.compactedToolOutput")(
  function* (threadId: string) {
    const sql = yield* SqlClient.SqlClient;
    const completedRoots = sql`
      SELECT turn.provider_turn_id, turn.provider_thread_id, turn.node_id, turn.ordinal,
             turn.started_at, turn.completed_at, run.run_id, run.ordinal AS run_ordinal, run.provider_instance_id,
             json_extract(attempt.payload_json, '$.nativeThreadId') AS native_id
      FROM orchestration_v2_projection_provider_turns AS turn
      JOIN orchestration_v2_projection_run_attempts AS attempt ON attempt.attempt_id = turn.run_attempt_id
      JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
      WHERE turn.thread_id = ${threadId} AND turn.status = 'completed'
        AND turn.node_id = attempt.root_node_id AND turn.provider_thread_id = attempt.provider_thread_id
        AND attempt.status = 'completed' AND attempt.thread_id = turn.thread_id
        AND run.status = 'completed' AND run.thread_id = turn.thread_id
        AND run.provider_thread_id = turn.provider_thread_id AND run.provider_instance_id = attempt.provider_instance_id
        AND json_valid(run.payload_json) AND json_valid(attempt.payload_json)
        AND json_extract(run.payload_json, '$.activeAttemptId') = attempt.attempt_id
    `;
    const [cut] = yield* sql<{
      readonly provider_thread_id: string;
      readonly provider_instance_id: string;
      readonly native_id: string;
      readonly ordinal: number;
      readonly run_ordinal: number;
      readonly started_at: string;
    }>`
      SELECT root.provider_thread_id, root.provider_instance_id, root.native_id,
             root.ordinal, root.run_ordinal, root.started_at
      FROM orchestration_v2_projection_threads AS thread
      JOIN orchestration_v2_projection_provider_threads AS active
        ON active.provider_thread_id = thread.active_provider_thread_id
      JOIN orchestration_v2_projection_turn_items AS boundary ON boundary.thread_id = thread.thread_id
      JOIN (${completedRoots}) AS root
        ON root.provider_turn_id = boundary.provider_turn_id AND root.run_id = boundary.run_id
      WHERE thread.thread_id = ${threadId}
        AND boundary.type = 'compaction' AND boundary.status = 'completed'
        AND boundary.parent_item_id IS NULL AND json_valid(boundary.payload_json)
        AND boundary.provider_thread_id = active.provider_thread_id AND boundary.node_id = root.node_id
        AND root.provider_thread_id = active.provider_thread_id AND root.provider_instance_id = thread.provider_instance_id
        AND active.thread_id = thread.thread_id AND active.provider_instance_id = thread.provider_instance_id
        AND active.owner_node_id IS NULL AND json_valid(active.payload_json)
        AND root.native_id = json_extract(active.payload_json, '$.nativeThreadRef.nativeId')
        AND root.native_id = json_extract(boundary.payload_json, '$.compactedNativeThreadId')
        AND root.started_at IS NOT NULL
        -- Rewinding to /compact can resume before it. The next turn clears the pinned
        -- head, but the discarded runs still show that the boundary may no longer apply.
        AND json_extract(active.payload_json, '$.nativeConversationHeadRef') IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS later
          WHERE later.thread_id = thread.thread_id AND later.status = 'rolled_back'
            AND later.ordinal > root.run_ordinal
        )
      ORDER BY root.ordinal DESC LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);
    if (cut === undefined) return undefined;
    // Keep the entire compaction turn, and late results from older turns.
    return sql`
      item.provider_thread_id = ${cut.provider_thread_id} AND item.parent_item_id IS NULL
      AND item.updated_at < ${cut.started_at}
      AND EXISTS (
        SELECT 1 FROM (${completedRoots}) AS source
        WHERE source.provider_turn_id = item.provider_turn_id AND source.run_id = item.run_id
          AND source.provider_thread_id = item.provider_thread_id AND source.native_id = ${cut.native_id}
          AND source.provider_instance_id = ${cut.provider_instance_id}
          AND item.updated_at <= source.completed_at
          AND source.ordinal < ${cut.ordinal} AND source.run_ordinal < ${cut.run_ordinal}
          AND source.completed_at < ${cut.started_at}
      )
    `;
  },
);
