import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { REMOTE_DELEGATED_TASK_CONDITION } from "../../orchestration-v2/remoteDelegatedTask.ts";

/**
 * The active shell index and startup recovery find remote delegated tasks without parsing the
 * payload of every one. Automations keep thousands of finished ones.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_remote_idx
    ON orchestration_v2_projection_subagents(thread_id)
    WHERE ${REMOTE_DELEGATED_TASK_CONDITION}
  `);
});
