import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SQLiteDatabase } from "expo-sqlite";

import { openClientDatabase, openClientDatabaseSync } from "../lib/launchDatabase";
import { decompressText } from "../native/textCompression";

const DATABASE_SCHEMA_VERSION = 2;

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

export interface ClientCacheRow {
  readonly kind: ClientCacheKind;
  readonly cacheKey: string;
  readonly schemaVersion: number;
  readonly payload: string;
}

export interface StoredCacheRow {
  readonly payload: string;
  /** When it was written, which tells one write of the row from another. */
  readonly updatedAt: number;
}

/** What the thread list draws before an environment's full shell and config are read. */
export interface HomeRow {
  readonly environmentId: EnvironmentId;
  readonly payload: string;
  /** JSON of `[hideTaggedThreads, hiddenThreadTags, threadGroupsEnabled, snoozePresets]`, null where not set. */
  readonly listSettings: string;
  /** As stored with the config, in any JSON type; null if another app version stored it. */
  readonly configDigest: unknown;
}

export interface HomeRows {
  readonly rows: ReadonlyArray<HomeRow>;
  /** Environments with no shell stored at all, such as one that never connected. */
  readonly withoutShell: ReadonlyArray<EnvironmentId>;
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
    readonly loadCacheRow: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
      cacheKey: string,
    ) => Effect.Effect<Option.Option<StoredCacheRow>, MobileDatabaseError>;
    /**
     * Reads a row with the next group of startup rows. The first `loadCache` of it takes the
     * result, unless the environment's rows of that kind changed since.
     */
    readonly readAhead: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
      cacheKey: string,
    ) => void;
    /** Goes up by one when a write or clear of these rows is asked for, and again when it ends. */
    readonly cacheRevision: (environmentId: EnvironmentId, kind: ClientCacheKind) => number;
    /** Goes up by one when a clear of all the environment's rows is asked for. */
    readonly clearCount: (environmentId: EnvironmentId) => number;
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
    /**
     * Writes the rows of one environment together, with one `updatedAt`, and returns true. Writes
     * none and returns false when its `clearCount` is no longer `clearsBefore`: a caller that waits
     * or encodes first takes the count before that, so that it cannot bring back what was cleared.
     */
    readonly saveCaches: (
      environmentId: EnvironmentId,
      rows: ReadonlyArray<ClientCacheRow>,
      clearsBefore: number,
    ) => Effect.Effect<boolean, MobileDatabaseError>;
    /**
     * Writes the home row of the shell written at `shellUpdatedAt`, if that one is still stored.
     * `shellRevision` is the `cacheRevision` from before that shell was read: two saves can have
     * the same time.
     */
    readonly addHomeRow: (
      environmentId: EnvironmentId,
      schemaVersion: number,
      payload: string,
      shellUpdatedAt: number,
      shellRevision: number,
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

let databaseReady: Promise<unknown> | undefined;

// The kind is `shell`, since an older app version cannot list a kind it does not know.
const SHELL_KEY = "snapshot";
export const HOME_KEY = "home";

/**
 * Blocks the JS thread to read one small row per environment before the first screen draws.
 * Shares the connection `MobileDatabase` opens. Names nothing when the rows cannot be read. Leaves
 * out a row whose shell was written or deleted without it, as an older app version does.
 */
export function readHomeRowsSync(
  environmentIds: ReadonlyArray<EnvironmentId>,
  schemaVersion: number,
  configSchemaVersion: number,
  open: () => Pick<SQLiteDatabase, "getAllSync" | "closeAsync"> = openClientDatabaseSync,
): HomeRows {
  if (environmentIds.length === 0) return { rows: [], withoutShell: [] };
  try {
    const database = open();
    try {
      const placeholders = environmentIds.map(() => "?").join(", ");
      const withShell = new Set(
        database
          .getAllSync<{ readonly environmentId: EnvironmentId }>(
            `SELECT environment_id AS environmentId FROM client_cache
             WHERE environment_id IN (${placeholders})
               AND kind = 'shell' AND cache_key = '${SHELL_KEY}'`,
            ...environmentIds,
          )
          .map(({ environmentId }) => environmentId),
      );
      // `updated_at` comes after the payload, so without the index SQLite reads each whole shell.
      // Without a readable config nothing says which threads to hide, and `json_extract` would fail
      // the query for every environment.
      const rows = database.getAllSync<HomeRow>(
        `SELECT home.environment_id AS environmentId, home.payload,
           json_extract(
             config.payload,
             '$.config.settings.hideTaggedThreads',
             '$.config.settings.hiddenThreadTags',
             '$.config.settings.threadGroupsEnabled',
             '$.config.settings.snoozePresets'
           ) AS listSettings,
           CASE WHEN config.schema_version = ? THEN COALESCE(
             json_extract(config.payload, '$.hostDigest.digest'),
             json_extract(config.payload, '$.digest')
           ) END AS configDigest
         FROM client_cache AS home
         CROSS JOIN client_cache AS shell INDEXED BY client_cache_environment_updated
           ON shell.environment_id = home.environment_id AND shell.updated_at = home.updated_at
           AND shell.kind = 'shell' AND shell.cache_key = '${SHELL_KEY}'
         CROSS JOIN client_cache AS config
           ON config.environment_id = home.environment_id
           AND config.kind = 'server-config' AND config.cache_key = 'config'
           AND json_valid(config.payload)
         WHERE home.environment_id IN (${placeholders})
           AND home.kind = 'shell' AND home.cache_key = '${HOME_KEY}' AND home.schema_version = ?`,
        configSchemaVersion,
        ...environmentIds,
        schemaVersion,
      );
      return { rows, withoutShell: environmentIds.filter((id) => !withShell.has(id)) };
    } finally {
      // Closing before the shared connection has its other owner would really close it.
      const close = () => database.closeAsync().catch(() => undefined);
      void (databaseReady ?? Promise.resolve()).then(close, close);
    }
  } catch {
    return { rows: [], withoutShell: [] };
  }
}

interface RawCacheRow {
  readonly payload: string | Uint8Array;
  readonly updatedAt: number;
}

async function unpackRow({ payload, updatedAt }: RawCacheRow): Promise<StoredCacheRow | undefined> {
  const text = payload instanceof Uint8Array ? await decompressText(payload) : payload;
  return text === null ? undefined : { payload: text, updatedAt };
}

let launchThreadRow:
  | {
      readonly environmentId: EnvironmentId;
      readonly threadId: string;
      readonly row: Promise<StoredCacheRow | undefined>;
    }
  | undefined;

/**
 * Blocks the JS thread to read the cached thread that a launch opens, for its first `loadCache`.
 * An async read crosses to native threads several times, and each crossing can wait for seconds
 * while many machines connect. Call it once `MobileDatabase` exists. The result drops an unused row.
 */
export function readLaunchThreadRowSync(
  environmentId: EnvironmentId,
  threadId: string,
  open: () => Pick<SQLiteDatabase, "getAllSync" | "closeAsync"> = openClientDatabaseSync,
): () => void {
  try {
    const database = open();
    try {
      const [stored] = database.getAllSync<RawCacheRow>(
        `SELECT payload, updated_at AS updatedAt FROM client_cache
         WHERE environment_id = ? AND kind = 'thread' AND cache_key = ?`,
        environmentId,
        threadId,
      );
      const row = stored === undefined ? Promise.resolve(undefined) : unpackRow(stored);
      row.catch(() => undefined);
      const early = { environmentId, threadId, row };
      launchThreadRow = early;
      return () => {
        if (launchThreadRow === early) launchThreadRow = undefined;
      };
    } finally {
      // As in `readHomeRowsSync`.
      const close = () => database.closeAsync().catch(() => undefined);
      void (databaseReady ?? Promise.resolve()).then(close, close);
    }
  } catch {
    return () => {};
  }
}

// Pruning reads every cached pull request row, so a run of small saves shares one prune, as on web.
const PULL_REQUEST_PRUNE_BATCH_ROWS = 32;
const PULL_REQUEST_PRUNE_BATCH_BYTES = 1024 * 1024;

/** At launch every environment reads these at the same time. */
const GROUPED_KINDS: ReadonlySet<ClientCacheKind> = new Set(["shell", "server-config"]);

interface GroupedRead {
  readonly params: readonly [EnvironmentId, ClientCacheKind, string];
  readonly resolve: (row: StoredCacheRow | undefined) => void;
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
           SELECT wanted.position, cache.payload, cache.updated_at AS updatedAt
           FROM wanted CROSS JOIN client_cache AS cache
             ON cache.environment_id = wanted.environment_id
             AND cache.kind = wanted.kind AND cache.cache_key = wanted.cache_key`,
          group.flatMap(({ params }) => params),
        )) as ReadonlyArray<StoredCacheRow & { readonly position: number }>;
        const byPosition = new Map(rows.map((row) => [row.position, row]));
        group.forEach((read, position) => read.resolve(byPosition.get(position)));
      } catch (cause) {
        for (const read of group) read.reject(cause);
      }
    }
    running = false;
  };
  return (...params: GroupedRead["params"]) => {
    const row = new Promise<StoredCacheRow | undefined>((resolve, reject) => {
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

const makeLazy = Effect.fnUntraced(function* (open: () => Promise<SQLiteDatabase>) {
  let closed = false;
  let openedDatabase: SQLiteDatabase | null = null;

  const readyPromise: Promise<DatabaseReady> = (async (): Promise<DatabaseReady> => {
    let database: SQLiteDatabase;
    try {
      database = await open();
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

  const counter = () => {
    const counts = new Map<string, number>();
    return {
      add: (scope: string) => counts.set(scope, (counts.get(scope) ?? 0) + 1),
      total: (...scopes: ReadonlyArray<string>) =>
        scopes.reduce((total, scope) => total + (counts.get(scope) ?? 0), 0),
    };
  };
  const ALL = "";
  const changes = counter();
  const clears = counter();
  const cacheRevision = (environmentId: EnvironmentId, kind: ClientCacheKind) =>
    changes.total(ALL, environmentId, `${environmentId}:${kind}`);
  const clearCount = (environmentId: EnvironmentId) => clears.total(ALL, environmentId);

  let lastWrite: Promise<unknown> = readyPromise;
  /**
   * Runs one write at a time, in the order they were asked for. Each crosses to the native threads
   * several times, so two at once could end in the other order, and a save land behind a clear.
   * Returns false when `run` does, without having written.
   */
  const write = (
    operation: typeof MobileDatabaseOperation.Type,
    scopes: ReadonlyArray<string>,
    run: (database: SQLiteDatabase) => Promise<unknown>,
  ): Effect.Effect<boolean, MobileDatabaseError> =>
    Effect.suspend(() => {
      scopes.forEach(changes.add);
      const written = lastWrite.then(async () => {
        try {
          const ready = await readyPromise;
          // `withDatabase` reports why it did not open.
          return ready._tag === "Success" && (await run(ready.database)) !== false;
        } finally {
          // A failed write can still have reached the disk, so that counts too.
          scopes.forEach(changes.add);
        }
      });
      lastWrite = written.catch(() => undefined);
      return withDatabase(operation, () => written);
    });
  const clear = (scope: string, run: (database: SQLiteDatabase) => Promise<unknown>) =>
    Effect.suspend(() => {
      clears.add(scope);
      return write(scope === ALL ? "clear-all-caches" : "clear-environment-cache", [scope], run);
    }).pipe(Effect.asVoid);

  /** What each environment saved since its last prune. Absent until its first save in this process. */
  const unpruned = new Map<EnvironmentId, { readonly rows: number; readonly bytes: number }>();

  const readGrouped = makeGroupedReads(readyPromise, async (sql, params) => {
    const ready = await readyPromise;
    // `withDatabase` reports why it did not open.
    if (ready._tag === "Failure") return [];
    return ready.database.getAllAsync(sql, ...params);
  });
  const ahead = new Map<
    string,
    { readonly revision: number; readonly row: Promise<StoredCacheRow | undefined> }
  >();

  const loadCacheRow = Effect.fn("MobileDatabase.loadCacheRow")(function* (
    environmentId: EnvironmentId,
    kind: ClientCacheKind,
    cacheKey: string,
  ) {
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
    if (
      kind === "thread" &&
      launchThreadRow?.environmentId === environmentId &&
      launchThreadRow.threadId === cacheKey
    ) {
      const { row } = launchThreadRow;
      launchThreadRow = undefined;
      // Any write asked for in this process may have come after the early read.
      if (cacheRevision(environmentId, kind) === 0) {
        return Option.fromNullishOr(
          yield* Effect.tryPromise({ try: () => row, catch: databaseError("load-cache") }),
        );
      }
    }
    const now = yield* Clock.currentTimeMillis;
    const row = yield* withDatabase("load-cache", async (database) => {
      const stored = await database.getFirstAsync<RawCacheRow>(
        `SELECT payload, updated_at AS updatedAt
               FROM client_cache
               WHERE environment_id = ? AND kind = ? AND cache_key = ?
                 AND (kind != 'pull-request' OR updated_at >= ?)`,
        environmentId,
        kind,
        cacheKey,
        now - 30 * 24 * 60 * 60_000,
      );
      return stored ? ((await unpackRow(stored)) ?? null) : null;
    });
    return Option.fromNullOr(row);
  });

  return {
    readyPromise,
    service: MobileDatabase.of({
      cacheRevision,
      clearCount,
      readAhead: (environmentId, kind, cacheKey) => {
        const key = `${environmentId}:${kind}:${cacheKey}`;
        if (ahead.has(key)) return;
        const row = readGrouped(environmentId, kind, cacheKey);
        ahead.set(key, { revision: cacheRevision(environmentId, kind), row });
      },
      loadCacheRow,
      loadCache: Effect.fn("MobileDatabase.loadCache")((environmentId, kind, cacheKey) =>
        loadCacheRow(environmentId, kind, cacheKey).pipe(
          Effect.map(Option.map(({ payload }) => payload)),
        ),
      ),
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
          write("save-cache", [`${environmentId}:${kind}`], async (database) => {
            // Bound offline PR caches to 32 MiB and 256 responses per environment; reject huge diffs that would evict everything.
            const pullRequestBytes =
              kind === "pull-request" && typeof payload === "string"
                ? new TextEncoder().encode(payload).length
                : 0;
            if (pullRequestBytes > 4 * 1024 * 1024) return;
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
                const batch = unpruned.get(environmentId);
                const rows = (batch?.rows ?? 0) + 1;
                const bytes = (batch?.bytes ?? 0) + pullRequestBytes;
                if (
                  batch !== undefined &&
                  rows < PULL_REQUEST_PRUNE_BATCH_ROWS &&
                  bytes < PULL_REQUEST_PRUNE_BATCH_BYTES
                ) {
                  unpruned.set(environmentId, { rows, bytes });
                  return;
                }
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
                unpruned.set(environmentId, { rows: 0, bytes: 0 });
              }
            };
            await save(database);
          }).pipe(Effect.asVoid),
      ),
      saveCaches: Effect.fn("MobileDatabase.saveCaches")((environmentId, rows, clearsBefore) =>
        write(
          "save-cache",
          rows.map(({ kind }) => `${environmentId}:${kind}`),
          async (database) => {
            if (clearCount(environmentId) !== clearsBefore) return false;
            const now = Date.now();
            return database.runAsync(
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
                now,
              ]),
            );
          },
        ),
      ),
      addHomeRow: Effect.fn("MobileDatabase.addHomeRow")(
        (environmentId, schemaVersion, payload, shellUpdatedAt, shellRevision) =>
          write("save-cache", [`${environmentId}:shell`], async (database) => {
            // Asking for this write is the one change since. A later one writes its own home row.
            if (cacheRevision(environmentId, "shell") !== shellRevision + 1) return false;
            return database.runAsync(
              // SQLite checks the shell in the statement that writes, so a write of another app
              // version cannot come between either.
              `INSERT INTO client_cache
                 (environment_id, kind, cache_key, schema_version, payload, updated_at)
               SELECT environment_id, kind, '${HOME_KEY}', ?, ?, updated_at
               FROM client_cache INDEXED BY client_cache_environment_updated
               WHERE environment_id = ? AND updated_at = ?
                 AND kind = 'shell' AND cache_key = '${SHELL_KEY}'
               ON CONFLICT (environment_id, kind, cache_key) DO UPDATE SET
                 schema_version = excluded.schema_version,
                 payload = excluded.payload,
                 updated_at = excluded.updated_at`,
              schemaVersion,
              payload,
              environmentId,
              shellUpdatedAt,
            );
          }).pipe(Effect.asVoid),
      ),
      removeCache: Effect.fn("MobileDatabase.removeCache")((environmentId, kind, cacheKey) =>
        write("remove-cache", [`${environmentId}:${kind}`], (database) =>
          database.runAsync(
            `DELETE FROM client_cache
                   WHERE environment_id = ? AND kind = ? AND cache_key = ?`,
            environmentId,
            kind,
            cacheKey,
          ),
        ).pipe(Effect.asVoid),
      ),
      clearCacheKind: Effect.fn("MobileDatabase.clearCacheKind")((environmentId, kind) =>
        write("clear-cache-kind", [`${environmentId}:${kind}`], (database) =>
          database.runAsync(
            "DELETE FROM client_cache WHERE environment_id = ? AND kind = ?",
            environmentId,
            kind,
          ),
        ).pipe(Effect.asVoid),
      ),
      clearEnvironmentCache: Effect.fn("MobileDatabase.clearEnvironmentCache")((environmentId) =>
        clear(environmentId, (database) =>
          database.runAsync("DELETE FROM client_cache WHERE environment_id = ?", environmentId),
        ),
      ),
      clearAllCaches: clear(ALL, (database) => database.runAsync("DELETE FROM client_cache")),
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

/** Waits until the database is open, which `layer` does not. */
export const make = (open: () => Promise<SQLiteDatabase>) =>
  makeLazy(open).pipe(
    Effect.flatMap(({ readyPromise, service }) =>
      Effect.promise(() => readyPromise).pipe(Effect.as(service)),
    ),
  );

export const layer = Layer.effect(
  MobileDatabase,
  makeLazy(openClientDatabase).pipe(Effect.map(({ service }) => service)),
);
