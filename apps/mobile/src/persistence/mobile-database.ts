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

export const ClientCacheKind = Schema.Literals([
  "shell",
  "thread",
  "server-config",
  "vcs-refs",
  "project-favicon",
  "pull-request",
  // The few fields of an environment's shell that the thread list draws first.
  "home-shell",
]);
export type ClientCacheKind = typeof ClientCacheKind.Type;

export interface ClientCacheSummaryRow {
  readonly environmentId: EnvironmentId;
  readonly kind: ClientCacheKind;
  readonly recordCount: number;
  readonly payloadBytes: number;
}

export interface ClientCacheRow {
  readonly kind: ClientCacheKind;
  readonly cacheKey: string;
  readonly schemaVersion: number;
  readonly payload: string;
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
    /**
     * Reads a row with the next group of startup rows. The first `loadCache` of it takes the
     * result, unless the environment's rows of that kind changed since.
     */
    readonly readAhead: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
      cacheKey: string,
    ) => void;
    /** Goes up by one each time a write or clear of these rows ends. */
    readonly cacheRevision: (environmentId: EnvironmentId, kind: ClientCacheKind) => number;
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
    /** Writes the rows of one environment together, or none of them. */
    readonly saveCaches: (
      environmentId: EnvironmentId,
      rows: ReadonlyArray<ClientCacheRow>,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly removeCache: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
      cacheKey: string,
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

// Metro only: Node has no `require` here, and the caller then goes without the rows.
const openSqliteDatabaseSync = () =>
  (require("expo-sqlite") as typeof import("expo-sqlite")).openDatabaseSync(DATABASE_NAME);

let databaseReady: Promise<unknown> | undefined;

/**
 * Blocks the JS thread to read one small row per environment before the first screen draws.
 * Shares the connection `MobileDatabase` opens. Empty when the rows cannot be read.
 */
export function readCacheRowsSync(
  environmentIds: ReadonlyArray<EnvironmentId>,
  kind: ClientCacheKind,
  cacheKey: string,
  schemaVersion: number,
  open: () => Pick<SQLiteDatabase, "getAllSync" | "closeAsync"> = openSqliteDatabaseSync,
): ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly payload: string }> {
  if (environmentIds.length === 0) return [];
  try {
    const database = open();
    try {
      return database.getAllSync<{
        readonly environmentId: EnvironmentId;
        readonly payload: string;
      }>(
        `SELECT environment_id AS environmentId, payload FROM client_cache
         WHERE environment_id IN (${environmentIds.map(() => "?").join(", ")})
           AND kind = ? AND cache_key = ? AND schema_version = ?`,
        ...environmentIds,
        kind,
        cacheKey,
        schemaVersion,
      );
    } finally {
      // Closing before the shared connection has its other owner would really close it.
      const close = () => database.closeAsync().catch(() => undefined);
      void (databaseReady ?? Promise.resolve()).then(close, close);
    }
  } catch {
    return [];
  }
}

/** At launch every environment reads these at the same time. */
const GROUPED_KINDS: ReadonlySet<ClientCacheKind> = new Set(["shell", "server-config"]);

interface GroupedRead {
  readonly params: readonly [EnvironmentId, ClientCacheKind, string];
  readonly resolve: (payload: string | undefined) => void;
  readonly reject: (cause: unknown) => void;
}

/**
 * Answers reads that arrive together with one query. Reads that arrive while it runs share the
 * next one. Each query crosses to the native thread four times, and a busy JS thread delays each.
 */
function makeGroupedReads(
  ready: Promise<unknown>,
  query: (sql: string, params: ReadonlyArray<string>) => Promise<ReadonlyArray<unknown>>,
) {
  let waiting: Array<GroupedRead> = [];
  let running = false;
  const run = async () => {
    running = true;
    // Reads that arrive while the database opens, or later in this turn, join the group.
    await ready;
    while (waiting.length > 0) {
      const group = waiting;
      waiting = [];
      try {
        const rows = (await query(
          // CROSS JOIN looks up each wanted row by primary key and never scans the table.
          `WITH wanted(position, environment_id, kind, cache_key) AS (
             VALUES ${group.map((_, position) => `(${position}, ?, ?, ?)`).join(", ")}
           )
           SELECT wanted.position, cache.payload
           FROM wanted CROSS JOIN client_cache AS cache
             ON cache.environment_id = wanted.environment_id
             AND cache.kind = wanted.kind AND cache.cache_key = wanted.cache_key`,
          group.flatMap(({ params }) => params),
        )) as ReadonlyArray<{ readonly position: number; readonly payload: string }>;
        const payloads = new Map(rows.map(({ position, payload }) => [position, payload]));
        group.forEach((read, position) => read.resolve(payloads.get(position)));
      } catch (cause) {
        for (const read of group) read.reject(cause);
      }
    }
    running = false;
  };
  return (...params: GroupedRead["params"]) => {
    const row = new Promise<string | undefined>((resolve, reject) => {
      waiting.push({ params, resolve, reject });
      if (!running) void run();
    });
    // Whoever waits for it still sees the failure.
    row.catch(() => undefined);
    return row;
  };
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

  databaseReady = readyPromise;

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

  const changes = new Map<string, number>();
  const cacheRevision = (environmentId: EnvironmentId, kind: ClientCacheKind) =>
    (changes.get("") ?? 0) +
    (changes.get(environmentId) ?? 0) +
    (changes.get(`${environmentId}:${kind}`) ?? 0);
  // A failed write can still have reached the disk, so that counts too.
  const changing = (...scopes: ReadonlyArray<string>) =>
    Effect.ensuring(
      Effect.sync(() => {
        for (const scope of scopes) changes.set(scope, (changes.get(scope) ?? 0) + 1);
      }),
    );

  const readGrouped = makeGroupedReads(readyPromise, async (sql, params) => {
    const ready = await readyPromise;
    // `withDatabase` reports why it did not open.
    if (ready._tag === "Failure") return [];
    return ready.database.getAllAsync(sql, ...params);
  });
  const ahead = new Map<
    string,
    { readonly revision: number; readonly row: Promise<string | undefined> }
  >();

  return {
    readyPromise,
    service: MobileDatabase.of({
      cacheRevision,
      readAhead: (environmentId, kind, cacheKey) => {
        const key = `${environmentId}:${kind}:${cacheKey}`;
        if (ahead.has(key)) return;
        const row = readGrouped(environmentId, kind, cacheKey);
        ahead.set(key, { revision: cacheRevision(environmentId, kind), row });
      },
      loadCache: Effect.fn("MobileDatabase.loadCache")(function* (environmentId, kind, cacheKey) {
        if (GROUPED_KINDS.has(kind)) {
          const key = `${environmentId}:${kind}:${cacheKey}`;
          const early = ahead.get(key);
          ahead.delete(key);
          const row =
            early?.revision === cacheRevision(environmentId, kind)
              ? early.row
              : readGrouped(environmentId, kind, cacheKey);
          return Option.fromNullishOr(yield* withDatabase("load-cache", () => row));
        }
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
          }).pipe(Effect.asVoid, changing(`${environmentId}:${kind}`)),
      ),
      saveCaches: Effect.fn("MobileDatabase.saveCaches")((environmentId, rows) =>
        withDatabase("save-cache", (database) =>
          database.runAsync(
            `INSERT INTO client_cache
               (environment_id, kind, cache_key, schema_version, payload, updated_at)
             VALUES ${rows.map(() => "(?, ?, ?, ?, ?, ?)").join(", ")}
             ON CONFLICT (environment_id, kind, cache_key) DO UPDATE SET
               schema_version = excluded.schema_version,
               payload = excluded.payload,
               updated_at = excluded.updated_at`,
            ...rows.flatMap((row) => [
              environmentId,
              row.kind,
              row.cacheKey,
              row.schemaVersion,
              row.payload,
              Date.now(),
            ]),
          ),
        ).pipe(Effect.asVoid, changing(...rows.map(({ kind }) => `${environmentId}:${kind}`))),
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
        ).pipe(Effect.asVoid, changing(`${environmentId}:${kind}`)),
      ),
      clearCacheKind: Effect.fn("MobileDatabase.clearCacheKind")((environmentId, kind) =>
        withDatabase("clear-cache-kind", (database) =>
          database.runAsync(
            "DELETE FROM client_cache WHERE environment_id = ? AND kind = ?",
            environmentId,
            kind,
          ),
        ).pipe(Effect.asVoid, changing(`${environmentId}:${kind}`)),
      ),
      clearEnvironmentCache: Effect.fn("MobileDatabase.clearEnvironmentCache")((environmentId) =>
        withDatabase("clear-environment-cache", (database) =>
          database.runAsync("DELETE FROM client_cache WHERE environment_id = ?", environmentId),
        ).pipe(Effect.asVoid, changing(environmentId)),
      ),
      clearAllCaches: withDatabase("clear-all-caches", (database) =>
        database.runAsync("DELETE FROM client_cache"),
      ).pipe(Effect.asVoid, changing("")),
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
