import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_widgets (
      widget_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      linked_thread_id TEXT,
      widget_json TEXT NOT NULL,
      source_path TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS thread_widgets_thread_idx ON thread_widgets(thread_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS thread_widgets_linked_thread_idx ON thread_widgets(linked_thread_id)
  `;
});
