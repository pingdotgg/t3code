import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // EffectOutbox.pruneSettled uses this; keep the WHERE identical to that query's. status leads
  // because Sqlite.ts clears ANALYZE statistics, and without them SQLite picks claim_idx over
  // an index on completed_at alone.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_effect_outbox_prune_settled_idx
    ON orchestration_v2_effect_outbox(status, completed_at)
    WHERE status IN ('succeeded', 'cancelled')
  `;
});
