import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Whether a scheduled task's new chats start on the least busy linked machine. A ledger repair can
// rerun fork migrations, so the column is added only once.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
  if (columns.some((column) => column.name === "load_balance")) return;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN load_balance INTEGER NOT NULL DEFAULT 0`;
});
