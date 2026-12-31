import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// AUTOINCREMENT never hands out a revision twice, even after the newest draft is deleted.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE composer_drafts (
      revision INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL UNIQUE,
      text TEXT NOT NULL,
      new_chat_json TEXT
    )
  `;
});
