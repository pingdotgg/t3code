import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // No foreign key: `put` replaces an item by deleting its row, and its threads stay tied.
  yield* sql`
    CREATE TABLE work_threads (
      item_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      how TEXT NOT NULL CHECK (how IN ('filed', 'worked_on', 'handed')),
      by_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (item_id, environment_id, thread_id)
    )
  `;
  yield* sql`CREATE INDEX work_threads_thread ON work_threads (environment_id, thread_id)`;
});
