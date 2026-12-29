// oxlint-disable effecttsgo/node-builtin-import -- names databases for tests, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate as applyMigrations } from "drizzle-orm/pg-core/async";
import * as Effect from "effect/Effect";
import * as Pg from "pg";

import { migrate, migrationsFolder } from "../persistence/migrate.ts";

/**
 * A new database on the PostgreSQL at `serverUrl`, for what PGlite cannot show with its one
 * connection. With `before`, it stops short of the migration of that name.
 */
export const createDatabase = async (serverUrl: string, before?: string) => {
  const name = `cabricode_test_${NodeCrypto.randomUUID().replaceAll("-", "")}`;
  const admin = new Pg.default.Client({ connectionString: serverUrl });
  await admin.connect();
  await admin.query(`create database ${name}`);
  const url = new URL(serverUrl);
  url.pathname = name;
  // As many connections as the server has.
  const pool = new Pg.default.Pool({ connectionString: url.href, max: 20 });
  const db = drizzle({ client: pool });
  if (before !== undefined) {
    const earlier = readMigrationFiles({ migrationsFolder }).filter(
      (migration) => migration.name < before,
    );
    await applyMigrations(earlier, db, { migrationsFolder });
  }
  return {
    db,
    /** Applies the migrations that are missing, as the server does when it starts. */
    upgrade: () => Effect.runPromise(migrate(db)),
    /** Says how many deadlocks it had. The connections report theirs when they close. */
    drop: async (): Promise<number> => {
      await pool.end();
      const { rows } = await admin.query<{ deadlocks: string }>(
        "select deadlocks from pg_stat_database where datname = $1",
        [name],
      );
      await admin.query(`drop database ${name}`);
      await admin.end();
      return Number(rows[0]!.deadlocks);
    },
  };
};
