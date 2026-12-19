import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

type MigrationRow = { readonly id: number; readonly name: string };

export const FIRST_LEGACY_MOD_MIGRATION_ID = 136;

export const LEGACY_MOD_MIGRATIONS: ReadonlyArray<readonly [id: number, name: string]> = [
  [136, "ProjectInstructions"],
  [137, "ProjectMemories"],
  [138, "ProjectLibrary"],
  [139, "CoordinatorRollover"],
  [140, "ProjectContextDeliveries"],
  [141, "WorktreeRepositories"],
];

const LEGACY_MOD_MIGRATION_NAMES = new Map<number, string>(LEGACY_MOD_MIGRATIONS);

function legacyModState(history: ReadonlyArray<MigrationRow>): "none" | "legacy" | "invalid" {
  const later = history.filter((row) => row.id >= FIRST_LEGACY_MOD_MIGRATION_ID);
  if (later.length === 0) return "none";
  const hasLegacy = later.some((row) => LEGACY_MOD_MIGRATION_NAMES.get(row.id) === row.name);
  if (!hasLegacy) return "none";
  const allLegacy = later.every((row) => LEGACY_MOD_MIGRATION_NAMES.get(row.id) === row.name);
  return allLegacy ? "legacy" : "invalid";
}

/**
 * The migration history as startup's legacy Mod reconciliation leaves it,
 * or null when legacy Mod ledger rows (136..141) are mixed with unexpected migrations.
 */
export function reconciledLegacyModHistory(
  history: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> | null {
  const state = legacyModState(history);
  if (state === "none") return history;
  if (state === "invalid") return null;
  return history.filter((row) => row.id < FIRST_LEGACY_MOD_MIGRATION_ID);
}

/**
 * Clears only the legacy Mod v0.1.16 ledger rows (136..141) from `effect_sql_migrations`
 * so upstream migrations 136..164 and renumbered idempotent Mod migrations 165..170 can run.
 * Never drops or modifies any Mod business tables or user rows.
 */
export const reconcileLegacyModMigrations = Effect.fn("reconcileLegacyModMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const tables = yield* sql`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
      `;
      if (tables.length === 0) return [] as Array<readonly [number, string]>;
      const history = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations
        WHERE migration_id >= ${FIRST_LEGACY_MOD_MIGRATION_ID}
        ORDER BY migration_id
      `;
      const state = legacyModState(
        history.map((row) => ({ id: row.migration_id, name: row.name })),
      );
      if (state === "none") return [] as Array<readonly [number, string]>;
      if (state === "invalid") {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: "Cannot upgrade legacy Mod database with unexpected later migrations.",
        });
      }
      for (const row of history) {
        yield* sql`
          DELETE FROM effect_sql_migrations
          WHERE migration_id = ${row.migration_id} AND name = ${row.name}
        `;
      }
      const cleared = history.map((row) => [row.migration_id, row.name] as const);
      yield* Effect.log("Reconciled legacy Mod migration ledger entries").pipe(
        Effect.annotateLogs({
          cleared: cleared.map(([id, name]) => `${id}_${name}`),
        }),
      );
      return cleared;
    }),
  );
});
