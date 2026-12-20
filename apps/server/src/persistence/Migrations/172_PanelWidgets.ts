import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS panel_widgets (
      project_id TEXT NOT NULL,
      widget_id TEXT NOT NULL,
      title TEXT NOT NULL,
      html TEXT NOT NULL,
      refresh_path TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, widget_id)
    )
  `;
});
