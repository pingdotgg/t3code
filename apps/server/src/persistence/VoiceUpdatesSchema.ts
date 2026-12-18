import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Creates the table of per-chat voice consent. Like `PipelineSchema.ts` it takes no id in the
 * numbered ladder, which an upstream migration with the same number would collide with. A chat with
 * no row has not been asked yet. The statement is idempotent, so it runs on each start.
 */
export const ensureVoiceUpdatesSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_voice_updates (
      thread_id TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK (state IN ('on', 'off')),
      updated_at TEXT NOT NULL
    )
  `;
});
