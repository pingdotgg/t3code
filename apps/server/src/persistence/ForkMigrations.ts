/**
 * This fork's migrations, recorded in their own ledger so upstream's ids and files stay upstream's.
 *
 * `withForkMigrations` wraps upstream's `runMigrations`: it first moves any fork rows out of
 * upstream's ledger, then lets upstream migrate, then runs the fork migrations below.
 */
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import type { RunMigrationsOptions } from "./Migrations.ts";
import ProvisionOperations from "./ForkMigrations/001_ProvisionOperations.ts";
import BoxUsage from "./ForkMigrations/002_BoxUsage.ts";
import BoxUsageOrigin from "./ForkMigrations/003_BoxUsageOrigin.ts";
import ProvisionedChats from "./ForkMigrations/004_ProvisionedChats.ts";
import ProvisionedChatsV2 from "./ForkMigrations/005_ProvisionedChatsV2.ts";
import ScheduledTaskTarget from "./ForkMigrations/006_ScheduledTaskTarget.ts";
import DiagnosticsReadGrants from "./ForkMigrations/007_DiagnosticsReadGrants.ts";
import RecoveryScanIndexes from "./ForkMigrations/008_RecoveryScanIndexes.ts";
import DropDuplicateDelegatedCompletionIndex from "./ForkMigrations/009_DropDuplicateDelegatedCompletionIndex.ts";
import CompletedRunsByAccountIndex from "./ForkMigrations/010_CompletedRunsByAccountIndex.ts";
import ScheduledTaskLoadBalance from "./ForkMigrations/011_ScheduledTaskLoadBalance.ts";
import ScheduledTaskLastFire from "./ForkMigrations/012_ScheduledTaskLastFire.ts";
import AutomationThreadBackfill from "./ForkMigrations/013_AutomationThreadBackfill.ts";
import TurnItemBlobs from "./ForkMigrations/014_TurnItemBlobs.ts";
import ExpireUnownedTurnBlobRefs from "./ForkMigrations/015_ExpireUnownedTurnBlobRefs.ts";
import AutomationsThreadGroup from "./ForkMigrations/016_AutomationsThreadGroup.ts";

export const forkMigrationEntries = [
  [1, "ProvisionOperations", ProvisionOperations],
  [2, "BoxUsage", BoxUsage],
  [3, "BoxUsageOrigin", BoxUsageOrigin],
  [4, "ProvisionedChats", ProvisionedChats],
  [5, "ProvisionedChatsV2", ProvisionedChatsV2],
  [6, "ScheduledTaskTarget", ScheduledTaskTarget],
  [7, "DiagnosticsReadGrants", DiagnosticsReadGrants],
  [8, "RecoveryScanIndexes", RecoveryScanIndexes],
  [9, "DropDuplicateDelegatedCompletionIndex", DropDuplicateDelegatedCompletionIndex],
  [10, "CompletedRunsByAccountIndex", CompletedRunsByAccountIndex],
  [11, "ScheduledTaskLoadBalance", ScheduledTaskLoadBalance],
  [12, "ScheduledTaskLastFire", ScheduledTaskLastFire],
  [13, "AutomationThreadBackfill", AutomationThreadBackfill],
  [14, "TurnItemBlobs", TurnItemBlobs],
  [15, "ExpireUnownedTurnBlobRefs", ExpireUnownedTurnBlobRefs],
  [16, "AutomationsThreadGroup", AutomationsThreadGroup],
] as const;

// Fork migrations that older builds recorded in upstream's ledger and that no longer run. The
// tables they created stay where they were; new databases never get them.
const droppedForkMigrations = new Set([
  "ProjectionThreadHandoff",
  "Automations",
  "AutomationsModel",
]);

const forkTable = "fork_sql_migrations";
const forkIds = new Map<string, number>(forkMigrationEntries.map(([id, name]) => [name, id]));
const latestForkId = Math.max(...forkIds.values());
const isFork = (name: string) => forkIds.has(name) || droppedForkMigrations.has(name);

/** The upstream ledger as `moveForkLedger` leaves it, so pre-migration validation accepts fork-era ledgers. */
export function reconciledForkLedgerHistory(
  recorded: ReadonlyArray<{ readonly id: number; readonly name: string }>,
  upstreamManifest: ReadonlyArray<readonly [number, string]>,
): ReadonlyArray<{ readonly id: number; readonly name: string }> {
  if (!recorded.some((row) => isFork(row.name))) return recorded;
  const upstreamIds = new Map<string, number>(upstreamManifest.map(([id, name]) => [name, id]));
  return recorded
    .filter((row) => !isFork(row.name))
    .map((row) => ({ id: upstreamIds.get(row.name) ?? row.id, name: row.name }))
    .toSorted((a, b) => a.id - b.id);
}

const readUpstreamLedger = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return [];
  return yield* sql<{
    readonly migration_id: number;
    readonly name: string;
    readonly created_at: string;
  }>`SELECT migration_id, name, created_at FROM effect_sql_migrations`;
});

/** Whether a full migration would write the fork ledger; checked without the write lock. */
export const hasPendingForkMigrations = Effect.fn("hasPendingForkMigrations")(function* () {
  if ((yield* readUpstreamLedger()).some((row) => isFork(row.name))) return true;
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${forkTable}
  `;
  if (tables.length === 0) return true;
  const [row] = yield* sql<{
    readonly latestId: number | null;
  }>`SELECT MAX(migration_id) AS latestId FROM ${sql(forkTable)}`;
  return (row?.latestId ?? 0) < latestForkId;
});

const runFork = Migrator.make({});
const forkLoader = Migrator.fromRecord(
  Object.fromEntries(
    forkMigrationEntries.map(([id, name, migration]) => [`${id}_${name}`, migration]),
  ),
);

/**
 * Older fork builds interleaved fork migrations with upstream's in `effect_sql_migrations`. By name,
 * give each upstream migration upstream's id and move each fork migration to the fork ledger, so
 * upstream's migrator resumes after the last upstream migration that ran. A ledger with no fork
 * rows (fresh, upstream, already repaired) is left alone.
 */
const moveForkLedger = Effect.fn("moveForkLedger")(function* (
  upstreamIds: ReadonlyMap<string, number>,
) {
  const sql = yield* SqlClient.SqlClient;
  // The transaction takes the write lock, which a current ledger must not wait for.
  if (!(yield* readUpstreamLedger()).some((row) => isFork(row.name))) return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const rows = yield* readUpstreamLedger();
      if (!rows.some((row) => isFork(row.name))) return;

      yield* sql`
        CREATE TABLE IF NOT EXISTS ${sql(forkTable)} (
          migration_id integer PRIMARY KEY NOT NULL,
          created_at datetime NOT NULL DEFAULT current_timestamp,
          name VARCHAR(255) NOT NULL
        )
      `;
      const moved = rows.filter(
        (row) =>
          isFork(row.name) || (upstreamIds.get(row.name) ?? row.migration_id) !== row.migration_id,
      );
      // Delete every moved row before inserting any, so a new id never collides with an old one.
      for (const row of moved) {
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = ${row.migration_id}`;
      }
      for (const row of moved) {
        const forkId = forkIds.get(row.name);
        const upstreamId = upstreamIds.get(row.name);
        if (forkId !== undefined) {
          yield* sql`
            INSERT OR IGNORE INTO ${sql(forkTable)} (migration_id, name, created_at)
            VALUES (${forkId}, ${row.name}, ${row.created_at})
          `;
        } else if (upstreamId !== undefined) {
          yield* sql`
            INSERT INTO effect_sql_migrations (migration_id, name, created_at)
            VALUES (${upstreamId}, ${row.name}, ${row.created_at})
          `;
        }
      }
    }),
  );
});

/** Pipe for upstream's `runMigrations`; fork migrations run only on a full migration. */
export const withForkMigrations =
  (upstreamManifest: ReadonlyArray<readonly [number, string]>) =>
  <A, E, R>(runUpstream: Effect.Effect<A, E, R>, options?: RunMigrationsOptions) =>
    Effect.gen(function* () {
      yield* moveForkLedger(new Map(upstreamManifest.map(([id, name]) => [name, id])));
      const executed = yield* runUpstream;
      if (options?.toMigrationInclusive !== undefined) return executed;
      if (!(yield* hasPendingForkMigrations())) return executed;
      const forkExecuted = yield* runFork({ loader: forkLoader, table: forkTable });
      if (forkExecuted.length > 0) {
        yield* Effect.log("Fork migrations ran successfully").pipe(
          Effect.annotateLogs({ migrations: forkExecuted.map(([id, name]) => `${id}_${name}`) }),
        );
      }
      return executed;
    });
