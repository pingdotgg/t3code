import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Copies of linked environments' threads, kept by the environment holding the link so they
// still open while that machine is stopped or gone. They outlive the link on purpose: a deleted
// worker's link is removed or expires, and its threads must still open.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_linked_thread_snapshots (
      environment_id TEXT NOT NULL,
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
  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_linked_thread_history_pages (
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      cursor TEXT NOT NULL,
      page_json TEXT NOT NULL,
      PRIMARY KEY (environment_id, thread_id, cursor),
      FOREIGN KEY (environment_id, thread_id)
        REFERENCES peer_linked_thread_snapshots (environment_id, thread_id) ON DELETE CASCADE
    )
  `;
  // Rows a reader expands in full (command output, tool results), which snapshots leave out.
  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_linked_thread_items (
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      item_json TEXT NOT NULL,
      PRIMARY KEY (environment_id, thread_id, item_id)
    )
  `;
});
