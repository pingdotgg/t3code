import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

const migrationLocks = new WeakMap<SqlClient.SqlClient, Semaphore.Semaphore>();
const migrationLockFor = (sql: SqlClient.SqlClient) => {
  let lock = migrationLocks.get(sql);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    migrationLocks.set(sql, lock);
  }
  return lock;
};

const statements = [
  `CREATE TABLE IF NOT EXISTS bot_autonomy_policies (
    bot_id TEXT PRIMARY KEY,
    level TEXT NOT NULL CHECK (level IN ('co-build', 'co-pilot', 'autopilot')),
    auto_allowed_classes_json TEXT NOT NULL,
    protected_domains_json TEXT NOT NULL,
    max_runs_per_day INTEGER NOT NULL CHECK (max_runs_per_day >= 1),
    require_verification_before_ship INTEGER NOT NULL DEFAULT 1
      CHECK (require_verification_before_ship IN (0, 1)),
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS bot_decisions (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    thread_id TEXT,
    action_class TEXT NOT NULL,
    action_kind TEXT NOT NULL
      CHECK (action_kind IN ('mcp_tool', 'launch_thread', 'merge_pr', 'deploy', 'custom')),
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    evidence_json TEXT NOT NULL,
    proposed_action_json TEXT NOT NULL,
    risk TEXT NOT NULL CHECK (risk IN ('low', 'medium', 'high')),
    state TEXT NOT NULL
      CHECK (state IN ('pending', 'approved', 'approved_auto', 'tweaked', 'rejected', 'expired')),
    resolution_note TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT,
    resolved_at TEXT,
    executed_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS bot_decisions_bot_state_idx
    ON bot_decisions (bot_id, state, created_at)`,
  `CREATE INDEX IF NOT EXISTS bot_decisions_state_expiry_idx
    ON bot_decisions (state, expires_at)`,
] as const;

const addColumnIfMissing = Effect.fn("BotDecisions.addColumnIfMissing")(function* (
  table: string,
  column: string,
  definition: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe<{ readonly name: string }>(`PRAGMA table_info(${table})`);
  if (rows.some((row) => row.name === column)) return;
  yield* sql.unsafe(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
});

/** Creates the autonomy policy and decision tables. Safe to run at every service construction and after restarts. */
export const ensureBotDecisionsSchema = Effect.fn("BotDecisions.ensureSchema")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* migrationLockFor(sql).withPermits(1)(
    Effect.gen(function* () {
      for (const statement of statements) {
        yield* sql.unsafe(statement);
      }
      yield* addColumnIfMissing("bot_decisions", "executed_at", "TEXT");
    }),
  );
});
