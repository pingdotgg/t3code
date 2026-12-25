import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SQLiteDatabase } from "expo-sqlite";
import {
  decodeSpaceDocumentDraft,
  spaceDraftMaxBytes,
  type SpaceDocumentDraft,
  decodeSpaceStructureJournal,
  spaceStructureMaxBytes,
  type SpaceStructureJournal,
} from "@t2code/client-runtime/spaces";
import { SpacePageTarget } from "@t2code/contracts/spaces";

import {
  decodeNativeSpaceMediaRecords,
  nativeSpaceMediaRecordBytes,
  type NativeSpaceImageRecord,
} from "../features/spaces/originals";

import { decompressText } from "../native/textCompression";

const DATABASE_NAME = "t2code-client.db";
const DATABASE_SCHEMA_VERSION = 4;
const SPACE_STRUCTURE_MAX_ROWS = 8;
const decodeEnvironmentId = Schema.decodeUnknownSync(EnvironmentId);
const SPACE_DRAFT_TOTAL_BYTES = 16 * 1024 * 1024;
const SPACE_DRAFT_MAX_ROWS = 128;
const decodeDraftKey = Schema.decodeUnknownSync(SpacePageTarget, { onExcessProperty: "error" });
const LEGACY_CACHE_DIRECTORIES = [
  "connection-shell-snapshots",
  "shell-snapshots",
  "connection-thread-snapshots",
  "connection-server-configs",
  "connection-vcs-refs",
] as const;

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

async function readSpaceMedia(database: SQLiteDatabase) {
  const rows = await database.getAllAsync<{
    slot: number;
    recordId: string;
    sequence: number;
    environmentId: string;
    pageId: string;
    payloadBytes: number;
    actualBytes: number;
    payload: string | null;
  }>(
    `SELECT slot, record_id AS recordId, sequence, environment_id AS environmentId, page_id AS pageId,
       payload_bytes AS payloadBytes, LENGTH(CAST(payload AS BLOB)) AS actualBytes,
       CASE WHEN LENGTH(CAST(payload AS BLOB)) <= ? THEN payload END AS payload
     FROM spaces_media_originals ORDER BY slot LIMIT 3`,
    nativeSpaceMediaRecordBytes,
  );
  const values = rows.map((row) => {
    if (
      row.payload === null ||
      row.payloadBytes !== row.actualBytes ||
      row.actualBytes < 1 ||
      row.actualBytes > nativeSpaceMediaRecordBytes
    )
      throw new Error("Corrupt Spaces original record; all stored data retained");
    const [record] = decodeNativeSpaceMediaRecords([JSON.parse(row.payload)]);
    if (
      !record ||
      record.slot !== row.slot ||
      record.id !== row.recordId ||
      record.sequence !== row.sequence ||
      record.key.environmentId !== row.environmentId ||
      record.key.pageId !== row.pageId
    )
      throw new Error("Spaces original identity mismatch; all stored data retained");
    draftKey(record.key);
    return record;
  });
  return decodeNativeSpaceMediaRecords(values);
}
async function mutateSpaceMedia(
  database: SQLiteDatabase,
  record: NativeSpaceImageRecord,
  expected: number | null,
  remove = false,
) {
  const [value] = decodeNativeSpaceMediaRecords([record]);
  if (!value) throw new Error("Missing Spaces original record");
  draftKey(value.key);
  const payload = JSON.stringify(value);
  const bytes = new TextEncoder().encode(payload).byteLength;
  if (bytes > nativeSpaceMediaRecordBytes)
    throw new Error("Spaces original metadata exceeds its bound");
  await database.withExclusiveTransactionAsync(async (transaction) => {
    const all = await readSpaceMedia(transaction);
    const previous = all.find((r) => r.slot === value.slot);
    if (
      expected === null
        ? previous || all.some((r) => r.id === value.id) || value.sequence !== 1
        : !previous ||
          previous.id !== value.id ||
          previous.sequence !== expected ||
          value.sequence !== expected + (remove ? 0 : 1)
    )
      throw new Error("Spaces original changed; reload its exact intent");
    if (remove)
      await transaction.runAsync(
        "DELETE FROM spaces_media_originals WHERE slot = ? AND record_id = ? AND sequence = ?",
        value.slot,
        value.id,
        expected,
      );
    else {
      decodeNativeSpaceMediaRecords([...all.filter((r) => r.slot !== value.slot), value]);
      if (
        previous &&
        (JSON.stringify(previous.original) !== JSON.stringify(value.original) ||
          JSON.stringify(previous.key) !== JSON.stringify(value.key) ||
          JSON.stringify(previous.intent) !== JSON.stringify(value.intent) ||
          previous.version !== value.version)
      )
        throw new Error("A retained original cannot be replaced");
      await transaction.runAsync(
        `INSERT INTO spaces_media_originals (slot, record_id, sequence, environment_id, page_id, payload, payload_bytes)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(slot) DO UPDATE SET record_id=excluded.record_id, sequence=excluded.sequence, environment_id=excluded.environment_id, page_id=excluded.page_id, payload=excluded.payload, payload_bytes=excluded.payload_bytes`,
        value.slot,
        value.id,
        value.sequence,
        value.key.environmentId,
        value.key.pageId,
        payload,
        bytes,
      );
    }
  });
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
  "load-space-media",
  "write-space-media",
  "load-space-draft",
  "write-space-draft",
  "load-space-structure",
  "write-space-structure",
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

function draftKey(key: SpacePageTarget) {
  const checked = decodeDraftKey(key);
  if (Object.values(checked).some((value) => new TextEncoder().encode(value).byteLength > 256))
    throw new Error("Spaces draft identity exceeds the storage limit");
  return checked;
}

function structureKey(environmentId: EnvironmentId) {
  const key = decodeEnvironmentId(environmentId);
  if (new TextEncoder().encode(key).byteLength > 256)
    throw new Error("Spaces journal identity exceeds the storage limit");
  return key;
}

async function readSpaceStructure(database: SQLiteDatabase, environmentId: EnvironmentId) {
  const row = await database.getFirstAsync<{
    readonly schemaVersion: number;
    readonly payloadBytes: number;
    readonly actualBytes: number;
    readonly payload: string | null;
  }>(
    `SELECT schema_version AS schemaVersion, payload_bytes AS payloadBytes,
       LENGTH(CAST(payload AS BLOB)) AS actualBytes,
       CASE WHEN LENGTH(CAST(payload AS BLOB)) <= ? THEN payload END AS payload
     FROM spaces_structure_journals WHERE environment_id = ?`,
    spaceStructureMaxBytes,
    environmentId,
  );
  if (row === null) return null;
  if (
    row.schemaVersion !== 1 ||
    row.actualBytes !== row.payloadBytes ||
    row.actualBytes > spaceStructureMaxBytes ||
    typeof row.payload !== "string"
  )
    throw new Error("Invalid Spaces journal; stored data has been retained");
  return {
    journal: decodeSpaceStructureJournal(JSON.parse(row.payload), environmentId),
    bytes: row.actualBytes,
  };
}

async function readSpaceDraft(database: SQLiteDatabase, key: SpacePageTarget) {
  const row = await database.getFirstAsync<{
    readonly schemaVersion: number;
    readonly payloadBytes: number;
    readonly actualBytes: number;
    readonly payload: string | null;
  }>(
    `SELECT schema_version AS schemaVersion, payload_bytes AS payloadBytes,
       LENGTH(CAST(payload AS BLOB)) AS actualBytes,
       CASE WHEN LENGTH(CAST(payload AS BLOB)) <= ? THEN payload END AS payload
     FROM spaces_page_drafts WHERE environment_id = ? AND page_id = ?`,
    spaceDraftMaxBytes,
    key.environmentId,
    key.pageId,
  );
  if (row === null) return null;
  if (
    row.schemaVersion !== 1 ||
    row.actualBytes !== row.payloadBytes ||
    row.actualBytes > spaceDraftMaxBytes ||
    typeof row.payload !== "string"
  )
    throw new Error("Invalid Spaces draft; stored data has been retained");
  return { draft: decodeSpaceDocumentDraft(JSON.parse(row.payload), key), bytes: row.actualBytes };
}

interface LegacyCacheRecord {
  readonly environmentId: string;
  readonly kind: ClientCacheKind;
  readonly cacheKey: string;
  readonly schemaVersion: number;
  readonly payload: string;
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

export function decodeLegacyCacheRecord(
  directoryName: (typeof LEGACY_CACHE_DIRECTORIES)[number],
  payload: string,
): LegacyCacheRecord | null {
  let parsed: Record<string, unknown> | null;
  try {
    parsed = objectRecord(JSON.parse(payload));
  } catch {
    return null;
  }
  if (
    parsed === null ||
    typeof parsed.environmentId !== "string" ||
    typeof parsed.schemaVersion !== "number"
  ) {
    return null;
  }

  switch (directoryName) {
    case "connection-shell-snapshots":
    case "shell-snapshots":
      return {
        environmentId: parsed.environmentId,
        kind: "shell",
        cacheKey: "snapshot",
        schemaVersion: parsed.schemaVersion,
        payload,
      };
    case "connection-thread-snapshots":
      return typeof parsed.threadId === "string"
        ? {
            environmentId: parsed.environmentId,
            kind: "thread",
            cacheKey: parsed.threadId,
            schemaVersion: parsed.schemaVersion,
            payload,
          }
        : null;
    case "connection-server-configs":
      return {
        environmentId: parsed.environmentId,
        kind: "server-config",
        cacheKey: "config",
        schemaVersion: parsed.schemaVersion,
        payload,
      };
    case "connection-vcs-refs":
      return typeof parsed.cwd === "string"
        ? {
            environmentId: parsed.environmentId,
            kind: "vcs-refs",
            cacheKey: parsed.cwd,
            schemaVersion: parsed.schemaVersion,
            payload,
          }
        : null;
  }
}

async function migrateLegacyFileCaches(database: SQLiteDatabase): Promise<boolean> {
  try {
    const { Directory, File, Paths } = await import("expo-file-system");
    let complete = true;
    const listFiles = (
      directory: InstanceType<typeof Directory>,
    ): Array<InstanceType<typeof File>> =>
      directory.list().flatMap((entry) => (entry instanceof File ? [entry] : listFiles(entry)));

    for (const directoryName of LEGACY_CACHE_DIRECTORIES) {
      try {
        const directory = new Directory(Paths.document, directoryName);
        if (!directory.exists) continue;
        for (const file of listFiles(directory)) {
          const payload = await file.text();
          const record = decodeLegacyCacheRecord(directoryName, payload);
          if (record === null) continue;
          await database.runAsync(
            `INSERT INTO client_cache
              (environment_id, kind, cache_key, schema_version, payload, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (environment_id, kind, cache_key) DO NOTHING`,
            record.environmentId,
            record.kind,
            record.cacheKey,
            record.schemaVersion,
            record.payload,
            Date.now(),
          );
        }
        directory.delete();
      } catch (cause) {
        complete = false;
        console.warn(`[mobile-database] could not migrate legacy cache ${directoryName}`, cause);
      }
    }
    return complete;
  } catch (cause) {
    console.warn("[mobile-database] could not load legacy cache migration", cause);
    return false;
  }
}

export class MobileDatabase extends Context.Service<
  MobileDatabase,
  {
    readonly loadSpaceMediaRecords: Effect.Effect<
      readonly NativeSpaceImageRecord[],
      MobileDatabaseError
    >;
    readonly writeSpaceMediaRecord: (
      record: NativeSpaceImageRecord,
      expected: number | null,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly removeSpaceMediaRecord: (
      record: NativeSpaceImageRecord,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly loadSpaceStructureJournal: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<SpaceStructureJournal | null, MobileDatabaseError>;
    readonly writeSpaceStructureJournal: (
      environmentId: EnvironmentId,
      journal: SpaceStructureJournal,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly loadSpacePageDraft: (
      key: SpacePageTarget,
    ) => Effect.Effect<SpaceDocumentDraft | null, MobileDatabaseError>;
    readonly writeSpacePageDraft: (
      key: SpacePageTarget,
      draft: SpaceDocumentDraft | null,
    ) => Effect.Effect<void, MobileDatabaseError>;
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
>()("@t2code/mobile/persistence/mobile-database/MobileDatabase") {}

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
      // foreign_keys is per-connection, so both pragmas run on every open.
      await database.execAsync("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
      const schema = await database.getFirstAsync<{ readonly user_version: number }>(
        "PRAGMA user_version",
      );
      if ((schema?.user_version ?? 0) > DATABASE_SCHEMA_VERSION)
        throw new Error("The mobile database was created by a newer app");
      if ((schema?.user_version ?? 0) < DATABASE_SCHEMA_VERSION) {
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

              CREATE TABLE IF NOT EXISTS spaces_media_originals (
                slot INTEGER PRIMARY KEY NOT NULL CHECK (slot IN (0,1)),
                record_id TEXT NOT NULL UNIQUE,
                sequence INTEGER NOT NULL CHECK (sequence >= 1),
                environment_id TEXT NOT NULL,
                page_id TEXT NOT NULL,
                payload TEXT NOT NULL,
                payload_bytes INTEGER NOT NULL CHECK (payload_bytes BETWEEN 1 AND 34816),
                CHECK (LENGTH(CAST(payload AS BLOB)) = payload_bytes)
              );

              CREATE TABLE IF NOT EXISTS spaces_page_drafts (
                environment_id TEXT NOT NULL,
                page_id TEXT NOT NULL,
                schema_version INTEGER NOT NULL CHECK (schema_version = 1),
                payload TEXT NOT NULL,
                payload_bytes INTEGER NOT NULL CHECK (payload_bytes BETWEEN 1 AND 2097152),
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (environment_id, page_id),
                CHECK (LENGTH(CAST(payload AS BLOB)) = payload_bytes)
              ) WITHOUT ROWID;

              CREATE TABLE IF NOT EXISTS spaces_structure_journals (
                environment_id TEXT PRIMARY KEY NOT NULL,
                schema_version INTEGER NOT NULL CHECK (schema_version = 1),
                payload TEXT NOT NULL,
                payload_bytes INTEGER NOT NULL CHECK (payload_bytes BETWEEN 1 AND 2097152),
                updated_at INTEGER NOT NULL,
                CHECK (LENGTH(CAST(payload AS BLOB)) = payload_bytes)
              ) WITHOUT ROWID;
            `);
        });
        const migrated =
          (schema?.user_version ?? 0) >= 1 || (await migrateLegacyFileCaches(database));
        if (migrated) await database.execAsync(`PRAGMA user_version = ${DATABASE_SCHEMA_VERSION};`);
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
      loadSpaceMediaRecords: withDatabase("load-space-media", (database) =>
        readSpaceMedia(database),
      ),
      writeSpaceMediaRecord: Effect.fn("MobileDatabase.writeSpaceMediaRecord")((record, expected) =>
        withDatabase("write-space-media", (database) =>
          mutateSpaceMedia(database, record, expected),
        ),
      ),
      removeSpaceMediaRecord: Effect.fn("MobileDatabase.removeSpaceMediaRecord")((record) =>
        withDatabase("write-space-media", (database) =>
          mutateSpaceMedia(database, record, record.sequence, true),
        ),
      ),
      loadSpaceStructureJournal: Effect.fn("MobileDatabase.loadSpaceStructureJournal")(
        (environmentId) =>
          withDatabase("load-space-structure", async (database) => {
            const record = await readSpaceStructure(database, structureKey(environmentId));
            return record?.journal ?? null;
          }),
      ),
      writeSpaceStructureJournal: Effect.fn("MobileDatabase.writeSpaceStructureJournal")(
        (environmentId, journal) =>
          withDatabase("write-space-structure", async (database) => {
            const key = structureKey(environmentId);
            const payload = JSON.stringify(decodeSpaceStructureJournal(journal, key));
            const bytes = new TextEncoder().encode(payload).byteLength;
            await database.withExclusiveTransactionAsync(async (transaction) => {
              const previous = await readSpaceStructure(transaction, key);
              const usage = await transaction.getFirstAsync<{
                readonly rows: number;
                readonly bytes: number;
              }>(
                `SELECT COUNT(*) AS rows, COALESCE(SUM(actual_bytes), 0) AS bytes FROM
               (SELECT LENGTH(CAST(payload AS BLOB)) AS actual_bytes FROM spaces_structure_journals LIMIT ?)`,
                SPACE_STRUCTURE_MAX_ROWS + 1,
              );
              if (
                usage === null ||
                usage.rows + (previous === null ? 1 : 0) > SPACE_STRUCTURE_MAX_ROWS ||
                usage.bytes - (previous?.bytes ?? 0) + bytes >
                  SPACE_STRUCTURE_MAX_ROWS * spaceStructureMaxBytes
              )
                throw new Error(
                  "Local Spaces journals are full; existing journals have been retained",
                );
              await transaction.runAsync(
                `INSERT INTO spaces_structure_journals (environment_id, schema_version, payload, payload_bytes, updated_at)
               VALUES (?, 1, ?, ?, ?)
               ON CONFLICT (environment_id) DO UPDATE SET payload = excluded.payload,
                 payload_bytes = excluded.payload_bytes, updated_at = excluded.updated_at`,
                key,
                payload,
                bytes,
                Date.now(),
              );
            });
          }),
      ),
      loadSpacePageDraft: Effect.fn("MobileDatabase.loadSpacePageDraft")((key) =>
        withDatabase("load-space-draft", async (database) => {
          const record = await readSpaceDraft(database, draftKey(key));
          return record?.draft ?? null;
        }),
      ),
      writeSpacePageDraft: Effect.fn("MobileDatabase.writeSpacePageDraft")((key, draft) =>
        withDatabase("write-space-draft", async (database) => {
          const checkedKey = draftKey(key);
          const payload =
            draft === null ? null : JSON.stringify(decodeSpaceDocumentDraft(draft, checkedKey));
          const bytes = payload === null ? 0 : new TextEncoder().encode(payload).byteLength;
          await database.withExclusiveTransactionAsync(async (transaction) => {
            const previous = await readSpaceDraft(transaction, checkedKey);
            if (payload === null) {
              await transaction.runAsync(
                "DELETE FROM spaces_page_drafts WHERE environment_id = ? AND page_id = ?",
                checkedKey.environmentId,
                checkedKey.pageId,
              );
              return;
            }
            const usage = await transaction.getFirstAsync<{
              readonly rows: number;
              readonly bytes: number;
            }>(
              `SELECT COUNT(*) AS rows, COALESCE(SUM(actual_bytes), 0) AS bytes FROM
               (SELECT LENGTH(CAST(payload AS BLOB)) AS actual_bytes FROM spaces_page_drafts LIMIT ?)`,
              SPACE_DRAFT_MAX_ROWS + 1,
            );
            if (
              usage === null ||
              usage.rows + (previous === null ? 1 : 0) > SPACE_DRAFT_MAX_ROWS ||
              usage.bytes - (previous?.bytes ?? 0) + bytes > SPACE_DRAFT_TOTAL_BYTES
            )
              throw new Error("Local Spaces drafts are full; existing drafts have been retained");
            await transaction.runAsync(
              `INSERT INTO spaces_page_drafts (environment_id, page_id, schema_version, payload, payload_bytes, updated_at)
               VALUES (?, ?, 1, ?, ?, ?)
               ON CONFLICT (environment_id, page_id) DO UPDATE SET
                 payload = excluded.payload, payload_bytes = excluded.payload_bytes, updated_at = excluded.updated_at`,
              checkedKey.environmentId,
              checkedKey.pageId,
              payload,
              bytes,
              Date.now(),
            );
          });
        }),
      ),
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
