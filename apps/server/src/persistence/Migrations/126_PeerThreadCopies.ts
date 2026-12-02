import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Keyed by the linked environment, not by a link: a copy is read after its link is gone.
  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_thread_copies (
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      label TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      PRIMARY KEY (environment_id, thread_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_thread_copy_pages (
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      cursor TEXT NOT NULL,
      page_json TEXT NOT NULL,
      PRIMARY KEY (environment_id, thread_id, cursor)
    )
  `;
  // An item is asked for by the thread it was written in, which a fork's copy only inherits it from.
  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_thread_copy_items (
      environment_id TEXT NOT NULL,
      item_thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      item_json TEXT NOT NULL,
      PRIMARY KEY (environment_id, item_thread_id, item_id)
    )
  `;
});
