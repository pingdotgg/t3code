import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { makeLayerFromPath, makeLayerSetup } from "../persistence/Sqlite.ts";
import Migration0001 from "./migrations/001_Artifacts.ts";
import Migration0002 from "./migrations/002_ArtifactSites.ts";
import Migration0003 from "./migrations/003_ArtifactVersionsCommentsShares.ts";
import Migration0004 from "./migrations/004_ArtifactSeriesSpotWidth.ts";
import Migration0005 from "./migrations/005_SnapFixed.ts";

const MIGRATIONS = {
  "1_Artifacts": Migration0001,
  "2_ArtifactSites": Migration0002,
  "3_ArtifactVersionsCommentsShares": Migration0003,
  "4_ArtifactSeriesSpotWidth": Migration0004,
  "5_SnapFixed": Migration0005,
};
const LATEST_MIGRATION = Object.keys(MIGRATIONS).length;

/** Not T3 Code's table name: its own checks read that one and would take our steps for its. */
const MIGRATIONS_TABLE = "moorage_migrations";

/** An older release is running on storage a newer one changed. It must not write to it. */
export class MoorageDatabaseNewerError extends Schema.TaggedError<MoorageDatabaseNewerError>()(
  "MoorageDatabaseNewerError",
  { found: Schema.Number, known: Schema.Number },
) {
  override get message(): string {
    return `moorage.sqlite was written by a newer release (step ${this.found}, this one knows ${this.known}). Nothing in it was changed.`;
  }
}

/**
 * Moorage Next's own database, beside T3 Code's. T3 Code numbers its steps itself and skips its
 * migrator once its own head is reached, so ours live in a file of their own.
 */
export class MoorageDatabase extends Context.Service<
  MoorageDatabase,
  { readonly sql: SqlClient.SqlClient }
>()("t3/moorage/MoorageDatabase") {}

/** A step recorded under a number that names another step here, such as one a branch numbered before it merged. */
export class MoorageDatabaseStepsDifferError extends Schema.TaggedError<MoorageDatabaseStepsDifferError>()(
  "MoorageDatabaseStepsDifferError",
  { step: Schema.Number, recorded: Schema.String, expected: Schema.String },
) {
  override get message(): string {
    return `moorage.sqlite records step ${this.step} as ${this.recorded}, but this release's step ${this.step} is ${this.expected}. Nothing in it was changed.`;
  }
}

const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The migrator skips steps by number alone, so a step recorded under another name would be skipped.
  const [table] = yield* sql<{ readonly found: number }>`
    SELECT COUNT(*) AS found FROM sqlite_master WHERE type = 'table' AND name = ${MIGRATIONS_TABLE}
  `;
  if ((table?.found ?? 0) > 0) {
    const recorded = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM ${sql(MIGRATIONS_TABLE)}
    `;
    for (const { migration_id: step, name } of recorded) {
      const expected = Object.keys(MIGRATIONS)
        .find((key) => key.startsWith(`${step}_`))
        ?.slice(`${step}_`.length);
      if (expected !== undefined && expected !== name) {
        return yield* new MoorageDatabaseStepsDifferError({ step, recorded: name, expected });
      }
    }
  }
  yield* Migrator.make({})({ loader: Migrator.fromRecord(MIGRATIONS), table: MIGRATIONS_TABLE });
  const [row] = yield* sql<{ readonly found: number }>`
    SELECT MAX(migration_id) AS found FROM ${sql(MIGRATIONS_TABLE)}
  `;
  const found = row?.found ?? 0;
  if (found > LATEST_MIGRATION) {
    return yield* new MoorageDatabaseNewerError({ found, known: LATEST_MIGRATION });
  }
}).pipe(Effect.withSpan("MoorageDatabase.migrate"));

const layerOver = <E, R>(client: Layer.Layer<SqlClient.SqlClient, E, R>) =>
  Layer.effect(
    MoorageDatabase,
    Effect.map(SqlClient.SqlClient, (sql) => MoorageDatabase.of({ sql })),
  ).pipe(Layer.provide(client));

const layerSetup = makeLayerSetup(migrate);

export const layerMemory = layerOver(
  Layer.provideMerge(layerSetup, NodeSqliteClient.layer({ filename: ":memory:" })),
);

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layerOver(makeLayerFromPath(() => layerSetup)(path.join(stateDir, "moorage.sqlite")));
  }),
);
