import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE usage_limit_history (
    account_key TEXT NOT NULL,
    window_id TEXT NOT NULL,
    cycle_end INTEGER NOT NULL,
    bucket INTEGER NOT NULL,
    observed_at INTEGER NOT NULL,
    used_percent REAL NOT NULL CHECK (used_percent BETWEEN 0 AND 100),
    PRIMARY KEY (account_key, window_id, cycle_end, bucket)
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX usage_limit_history_retention ON usage_limit_history(cycle_end)`;
});
