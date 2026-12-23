import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const memoryColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(project_memories)
  `;
  if (!memoryColumns.some((column) => column.name === "archived_at")) {
    yield* sql`
      ALTER TABLE project_memories
      ADD COLUMN archived_at TEXT
    `;
  }
  if (!memoryColumns.some((column) => column.name === "last_used_at")) {
    yield* sql`
      ALTER TABLE project_memories
      ADD COLUMN last_used_at TEXT
    `;
  }
  if (!memoryColumns.some((column) => column.name === "hit_count")) {
    yield* sql`
      ALTER TABLE project_memories
      ADD COLUMN hit_count INTEGER NOT NULL DEFAULT 0
    `;
  }

  // Backfill archived_at for previously archived entries and guarantee archived entries exit L0.
  yield* sql`
    UPDATE project_memories
    SET archived_at = updated_at
    WHERE status = 'archived' AND archived_at IS NULL
  `;
  yield* sql`
    UPDATE project_memories
    SET pinned = 0
    WHERE status = 'archived' AND pinned != 0
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_project_memories_project_status_updated
    ON project_memories (project_id, status, pinned DESC, updated_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS project_memory_audit_state (
      project_id TEXT PRIMARY KEY NOT NULL,
      last_audit_at TEXT NOT NULL
    )
  `;
});
