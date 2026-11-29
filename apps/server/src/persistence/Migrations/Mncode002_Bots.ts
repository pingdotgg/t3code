import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Initial mncode Bots schema. Lives in the dedicated `mncode_migrations` ledger
 * so upstream `effect_sql_migrations` ids (122+) never collide or get skipped.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bots (
      id TEXT PRIMARY KEY,
      handle TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS bots_handle_active
    ON bots (handle)
    WHERE archived_at IS NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bots_updated_at_idx
    ON bots (updated_at DESC)
    WHERE archived_at IS NULL
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_thread_links (
      thread_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('main', 'managed', 'routine', 'handoff')),
      parent_thread_id TEXT,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_thread_links_bot_kind_created_idx
    ON bot_thread_links (bot_id, kind, created_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_thread_links_parent_idx
    ON bot_thread_links (parent_thread_id)
    WHERE parent_thread_id IS NOT NULL
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_schedule_links (
      scheduled_task_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      playbook_slug TEXT,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_schedule_links_bot_id_idx
    ON bot_schedule_links (bot_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_inbox_items (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN (
        'permission_approval', 'user_question', 'pr_update',
        'run_completed', 'run_failed', 'handoff', 'mention'
      )),
      status TEXT NOT NULL CHECK (status IN ('pending', 'resolved', 'dismissed', 'expired')),
      thread_id TEXT NOT NULL,
      runtime_request_id TEXT,
      run_id TEXT,
      handoff_id TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      resolved_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_inbox_items_bot_status_created_idx
    ON bot_inbox_items (bot_id, status, created_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_inbox_items_thread_runtime_request_idx
    ON bot_inbox_items (thread_id, runtime_request_id)
    WHERE runtime_request_id IS NOT NULL
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS bot_inbox_items_runtime_request_active_idx
    ON bot_inbox_items (bot_id, thread_id, runtime_request_id)
    WHERE runtime_request_id IS NOT NULL
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_handoffs (
      id TEXT PRIMARY KEY,
      from_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      to_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      source_thread_id TEXT NOT NULL,
      target_thread_id TEXT,
      root_handoff_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('pending', 'working', 'completed', 'failed', 'cancelled')),
      depth INTEGER NOT NULL CHECK (depth >= 1 AND depth <= 4),
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_handoffs_from_bot_idx
    ON bot_handoffs (from_bot_id, created_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_handoffs_to_bot_idx
    ON bot_handoffs (to_bot_id, created_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_handoffs_target_thread_idx
    ON bot_handoffs (target_thread_id)
    WHERE target_thread_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_handoffs_active_status_idx
    ON bot_handoffs (status, root_handoff_id)
    WHERE status IN ('pending', 'working')
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_factory_creations (
      bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_factory_creations_thread_idx
    ON bot_factory_creations (thread_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_router_cursor (
      key TEXT PRIMARY KEY,
      last_sequence INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_autonomous_runs (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      source TEXT NOT NULL CHECK (source IN ('routine', 'handoff')),
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS bot_autonomous_runs_bot_created_idx
    ON bot_autonomous_runs (bot_id, created_at DESC)
  `;
});
