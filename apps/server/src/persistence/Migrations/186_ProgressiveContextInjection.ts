import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const memoryColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(project_memories)
  `;
  if (!memoryColumns.some((column) => column.name === "pinned")) {
    yield* sql`
      ALTER TABLE project_memories
      ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0
    `;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_project_memories_project_pinned
    ON project_memories (project_id, pinned DESC, updated_at DESC)
  `;

  const deliveryColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(project_context_deliveries)
  `;
  if (!deliveryColumns.some((column) => column.name === "delivered_items_json")) {
    yield* sql`
      ALTER TABLE project_context_deliveries
      ADD COLUMN delivered_items_json TEXT NOT NULL DEFAULT '{}'
    `;
  }
  if (!deliveryColumns.some((column) => column.name === "anchor_state_json")) {
    yield* sql`
      ALTER TABLE project_context_deliveries
      ADD COLUMN anchor_state_json TEXT NOT NULL DEFAULT '{}'
    `;
  }
});
