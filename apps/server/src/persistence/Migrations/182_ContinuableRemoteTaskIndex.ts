import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  CONTINUABLE_REMOTE_DELEGATED_TASK,
  REMOTE_DELEGATED_TASK_COMPLETED_AT,
} from "../../orchestration-v2/remoteDelegatedTask.ts";

/** Startup seeks the remote tasks that finished lately, past the thousands automations finish. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_continuable_idx
    ON orchestration_v2_projection_subagents(${REMOTE_DELEGATED_TASK_COMPLETED_AT})
    WHERE ${CONTINUABLE_REMOTE_DELEGATED_TASK}
  `);
});
