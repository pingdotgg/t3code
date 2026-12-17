import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE project_conversation_history (
   project_id TEXT PRIMARY KEY NOT NULL,
   history_json TEXT NOT NULL
 )`;
  yield* sql`CREATE TRIGGER clear_deleted_project_history
 AFTER UPDATE OF deleted_at ON projection_projects
 WHEN NEW.deleted_at IS NOT NULL BEGIN
   DELETE FROM project_conversation_history WHERE project_id=NEW.project_id;
 END`;
});
