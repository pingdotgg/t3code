import * as NodeURL from "node:url";

import { readMigrationFiles } from "drizzle-orm/migrator";
import { migrate as applyMigrations } from "drizzle-orm/pg-core/async";
import * as Effect from "effect/Effect";

import { type CloudDatabase, CloudDbError } from "../db.ts";

export const migrationsFolder = NodeURL.fileURLToPath(new URL("../../migrations", import.meta.url));

/** Applies the committed migrations that are missing, on `pg` and PGlite alike. */
export const migrate = Effect.fn("persistence.migrate")(function* (db: CloudDatabase) {
  yield* Effect.tryPromise({
    try: () => applyMigrations(readMigrationFiles({ migrationsFolder }), db, { migrationsFolder }),
    catch: (cause) => new CloudDbError({ operation: "migrate", cause }),
  });
});
