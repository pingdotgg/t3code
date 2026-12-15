import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Matches upstream 146's partial index; keep 140's orchestration_v2_effect_outbox_prune_idx too
  // because the fork's EffectOutbox.pruneSettled uses it with COALESCE(completed_at, updated_at).
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_effect_outbox_prune_settled_idx
    ON orchestration_v2_effect_outbox(status, completed_at)
    WHERE status IN ('succeeded', 'cancelled')
  `;
});
