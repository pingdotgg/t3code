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
import Migration0001 from "./migrations/001_Products.ts";

const MIGRATIONS = { "1_Products": Migration0001 };
const LATEST_MIGRATION = Object.keys(MIGRATIONS).length;
const MIGRATIONS_TABLE = "moorage_products_migrations";
export const PRODUCTS_DATABASE_FILE = "moorage-products.sqlite";

/** An older release is running on storage a newer one changed. It must not write to it. */
export class ProductsDatabaseNewerError extends Schema.TaggedError<ProductsDatabaseNewerError>()(
  "ProductsDatabaseNewerError",
  { found: Schema.Number, known: Schema.Number },
) {
  override get message(): string {
    return `${PRODUCTS_DATABASE_FILE} was written by a newer release (step ${this.found}, this one knows ${this.known}). Nothing in it was changed.`;
  }
}

/**
 * The Products part's own database. Nothing else opens it, so the part can move to a program of
 * its own with this file.
 */
export class ProductsDatabase extends Context.Service<
  ProductsDatabase,
  { readonly sql: SqlClient.SqlClient }
>()("t3/moorage/products/ProductsDatabase") {}

const migrate = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Migrator.make({})({ loader: Migrator.fromRecord(MIGRATIONS), table: MIGRATIONS_TABLE });
  const [row] = yield* sql<{ readonly found: number }>`
    SELECT MAX(migration_id) AS found FROM ${sql(MIGRATIONS_TABLE)}
  `;
  const found = row?.found ?? 0;
  if (found > LATEST_MIGRATION) {
    return yield* new ProductsDatabaseNewerError({ found, known: LATEST_MIGRATION });
  }
}).pipe(Effect.withSpan("ProductsDatabase.migrate"));

const layerOver = <E, R>(client: Layer.Layer<SqlClient.SqlClient, E, R>) =>
  Layer.effect(
    ProductsDatabase,
    Effect.map(SqlClient.SqlClient, (sql) => ProductsDatabase.of({ sql })),
  ).pipe(Layer.provide(client));

const layerSetup = makeLayerSetup(migrate);

export const layerMemory = layerOver(
  Layer.provideMerge(layerSetup, NodeSqliteClient.layer({ filename: ":memory:" })),
);

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layerOver(
      makeLayerFromPath(() => layerSetup)(path.join(stateDir, PRODUCTS_DATABASE_FILE)),
    );
  }),
);
