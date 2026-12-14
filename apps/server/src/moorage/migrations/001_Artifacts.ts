import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE artifact_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      born_at INTEGER NOT NULL,
      event_sequence INTEGER,
      list_revision INTEGER NOT NULL DEFAULT 0
    )
  `;

  // AUTOINCREMENT keeps the highest number given, so emptying the bin never frees one.
  yield* sql`
    CREATE TABLE artifacts (
      number INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      title_search TEXT NOT NULL,
      file_name TEXT,
      mime_type TEXT,
      size_bytes INTEGER,
      sha256 TEXT,
      words TEXT NOT NULL DEFAULT '',
      facts_json TEXT NOT NULL DEFAULT '[]',
      note_word_count INTEGER,
      made_by TEXT NOT NULL CHECK (made_by IN ('person', 'agent')),
      provider_instance_id TEXT,
      made_at INTEGER NOT NULL,
      thread_id TEXT,
      run_id TEXT,
      message_id TEXT,
      attachment_id TEXT,
      project_id TEXT,
      repository_key TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      removed_at INTEGER
    )
  `;
  yield* sql`CREATE INDEX artifacts_kind ON artifacts (removed_at, kind)`;
  yield* sql`CREATE INDEX artifacts_thread ON artifacts (thread_id) WHERE thread_id IS NOT NULL`;
  yield* sql`CREATE INDEX artifacts_sha256 ON artifacts (sha256) WHERE sha256 IS NOT NULL`;

  // Apart from the row a list reads, because a note can be large.
  yield* sql`
    CREATE TABLE artifact_notes (
      number INTEGER PRIMARY KEY REFERENCES artifacts (number) ON DELETE CASCADE,
      note_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE artifact_note_pictures (
      number INTEGER NOT NULL REFERENCES artifacts (number) ON DELETE CASCADE,
      picture_key TEXT NOT NULL,
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      PRIMARY KEY (number, picture_key)
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX artifact_note_pictures_sha256 ON artifact_note_pictures (sha256)`;

  // Outlives its artifact, so a check at startup never brings back what the bin was emptied of.
  yield* sql`
    CREATE TABLE artifact_sources (
      source_key TEXT PRIMARY KEY,
      number INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE artifact_pending (
      source_key TEXT PRIMARY KEY,
      source_json TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE artifact_threads (
      thread_id TEXT PRIMARY KEY,
      title TEXT,
      title_search TEXT NOT NULL,
      is_deleted INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID
  `;
  // Bytes that may have lost their last user. Written with the change that did it, so a crash
  // before the file is deleted does not leave it behind for good.
  yield* sql`CREATE TABLE artifact_unused_bytes (sha256 TEXT PRIMARY KEY) WITHOUT ROWID`;
});
