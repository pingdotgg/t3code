import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Current state of each A2UI surface an agent rendered in a thread, keyed as the agent names it.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE a2ui_surfaces (
      thread_id TEXT NOT NULL,
      surface_key TEXT NOT NULL,
      generation INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      status TEXT NOT NULL,
      state_json TEXT NOT NULL,
      submission_json TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, surface_key)
    )
  `;
});
