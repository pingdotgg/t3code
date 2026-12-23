import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

type MigrationRow = { readonly id: number; readonly name: string };

interface LegacyModMigrationBand {
  readonly firstId: number;
  readonly names: ReadonlyMap<number, string>;
}

export const FIRST_LEGACY_MOD_MIGRATION_ID = 136;

export const LEGACY_MOD_MIGRATIONS: ReadonlyArray<readonly [id: number, name: string]> = [
  [136, "ProjectInstructions"],
  [137, "ProjectMemories"],
  [138, "ProjectLibrary"],
  [139, "CoordinatorRollover"],
  [140, "ProjectContextDeliveries"],
  [141, "WorktreeRepositories"],
];

const LEGACY_MOD_V0_1_18_MIGRATIONS: ReadonlyArray<readonly [id: number, name: string]> = [
  [165, "ProjectInstructions"],
  [166, "ProjectMemories"],
  [167, "ProjectLibrary"],
  [168, "CoordinatorRollover"],
  [169, "ProjectContextDeliveries"],
  [170, "WorktreeRepositories"],
  [171, "ProjectionThreadsWatchdogIndex"],
  [172, "ProgressiveContextInjection"],
  [173, "ProjectMemoryLifecycleAndHygiene"],
];

const LEGACY_MOD_BANDS: ReadonlyArray<LegacyModMigrationBand> = [
  {
    firstId: FIRST_LEGACY_MOD_MIGRATION_ID,
    names: new Map<number, string>(LEGACY_MOD_MIGRATIONS),
  },
  {
    firstId: 165,
    names: new Map<number, string>(LEGACY_MOD_V0_1_18_MIGRATIONS),
  },
];

type LegacyModResolution =
  | { readonly kind: "none" }
  | { readonly kind: "invalid" }
  | { readonly kind: "legacy"; readonly firstId: number };

function resolveLegacyModBand(
  history: ReadonlyArray<MigrationRow>,
  throughId?: number,
): LegacyModResolution {
  for (const band of LEGACY_MOD_BANDS) {
    if (throughId !== undefined && throughId < band.firstId) continue;
    const later = history.filter((row) => row.id >= band.firstId);
    if (later.length === 0) continue;
    const hasLegacy = later.some((row) => band.names.get(row.id) === row.name);
    if (!hasLegacy) continue;
    const allLegacy = later.every((row) => band.names.get(row.id) === row.name);
    return allLegacy ? { kind: "legacy", firstId: band.firstId } : { kind: "invalid" };
  }
  return { kind: "none" };
}

/**
 * The migration history as startup's legacy Mod reconciliation leaves it,
 * or null when legacy Mod ledger rows (v0.1.16 136..141 or v0.1.17/v0.1.18 165..173)
 * are mixed with unexpected migrations.
 */
export function reconciledLegacyModHistory(
  history: ReadonlyArray<MigrationRow>,
  throughId?: number,
): ReadonlyArray<MigrationRow> | null {
  const resolution = resolveLegacyModBand(history, throughId);
  if (resolution.kind === "none") return history;
  if (resolution.kind === "invalid") return null;
  return history.filter((row) => row.id < resolution.firstId);
}

/**
 * Clears only legacy Mod ledger rows (v0.1.16 136..141 or v0.1.17/v0.1.18 165..173)
 * from `effect_sql_migrations` so upstream migrations through 178 and renumbered idempotent
 * Mod migrations 179..187 can run. Never drops or modifies any Mod business tables or user rows.
 */
export const reconcileLegacyModMigrations = Effect.fn("reconcileLegacyModMigrations")(function* (
  throughId?: number,
) {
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
      const resolution = resolveLegacyModBand(
        history.map((row) => ({ id: row.migration_id, name: row.name })),
        throughId,
      );
      if (resolution.kind === "none") return [] as Array<readonly [number, string]>;
      if (resolution.kind === "invalid") {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: "Cannot upgrade legacy Mod database with unexpected later migrations.",
        });
      }
      const rowsToClear = history.filter((row) => row.migration_id >= resolution.firstId);
      for (const row of rowsToClear) {
        yield* sql`
          DELETE FROM effect_sql_migrations
          WHERE migration_id = ${row.migration_id} AND name = ${row.name}
        `;
      }
      const cleared = rowsToClear.map((row) => [row.migration_id, row.name] as const);
      yield* Effect.log("Reconciled legacy Mod migration ledger entries").pipe(
        Effect.annotateLogs({
          cleared: cleared.map(([id, name]) => `${id}_${name}`),
        }),
      );
      return cleared;
    }),
  );
});
