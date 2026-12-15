import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { makeLayerFromPath, makeLayerSetup } from "../../persistence/Sqlite.ts";
import Migration0001 from "./migrations/001_Work.ts";
import Migration0002 from "./migrations/002_ThreadTies.ts";

const MIGRATIONS = { "1_Work": Migration0001, "2_ThreadTies": Migration0002 };
const LATEST_MIGRATION = Object.keys(MIGRATIONS).length;
const MIGRATIONS_TABLE = "moorage_work_migrations";
const WORK_DATABASE_FILE = "moorage-work.sqlite";

/** An older release is running on storage a newer one changed. It must not write to it. */
export class WorkDatabaseNewerError extends Schema.TaggedError<WorkDatabaseNewerError>()(
  "WorkDatabaseNewerError",
  { found: Schema.Number, known: Schema.Number },
) {
  override get message(): string {
    return `${WORK_DATABASE_FILE} was written by a newer release (step ${this.found}, this one knows ${this.known}). Nothing in it was changed.`;
  }
}

/**
 * The Work part's own database. Nothing else opens it, so the part can move to a program of
 * its own with this file.
 */
export class WorkDatabase extends Context.Service<
  WorkDatabase,
  { readonly sql: SqlClient.SqlClient }
>()("t3/moorage/work/WorkDatabase") {}

const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Migrator.make({})({ loader: Migrator.fromRecord(MIGRATIONS), table: MIGRATIONS_TABLE });
  const [row] = yield* sql<{ readonly found: number }>`
    SELECT MAX(migration_id) AS found FROM ${sql(MIGRATIONS_TABLE)}
  `;
  const found = row?.found ?? 0;
  if (found > LATEST_MIGRATION) {
    return yield* new WorkDatabaseNewerError({ found, known: LATEST_MIGRATION });
  }
}).pipe(Effect.withSpan("WorkDatabase.migrate"));

const layerOver = <E, R>(client: Layer.Layer<SqlClient.SqlClient, E, R>) =>
  Layer.effect(
    WorkDatabase,
    Effect.map(SqlClient.SqlClient, (sql) => WorkDatabase.of({ sql })),
  ).pipe(Layer.provide(client));

const layerSetup = makeLayerSetup(migrate);

export const layerMemory = layerOver(
  Layer.provideMerge(layerSetup, NodeSqliteClient.layer({ filename: ":memory:" })),
);

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layerOver(makeLayerFromPath(() => layerSetup)(path.join(stateDir, WORK_DATABASE_FILE)));
  }),
);
