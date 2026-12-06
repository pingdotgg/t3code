import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

// BotRegistryService and BotSessionService initialize concurrently in Layer.mergeAll; serialize
// schema migrations per SqlClient so PRAGMA table_info + ALTER TABLE never race.
const schemaLocks = new WeakMap<object, Semaphore.Semaphore>();

const schemaLockFor = (sql: object): Semaphore.Semaphore => {
  const existing = schemaLocks.get(sql);
  if (existing !== undefined) return existing;
  const created = Semaphore.makeUnsafe(1);
  schemaLocks.set(sql, created);
  return created;
};

export const ensureBotRegistrySchema = Effect.fn("BotRegistry.ensureSchema")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* schemaLockFor(sql).withPermits(1)(
    Effect.gen(function* () {
      yield* sql`
    CREATE TABLE IF NOT EXISTS bot_sections (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      created_at TEXT NOT NULL
    )
  `;

      yield* sql`
    CREATE TABLE IF NOT EXISTS bot_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      instructions TEXT NOT NULL,
      avatar_shape TEXT NOT NULL,
      avatar_cover_color TEXT NOT NULL,
      avatar_face_color TEXT NOT NULL,
      model_selection_json TEXT,
      loop_model_selection_json TEXT,
      coder_model_selection_json TEXT,
      app_access_json TEXT,
      workspace_path TEXT NOT NULL,
      section_id TEXT REFERENCES bot_sections(id) ON DELETE SET NULL,
      is_primary INTEGER NOT NULL CHECK (is_primary IN (0, 1)),
      pinned_at TEXT,
      hidden INTEGER NOT NULL CHECK (hidden IN (0, 1)),
      unread INTEGER NOT NULL CHECK (unread IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    )
  `;
      const profileColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(bot_profiles)`;
      if (!profileColumns.some((column) => column.name === "app_access_json")) {
        yield* sql`ALTER TABLE bot_profiles ADD COLUMN app_access_json TEXT`;
      }
      if (!profileColumns.some((column) => column.name === "loop_model_selection_json")) {
        yield* sql`ALTER TABLE bot_profiles ADD COLUMN loop_model_selection_json TEXT`;
      }
      if (!profileColumns.some((column) => column.name === "coder_model_selection_json")) {
        yield* sql`ALTER TABLE bot_profiles ADD COLUMN coder_model_selection_json TEXT`;
      }
      yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS bot_profiles_one_primary
    ON bot_profiles(is_primary)
    WHERE is_primary = 1 AND deleted_at IS NULL
  `;
      yield* sql`
    CREATE INDEX IF NOT EXISTS bot_profiles_roster
    ON bot_profiles(deleted_at, hidden, pinned_at, created_at)
  `;

      yield* sql`
    CREATE TABLE IF NOT EXISTS bot_project_bindings (
      bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (bot_id, project_id)
    )
  `;
      yield* sql`
    CREATE INDEX IF NOT EXISTS bot_project_bindings_project
    ON bot_project_bindings(project_id, bot_id)
  `;

      yield* sql`
    CREATE TABLE IF NOT EXISTS bot_sessions (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES bot_profiles(id),
      thread_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('main', 'side', 'review')),
      project_id TEXT,
      title TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      end_reason TEXT CHECK (end_reason IN ('new_session', 'archived', 'deleted')),
      pending_fresh_context INTEGER NOT NULL DEFAULT 0 CHECK (pending_fresh_context IN (0, 1))
    )
  `;
      // Older databases enforced UNIQUE on `bot_sessions.thread_id`, which forced every New session
      // onto a separate thread. Rebuild the table in place so sequential sessions can share one thread.
      const sessionTableDdl = yield* sql<{ readonly sql: string | null }>`
    SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bot_sessions'
  `;
      const existingSessionSql = sessionTableDdl[0]?.sql ?? "";
      if (/thread_id\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(existingSessionSql)) {
        const fkRows = yield* sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`;
        const hadForeignKeys = (fkRows[0]?.foreign_keys ?? 0) === 1;
        if (hadForeignKeys) {
          yield* sql`PRAGMA foreign_keys = OFF`;
        }
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
            CREATE TABLE bot_sessions_v2 (
              id TEXT PRIMARY KEY,
              bot_id TEXT NOT NULL REFERENCES bot_profiles(id),
              thread_id TEXT NOT NULL,
              kind TEXT NOT NULL CHECK (kind IN ('main', 'side', 'review')),
              project_id TEXT,
              title TEXT,
              started_at TEXT NOT NULL,
              ended_at TEXT,
              end_reason TEXT CHECK (end_reason IN ('new_session', 'archived', 'deleted')),
              pending_fresh_context INTEGER NOT NULL DEFAULT 0 CHECK (pending_fresh_context IN (0, 1))
            )
          `;
              yield* sql`
            INSERT INTO bot_sessions_v2 (
              id, bot_id, thread_id, kind, project_id, title, started_at, ended_at, end_reason,
              pending_fresh_context
            )
            SELECT
              id, bot_id, thread_id, kind, project_id, title, started_at, ended_at, end_reason, 0
            FROM bot_sessions
          `;
              yield* sql`DROP TABLE bot_sessions`;
              yield* sql`ALTER TABLE bot_sessions_v2 RENAME TO bot_sessions`;
            }),
          )
          .pipe(
            Effect.ensuring(
              hadForeignKeys ? sql`PRAGMA foreign_keys = ON`.pipe(Effect.ignore) : Effect.void,
            ),
          );
      } else {
        const sessionColumns = yield* sql<{
          readonly name: string;
        }>`PRAGMA table_info(bot_sessions)`;
        if (!sessionColumns.some((column) => column.name === "pending_fresh_context")) {
          yield* sql`ALTER TABLE bot_sessions ADD COLUMN pending_fresh_context INTEGER NOT NULL DEFAULT 0`;
        }
      }
      yield* sql`
    CREATE INDEX IF NOT EXISTS bot_sessions_bot_kind_started
    ON bot_sessions(bot_id, kind, started_at)
  `;
      yield* sql`
    CREATE INDEX IF NOT EXISTS bot_sessions_thread
    ON bot_sessions(thread_id)
  `;
      yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS bot_sessions_one_active_main
    ON bot_sessions(bot_id)
    WHERE kind = 'main' AND ended_at IS NULL
  `;

      yield* sql`
    CREATE TABLE IF NOT EXISTS bot_history_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES bot_sessions(id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      occurred_at TEXT NOT NULL
    )
  `;
      yield* sql`
    CREATE INDEX IF NOT EXISTS bot_history_entries_bot_occurred
    ON bot_history_entries(bot_id, occurred_at)
  `;
      yield* sql`
    CREATE INDEX IF NOT EXISTS bot_history_entries_session_occurred
    ON bot_history_entries(session_id, occurred_at)
  `;

      yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS bot_history_fts USING fts5(
      text,
      session_id UNINDEXED,
      bot_id UNINDEXED,
      role UNINDEXED,
      occurred_at UNINDEXED,
      content='bot_history_entries',
      content_rowid='id'
    )
  `;
      yield* sql`
    CREATE TRIGGER IF NOT EXISTS bot_history_entries_ai
    AFTER INSERT ON bot_history_entries
    BEGIN
      INSERT INTO bot_history_fts(rowid, text, session_id, bot_id, role, occurred_at)
      VALUES (new.id, new.text, new.session_id, new.bot_id, new.role, new.occurred_at);
    END
  `;
      yield* sql`
    CREATE TRIGGER IF NOT EXISTS bot_history_entries_ad
    AFTER DELETE ON bot_history_entries
    BEGIN
      INSERT INTO bot_history_fts(bot_history_fts, rowid, text, session_id, bot_id, role, occurred_at)
      VALUES ('delete', old.id, old.text, old.session_id, old.bot_id, old.role, old.occurred_at);
    END
  `;
      yield* sql`
    CREATE TRIGGER IF NOT EXISTS bot_history_entries_au
    AFTER UPDATE ON bot_history_entries
    BEGIN
      INSERT INTO bot_history_fts(bot_history_fts, rowid, text, session_id, bot_id, role, occurred_at)
      VALUES ('delete', old.id, old.text, old.session_id, old.bot_id, old.role, old.occurred_at);
      INSERT INTO bot_history_fts(rowid, text, session_id, bot_id, role, occurred_at)
      VALUES (new.id, new.text, new.session_id, new.bot_id, new.role, new.occurred_at);
    END
  `;
    }),
  );
});
