import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Partial index keeps HTTP(S) Markdown link lookups on messages with non-null search_text fast.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('orchestration_v2_projection_messages')
  `;
  if (!columns.some((column) => column.name === "search_text")) return;

  yield* sql`
    CREATE INDEX IF NOT EXISTS mncode_projection_messages_search_text_idx
    ON orchestration_v2_projection_messages(thread_id)
    WHERE search_text IS NOT NULL
  `;
});
