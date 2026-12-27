import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE pipeline_snippets_next (
      id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT,
      message_id TEXT,
      title TEXT NOT NULL,
      text TEXT NOT NULL,
      text_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    INSERT INTO pipeline_snippets_next
      (id, thread_id, message_id, title, text, text_hash, created_at, updated_at)
    SELECT id, thread_id, message_id, title, text, text_hash, created_at, updated_at
    FROM pipeline_snippets
  `;

  // The message and thread triggers reference the table while SQLite validates the rename.
  yield* sql`DROP TRIGGER pipeline_reap_message`;
  yield* sql`DROP TRIGGER pipeline_reap_thread`;
  yield* sql`DROP TRIGGER pipeline_reap_snippet`;
  yield* sql`DROP TABLE pipeline_snippets`;
  yield* sql`ALTER TABLE pipeline_snippets_next RENAME TO pipeline_snippets`;
  yield* sql`CREATE INDEX pipeline_snippets_thread ON pipeline_snippets(thread_id, updated_at DESC)`;
  yield* sql`
    CREATE TRIGGER pipeline_reap_message AFTER DELETE ON orchestration_v2_projection_messages
    BEGIN
      DELETE FROM pipeline_reference_index_queue WHERE message_id = OLD.message_id;
      DELETE FROM pipeline_reference_links WHERE message_id = OLD.message_id AND source <> 'body';
      DELETE FROM pipeline_reference_links WHERE to_message_id = OLD.message_id;
      DELETE FROM pipeline_crystal_processed_anchors WHERE anchor_id = OLD.message_id;
      UPDATE pipeline_snippets SET message_id = NULL WHERE message_id = OLD.message_id;
    END
  `;
  yield* sql`
    CREATE TRIGGER pipeline_reap_thread AFTER UPDATE OF deleted_at ON orchestration_v2_projection_threads
    WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
    BEGIN
      DELETE FROM pipeline_reference_index_queue WHERE thread_id = NEW.thread_id;
      DELETE FROM pipeline_reference_links WHERE thread_id = NEW.thread_id;
      DELETE FROM pipeline_reference_links WHERE to_thread_id = NEW.thread_id;
      DELETE FROM pipeline_crystal_processed_anchors WHERE thread_id = NEW.thread_id;
      DELETE FROM pipeline_crystal_bundles WHERE thread_id = NEW.thread_id;
      DELETE FROM pipeline_snippets WHERE thread_id = NEW.thread_id;
      UPDATE pipeline_scratch_refs SET thread_id = NULL WHERE thread_id = NEW.thread_id;
    END
  `;
  yield* sql`
    CREATE TRIGGER pipeline_reap_snippet AFTER DELETE ON pipeline_snippets
    BEGIN
      DELETE FROM pipeline_reference_links WHERE from_uri = 'pipeline://snippet/' || OLD.id;
      DELETE FROM pipeline_reference_links WHERE to_uri = 'pipeline://snippet/' || OLD.id;
    END
  `;
});
