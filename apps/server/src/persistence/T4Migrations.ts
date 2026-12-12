import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import MuseBridge from "./T4Migrations/001_MuseBridge.ts";
import ProjectionProjectsCompany from "./T4Migrations/002_ProjectionProjectsCompany.ts";

// Upstream can allocate the next server migration id at any time.
const entries = {
  "1_MuseBridge": MuseBridge,
  "2_ProjectionProjectsCompany": ProjectionProjectsCompany,
};
const keys = Object.keys(entries);
const table = "t4_sql_migrations";

export function supportsT4History(
  rows: ReadonlyArray<{ readonly migration_id: number; readonly name: string }>,
) {
  return rows.every((row, index) => keys[index] === `${row.migration_id}_${row.name}`);
}

export const hasPendingT4Migrations = Effect.fn("hasPendingT4Migrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${table}`;
  if (tables.length === 0) return true;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM ${sql(table)} ORDER BY migration_id
  `;
  if (!supportsT4History(rows)) {
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: "This build cannot reconcile the recorded T4 migration history.",
    });
  }
  return rows.length < keys.length;
});

export const runT4Migrations = Migrator.make({})({ table, loader: Migrator.fromRecord(entries) });
