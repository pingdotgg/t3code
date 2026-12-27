import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(projection_projects)
  `;
  if (!columns.some((column) => column.name === "created_as_new_project")) {
    yield* sql`
      ALTER TABLE projection_projects
      ADD COLUMN created_as_new_project INTEGER NOT NULL DEFAULT 0
    `;
  }
  yield* sql`
    UPDATE projection_projects
    SET created_as_new_project = 1
    WHERE project_id IN (
      SELECT stream_id FROM orchestration_events
      WHERE aggregate_kind = 'project'
        AND event_type = 'project.created'
        AND (
          command_id LIKE 'named-project:%'
          OR json_extract(payload_json, '$.createdAsNewProject') = 1
        )
    )
  `;
});
