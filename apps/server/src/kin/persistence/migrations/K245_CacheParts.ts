import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS kin_cache_parts (
    fingerprint TEXT NOT NULL PRIMARY KEY,
    org_id TEXT NOT NULL,
    seat TEXT NOT NULL CHECK (seat IN ('owner', 'confined')),
    agent_id TEXT NOT NULL,
    model TEXT NOT NULL,
    last_request_at INTEGER NOT NULL,
    last_turn_at INTEGER NOT NULL,
    FOREIGN KEY (org_id, agent_id) REFERENCES kin_leads(org_id, agent_id)
  )`;
  const columns = yield* sql<{ name: string }>`PRAGMA table_info(kin_wakeups)`;
  for (const [name, definition] of [
    ["cache_part", "TEXT"],
    ["cache_request_started_at", "INTEGER"],
    ["cache_measurement", "TEXT"],
  ] as const) {
    if (!columns.some((column) => column.name === name))
      yield* sql`ALTER TABLE kin_wakeups ADD COLUMN ${sql(name)} ${sql.literal(definition)}`;
  }
  yield* sql`CREATE INDEX IF NOT EXISTS idx_kin_wakeups_cache_part
    ON kin_wakeups(cache_part, cache_request_started_at) WHERE cache_part IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_kin_cache_parts_recent ON kin_cache_parts(last_request_at)`;
});
