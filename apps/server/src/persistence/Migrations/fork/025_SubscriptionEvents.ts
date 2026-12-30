import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Modeled on sentinel-server's `subscription_events` audit ledger (docs/subscription-events.md):
// records when a dedicated factory subscription rests, signs out, or recovers—never storing tokens.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS subscription_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      event TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      label TEXT NOT NULL,
      source TEXT NOT NULL,
      failure_class TEXT NOT NULL,
      reason TEXT NOT NULL,
      resume_at INTEGER
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS subscription_events_at_idx
    ON subscription_events(at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS subscription_events_instance_idx
    ON subscription_events(instance_id, at DESC)
  `;
});
