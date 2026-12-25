import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE projection_projects ADD COLUMN coordinator_json TEXT`;
  yield* sql`CREATE INDEX projection_projects_coordinator_idx ON projection_projects(json_extract(coordinator_json, '$.threadId')) WHERE coordinator_json IS NOT NULL`;
  yield* sql`CREATE INDEX projection_worker_page_idx ON orchestration_v2_projection_subagents(
    thread_id, (status IN ('pending','running','waiting')) DESC, updated_at DESC, subagent_id DESC
  ) WHERE origin = 'app_owned'`;
  yield* sql`CREATE INDEX projection_worker_identity_idx ON orchestration_v2_projection_subagents(
    thread_id, ifnull(json_extract(payload_json,'$.remoteChild.environmentId'), ''),
    coalesce(child_thread_id,json_extract(payload_json,'$.remoteChild.threadId')),
    (status = 'waiting') DESC, (status IN ('pending','running')) DESC, updated_at DESC, subagent_id DESC
  ) WHERE origin = 'app_owned'`;
});
