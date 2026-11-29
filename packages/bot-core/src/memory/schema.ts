import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const statements = [
  `CREATE TABLE IF NOT EXISTS bot_memory_facts (
    id TEXT PRIMARY KEY,
    bot_id TEXT,
    project_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('profile', 'journal')),
    scope TEXT NOT NULL CHECK (scope IN ('shared', 'bot', 'project')),
    tier TEXT NOT NULL CHECK (tier IN ('essential', 'searchable')),
    state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'forgotten')),
    author TEXT NOT NULL CHECK (author IN ('user', 'bot')),
    via TEXT NOT NULL CHECK (via IN ('chat', 'review', 'app')),
    text TEXT NOT NULL,
    normalized_text TEXT NOT NULL,
    user_locked INTEGER NOT NULL DEFAULT 0 CHECK (user_locked IN (0, 1)),
    expires_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    forgotten_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS bot_memory_facts_visible_idx
    ON bot_memory_facts (state, scope, bot_id, project_id, tier, updated_at)`,
  `CREATE INDEX IF NOT EXISTS bot_memory_facts_normalized_idx
    ON bot_memory_facts (normalized_text, scope, bot_id, project_id, state)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS bot_memory_facts_dedup_idx
    ON bot_memory_facts (
      scope,
      kind,
      (CASE WHEN scope = 'bot' THEN COALESCE(bot_id, '') ELSE '' END),
      (CASE WHEN scope = 'project' THEN COALESCE(project_id, '') ELSE '' END),
      normalized_text
    )
    WHERE state IN ('active', 'paused')`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS bot_memory_facts_fts USING fts5(
    text,
    content='bot_memory_facts',
    content_rowid='rowid'
  )`,
  `CREATE TRIGGER IF NOT EXISTS bot_memory_facts_fts_insert
    AFTER INSERT ON bot_memory_facts
    BEGIN
      INSERT INTO bot_memory_facts_fts (rowid, text) VALUES (new.rowid, new.text);
    END`,
  `CREATE TRIGGER IF NOT EXISTS bot_memory_facts_fts_delete
    AFTER DELETE ON bot_memory_facts
    BEGIN
      INSERT INTO bot_memory_facts_fts (bot_memory_facts_fts, rowid, text)
      VALUES ('delete', old.rowid, old.text);
    END`,
  `CREATE TRIGGER IF NOT EXISTS bot_memory_facts_fts_update
    AFTER UPDATE ON bot_memory_facts
    BEGIN
      INSERT INTO bot_memory_facts_fts (bot_memory_facts_fts, rowid, text)
      VALUES ('delete', old.rowid, old.text);
      INSERT INTO bot_memory_facts_fts (rowid, text) VALUES (new.rowid, new.text);
    END`,
  `CREATE TABLE IF NOT EXISTS bot_memory_turn_context_state (
    thread_id TEXT PRIMARY KEY,
    last_snapshot_json TEXT NOT NULL,
    turns_since_full_inject INTEGER NOT NULL CHECK (turns_since_full_inject >= 0),
    revision INTEGER NOT NULL CHECK (revision >= 0),
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS bot_memory_review_settings (
    bot_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    turn_threshold INTEGER NOT NULL CHECK (turn_threshold >= 1),
    quiet_turns INTEGER NOT NULL CHECK (quiet_turns >= 0),
    quiet_seconds INTEGER NOT NULL CHECK (quiet_seconds >= 0),
    model_selection_json TEXT,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS bot_memory_review_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    user_text TEXT NOT NULL,
    assistant_text TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_retry_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (bot_id, turn_id)
  )`,
  `CREATE INDEX IF NOT EXISTS bot_memory_review_queue_pending_idx
    ON bot_memory_review_queue (status, bot_id, next_retry_at, occurred_at)`,
  `CREATE INDEX IF NOT EXISTS bot_memory_review_queue_thread_idx
    ON bot_memory_review_queue (bot_id, thread_id, status, occurred_at)`,
] as const;

/** Creates the bot memory tables. Safe to run at every service construction and after restarts. */
export const ensureBotMemorySchema = Effect.fn("BotMemory.ensureSchema")(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of statements) {
    yield* sql.unsafe(statement);
  }
});
