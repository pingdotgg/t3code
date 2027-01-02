import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import {
  BUILD_MIGRATION_HEAD,
  checkMigrations,
  checkDatabaseFile,
  isDatabaseBusy,
  runMigrations,
} from "./Migrations.ts";
import { missingDatabaseError } from "./databaseMigrationHead.ts";
import { initializeV2Database } from "./initializeV2Database.ts";
import {
  recoverUnfinishedRewrite,
  refuseEmptiedDatabase,
  refuseUnfinishedRewrite,
  rewriteNoCopyOnWrite,
} from "./rewriteNoCopyOnWrite.ts";
import * as ServerConfig from "../config.ts";
import * as ServerOwnership from "../serverOwnership.ts";

export const WAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;

export const SqliteClientLayer = Context.Reference<typeof NodeSqliteClient.layer>(
  "t3/persistence/Sqlite/SqliteClientLayer",
  { defaultValue: () => NodeSqliteClient.layer },
);

export class ServerOwnsDatabaseError extends Schema.TaggedError<ServerOwnsDatabaseError>()(
  "ServerOwnsDatabaseError",
  { stateDir: Schema.String },
) {
  override get message(): string {
    return `Another T3 Code process, usually a running server, owns ${this.stateDir}, and this CLI would change its database schema. Use the \`t3\` that matches the running server, or stop that server, then retry. The database was not changed.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

// SQLITE_CORRUPT and SQLITE_NOTADB; node:sqlite reports extended codes whose low byte is the primary code.
const DAMAGED_SQLITE_CODES = new Set([11, 26]);

const causeHasSqliteCode = (error: unknown, matches: (code: number) => boolean): boolean => {
  const seen = new Set<unknown>();
  let cause = error;
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    if (typeof cause.errcode === "number" && matches(cause.errcode)) return true;
    cause = cause.cause;
  }
  return false;
};

const isDamagedDatabase = (error: SqlError.SqlError): boolean =>
  causeHasSqliteCode(error.cause, (code) => DAMAGED_SQLITE_CODES.has(code & 0xff));

// SQLITE_CORRUPT_INDEX: an index lost the entry of a row that is being deleted. The row itself is intact.
export const isMissingIndexEntry = (error: unknown): boolean =>
  causeHasSqliteCode(error, (code) => code === 779);

// Keeps the SqlError type so callers' error channels do not change; the original stays as the cause.
const damagedDatabaseError = (dbPath: string, cause: SqlError.SqlError) =>
  new SqlError.SqlError({
    reason: new SqlError.UnknownError({
      cause,
      operation: "open",
      message: `The T3 Code database at ${dbPath} is damaged or is not a SQLite database, so T3 Code cannot start. To recover, quit T3 Code, then move that file and any -wal and -shm files next to it out of the folder, or replace them with a backup. T3 Code creates a new database on the next start.`,
    }),
  });

// CLI commands open the server's database from another process; migrating behind its owner changes the schema it runs on.
const runMigrationsAsOwner = Effect.fn("SqlitePersistence.runMigrationsAsOwner")(function* () {
  const { dbPath, serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  yield* ServerOwnership.holdServerOwnershipLock(serverRuntimeStatePath).pipe(
    Effect.catchTags({
      ServerAlreadyRunningError: ({ stateDir }) =>
        Effect.fail(new ServerOwnsDatabaseError({ stateDir })),
    }),
  );
  const sql = yield* SqlClient.SqlClient;
  // Existing databases need doctor's offline VACUUM to add pointer maps for this mode.
  const tables = yield* sql<{
    readonly count: number;
  }>`SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'`;
  if (tables[0]?.count === 0) {
    yield* refuseEmptiedDatabase(dbPath);
    yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
  }
  yield* sql`PRAGMA journal_mode = WAL;`;
  yield* runMigrations();
}, Effect.scoped);

/**
 * The last database setup in this process: file check, open, pragmas and migrations. Full
 * telemetry reports it with the startup event.
 */
export const lastSetup: { durationMs?: number; migrated?: boolean } = {};
// Set when a database file starts to open, so the setup time includes the file check and the open.
let openStartedAtMs: number | undefined;

const makeLayerSetup = <E, R>(
  migrate: Effect.Effect<unknown, E, R>,
  options?: { readonly cli?: boolean },
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cli = options?.cli === true;
      const startedAtMs = openStartedAtMs ?? (yield* Clock.currentTimeMillis);
      openStartedAtMs = undefined;
      // CLI and server write from separate processes; wait rather than fail with SQLITE_BUSY.
      yield* sql`PRAGMA busy_timeout = 5000;`;
      const { latest } = yield* checkMigrations();
      yield* sql`PRAGMA foreign_keys = ON;`;
      // FULL fsyncs every event commit; NORMAL syncs only at WAL checkpoints.
      // App crashes lose nothing; OS crashes or power loss can roll back post-checkpoint commits without corruption.
      yield* sql`PRAGMA synchronous = NORMAL;`;
      if (cli) {
        if (latest < BUILD_MIGRATION_HEAD) {
          yield* sql`PRAGMA temp_store = FILE;`;
          yield* migrate;
        } else {
          // A running server owns WAL checkpointing; avoid synchronous checkpoints on a large WAL.
          yield* sql`PRAGMA wal_autocheckpoint = 0;`;
        }
        yield* sql`PRAGMA temp_store = MEMORY;`;
      } else {
        // Existing databases need doctor's offline VACUUM to add pointer maps for this mode.
        const tables = yield* sql<{
          readonly count: number;
        }>`SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'`;
        if (tables[0]?.count === 0) yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
        yield* sql`PRAGMA journal_mode = WAL;`;
        // macOS fsync misses drive caches; F_FULLFSYNC flushes them at checkpoints and is ignored elsewhere.
        yield* sql`PRAGMA checkpoint_fullfsync = ON;`;
        // PASSIVE checkpoints retain peak WAL size until the last connection closes.
        yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
        if (latest < BUILD_MIGRATION_HEAD) {
          // Index builds sort the entire history. Let SQLite spill to disk on the writer worker.
          yield* sql`PRAGMA temp_store = FILE;`;
          yield* migrate;
        }
        yield* sql`PRAGMA temp_store = MEMORY;`;
        // Collecting stats scans every page, and stale small-table stats cause scans after growth; use indexes by default.
        // Connections cache stats; reload after deleting them.
        const statTables = yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'`;
        if (statTables.length > 0) {
          yield* sql`DELETE FROM sqlite_stat1;`;
          yield* sql`ANALYZE sqlite_schema;`;
        }
      }
      lastSetup.durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedAtMs);
      lastSetup.migrated = latest < BUILD_MIGRATION_HEAD;
    }).pipe(Effect.withSpan("Sqlite.setup")),
  );

const layerSetup = makeLayerSetup(runMigrations());

const makeLayerFromPath = <E, R>(
  makeSetup: (dbPath: string) => Layer.Layer<never, E, R>,
  options?: { readonly workers?: boolean },
) =>
  Effect.fn("makeSqlitePersistenceLive")(function* (dbPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sqliteClientLayer = yield* SqliteClientLayer;
    const workers = options?.workers ?? true;
    openStartedAtMs = yield* Clock.currentTimeMillis;
    yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });

    const openError = <A>(error: A) =>
      SqlError.isSqlError(error) && isDamagedDatabase(error)
        ? damagedDatabaseError(dbPath, error)
        : error;
    const resolved = yield* fs.realPath(dbPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (resolved === undefined) {
      const error = missingDatabaseError(dbPath);
      if (error) return yield* error;
    } else if (yield* fs.exists(`${resolved}-wal`)) {
      yield* checkDatabaseFile(dbPath, { sqliteClientLayer }).pipe(
        // On contention the worker waits up to five seconds without blocking the event loop.
        Effect.catchIf(isDatabaseBusy, () =>
          checkDatabaseFile(dbPath, { writerWorker: true, sqliteClientLayer }),
        ),
        Effect.mapError(openError),
      );
    }
    return Layer.provideMerge(
      makeSetup(dbPath),
      sqliteClientLayer({
        filename: dbPath,
        ...(workers
          ? {
              readerWorker: true,
              // A slow disk then delays writes instead of freezing every client.
              writerWorker: true,
            }
          : {}),
        spanAttributes: {
          "db.name": path.basename(dbPath),
          "service.name": "t3code-server",
        },
      }),
    ).pipe(
      Layer.catchTag("SqlError", (error) =>
        Layer.effect(SqlClient.SqlClient, Effect.fail(openError(error))),
      ),
    );
  }, Layer.unwrap);

export const layerFromPath = makeLayerFromPath(() => layerSetup);

export const layerMemory = NodeSqliteClient.layerMemory(layerSetup);

const makeLayerConfig = <E, R>(
  fromPath: (dbPath: string) => Layer.Layer<SqlClient.SqlClient, E, R>,
  options?: { readonly server?: boolean },
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      yield* options?.server ? recoverUnfinishedRewrite(dbPath) : refuseUnfinishedRewrite(dbPath);
      yield* initializeV2Database(dbPath);
      if (options?.server) yield* rewriteNoCopyOnWrite(dbPath);
      return fromPath(dbPath);
    }),
  );

export const layerConfig = makeLayerConfig(layerFromPath);

/** Can copy the whole database once, which a CLI command must not wait for. */
export const layerServerConfig = makeLayerConfig(layerFromPath, { server: true });

/** For CLI commands: pending migrations run only while no server owns the T3 home. */
export const layerCliConfig = makeLayerConfig(
  makeLayerFromPath(() => makeLayerSetup(runMigrationsAsOwner(), { cli: true }), {
    workers: false,
  }),
);
