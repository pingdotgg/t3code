import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

/**
 * The society's own SQLite database (`society.db`), kept separate from T3's so upstream schema
 * changes never touch it. Plain SQL over Node's built-in `node:sqlite`, WAL mode for file
 * databases.
 */

const SCHEMA_SQL = `
  -- Agents: the master, one project agent per project, and specialists spawned for tasks.
  CREATE TABLE IF NOT EXISTS society_agents (
    id TEXT PRIMARY KEY,
    t3_thread_id TEXT UNIQUE NOT NULL,
    address TEXT UNIQUE NOT NULL,
    kind TEXT NOT NULL,
    parent_id TEXT,
    t3_project_id TEXT,
    brief TEXT NOT NULL DEFAULT '',
    notify_owner INTEGER NOT NULL DEFAULT 0,
    plan_todo_id TEXT,
    title TEXT NOT NULL DEFAULT '',
    token_hash TEXT UNIQUE,
    activity TEXT NOT NULL DEFAULT 'idle',
    settled INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS society_agents_project ON society_agents (t3_project_id);
  CREATE INDEX IF NOT EXISTS society_agents_parent ON society_agents (parent_id);
  CREATE INDEX IF NOT EXISTS society_agents_kind ON society_agents (kind);

  -- Projects mirrored from T3, keyed by T3's own project id.
  CREATE TABLE IF NOT EXISTS society_projects (
    t3_project_id TEXT PRIMARY KEY,
    slug TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    root_path TEXT NOT NULL,
    project_agent_id TEXT,
    merge_by TEXT NOT NULL DEFAULT 'project-agent',
    project_prompt TEXT,
    auto_agent INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- Agent-to-agent messages and their delivery state.
  CREATE TABLE IF NOT EXISTS society_messages (
    id TEXT PRIMARY KEY,
    from_participant TEXT NOT NULL,
    to_participant TEXT NOT NULL,
    body TEXT NOT NULL,
    reply_to TEXT,
    state TEXT NOT NULL,
    delivery TEXT NOT NULL,
    created_at TEXT NOT NULL,
    delivered_at TEXT
  );
  CREATE INDEX IF NOT EXISTS society_messages_pair
    ON society_messages (from_participant, to_participant, created_at);
  CREATE INDEX IF NOT EXISTS society_messages_inbox
    ON society_messages (to_participant, state);

  -- Bodyless notify_human flags shown as floating sidebar cards.
  CREATE TABLE IF NOT EXISTS society_notifications (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    t3_thread_id TEXT NOT NULL,
    turn_id TEXT,
    kind TEXT NOT NULL,
    headline TEXT NOT NULL,
    created_at TEXT NOT NULL,
    dismissed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS society_notifications_dismissed
    ON society_notifications (dismissed_at, created_at);
  CREATE INDEX IF NOT EXISTS society_notifications_thread
    ON society_notifications (t3_thread_id, dismissed_at);

  -- Watches an agent holds on another agent's idle transition.
  CREATE TABLE IF NOT EXISTS society_watches (
    id TEXT PRIMARY KEY,
    watcher_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    fired_at TEXT
  );
  CREATE INDEX IF NOT EXISTS society_watches_target ON society_watches (target_id, fired_at);

  -- The Todo Board. A deleted row keeps its data for seven days (deleted_at) so it can be
  -- restored.
  CREATE TABLE IF NOT EXISTS society_todos (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    t3_project_id TEXT,
    state TEXT NOT NULL,
    touched_at TEXT NOT NULL,
    tracked INTEGER NOT NULL DEFAULT 0,
    agent_id TEXT,
    handed_to TEXT,
    plan_agent_id TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    started_at TEXT,
    started_by TEXT,
    done_at TEXT,
    done_by TEXT,
    outcome TEXT,
    pr_url TEXT,
    assign_asked_at TEXT,
    no_project INTEGER NOT NULL DEFAULT 0,
    deleted_at TEXT
  );
  CREATE INDEX IF NOT EXISTS society_todos_state ON society_todos (state, deleted_at);
  CREATE INDEX IF NOT EXISTS society_todos_project ON society_todos (t3_project_id);
  CREATE INDEX IF NOT EXISTS society_todos_agent ON society_todos (agent_id);

  -- UniiChat-style memory tree: verbatim append-only leaves, then summary nodes built over them.
  CREATE TABLE IF NOT EXISTS memory_leaves (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    source_type TEXT NOT NULL,
    source_ref TEXT,
    author TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS memory_leaves_scope ON memory_leaves (scope, id);
  CREATE INDEX IF NOT EXISTS memory_leaves_source_ref
    ON memory_leaves (scope, source_type, source_ref)
    WHERE source_ref IS NOT NULL;

  -- FTS5 index over the leaves (external content, kept in sync by the triggers below).
  CREATE VIRTUAL TABLE IF NOT EXISTS memory_leaves_fts USING fts5(
    content,
    author,
    scope,
    content='memory_leaves',
    content_rowid='id'
  );
  CREATE TRIGGER IF NOT EXISTS memory_leaves_ai AFTER INSERT ON memory_leaves BEGIN
    INSERT INTO memory_leaves_fts (rowid, content, author, scope)
    VALUES (new.id, new.content, new.author, new.scope);
  END;
  CREATE TRIGGER IF NOT EXISTS memory_leaves_ad AFTER DELETE ON memory_leaves BEGIN
    INSERT INTO memory_leaves_fts (memory_leaves_fts, rowid, content, author, scope)
    VALUES ('delete', old.id, old.content, old.author, old.scope);
  END;
  CREATE TRIGGER IF NOT EXISTS memory_leaves_au AFTER UPDATE ON memory_leaves BEGIN
    INSERT INTO memory_leaves_fts (memory_leaves_fts, rowid, content, author, scope)
    VALUES ('delete', old.id, old.content, old.author, old.scope);
    INSERT INTO memory_leaves_fts (rowid, content, author, scope)
    VALUES (new.id, new.content, new.author, new.scope);
  END;

  -- Binary-tree summary nodes built over the leaves by the background compactor.
  CREATE TABLE IF NOT EXISTS memory_nodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    level INTEGER NOT NULL,
    left_id INTEGER,
    right_id INTEGER,
    leaf_id INTEGER,
    parent_id INTEGER,
    summary TEXT NOT NULL,
    span_start TEXT NOT NULL,
    span_end TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS memory_nodes_scope_level
    ON memory_nodes (scope, level, parent_id);
  CREATE INDEX IF NOT EXISTS memory_nodes_leaf ON memory_nodes (scope, leaf_id);
  CREATE INDEX IF NOT EXISTS memory_nodes_parent ON memory_nodes (parent_id);

  -- Prompt edit history and the last text seen in the prompts folder.
  CREATE TABLE IF NOT EXISTS prompt_changes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    action TEXT NOT NULL,
    "by" TEXT NOT NULL,
    note TEXT NOT NULL,
    "before" TEXT NOT NULL,
    "after" TEXT NOT NULL,
    before_builtin INTEGER NOT NULL,
    after_builtin INTEGER NOT NULL,
    at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS prompt_changes_name ON prompt_changes (name, id);

  CREATE TABLE IF NOT EXISTS prompt_seen (
    name TEXT PRIMARY KEY,
    text TEXT
  );

  -- Small key/value settings bucket.
  CREATE TABLE IF NOT EXISTS society_kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

const str = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

export class SocietyStore {
  readonly db: NodeSqlite.DatabaseSync;
  readonly dbPath: string;
  #txDepth = 0;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
    }
    this.db = new NodeSqlite.DatabaseSync(dbPath);
    this.#applyPragmas();
    this.#initSchema();
  }

  #applyPragmas(): void {
    // In-memory databases stay in `memory` journal mode, so WAL only applies to files.
    if (this.dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec(
      "PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;",
    );
  }

  #initSchema(): void {
    this.transaction(() => {
      this.db.exec(SCHEMA_SQL);
    });
  }

  /**
   * Runs `fn` inside a transaction. Nested calls become SAVEPOINTs, so an inner failure can be
   * caught and rolled back without discarding the outer work.
   */
  transaction<T>(fn: () => T): T {
    if (this.#txDepth > 0) {
      const savepoint = `society_sp_${this.#txDepth}`;
      this.db.exec(`SAVEPOINT ${savepoint}`);
      this.#txDepth += 1;
      try {
        const result = fn();
        this.db.exec(`RELEASE ${savepoint}`);
        return result;
      } catch (error) {
        try {
          this.db.exec(`ROLLBACK TO ${savepoint}`);
          this.db.exec(`RELEASE ${savepoint}`);
        } catch {
          // SQLite already rolled the transaction back; surface the original error instead.
        }
        throw error;
      } finally {
        this.#txDepth -= 1;
      }
    }

    this.db.exec("BEGIN IMMEDIATE");
    this.#txDepth = 1;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.#txDepth = 0;
    }
  }

  getKv(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM society_kv WHERE key = ?").get(key);
    return row === undefined ? null : str(row.value);
  }

  setKv(key: string, value: string, nowIso: string = new Date().toISOString()): void {
    this.db
      .prepare(
        `INSERT INTO society_kv (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, nowIso);
  }

  getKvJson<T>(key: string): T | null {
    const raw = this.getKv(key);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  setKvJson(key: string, value: unknown, nowIso?: string): void {
    const serialized = JSON.stringify(value) ?? "null";
    this.setKv(key, serialized, nowIso);
  }

  deleteKv(key: string): void {
    this.db.prepare("DELETE FROM society_kv WHERE key = ?").run(key);
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }
}

export function openMemoryStore(): SocietyStore {
  return new SocietyStore(":memory:");
}
