import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The chat a new-thread task's latest fire started, and the linked machine it started on (NULL
// for this one), so the next fire can wait for it. A ledger repair can rerun fork migrations.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
  if (!columns.some((column) => column.name === "last_fire_thread_id")) {
    yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_fire_thread_id TEXT`;
  }
  if (!columns.some((column) => column.name === "last_fire_environment_id")) {
    yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_fire_environment_id TEXT`;
  }
});
