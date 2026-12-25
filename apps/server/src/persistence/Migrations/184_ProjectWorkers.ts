import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE projection_project_workers (
    project_id TEXT NOT NULL,
    coordinator_id TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    linked INTEGER NOT NULL,
    PRIMARY KEY (project_id, coordinator_id, environment_id, thread_id)
  ) WITHOUT ROWID`;
  yield* sql`ALTER TABLE orchestration_v2_projection_subagents ADD COLUMN overview_result TEXT`;
  yield* sql`CREATE INDEX projection_remote_worker_identity_idx ON orchestration_v2_projection_subagents(
    json_extract(payload_json, '$.remoteChild.environmentId'),
    json_extract(payload_json, '$.remoteChild.threadId'), thread_id
  ) WHERE origin = 'app_owned' AND child_thread_id IS NULL`;
});
