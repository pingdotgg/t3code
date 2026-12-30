import * as NodeURL from "node:url";

import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { migrate as applyMigrations } from "drizzle-orm/pg-core/async";
import * as Effect from "effect/Effect";

import { type CloudDatabase, CloudDbError } from "../db.ts";

export const migrationsFolder = NodeURL.fileURLToPath(new URL("../../migrations", import.meta.url));

/**
 * Applies the committed migrations that are missing, on `pg` and PGlite alike. One server at a
 * time: drizzle reads what is missing before it takes any lock.
 */
export const migrate = Effect.fn("persistence.migrate")(function* (db: CloudDatabase) {
  yield* Effect.tryPromise({
    try: () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('migrate', 9))`);
        await applyMigrations(readMigrationFiles({ migrationsFolder }), tx, { migrationsFolder });
      }),
    catch: (cause) => new CloudDbError({ operation: "migrate", cause }),
  });
});
