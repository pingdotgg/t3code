import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE orchestration_events ADD COLUMN stream_text`;
  yield* sql`
    CREATE TABLE orchestration_event_texts (
      id INTEGER PRIMARY KEY,
      thread_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      item_id TEXT NOT NULL,
      refs INTEGER NOT NULL,
      text BLOB NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX orchestration_event_texts_item
    ON orchestration_event_texts(thread_id, event_type, item_id)
  `;

  // The insert supplies UTF-8 bytes. Replace them with the shared row id in the same statement,
  // including for prepared progress writes. A correction must leave every old prefix intact.
  yield* sql`
    CREATE TRIGGER orchestration_event_text_insert AFTER INSERT ON orchestration_events
    WHEN typeof(NEW.stream_text) = 'blob'
    BEGIN
      UPDATE orchestration_events SET
        stream_text = COALESCE((
          SELECT id FROM orchestration_event_texts
          WHERE id = (
            SELECT MAX(id) FROM orchestration_event_texts
            WHERE thread_id = NEW.stream_id AND event_type = NEW.event_type
              AND item_id = json_extract(NEW.payload_json, '$.id')
          )
            AND substr(NEW.stream_text, 1, length(text)) = text
        ), NEW.sequence)
      WHERE sequence = NEW.sequence;

      INSERT INTO orchestration_event_texts (id, thread_id, event_type, item_id, refs, text)
      SELECT stream_text, NEW.stream_id, NEW.event_type, json_extract(NEW.payload_json, '$.id'),
        1, NEW.stream_text
      FROM orchestration_events WHERE sequence = NEW.sequence
      ON CONFLICT(id) DO UPDATE SET refs = refs + 1, text = excluded.text;
    END
  `;

  // Thread deletion rewrites the head as a tombstone and deletes earlier events.
  const release = sql`
    BEGIN
      UPDATE orchestration_event_texts SET refs = refs - 1 WHERE id = OLD.stream_text;
      DELETE FROM orchestration_event_texts WHERE id = OLD.stream_text AND refs = 0;
    END
  `;
  yield* sql`
    CREATE TRIGGER orchestration_event_text_delete AFTER DELETE ON orchestration_events
    WHEN OLD.stream_text IS NOT NULL ${release}
  `;
  yield* sql`
    CREATE TRIGGER orchestration_event_text_clear AFTER UPDATE OF stream_text ON orchestration_events
    WHEN OLD.stream_text IS NOT NULL AND NEW.stream_text IS NULL ${release}
  `;
});
