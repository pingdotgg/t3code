import type { EnvironmentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SQLite from "expo-sqlite";
import type { SQLiteDatabase } from "expo-sqlite";

import { setProjectFaviconDatabaseProvider } from "../lib/projectFaviconDatabaseCache";
import { setBootSnapshotDatabaseProvider } from "./boot-snapshot";
import * as MobileDatabase from "./mobile-database-service";

const DATABASE_NAME = "t3code-client.db";
export const MOBILE_DATABASE_SCHEMA_VERSION = 2;

function databaseError(operation: typeof MobileDatabase.MobileDatabaseOperation.Type) {
  return (cause: unknown) => new MobileDatabase.MobileDatabaseError({ operation, cause });
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS client_cache (
    environment_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    cache_key TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (environment_id, kind, cache_key)
  ) WITHOUT ROWID;

  CREATE INDEX IF NOT EXISTS client_cache_environment_updated
    ON client_cache (environment_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS client_preferences (
    singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS client_boot_snapshot (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    schema_version INTEGER NOT NULL,
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

function resolveOpenDatabaseSync(): ((name: string) => SQLiteDatabase) | null {
  try {
    const fn = SQLite.openDatabaseSync;
    return typeof fn === "function" ? fn : null;
  } catch {
    return null;
  }
}

let cachedIsIosRuntime: boolean | undefined;

function isIosRuntime(): boolean {
  if (cachedIsIosRuntime !== undefined) return cachedIsIosRuntime;
  if (typeof process !== "undefined" && Boolean(process.env?.VITEST)) {
    cachedIsIosRuntime = false;
    return false;
  }
  try {
    const rn = require("react-native") as { readonly Platform?: { readonly OS?: string } };
    cachedIsIosRuntime = rn.Platform?.OS === "ios";
  } catch {
    cachedIsIosRuntime = false;
  }
  return cachedIsIosRuntime;
}

function migrateDatabaseSync(database: SQLiteDatabase): void {
  database.execSync(
    "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
  );
  const schema = database.getFirstSync<{ readonly user_version: number }>("PRAGMA user_version");
  if ((schema?.user_version ?? 0) < MOBILE_DATABASE_SCHEMA_VERSION) {
    database.withTransactionSync(() => {
      database.execSync(SCHEMA_SQL);
      database.execSync(`PRAGMA user_version = ${MOBILE_DATABASE_SCHEMA_VERSION};`);
    });
  }
}

async function migrateDatabaseAsync(database: SQLiteDatabase): Promise<void> {
  await database.execAsync(
    "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
  );
  const schema = await database.getFirstAsync<{ readonly user_version: number }>(
    "PRAGMA user_version",
  );
  if ((schema?.user_version ?? 0) < MOBILE_DATABASE_SCHEMA_VERSION) {
    await database.withExclusiveTransactionAsync(async (transaction) => {
      await transaction.execAsync(SCHEMA_SQL);
      await transaction.execAsync(`PRAGMA user_version = ${MOBILE_DATABASE_SCHEMA_VERSION};`);
    });
  }
}

/**
 * Opens and migrates synchronously: the launch reads the boot snapshot and caches in the task
 * that starts the connections, before UI modules evaluate.
 */
function openMigratedDatabaseSync(): SQLiteDatabase {
  const openSync = resolveOpenDatabaseSync();
  if (!openSync) {
    throw new Error("expo-sqlite openDatabaseSync is unavailable.");
  }
  const database = openSync(DATABASE_NAME);
  try {
    migrateDatabaseSync(database);
    return database;
  } catch (cause) {
    database.closeSync?.();
    throw cause;
  }
}

// Single shared handle when boot-snapshot opens before the Effect layer builds, so launch opens
// SQLite once instead of holding two WAL connections to the same file.
let earlyBootDatabase: SQLiteDatabase | null = null;
let managedDatabase: SQLiteDatabase | null = null;
let closingDatabase: SQLiteDatabase | null = null;

/** Returns the open SQLite database synchronously for boot-snapshot reads and flushes, or null. */
export function getSharedMobileDatabaseSync(): SQLiteDatabase | null {
  if (managedDatabase !== null) {
    return managedDatabase === closingDatabase ? null : managedDatabase;
  }
  if (earlyBootDatabase !== null) return earlyBootDatabase;
  try {
    earlyBootDatabase = openMigratedDatabaseSync();
    return earlyBootDatabase;
  } catch {
    return null;
  }
}

setBootSnapshotDatabaseProvider(getSharedMobileDatabaseSync);
setProjectFaviconDatabaseProvider(getSharedMobileDatabaseSync);

/** Releases an early boot handle if tests swap the underlying SQLite mock. */
export function resetSharedMobileDatabaseForTests(): void {
  if (earlyBootDatabase !== null) {
    try {
      earlyBootDatabase.closeSync?.();
    } catch {
      // Ignore close failures in test teardown.
    }
    earlyBootDatabase = null;
  }
  managedDatabase = null;
  closingDatabase = null;
}

const acquireDatabase = Effect.gen(function* () {
  if (earlyBootDatabase !== null) {
    const adopted = earlyBootDatabase;
    earlyBootDatabase = null;
    return adopted;
  }
  const openSync = resolveOpenDatabaseSync();
  if (openSync !== null) {
    return yield* Effect.try({
      try: openMigratedDatabaseSync,
      catch: databaseError("open"),
    });
  }
  const asyncDatabase = yield* Effect.tryPromise({
    try: () => SQLite.openDatabaseAsync(DATABASE_NAME),
    catch: databaseError("open"),
  });
  yield* Effect.tryPromise({
    try: () => migrateDatabaseAsync(asyncDatabase),
    catch: databaseError("migrate"),
  }).pipe(
    // acquireRelease only releases a handle this effect returns, so a failed migration closes it here.
    Effect.tapError(() =>
      Effect.tryPromise({
        try: () => asyncDatabase.closeAsync(),
        catch: databaseError("close"),
      }).pipe(Effect.ignore),
    ),
  );
  return asyncDatabase;
});

const makeAvailable = Effect.gen(function* () {
  const database = yield* Effect.acquireRelease(
    acquireDatabase.pipe(
      Effect.tap((opened) =>
        Effect.sync(() => {
          managedDatabase = opened;
        }),
      ),
    ),
    (openDatabase) =>
      Effect.sync(() => {
        closingDatabase = openDatabase;
      }).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: () => openDatabase.closeAsync(),
            catch: databaseError("close"),
          }),
        ),
        Effect.ignore,
        Effect.ensuring(
          Effect.sync(() => {
            if (closingDatabase === openDatabase) {
              closingDatabase = null;
            }
            if (managedDatabase === openDatabase) {
              managedDatabase = null;
            }
          }),
        ),
      ),
  );

  const loadPreferencesSql = `SELECT payload, updated_at AS updatedAt
                 FROM client_preferences
                 WHERE singleton = 1`;

  return MobileDatabase.MobileDatabase.of({
    loadCache: Effect.fn("MobileDatabase.loadCache")(function* (environmentId, kind, cacheKey) {
      const now = yield* Clock.currentTimeMillis;
      const sql = `SELECT payload
                     FROM client_cache
                     WHERE environment_id = ? AND kind = ? AND cache_key = ?
                       AND (kind != 'pull-request' OR updated_at >= ?)`;
      const minUpdatedAt = now - 30 * 24 * 60 * 60_000;
      // Read small boot-critical caches synchronously when safe so live deltas from iOS
      // T3EarlySocket never wait behind UI module evaluation on an async SQLite bridge hop.
      const readSync =
        typeof database.getFirstSync === "function" &&
        (kind === "server-config" || (isIosRuntime() && (kind === "shell" || kind === "thread")));
      const row = readSync
        ? yield* Effect.try({
            try: () =>
              database.getFirstSync<{ readonly payload: string }>(
                sql,
                environmentId,
                kind,
                cacheKey,
                minUpdatedAt,
              ),
            catch: databaseError("load-cache"),
          })
        : yield* Effect.tryPromise({
            try: () =>
              database.getFirstAsync<{ readonly payload: string }>(
                sql,
                environmentId,
                kind,
                cacheKey,
                minUpdatedAt,
              ),
            catch: databaseError("load-cache"),
          });
      return Option.fromNullishOr(row?.payload);
    }),
    listCache: Effect.fn("MobileDatabase.listCache")((kind) =>
      Effect.tryPromise({
        try: () =>
          database.getAllAsync<{ readonly payload: string }>(
            "SELECT payload FROM client_cache WHERE kind = ? ORDER BY updated_at",
            kind,
          ),
        catch: databaseError("list-cache"),
      }).pipe(Effect.map((rows) => rows.map((row) => row.payload))),
    ),
    saveCache: Effect.fn("MobileDatabase.saveCache")(
      (environmentId, kind, cacheKey, schemaVersion, payload) =>
        Effect.tryPromise({
          try: async () => {
            // Bound offline PR caches to 32 MiB and 256 responses per environment; reject huge diffs that would evict everything.
            if (
              kind === "pull-request" &&
              new TextEncoder().encode(payload).length > 4 * 1024 * 1024
            )
              return;
            const save = async (transaction: SQLiteDatabase) => {
              await transaction.runAsync(
                `INSERT INTO client_cache
                  (environment_id, kind, cache_key, schema_version, payload, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT (environment_id, kind, cache_key) DO UPDATE SET
                   schema_version = excluded.schema_version,
                   payload = excluded.payload,
                   updated_at = excluded.updated_at`,
                environmentId,
                kind,
                cacheKey,
                schemaVersion,
                payload,
                Date.now(),
              );
              if (kind === "pull-request") {
                await transaction.runAsync(
                  `DELETE FROM client_cache WHERE environment_id = ? AND kind = 'pull-request'
                   AND cache_key IN (
                     SELECT cache_key FROM (
                       SELECT cache_key, updated_at,
                         ROW_NUMBER() OVER (ORDER BY updated_at DESC, cache_key) AS position,
                         -- octet_length counts UTF-8 bytes without copying each diff like CAST(payload AS BLOB).
                         SUM(octet_length(payload)) OVER (
                           ORDER BY updated_at DESC, cache_key
                         ) AS total_bytes
                       FROM client_cache WHERE environment_id = ? AND kind = 'pull-request'
                     ) WHERE position > 256 OR total_bytes > 33554432 OR updated_at < ?
                   )`,
                  environmentId,
                  environmentId,
                  Date.now() - 30 * 24 * 60 * 60_000,
                );
              }
            };
            await save(database);
          },
          catch: databaseError("save-cache"),
        }).pipe(Effect.asVoid),
    ),
    removeCache: Effect.fn("MobileDatabase.removeCache")((environmentId, kind, cacheKey) =>
      Effect.tryPromise({
        try: () =>
          database.runAsync(
            `DELETE FROM client_cache
                     WHERE environment_id = ? AND kind = ? AND cache_key = ?`,
            environmentId,
            kind,
            cacheKey,
          ),
        catch: databaseError("remove-cache"),
      }).pipe(Effect.asVoid),
    ),
    clearCacheKind: Effect.fn("MobileDatabase.clearCacheKind")((environmentId, kind) =>
      Effect.tryPromise({
        try: () =>
          database.runAsync(
            "DELETE FROM client_cache WHERE environment_id = ? AND kind = ?",
            environmentId,
            kind,
          ),
        catch: databaseError("clear-cache-kind"),
      }).pipe(Effect.asVoid),
    ),
    clearEnvironmentCache: Effect.fn("MobileDatabase.clearEnvironmentCache")((environmentId) =>
      Effect.tryPromise({
        try: () =>
          database.runAsync("DELETE FROM client_cache WHERE environment_id = ?", environmentId),
        catch: databaseError("clear-environment-cache"),
      }).pipe(Effect.asVoid),
    ),
    clearAllCaches: Effect.tryPromise({
      try: () => database.runAsync("DELETE FROM client_cache"),
      catch: databaseError("clear-all-caches"),
    }).pipe(Effect.asVoid),
    inspectCaches: Effect.tryPromise({
      try: () =>
        database.getAllAsync<unknown>(`
                SELECT
                  environment_id AS environmentId,
                  kind,
                  COUNT(*) AS recordCount,
                  COALESCE(SUM(LENGTH(CAST(payload AS BLOB))), 0) AS payloadBytes
                FROM client_cache
                GROUP BY environment_id, kind
                ORDER BY environment_id, kind
              `),
      catch: databaseError("inspect-caches"),
    }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(MobileDatabase.ClientCacheSummaryRows)),
      Effect.mapError(databaseError("inspect-caches")),
      Effect.map((rows): ReadonlyArray<MobileDatabase.ClientCacheSummaryRow> =>
        rows.map((row) => ({
          environmentId: row.environmentId as EnvironmentId,
          kind: row.kind,
          recordCount: row.recordCount,
          payloadBytes: row.payloadBytes,
        })),
      ),
    ),
    loadPreferencesJson: Effect.suspend(() =>
      typeof database.getFirstSync === "function"
        ? Effect.try({
            try: () =>
              database.getFirstSync<MobileDatabase.StoredPreferencesJson>(loadPreferencesSql),
            catch: databaseError("load-preferences"),
          })
        : Effect.tryPromise({
            try: () =>
              database.getFirstAsync<MobileDatabase.StoredPreferencesJson>(loadPreferencesSql),
            catch: databaseError("load-preferences"),
          }),
    ).pipe(Effect.map(Option.fromNullishOr)),
    savePreferencesJson: Effect.fn("MobileDatabase.savePreferencesJson")((payload, updatedAt) =>
      Effect.tryPromise({
        try: () =>
          database.runAsync(
            `INSERT INTO client_preferences (singleton, payload, updated_at)
                   VALUES (1, ?, ?)
                   ON CONFLICT (singleton) DO UPDATE SET
                     payload = excluded.payload,
                     updated_at = excluded.updated_at`,
            payload,
            updatedAt,
          ),
        catch: databaseError("save-preferences"),
      }).pipe(Effect.asVoid),
    ),
  });
});

function makeUnavailable(
  error: MobileDatabase.MobileDatabaseError,
): MobileDatabase.MobileDatabase["Service"] {
  const fail = Effect.fail(error);
  return MobileDatabase.MobileDatabase.of({
    loadCache: Effect.fn("MobileDatabase.loadCache")(() => fail),
    listCache: Effect.fn("MobileDatabase.listCache")(() => fail),
    saveCache: Effect.fn("MobileDatabase.saveCache")(() => fail),
    removeCache: Effect.fn("MobileDatabase.removeCache")(() => fail),
    clearCacheKind: Effect.fn("MobileDatabase.clearCacheKind")(() => fail),
    clearEnvironmentCache: Effect.fn("MobileDatabase.clearEnvironmentCache")(() => fail),
    clearAllCaches: fail,
    inspectCaches: fail,
    loadPreferencesJson: fail,
    savePreferencesJson: Effect.fn("MobileDatabase.savePreferencesJson")(() => fail),
  });
}

export const make = Effect.result(makeAvailable).pipe(
  Effect.map((result) =>
    result._tag === "Success" ? result.success : makeUnavailable(result.failure),
  ),
);

export const layer = Layer.effect(MobileDatabase.MobileDatabase, make);
