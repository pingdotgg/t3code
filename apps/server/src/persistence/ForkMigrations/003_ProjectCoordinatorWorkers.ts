import { type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isProjectCoordinatorThread } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (
    !(yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'orchestration_v2_projection_threads'`)
      .length
  )
    return;
  const coordinators = yield* sql<{ thread_id: ThreadId; project_id: ProjectId }>`
    SELECT thread_id, project_id FROM orchestration_v2_projection_threads
    WHERE thread_id GLOB 'project-coordinator.*'
  `;
  for (const coordinator of coordinators) {
    if (!isProjectCoordinatorThread(coordinator.project_id, coordinator.thread_id)) continue;
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pinnedAt', created_at)
      WHERE thread_id = ${coordinator.thread_id}
        AND archived_at IS NULL AND deleted_at IS NULL
        AND json_type(payload_json, '$.pinnedAt') IS NULL
        AND json_extract(payload_json, '$.snoozedUntil') IS NULL
        AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled'
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.projectCoordinatorThreadId', ${coordinator.thread_id})
      WHERE project_id = ${coordinator.project_id}
        AND json_extract(payload_json, '$.projectCoordinatorThreadId') IS NULL
        AND thread_id IN (
          SELECT json_extract(payload_json, '$.targetThreadId')
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${coordinator.thread_id} AND type = 'thread_created'
        )
    `;
  }
});
