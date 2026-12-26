import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { REMOTE_DELEGATED_TASK_CONDITION } from "../../orchestration-v2/remoteDelegatedTask.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_remote_child_idx
    ON orchestration_v2_projection_subagents(
      thread_id,
      json_extract(payload_json, '$.remoteChild.environmentId'),
      json_extract(payload_json, '$.remoteChild.threadId'),
      json_extract(payload_json, '$.remoteResultRunId'),
      json_extract(payload_json, '$.completionDelivery.sharedRemoteResult')
    ) WHERE ${REMOTE_DELEGATED_TASK_CONDITION}
  `);
  // Result lookups always name the remote child as well.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_subagents_remote_result_idx`;
});
