import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // References only. Tool payloads, credentials and message text stay out of the queue.
  yield* sql`CREATE TABLE vault_outbox (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id TEXT NOT NULL REFERENCES workspace_profiles(id) ON DELETE RESTRICT,
    thread_id TEXT NOT NULL, kind TEXT NOT NULL, source_id TEXT NOT NULL,
    stamp TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL DEFAULT 0,
    UNIQUE(profile_id,thread_id,kind,source_id,stamp)
  )`;
  yield* sql`CREATE INDEX vault_ready ON vault_outbox(next_try,sequence)`;
  yield* sql`CREATE INDEX vault_pending_thread ON vault_outbox(thread_id,sequence) WHERE next_try>=0`;
  // A completed receipt prevents replay of a projection from enqueuing the same event.
  for (const operation of ["INSERT", "UPDATE"]) {
    for (const message of [true, false]) {
      const table = message ? "messages" : "runs";
      const when = message
        ? "NEW.streaming = 0 AND NEW.role IN ('user','assistant')"
        : "NEW.status IN ('running','completed','failed','interrupted','cancelled')";
      const fields = message
        ? "NEW.role, NEW.message_id, NEW.updated_at"
        : "NEW.status, NEW.run_id, COALESCE(NEW.completed_at, NEW.requested_at)";
      yield* sql.unsafe(`
        CREATE TRIGGER vault_${table}_${operation}
        AFTER ${operation} ON orchestration_v2_projection_${table}
        WHEN ${when}
        BEGIN
          INSERT INTO vault_outbox(profile_id,thread_id,kind,source_id,stamp)
          SELECT w.profile_id,NEW.thread_id,${fields}
          FROM workspace_profile_threads w JOIN workspace_profiles p ON p.id=w.profile_id
          WHERE w.thread_id=NEW.thread_id AND p.archived=0
            AND json_extract(p.settings_json,'$.obsidianEnabled')=1
          ON CONFLICT DO NOTHING;
        END
      `);
    }
  }
});
