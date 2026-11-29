import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import Mncode001Bots from "./Migrations/Mncode001_Bots.ts";
import Mncode002PerfIndexes from "./Migrations/Mncode002_PerfIndexes.ts";

const mncodeMigrationEntries = [
  [1, "Mncode001_Bots", Mncode001Bots],
  [2, "Mncode002_PerfIndexes", Mncode002PerfIndexes],
] as const;

export const mncodeMigrationManifest = mncodeMigrationEntries.map(
  ([id, name]) => [id, name] as const,
);

export const hasPendingMncodeMigrations = Effect.fn("hasPendingMncodeMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mncode_migrations'
  `;
  if (tables.length === 0) return true;
  const rows = yield* sql<{ readonly migration_id: number }>`
    SELECT migration_id FROM mncode_migrations
  `;
  const applied = new Set(rows.map((row) => row.migration_id));
  return mncodeMigrationEntries.some(([id]) => !applied.has(id));
});

/**
 * Applies fork-only SQLite migrations recorded in `mncode_migrations`.
 * Never touches `effect_sql_migrations`, so upstream ids (122+) never collide
 * or get skipped by Effect Migrator's MAX(id) rule.
 */
export const runMncodeMigrations = Effect.fn("runMncodeMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS mncode_migrations (
      migration_id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;

  const recordedRows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM mncode_migrations
  `;

  const appliedIds = new Set(recordedRows.map((row) => row.migration_id));
  const executed: Array<readonly [id: number, name: string]> = [];

  for (const [id, name, migration] of mncodeMigrationEntries) {
    if (appliedIds.has(id)) continue;
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* migration;
        yield* sql`
          INSERT INTO mncode_migrations (migration_id, name, created_at)
          VALUES (${id}, ${name}, ${nowIso})
        `;
      }),
    );
    executed.push([id, name]);
  }

  return executed;
});
