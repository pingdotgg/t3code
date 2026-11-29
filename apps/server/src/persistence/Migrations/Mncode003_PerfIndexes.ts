import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * High-value partial & composite performance indexes for workflows and scheduled tasks.
 * Kept in `mncode_migrations` so upstream `effect_sql_migrations` ids never collide.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table'
  `;
  const existingTables = new Set(rows.map((row) => row.name));

  if (existingTables.has("workflow_waits")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_workflow_waits_woke_idx
      ON workflow_waits (signalled_at)
      WHERE woke_json IS NOT NULL
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_workflow_waits_deadline_idx
      ON workflow_waits (deadline)
      WHERE signalled_at IS NULL AND deadline IS NOT NULL
    `;
  }

  if (existingTables.has("workflow_signals")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_workflow_signals_kept_idx
      ON workflow_signals (kept_until)
    `;
  }

  if (existingTables.has("workflow_mail")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_workflow_mail_expires_idx
      ON workflow_mail (expires_at)
    `;
  }

  if (existingTables.has("workflow_steps")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_workflow_steps_thread_idx
      ON workflow_steps (thread_id)
      WHERE thread_id IS NOT NULL
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_workflow_steps_run_status_idx
      ON workflow_steps (run_id, status)
    `;
  }

  if (existingTables.has("scheduled_tasks")) {
    yield* sql`
      CREATE INDEX IF NOT EXISTS mncode_scheduled_tasks_thread_idx
      ON scheduled_tasks (thread_id)
      WHERE thread_id IS NOT NULL
    `;
  }
});
