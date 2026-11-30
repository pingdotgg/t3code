import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Host-wide public numbers, no company's data: insert-only, never pruned (`work/referenceRates.ts`).
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS kin_reference_rates (
    source TEXT NOT NULL,
    day TEXT NOT NULL,
    currency TEXT NOT NULL,
    per_eur TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    PRIMARY KEY (source, day, currency)
  )`;
  // A currency's newest day seeks its own rows, not every day stored since the first fetch.
  yield* sql`CREATE INDEX IF NOT EXISTS idx_kin_reference_rates_currency
    ON kin_reference_rates (source, currency, day)`;
  yield* sql`CREATE TABLE IF NOT EXISTS kin_reference_rate_status (
    source TEXT PRIMARY KEY,
    last_attempt_at INTEGER,
    last_success_at INTEGER,
    last_day TEXT,
    failing_since INTEGER,
    last_error TEXT
  )`;
});
