import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SQLiteDatabase } from "expo-sqlite";

import { decompressText } from "../native/textCompression";

const DATABASE_NAME = "t3code-client.db";
const DATABASE_SCHEMA_VERSION = 2;
const THREAD_TRIM_BATCH_ROWS = 32;

export const ClientCacheKind = Schema.Literals([
  "shell",
  "thread",
  "server-config",
  "vcs-refs",
  "project-favicon",
  "pull-request",
]);
export type ClientCacheKind = typeof ClientCacheKind.Type;

export interface ClientCacheSummaryRow {
  readonly environmentId: EnvironmentId;
  readonly kind: ClientCacheKind;
  readonly recordCount: number;
  readonly payloadBytes: number;
}

export interface StoredPreferencesJson {
  readonly payload: string;
  readonly updatedAt: number;
}

const ClientCacheSummaryRows = Schema.Array(
  Schema.Struct({
    environmentId: Schema.String,
    kind: ClientCacheKind,
    recordCount: Schema.Number,
    payloadBytes: Schema.Number,
  }),
);
const decodeClientCacheSummaryRows = Schema.decodeUnknownEffect(ClientCacheSummaryRows);

const MobileDatabaseOperation = Schema.Literals([
  "open",
  "close",
  "migrate",
  "load-cache",
  "list-cache",
  "save-cache",
  "remove-cache",
  "trim-thread-cache",
  "clear-cache-kind",
  "clear-environment-cache",
  "clear-all-caches",
  "inspect-caches",
  "load-preferences",
  "save-preferences",
]);

export class MobileDatabaseError extends Schema.TaggedError<MobileDatabaseError>()(
  "MobileDatabaseError",
  {
    operation: MobileDatabaseOperation,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Mobile database operation failed: ${this.operation}.`;
  }
}

function databaseError(operation: typeof MobileDatabaseOperation.Type) {
  return (cause: unknown) => new MobileDatabaseError({ operation, cause });
}

export class MobileDatabase extends Context.Service<
  MobileDatabase,
  {
    readonly loadCache: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
      cacheKey: string,
    ) => Effect.Effect<Option.Option<string>, MobileDatabaseError>;
    readonly listCache: (
      kind: ClientCacheKind,
    ) => Effect.Effect<ReadonlyArray<string>, MobileDatabaseError>;
    readonly saveCache: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
      cacheKey: string,
      schemaVersion: number,
      payload: string | Uint8Array,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly removeCache: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
      cacheKey: string,
    ) => Effect.Effect<void, MobileDatabaseError>;
    /** Deletes the environment's least recently saved threads beyond `maxBytes`. */
    readonly trimThreadCache: (
      environmentId: EnvironmentId,
      maxBytes: number,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly clearCacheKind: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly clearEnvironmentCache: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly clearAllCaches: Effect.Effect<void, MobileDatabaseError>;
    readonly inspectCaches: Effect.Effect<
      ReadonlyArray<ClientCacheSummaryRow>,
      MobileDatabaseError
    >;
    readonly loadPreferencesJson: Effect.Effect<
      Option.Option<StoredPreferencesJson>,
      MobileDatabaseError
    >;
    readonly savePreferencesJson: (
      payload: string,
      updatedAt: number,
    ) => Effect.Effect<void, MobileDatabaseError>;
  }
>()("@t3tools/mobile/persistence/mobile-database/MobileDatabase") {}

// Synchronous in Metro/Hermes so native SQLite open starts before App's UI module graph evaluates;
// kept lazy inside a function so Node tests importing this module never load expo-sqlite.
function openSqliteDatabase(): Promise<SQLiteDatabase> {
  try {
    const SQLite = require("expo-sqlite") as typeof import("expo-sqlite");
    return SQLite.openDatabaseAsync(DATABASE_NAME);
  } catch {
    return import("expo-sqlite").then((SQLite) => SQLite.openDatabaseAsync(DATABASE_NAME));
  }
}

type DatabaseReady =
  | { readonly _tag: "Success"; readonly database: SQLiteDatabase }
  | { readonly _tag: "Failure"; readonly error: MobileDatabaseError };

const makeLazy = Effect.gen(function* () {
  let closed = false;
  let openedDatabase: SQLiteDatabase | null = null;

  const readyPromise: Promise<DatabaseReady> = (async (): Promise<DatabaseReady> => {
    let database: SQLiteDatabase;
    try {
      database = await openSqliteDatabase();
    } catch (cause) {
      return { _tag: "Failure", error: databaseError("open")(cause) };
    }
    if (closed) {
      await database.closeAsync().catch(() => undefined);
      return { _tag: "Failure", error: databaseError("close")(new Error("Database closed.")) };
    }
    openedDatabase = database;
    try {
      const schema = await database.getFirstAsync<{ readonly user_version: number }>(
        "PRAGMA user_version",
      );
      if ((schema?.user_version ?? 0) < DATABASE_SCHEMA_VERSION) {
        await database.execAsync("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
        await database.withExclusiveTransactionAsync(async (transaction) => {
          await transaction.execAsync(`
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
              `);
        });
        await database.execAsync(`PRAGMA user_version = ${DATABASE_SCHEMA_VERSION};`);
      }
      return { _tag: "Success", database };
    } catch (cause) {
      return { _tag: "Failure", error: databaseError("migrate")(cause) };
    }
  })();

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      closed = true;
      const ready = await readyPromise;
      const handle = openedDatabase ?? (ready._tag === "Success" ? ready.database : null);
      if (handle !== null) {
        await handle.closeAsync().catch(() => undefined);
      }
    }),
  );

  const withDatabase = <A>(
    operation: typeof MobileDatabaseOperation.Type,
    run: (database: SQLiteDatabase) => Promise<A>,
  ): Effect.Effect<A, MobileDatabaseError> =>
    Effect.promise(() => readyPromise).pipe(
      Effect.flatMap((ready) =>
        ready._tag === "Failure"
          ? Effect.fail(ready.error)
          : Effect.tryPromise({
              try: () => run(ready.database),
              catch: databaseError(operation),
            }),
      ),
    );

  return {
    readyPromise,
    service: MobileDatabase.of({
      loadCache: Effect.fn("MobileDatabase.loadCache")(function* (environmentId, kind, cacheKey) {
        const now = yield* Clock.currentTimeMillis;
        const payload = yield* withDatabase("load-cache", async (database) => {
          const row = await database.getFirstAsync<{ readonly payload: string | Uint8Array }>(
            `SELECT payload
                   FROM client_cache
                   WHERE environment_id = ? AND kind = ? AND cache_key = ?
                     AND (kind != 'pull-request' OR updated_at >= ?)`,
            environmentId,
            kind,
            cacheKey,
            now - 30 * 24 * 60 * 60_000,
          );
          return row?.payload instanceof Uint8Array ? decompressText(row.payload) : row?.payload;
        });
        return Option.fromNullishOr(payload);
      }),
      listCache: Effect.fn("MobileDatabase.listCache")((kind) =>
        withDatabase("list-cache", (database) =>
          database.getAllAsync<{ readonly payload: string }>(
            "SELECT payload FROM client_cache WHERE kind = ? ORDER BY updated_at",
            kind,
          ),
        ).pipe(Effect.map((rows) => rows.map((row) => row.payload))),
      ),
      saveCache: Effect.fn("MobileDatabase.saveCache")(
        (environmentId, kind, cacheKey, schemaVersion, payload) =>
          withDatabase("save-cache", async (database) => {
            // Bound offline PR caches to 32 MiB and 256 responses per environment; reject huge diffs that would evict everything.
            if (
              kind === "pull-request" &&
              typeof payload === "string" &&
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
          }).pipe(Effect.asVoid),
      ),
      removeCache: Effect.fn("MobileDatabase.removeCache")((environmentId, kind, cacheKey) =>
        withDatabase("remove-cache", (database) =>
          database.runAsync(
            `DELETE FROM client_cache
                   WHERE environment_id = ? AND kind = ? AND cache_key = ?`,
            environmentId,
            kind,
            cacheKey,
          ),
        ).pipe(Effect.asVoid),
      ),
      trimThreadCache: Effect.fn("MobileDatabase.trimThreadCache")((environmentId, maxBytes) =>
        withDatabase("trim-thread-cache", async (database) => {
          // One pass finds the save time of the newest thread past the budget. Rows saved before
          // it go, so a thread saved within the same millisecond stays.
          const past = await database.getFirstAsync<{ readonly updated_at: number }>(
            `SELECT updated_at FROM (
               SELECT updated_at,
                 SUM(octet_length(payload)) OVER (ORDER BY updated_at DESC, cache_key) AS total_bytes
               FROM client_cache WHERE environment_id = ? AND kind = 'thread'
             ) WHERE total_bytes > ? ORDER BY updated_at DESC LIMIT 1`,
            environmentId,
            maxBytes,
          );
          const before = past?.updated_at;
          if (before === undefined) return;
          // In batches, so a thread open is not queued behind the one statement that empties a
          // cache saved before the budget existed.
          let deleted = THREAD_TRIM_BATCH_ROWS;
          while (deleted === THREAD_TRIM_BATCH_ROWS) {
            const result = await database.runAsync(
              `DELETE FROM client_cache WHERE environment_id = ? AND kind = 'thread'
                 AND cache_key IN (
                   SELECT cache_key FROM client_cache
                   WHERE environment_id = ? AND kind = 'thread' AND updated_at < ? LIMIT ?
                 )`,
              environmentId,
              environmentId,
              before,
              THREAD_TRIM_BATCH_ROWS,
            );
            deleted = result.changes;
          }
        }),
      ),
      clearCacheKind: Effect.fn("MobileDatabase.clearCacheKind")((environmentId, kind) =>
        withDatabase("clear-cache-kind", (database) =>
          database.runAsync(
            "DELETE FROM client_cache WHERE environment_id = ? AND kind = ?",
            environmentId,
            kind,
          ),
        ).pipe(Effect.asVoid),
      ),
      clearEnvironmentCache: Effect.fn("MobileDatabase.clearEnvironmentCache")((environmentId) =>
        withDatabase("clear-environment-cache", (database) =>
          database.runAsync("DELETE FROM client_cache WHERE environment_id = ?", environmentId),
        ).pipe(Effect.asVoid),
      ),
      clearAllCaches: withDatabase("clear-all-caches", (database) =>
        database.runAsync("DELETE FROM client_cache"),
      ).pipe(Effect.asVoid),
      inspectCaches: withDatabase("inspect-caches", (database) =>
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
      ).pipe(
        Effect.flatMap((rows) =>
          decodeClientCacheSummaryRows(rows).pipe(Effect.mapError(databaseError("inspect-caches"))),
        ),
        Effect.map((rows): ReadonlyArray<ClientCacheSummaryRow> =>
          rows.map((row) => ({
            environmentId: row.environmentId as EnvironmentId,
            kind: row.kind,
            recordCount: row.recordCount,
            payloadBytes: row.payloadBytes,
          })),
        ),
      ),
      loadPreferencesJson: withDatabase("load-preferences", (database) =>
        database.getFirstAsync<StoredPreferencesJson>(
          `SELECT payload, updated_at AS updatedAt
               FROM client_preferences
               WHERE singleton = 1`,
        ),
      ).pipe(Effect.map(Option.fromNullishOr)),
      savePreferencesJson: Effect.fn("MobileDatabase.savePreferencesJson")((payload, updatedAt) =>
        withDatabase("save-preferences", (database) =>
          database.runAsync(
            `INSERT INTO client_preferences (singleton, payload, updated_at)
                 VALUES (1, ?, ?)
                 ON CONFLICT (singleton) DO UPDATE SET
                   payload = excluded.payload,
                   updated_at = excluded.updated_at`,
            payload,
            updatedAt,
          ),
        ).pipe(Effect.asVoid),
      ),
    }),
  };
});

export const make = makeLazy.pipe(
  Effect.flatMap(({ readyPromise, service }) =>
    Effect.promise(() => readyPromise).pipe(Effect.as(service)),
  ),
);

export const layer = Layer.effect(
  MobileDatabase,
  makeLazy.pipe(Effect.map(({ service }) => service)),
);
