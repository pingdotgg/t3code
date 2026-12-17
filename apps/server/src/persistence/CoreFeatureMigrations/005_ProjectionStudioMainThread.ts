import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Cue Studios are backed by a project whose studio_main_thread_id names its
// persistent lead chat thread; plain coding projects leave it NULL.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projectColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(projection_projects)
  `;
  if (!projectColumns.some((column) => column.name === "studio_main_thread_id")) {
    yield* sql`
      ALTER TABLE projection_projects
      ADD COLUMN studio_main_thread_id TEXT
    `;
  }
});
