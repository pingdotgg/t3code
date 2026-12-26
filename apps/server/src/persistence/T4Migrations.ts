import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import MuseBridge from "./T4Migrations/001_MuseBridge.ts";
import ProjectionProjectsCompany from "./T4Migrations/002_ProjectionProjectsCompany.ts";
import Artifacts from "./T4Migrations/003_Artifacts.ts";
import ArtifactShares from "./T4Migrations/004_ArtifactShares.ts";
import TeamMesh from "./T4Migrations/005_TeamMesh.ts";

// Upstream can allocate the next server migration id at any time.
const entries = {
  "1_MuseBridge": MuseBridge,
  "2_ProjectionProjectsCompany": ProjectionProjectsCompany,
  "3_Artifacts": Artifacts,
  "4_ArtifactShares": ArtifactShares,
  "5_TeamMesh": TeamMesh,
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

/** T4's first builds recorded Muse under upstream's id 130, before T4 had its own ledger. */
export const LEGACY_MUSE_ID = 130;

/** Upstream's history without T4's old Muse row, which can move only while it is still the newest. */
export function withoutLegacyMuse<Row extends { readonly id: number; readonly name: string }>(
  recorded: ReadonlyArray<Row>,
) {
  const newest = recorded.at(-1);
  const legacyMuse = newest?.id === LEGACY_MUSE_ID && newest.name === "MuseBridge";
  return { recorded: legacyMuse ? recorded.slice(0, -1) : recorded, legacyMuse };
}

export const runT4Migrations = Migrator.make({})({ table, loader: Migrator.fromRecord(entries) });

/** Moves the old Muse row to T4's ledger and runs upstream's real migration 130, all or nothing. */
export const relocateLegacyMuse = Effect.fn("relocateLegacyMuse")(function* <A, E, R>(
  applyT4: boolean,
  migrate: Effect.Effect<A, E, R>,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      if (applyT4) yield* runT4Migrations;
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = ${LEGACY_MUSE_ID} AND name = 'MuseBridge'`;
      return yield* migrate;
    }),
  );
});
