import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

const createLearnings = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE learnings (
      seq INTEGER PRIMARY KEY,
      learning_id TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      situation TEXT NOT NULL,
      guidance TEXT NOT NULL,
      reason TEXT NOT NULL,
      project_id TEXT,
      superseded_by TEXT,
      reinforced_count INTEGER NOT NULL DEFAULT 0,
      recurrence_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      delivered_count INTEGER NOT NULL DEFAULT 0,
      last_delivered_at TEXT
    )
  `;
  yield* sql`
    CREATE TABLE learning_evidence (
      learning_id TEXT NOT NULL REFERENCES learnings (learning_id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      quote TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      PRIMARY KEY (learning_id, source_id, quote)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE VIRTUAL TABLE learning_search USING fts5(
      situation, guidance, reason,
      content = 'learnings', content_rowid = 'seq',
      tokenize = 'unicode61 remove_diacritics 2'
    )
  `;
  // Triggers, so no write path can leave the index behind its rows.
  yield* sql`
    CREATE TRIGGER learning_search_insert AFTER INSERT ON learnings BEGIN
      INSERT INTO learning_search (rowid, situation, guidance, reason)
      VALUES (new.seq, new.situation, new.guidance, new.reason);
    END
  `;
  yield* sql`
    CREATE TRIGGER learning_search_delete AFTER DELETE ON learnings BEGIN
      INSERT INTO learning_search (learning_search, rowid, situation, guidance, reason)
      VALUES ('delete', old.seq, old.situation, old.guidance, old.reason);
    END
  `;
  yield* sql`
    CREATE TRIGGER learning_search_update
    AFTER UPDATE OF situation, guidance, reason ON learnings BEGIN
      INSERT INTO learning_search (learning_search, rowid, situation, guidance, reason)
      VALUES ('delete', old.seq, old.situation, old.guidance, old.reason);
      INSERT INTO learning_search (rowid, situation, guidance, reason)
      VALUES (new.seq, new.situation, new.guidance, new.reason);
    END
  `;
  yield* sql`
    CREATE TABLE dream_runs (
      run_id TEXT PRIMARY KEY,
      trigger_kind TEXT NOT NULL,
      status TEXT NOT NULL,
      window_start TEXT NOT NULL,
      window_end TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      model_selection_json TEXT NOT NULL,
      thread_count INTEGER NOT NULL,
      estimated_input_tokens INTEGER NOT NULL,
      changes_json TEXT NOT NULL,
      rejected_count INTEGER NOT NULL,
      clipped_count INTEGER NOT NULL,
      skipped_thread_count INTEGER NOT NULL,
      error TEXT
    )
  `;
  yield* sql`
    CREATE TABLE dream_schedule (
      only_row INTEGER PRIMARY KEY CHECK (only_row = 1),
      set_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE learning_deliveries (
      thread_id TEXT PRIMARY KEY,
      block TEXT NOT NULL,
      learning_ids_json TEXT NOT NULL,
      delivered_at TEXT NOT NULL
    )
  `;
});

const migrate = Migrator.make({});

const layerSetup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout = 5000`;
    yield* sql`PRAGMA foreign_keys = ON`;
    yield* sql`PRAGMA journal_mode = WAL`;
    yield* sql`PRAGMA synchronous = NORMAL`;
    yield* migrate({ loader: Migrator.fromRecord({ "1_Learnings": createLearnings }) });
  }),
);

/**
 * Its own file with its own migrations: the main database skips migration ids at or below its
 * latest, so a fork's migration there would clash with upstream's next one.
 */
export const layer = (filename: string) =>
  Layer.provideMerge(layerSetup, NodeSqliteClient.layer({ filename, writerWorker: true }));
