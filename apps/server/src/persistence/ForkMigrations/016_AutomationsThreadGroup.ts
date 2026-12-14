import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { AUTOMATIONS_THREAD_GROUP } from "../../orchestration-v2/threadGroups.ts";

const groupJson = JSON.stringify(AUTOMATIONS_THREAD_GROUP);

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_set(payload_json, '$.group', json(${groupJson}))
    WHERE deleted_at IS NULL
      AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.scheduledTaskId') IS NOT NULL
          AND json_extract(payload_json, '$.group') IS NULL
          AND json_extract(payload_json, '$.settledAt') IS NULL
          AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled'
          AND json_extract(payload_json, '$.forkedFrom') IS NULL
          AND json_extract(payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
          AND json_extract(payload_json, '$.lineage.sideChat') IS NOT 1
          AND json_extract(payload_json, '$.delegatedFrom') IS NULL
          AND json_extract(payload_json, '$.workflowRun') IS NULL
        ELSE 0 END
  `;
});
