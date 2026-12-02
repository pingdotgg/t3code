import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// What a linked environment's threads last showed through the link, kept by the environment
// holding the link so they still open while that machine is stopped or gone.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_linked_thread_snapshots (
      environment_id TEXT NOT NULL
        REFERENCES peer_environment_links (environment_id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      snapshot_sequence INTEGER NOT NULL,
      item_json TEXT NOT NULL,
      PRIMARY KEY (environment_id, thread_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_linked_thread_events (
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      item_json TEXT NOT NULL,
      PRIMARY KEY (environment_id, thread_id, sequence),
      FOREIGN KEY (environment_id, thread_id)
        REFERENCES peer_linked_thread_snapshots (environment_id, thread_id) ON DELETE CASCADE
    )
  `;
});
