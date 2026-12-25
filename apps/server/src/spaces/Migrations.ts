import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import Migration0001 from "./Migrations/001_Spaces.ts";
import Migration0002 from "./Migrations/002_Core.ts";
import Migration0003 from "./Migrations/003_RevisionPreimages.ts";
import Migration0004 from "./Migrations/004_PageOwners.ts";
import Migration0005 from "./Migrations/005_ReferenceIdentity.ts";
import Migration0006 from "./Migrations/006_Recovery.ts";
import Migration0007 from "./Migrations/007_Search.ts";
import Migration0008 from "./Migrations/008_Assets.ts";
import Migration0009 from "./Migrations/009_AssetReconciliation.ts";
import Migration0010 from "./Migrations/010_AssetCollection.ts";
import Migration0011 from "./Migrations/011_PageActivity.ts";
import Migration0012 from "./Migrations/012_PageLibrary.ts";
import Migration0013 from "./Migrations/013_LibraryRevisions.ts";
import Migration0014 from "./Migrations/014_PageShares.ts";
import Migration0015 from "./Migrations/015_PageIcon.ts";
import Migration0016 from "./Migrations/016_PageBodyRevision.ts";
import Migration0017 from "./Migrations/017_Databases.ts";
import Migration0018 from "./Migrations/018_ComputedProperties.ts";
import Migration0019 from "./Migrations/019_DatabaseOrphans.ts";
import Migration0020 from "./Migrations/020_DatabaseQueryIndexes.ts";
import Migration0021 from "./Migrations/021_SyncedRefs.ts";
import Migration0022 from "./Migrations/022_Comments.ts";
import Migration0023 from "./Migrations/023_PageShareResponses.ts";
import Migration0024 from "./Migrations/024_PageLibraryIndexes.ts";
import Migration0025 from "./Migrations/025_PageTemplates.ts";
import Migration0026 from "./Migrations/026_FormLinks.ts";
import Migration0027 from "./Migrations/027_RevisionActors.ts";
import Migration0028 from "./Migrations/028_PageSessions.ts";
import Migration0029 from "./Migrations/029_AgentRequests.ts";
import Migration0030 from "./Migrations/030_PageLinks.ts";
import Migration0031 from "./Migrations/031_RowAgentRuns.ts";
import Migration0032 from "./Migrations/032_GoogleDrive.ts";
import * as SpacesSql from "./SpacesSql.ts";

const APPLICATION_ID = 0x53504143;
const migrationEntries = [
  [1, "Spaces", Migration0001],
  [2, "Core", Migration0002],
  [3, "RevisionPreimages", Migration0003],
  [4, "PageOwners", Migration0004],
  [5, "ReferenceIdentity", Migration0005],
  [6, "Recovery", Migration0006],
  [7, "Search", Migration0007],
  [8, "Assets", Migration0008],
  [9, "AssetReconciliation", Migration0009],
  [10, "AssetCollection", Migration0010],
  [11, "PageActivity", Migration0011],
  [12, "PageLibrary", Migration0012],
  [13, "LibraryRevisions", Migration0013],
  [14, "PageShares", Migration0014],
  [15, "PageIcon", Migration0015],
  [16, "PageBodyRevision", Migration0016],
  [17, "Databases", Migration0017],
  [18, "ComputedProperties", Migration0018],
  [19, "DatabaseOrphans", Migration0019],
  [20, "DatabaseQueryIndexes", Migration0020],
  [21, "SyncedRefs", Migration0021],
  [22, "Comments", Migration0022],
  [23, "PageShareResponses", Migration0023],
  [24, "PageLibraryIndexes", Migration0024],
  [25, "PageTemplates", Migration0025],
  [26, "FormLinks", Migration0026],
  [27, "RevisionActors", Migration0027],
  [28, "PageSessions", Migration0028],
  [29, "AgentRequests", Migration0029],
  [30, "PageLinks", Migration0030],
  [31, "RowAgentRuns", Migration0031],
  [32, "GoogleDrive", Migration0032],
] as const;

export class SpacesDatabaseMismatchError extends Schema.TaggedError<SpacesDatabaseMismatchError>()(
  "SpacesDatabaseMismatchError",
  { reason: Schema.Literals(["foreign-database", "migration-history"]) },
) {
  override get message() {
    return "This database is not compatible with this version of Spaces.";
  }
}

export class SpacesMigrationFailedError extends Schema.TaggedError<SpacesMigrationFailedError>()(
  "SpacesMigrationFailedError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Spaces schema initialization failed.";
  }
}

export const assertSpacesDatabase = Effect.fn("SpacesMigrations.assertDatabase")(function* () {
  const sql = yield* SpacesSql.SpacesSql;
  const [application] = yield* sql<{ readonly application_id: number }>`PRAGMA application_id`;
  const objects = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1
  `;
  if (application?.application_id === 0 && objects.length === 0) return;
  if (application?.application_id !== APPLICATION_ID) {
    return yield* new SpacesDatabaseMismatchError({ reason: "foreign-database" });
  }
  const ledger = yield* sql`
    SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (ledger.length === 0) {
    return yield* new SpacesDatabaseMismatchError({ reason: "migration-history" });
  }
  const recorded = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id LIMIT ${migrationEntries.length + 1}
  `;
  for (const [index, row] of recorded.entries()) {
    const expected = migrationEntries[index];
    if (row.migration_id !== expected?.[0] || row.name !== expected[1]) {
      return yield* new SpacesDatabaseMismatchError({ reason: "migration-history" });
    }
  }
});

const migrate = Migrator.make({});

export const runMigrations = Effect.fn("SpacesMigrations.run")(function* () {
  const sql = yield* SpacesSql.SpacesSql;
  // Keep Migrator's generic tag inside boot; application code receives only SpacesSql.
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* assertSpacesDatabase();
      yield* sql.unsafe(`PRAGMA application_id = ${APPLICATION_ID}`);
      return yield* migrate({
        loader: Migrator.fromRecord(
          Object.fromEntries(
            migrationEntries.map(([id, name, migration]) => [
              `${id}_${name}`,
              migration.pipe(Effect.provideService(SpacesSql.SpacesSql, sql)),
            ]),
          ),
        ),
      }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        // Migrator reports migration failures as typed errors; readiness needs a recoverable failure.
        Effect.catchIf(
          (cause): cause is Migrator.MigrationError => cause instanceof Migrator.MigrationError,
          (cause) => new SpacesMigrationFailedError({ cause }),
        ),
      );
    }),
  );
});
