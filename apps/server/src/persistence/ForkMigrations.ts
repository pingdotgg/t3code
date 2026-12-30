import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import Fork001 from "./Migrations/fork/001_Bots.ts";
import Fork002 from "./Migrations/fork/002_TeamRelayBots.ts";
import Fork003 from "./Migrations/fork/003_BotGateway.ts";
import Fork004 from "./Migrations/fork/004_BotRoutines.ts";
import Fork005 from "./Migrations/fork/005_BotRoutineLedger.ts";
import Fork006 from "./Migrations/fork/006_BotSkills.ts";
import Fork007 from "./Migrations/fork/007_ScheduledTaskSkills.ts";
import Fork008 from "./Migrations/fork/008_RoutineTriggers.ts";
import Fork009 from "./Migrations/fork/009_RoutineMailboxCursor.ts";
import Fork010 from "./Migrations/fork/010_BotAvatar.ts";
import Fork011 from "./Migrations/fork/011_SeededDefaults.ts";
import Fork012 from "./Migrations/fork/012_BotWakeProofSecretRequests.ts";
import Fork013 from "./Migrations/fork/013_BotTruSphereGateway.ts";
import Fork014 from "./Migrations/fork/014_TruSphereGatewayClient.ts";
import Fork015 from "./Migrations/fork/015_BotMemory.ts";
import Fork016 from "./Migrations/fork/016_BotAvatarColor.ts";
import Fork017 from "./Migrations/fork/017_BotAvatarCharacter.ts";
import Fork018 from "./Migrations/fork/018_BotRoutineProposals.ts";
import Fork019 from "./Migrations/fork/019_BotAccess.ts";
import Fork020 from "./Migrations/fork/020_BotFallbackModels.ts";
import Fork021 from "./Migrations/fork/021_BotConfigChanges.ts";
import Fork022 from "./Migrations/fork/022_BotThreadInstructionsSeen.ts";
import Fork023 from "./Migrations/fork/023_PersonalSlackThreadTaint.ts";
import Fork024 from "./Migrations/fork/024_BubbleThreadsIndex.ts";
import Fork025 from "./Migrations/fork/025_SubscriptionEvents.ts";

// Fork-only schema keeps its own ledger: upstream numbers its migrations sequentially and the
// migrator skips every id up to the highest recorded, so sharing ids would drop upstream schema.
const FORK_MIGRATIONS_TABLE = "fork_sql_migrations";

const forkMigrationEntries = [
  [1, "Bots", Fork001],
  [2, "TeamRelayBots", Fork002],
  [3, "BotGateway", Fork003],
  [4, "BotRoutines", Fork004],
  [5, "BotRoutineLedger", Fork005],
  [6, "BotSkills", Fork006],
  [7, "ScheduledTaskSkills", Fork007],
  [8, "RoutineTriggers", Fork008],
  [9, "RoutineMailboxCursor", Fork009],
  [10, "BotAvatar", Fork010],
  [11, "SeededDefaults", Fork011],
  [12, "BotWakeProofSecretRequests", Fork012],
  [13, "BotTruSphereGateway", Fork013],
  [14, "TruSphereGatewayClient", Fork014],
  [15, "BotMemory", Fork015],
  [16, "BotAvatarColor", Fork016],
  [17, "BotAvatarCharacter", Fork017],
  [18, "BotRoutineProposals", Fork018],
  [19, "BotAccess", Fork019],
  [20, "BotFallbackModels", Fork020],
  [21, "BotConfigChanges", Fork021],
  [22, "BotThreadInstructionsSeen", Fork022],
  [23, "PersonalSlackThreadTaint", Fork023],
  [24, "BubbleThreadsIndex", Fork024],
  [25, "SubscriptionEvents", Fork025],
] as const;

const latestForkMigrationId = Math.max(...forkMigrationEntries.map(([id]) => id));

// Fork builds before the split recorded fork migration N as upstream id 133 + N.
const LEGACY_UPSTREAM_OFFSET = 133;
const legacyUpstreamIds = new Map<number, string>(
  forkMigrationEntries.map(([id, name]) => [id + LEGACY_UPSTREAM_OFFSET, name]),
);

/** A fork migration an older build recorded in upstream's ledger, before adoptLegacyForkMigrations moves it. */
export const isLegacyForkMigrationRow = (row: { readonly id: number; readonly name: string }) =>
  legacyUpstreamIds.get(row.id) === row.name;

const tableExists = Effect.fn("ForkMigrations.tableExists")(function* (table: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${table}`;
  return rows.length > 0;
});

const legacyForkRows = Effect.fn("ForkMigrations.legacyForkRows")(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* tableExists("effect_sql_migrations"))) return [];
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id > ${LEGACY_UPSTREAM_OFFSET}
  `;
  return rows.filter((row) => legacyUpstreamIds.get(row.migration_id) === row.name);
});

export const hasPendingForkMigrations = Effect.fn("ForkMigrations.hasPending")(function* () {
  const sql = yield* SqlClient.SqlClient;
  if ((yield* legacyForkRows()).length > 0) return true;
  if (!(yield* tableExists(FORK_MIGRATIONS_TABLE))) return true;
  const [row] = yield* sql<{ readonly latestId: number | null }>`
    SELECT MAX(migration_id) AS latestId FROM ${sql(FORK_MIGRATIONS_TABLE)}
  `;
  return (row?.latestId ?? 0) < latestForkMigrationId;
});

// Moves fork rows out of upstream's ledger so upstream's own ids 134+ can run.
export const adoptLegacyForkMigrations = Effect.fn("ForkMigrations.adoptLegacy")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const legacy = yield* legacyForkRows();
  if (legacy.length === 0) return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        CREATE TABLE IF NOT EXISTS ${sql(FORK_MIGRATIONS_TABLE)} (
          migration_id integer PRIMARY KEY NOT NULL,
          created_at datetime NOT NULL DEFAULT current_timestamp,
          name VARCHAR(255) NOT NULL
        )
      `;
      for (const row of legacy) {
        yield* sql`
          INSERT OR IGNORE INTO ${sql(FORK_MIGRATIONS_TABLE)} (migration_id, name)
          VALUES (${row.migration_id - LEGACY_UPSTREAM_OFFSET}, ${row.name})
        `;
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = ${row.migration_id}`;
      }
    }),
  );
  yield* Effect.log("Moved fork migrations into their own ledger").pipe(
    Effect.annotateLogs({ migrations: legacy.map((row) => `${row.migration_id}_${row.name}`) }),
  );
});

const run = Migrator.make({});

// The migrator always takes a write lock, which a read-only CLI startup must not do for a no-op.
export const runForkMigrations = Effect.fn("ForkMigrations.run")(function* () {
  if (!(yield* hasPendingForkMigrations())) return [];
  return yield* run({
    loader: Migrator.fromRecord(
      Object.fromEntries(
        forkMigrationEntries.map(([id, name, migration]) => [`${id}_${name}`, migration]),
      ),
    ),
    table: FORK_MIGRATIONS_TABLE,
  });
});
