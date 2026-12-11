import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A delegated task's launch in a linked environment, written before it is sent. The row is
  // the claim on the launch: of the callers that ask for it at once, the one whose row is kept
  // sends it. A row that outlives its request is asked again under the same key, and a keyed
  // one holds its key for its parent thread and environment until its task ends.
  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_delegation_launches (
      task_id TEXT PRIMARY KEY,
      parent_thread_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      client_request_id TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_peer_delegation_launches_key
    ON peer_delegation_launches (parent_thread_id, environment_id, client_request_id)
  `;
});
