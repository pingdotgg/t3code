import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { ISSUE_AUTOMATION_CANDIDATE_CONDITION } from "../../issue/issueAutomation.ts";
import { THREAD_AUTO_SETTLE_EVENT_CONDITION } from "../../orchestration-v2/threadOrganizationEvent.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS idx_orchestration_v2_threads_issue_automation
    ON orchestration_v2_projection_threads(thread_id)
    WHERE ${ISSUE_AUTOMATION_CANDIDATE_CONDITION}
  `);
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS idx_orchestration_events_thread_auto_settle
    ON orchestration_events(stream_id, sequence)
    WHERE ${THREAD_AUTO_SETTLE_EVENT_CONDITION}
  `);
});
