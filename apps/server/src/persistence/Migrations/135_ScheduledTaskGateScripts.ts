import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN gate_script TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN gate_timeout_seconds INTEGER`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN gate_state_json TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN gate_generation INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_gate_outcome TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_gate_output_preview TEXT`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN gate_skipped_count INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE scheduled_task_webhook_pending ADD COLUMN dispatch_prompt TEXT`;
  yield* sql`ALTER TABLE scheduled_task_webhook_pending ADD COLUMN gate_outcome_json TEXT`;
});
