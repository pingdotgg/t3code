import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Uses nanosecond stat timestamps (mtimeNs/ctimeNs) for reliable snapshot caching.
import * as NodeFSP from "node:fs/promises";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  totalTokens,
  type ProviderUsageReader,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import type { OpenCodeSettings } from "../settings.ts";

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function tokens(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// OpenCode provider IDs whose bare model IDs LiteLLM prices under its own prefix.
const LITELLM_PREFIXES = new Map([["opencode-go", "opencode_go"]]);
const OPENCODE_GATEWAYS = new Set(["opencode", "opencode-go"]);
// Free gateway models whose IDs lack the usual `-free` suffix.
const FREE_GATEWAY_MODELS = new Set(["opencode/big-pickle", "opencode-go/beam-contributor"]);
// LiteLLM lists NVIDIA's vendor-namespaced IDs (z-ai/glm-5.3-flash) unpriced, so they take the
// model maker's own rate; bare names are ambiguous across resellers.
const NVIDIA_MAKER_PREFIXES = new Map([
  ["minimaxai", "minimax"],
  ["moonshotai", "moonshot"],
  ["z-ai", "zai"],
]);

function nvidiaRateModel(model: string): string | undefined {
  const slash = model.indexOf("/");
  const maker = NVIDIA_MAKER_PREFIXES.get(model.slice(0, slash));
  return slash === -1 || maker === undefined ? undefined : `${maker}${model.slice(slash)}`;
}

function parseOpenCodeMessage(
  source: string,
  fallback: {
    readonly id?: string;
    readonly sessionId?: string;
    readonly timestampMs?: number;
  } = {},
): UsageRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return null;
  }
  const message = object(parsed);
  if (message.role !== undefined && message.role !== "assistant") return null;
  const usage = object(message.tokens);
  const cache = object(usage.cache);
  const modelReference = object(message.model);
  const model = text(modelReference.id) || text(modelReference.modelID) || text(message.modelID);
  const providerId = text(modelReference.providerID) || text(message.providerID);
  const timestampMs = object(message.time).created ?? fallback.timestampMs;
  if (!model || typeof timestampMs !== "number" || !Number.isFinite(timestampMs)) return null;
  const reasoningTokens = tokens(usage.reasoning);
  const totals = {
    uncachedInputTokens: tokens(usage.input),
    cachedInputTokens: tokens(cache.read),
    cacheCreationTokens: tokens(cache.write),
    outputTokens: tokens(usage.output) + reasoningTokens,
    reasoningTokens,
  };
  const id = fallback.id || text(message.id);
  const cost = message.cost;
  const paid = typeof cost === "number" && Number.isFinite(cost) && cost > 0;
  if (totalTokens(totals) === 0 && !paid) return null;
  const prefix = LITELLM_PREFIXES.get(providerId);
  const rateModel =
    prefix !== undefined && !model.includes("/")
      ? `${prefix}/${model}`
      : providerId === "nvidia"
        ? nvidiaRateModel(model)
        : undefined;
  const free =
    OPENCODE_GATEWAYS.has(providerId) &&
    (model.endsWith("-free") || FREE_GATEWAY_MODELS.has(`${providerId}/${model}`));
  return {
    provider: "opencode",
    timestampMs,
    model,
    ...(rateModel ? { rateModel } : {}),
    sessionId: fallback.sessionId || text(message.sessionID),
    totals,
    // OpenCode records zero for unknown rates and paid subscriptions alike, so only its own
    // gateways' free models report zero; shared pricing estimates every other zero.
    reportedCostUsd: paid || (free && cost === 0) ? cost : null,
    speed: "standard",
    dedupeKey: id ? `opencode:${id}` : null,
  };
}

export interface OpenCodeUsageReadResult {
  readonly files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[];
  readonly missing: boolean;
  readonly error: boolean;
}

interface CachedRow {
  readonly id: unknown;
  readonly updated: unknown;
  readonly size: unknown;
  readonly created: unknown;
  readonly record: UsageRecord | null;
  // An OpenCode 1 reply older than its own session: a fork copied it from another session.
  readonly forkCopy: boolean;
}

// What an OpenCode 1 fork keeps of a reply it copies under a new id.
const copiedUsageKey = (record: UsageRecord) =>
  [
    record.timestampMs,
    record.model,
    record.totals.uncachedInputTokens,
    record.totals.cachedInputTokens,
    record.totals.cacheCreationTokens,
    record.totals.outputTokens,
    record.totals.reasoningTokens,
    record.reportedCostUsd,
  ].join("\0");

interface CachedDatabaseSnapshot {
  readonly fullStamp: string;
  readonly coveredSinceMs: number;
  readonly missingTables: boolean;
  readonly records: readonly UsageRecord[];
}

interface CachedRootScan {
  readonly scannedAtMs: number;
  readonly coveredSinceMs: number;
  readonly files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[];
  readonly missing: boolean;
  readonly error: boolean;
}

const OPENCODE_CACHE_FILE_NAME = "usage-opencode-cache-v1.json";
const OPENCODE_CACHE_VERSION = 5 as const;
// Version 4 counted OpenCode 1 fork copies. Its snapshots stay usable unless one repeats a reply.
const OPENCODE_CACHE_VERSION_BEFORE_FORK_COPIES = 4 as const;
const OPENCODE_DB_NAME_PATTERN = /^opencode(?:-[a-zA-Z0-9_-]+)?\.db$/;
const PERSIST_DEBOUNCE_MS = 2_000;

const decodeCacheFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown as unknown as Schema.Codec<unknown>),
);

// Parsed rows by `${databasePath}\0${table}`, then rowid, so unchanged rows are not read again.
const rowCache = new Map<string, { version: string; rows: Map<number, CachedRow> }>();
// Whole-DB snapshot cache keyed by database path; avoids spawning a worker when main+WAL are untouched.
const dbSnapshotCache = new Map<string, CachedDatabaseSnapshot>();
// Recent root scans keyed by canonical root dir, reused within `maxStaleMs` or `fromMemory`.
const rootScanCache = new Map<string, CachedRootScan>();
const loadedStateDirs = new Set<string>();
const persistStateByDir = new Map<
  string,
  {
    dirty: boolean;
    lock: Semaphore.Semaphore;
    debounceFiber: Fiber.Fiber<void> | undefined;
    pendingPersists: Set<Fiber.Fiber<void>>;
    write: Effect.Effect<void> | undefined;
  }
>();
// Concurrent scans of the same database would each read every uncached row.
const scanLock = Semaphore.makeUnsafe(1);

type SerializedOpenCodeRecord = readonly [
  timestampMs: number,
  modelIndex: number,
  rateModelIndex: number | null,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  reportedCostUsd: number | null,
  dedupeKey: string | null,
];

interface SerializedOpenCodeSnapshot {
  readonly s: string;
  readonly c: number;
  readonly mt?: true;
  readonly r: readonly SerializedOpenCodeRecord[];
}

function encodeOpenCodeCache(snapshots: ReadonlyMap<string, CachedDatabaseSnapshot>): string {
  const strings: string[] = [];
  const indexes = new Map<string, number>();
  const intern = (value: string) => {
    let index = indexes.get(value);
    if (index === undefined) {
      index = strings.length;
      strings.push(value);
      indexes.set(value, index);
    }
    return index;
  };
  const databases: Record<string, SerializedOpenCodeSnapshot> = {};
  for (const [dbPath, snapshot] of snapshots) {
    databases[dbPath] = {
      s: snapshot.fullStamp,
      c: snapshot.coveredSinceMs,
      ...(snapshot.missingTables ? { mt: true as const } : {}),
      r: snapshot.records.map((record) => [
        record.timestampMs,
        intern(record.model),
        record.rateModel === undefined ? null : intern(record.rateModel),
        intern(record.sessionId),
        record.totals.uncachedInputTokens,
        record.totals.cachedInputTokens,
        record.totals.cacheCreationTokens,
        record.totals.outputTokens,
        record.totals.reasoningTokens,
        record.reportedCostUsd,
        record.dedupeKey,
      ]),
    };
  }
  return JSON.stringify({ version: OPENCODE_CACHE_VERSION, strings, databases });
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function decodeOpenCodeCache(document: unknown): Map<string, CachedDatabaseSnapshot> {
  const snapshots = new Map<string, CachedDatabaseSnapshot>();
  if (typeof document !== "object" || document === null) return snapshots;
  const root = document as {
    readonly version?: unknown;
    readonly strings?: unknown;
    readonly databases?: unknown;
  };
  const strings = root.strings;
  const beforeForkCopies = root.version === OPENCODE_CACHE_VERSION_BEFORE_FORK_COPIES;
  if (
    (root.version !== OPENCODE_CACHE_VERSION && !beforeForkCopies) ||
    !Array.isArray(strings) ||
    !strings.every((value): value is string => typeof value === "string") ||
    typeof root.databases !== "object" ||
    root.databases === null
  ) {
    return snapshots;
  }
  const stringAt = (index: unknown): string | undefined =>
    typeof index === "number" ? strings[index] : undefined;
  for (const [dbPath, raw] of Object.entries(root.databases as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Partial<SerializedOpenCodeSnapshot>;
    if (typeof entry.s !== "string" || !isFiniteNumber(entry.c) || !Array.isArray(entry.r)) {
      continue;
    }
    const records: UsageRecord[] = [];
    const usageKeys = new Set<string>();
    let valid = true;
    for (const row of entry.r) {
      if (!Array.isArray(row) || row.length !== 11) {
        valid = false;
        break;
      }
      const [
        timestampMs,
        modelIndex,
        rateModelIndex,
        sessionIndex,
        uncachedInputTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens,
        reportedCostUsd,
        dedupeKey,
      ] = row as readonly unknown[];
      const model = stringAt(modelIndex);
      const rateModel = rateModelIndex === null ? undefined : stringAt(rateModelIndex);
      const sessionId = stringAt(sessionIndex);
      if (
        !isFiniteNumber(timestampMs) ||
        model === undefined ||
        (rateModelIndex !== null && rateModel === undefined) ||
        sessionId === undefined ||
        !isFiniteNumber(uncachedInputTokens) ||
        !isFiniteNumber(cachedInputTokens) ||
        !isFiniteNumber(cacheCreationTokens) ||
        !isFiniteNumber(outputTokens) ||
        !isFiniteNumber(reasoningTokens) ||
        (reportedCostUsd !== null && !isFiniteNumber(reportedCostUsd)) ||
        (dedupeKey !== null && typeof dedupeKey !== "string")
      ) {
        valid = false;
        break;
      }
      records.push({
        provider: "opencode",
        timestampMs,
        model,
        ...(rateModel === undefined ? {} : { rateModel }),
        sessionId,
        totals: {
          uncachedInputTokens,
          cachedInputTokens,
          cacheCreationTokens,
          outputTokens,
          reasoningTokens,
        },
        reportedCostUsd,
        speed: "standard",
        dedupeKey,
      });
      if (beforeForkCopies) {
        const key = copiedUsageKey(records.at(-1)!);
        if (usageKeys.has(key)) {
          valid = false;
          break;
        }
        usageKeys.add(key);
      }
    }
    if (!valid) continue;
    snapshots.set(dbPath, {
      fullStamp: entry.s,
      coveredSinceMs: entry.c,
      missingTables: entry.mt === true,
      records,
    });
  }
  return snapshots;
}

const loadDiskCacheForStateDir = Effect.fn("openCodeUsageReader.loadDiskCache")(function* (
  stateDir: string,
) {
  if (loadedStateDirs.has(stateDir)) return;
  loadedStateDirs.add(stateDir);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cachePath = path.join(stateDir, OPENCODE_CACHE_FILE_NAME);
  const document = yield* fileSystem.readFileString(cachePath).pipe(
    Effect.flatMap((raw) => decodeCacheFile(raw)),
    Effect.catchCause(() => Effect.succeed(null)),
  );
  for (const [dbPath, snapshot] of decodeOpenCodeCache(document)) {
    if (!dbSnapshotCache.has(dbPath)) dbSnapshotCache.set(dbPath, snapshot);
  }
  // Save the checked snapshots under the current version so the check runs once.
  if (
    (document as { readonly version?: unknown } | null)?.version ===
    OPENCODE_CACHE_VERSION_BEFORE_FORK_COPIES
  ) {
    yield* schedulePersistForStateDir(stateDir);
  }
});

const schedulePersistForStateDir = Effect.fnUntraced(function* (stateDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let state = persistStateByDir.get(stateDir);
  if (state === undefined) {
    state = {
      dirty: false,
      lock: Semaphore.makeUnsafe(1),
      debounceFiber: undefined,
      pendingPersists: new Set(),
      write: undefined,
    };
    persistStateByDir.set(stateDir, state);
  }
  state.dirty = true;
  if (state.debounceFiber !== undefined) return;
  const cachePath = path.join(stateDir, OPENCODE_CACHE_FILE_NAME);
  const persistState = state;
  const write = Effect.gen(function* () {
    if (!persistState.dirty) return;
    persistState.dirty = false;
    yield* Effect.sync(() => encodeOpenCodeCache(dbSnapshotCache)).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: cachePath, contents })),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catchCause(() =>
        Effect.sync(() => {
          persistState.dirty = true;
        }),
      ),
    );
  }).pipe(persistState.lock.withPermit);
  const trackWrite = Effect.forkDetach(write).pipe(
    Effect.map((fiber) => {
      persistState.pendingPersists.add(fiber);
      fiber.addObserver(() => persistState.pendingPersists.delete(fiber));
      return fiber;
    }),
  );
  persistState.write = trackWrite.pipe(Effect.flatMap(Fiber.await), Effect.asVoid);
  persistState.debounceFiber = yield* Effect.forkDetach(
    Effect.sleep(Duration.millis(PERSIST_DEBOUNCE_MS)).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          persistState.debounceFiber = undefined;
        }),
      ),
      Effect.andThen(trackWrite),
      Effect.asVoid,
    ),
  );
});

export const awaitOpenCodeUsageCachePersisted = (stateDir: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    const state = persistStateByDir.get(stateDir);
    if (state === undefined) return Effect.void;
    const waiting = state.debounceFiber;
    state.debounceFiber = undefined;
    return (waiting !== undefined ? Fiber.interrupt(waiting) : Effect.void).pipe(
      Effect.andThen(Fiber.awaitAll([...state.pendingPersists])),
      Effect.andThen(
        Effect.suspend(() =>
          state.dirty && state.write !== undefined ? state.write : Effect.void,
        ),
      ),
      Effect.asVoid,
    );
  });

const preciseStat = (target: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.stat(target, { bigint: true }),
    catch: () => undefined,
  }).pipe(Effect.option);

const isNotFound = (cause: PlatformError.PlatformError) => cause.reason._tag === "NotFound";
const MESSAGE_PAGE_SIZE = 64;

const LEGACY_STAT_CONCURRENCY = 4;

// Batch stats so huge directories do not stay in memory.
const LEGACY_STAT_BATCH = 256;

export const readOpenCodeUsage = Effect.fn("readOpenCodeUsage")(function* (
  root: string,
  sinceMs: number,
  retentionCutoffMs = sinceMs,
  options?: { readonly stateDir?: string },
): Effect.fn.Return<OpenCodeUsageReadResult, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (options?.stateDir !== undefined) {
    yield* loadDiskCacheForStateDir(options.stateDir);
  }
  const files: { path: string; records: UsageRecord[] }[] = [];
  const seen = new Set<string>();
  let found = false;
  let error = false;
  let databaseRows = 0;
  let databasePages = 0;
  let snapshotChanged = false;
  const append = (records: UsageRecord[], record: UsageRecord | null) => {
    if (record === null || record.timestampMs < sinceMs) return;
    if (record.dedupeKey !== null) {
      if (seen.has(record.dedupeKey)) return;
      seen.add(record.dedupeKey);
    }
    records.push(record);
  };

  const databases = yield* fileSystem.readDirectory(root).pipe(
    Effect.flatMap((names) =>
      Effect.filter(
        names.filter((name) => OPENCODE_DB_NAME_PATTERN.test(name)),
        (name) =>
          fileSystem.lstat(path.join(root, name)).pipe(
            Effect.map((info) => info.type === "File"),
            Effect.catchTags({
              PlatformError: (cause) =>
                isNotFound(cause) ? Effect.succeed(false) : Effect.fail(cause),
            }),
          ),
      ),
    ),
    Effect.map((names) =>
      names.sort((a, b) =>
        a === "opencode.db" ? -1 : b === "opencode.db" ? 1 : a.localeCompare(b),
      ),
    ),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (!isNotFound(cause)) error = true;
        return Effect.succeed([]);
      },
    }),
  );
  for (const name of databases) {
    found = true;
    const file = { path: path.join(root, name), records: [] as UsageRecord[] };
    files.push(file);
    // Taken before the snapshot opens, so a write that races the scan invalidates its rows.
    const [main, wal] = yield* Effect.forEach([file.path, `${file.path}-wal`], preciseStat);
    const stamp = (info: Option.Option<import("node:fs").BigIntStats>) =>
      Option.match(info, {
        onNone: () => "none",
        onSome: (stat) => `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
      });
    // Size and times of the main file change at every WAL checkpoint, so only the snapshot keys on
    // them; rows key on the file's identity and match their message id, as VACUUM renumbers rowids.
    const identity = Option.match(main!, {
      onNone: () => "none",
      onSome: (stat) => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
    });
    const fullStamp = `${identity}/${stamp(main!)}/${stamp(wal!)}`;
    const cachedSnapshot = dbSnapshotCache.get(file.path);
    if (
      cachedSnapshot !== undefined &&
      cachedSnapshot.fullStamp === fullStamp &&
      cachedSnapshot.coveredSinceMs <= sinceMs
    ) {
      if (cachedSnapshot.missingTables) error = true;
      for (const record of cachedSnapshot.records) append(file.records, record);
      continue;
    }
    const dbRecords: UsageRecord[] = [];
    let missingTables = false;
    let sqlFailed = false;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Fail promptly on live-writer locks instead of stalling the server.
      yield* sql.unsafe("PRAGMA busy_timeout = 100");
      const schema = yield* sql.unsafe<{ readonly name: unknown; readonly sql: unknown }>(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table'",
      );
      const tables = new Set(schema.map((row) => row.name));
      const sessionsRecordCreation = schema.some(
        (row) => row.name === "session" && text(row.sql).includes("time_created"),
      );
      if (!tables.has("message") && !tables.has("session_message")) {
        error = true;
        missingTables = true;
      }
      const columnsOf = (table: string) =>
        sql
          .unsafe<{ readonly name: unknown }>(`PRAGMA table_info(${table})`)
          .pipe(Effect.map((rows) => new Set(rows.map((row) => row.name))));
      // A fork copies its parent's messages through the boundary under new ids, keeping
      // seq, creation time and data. Resolve each fork to its last copied seq so a copy
      // names its original as (session, seq). A fork whose boundary is gone keeps its usage.
      const forks = new Map<
        string,
        { readonly parent: string; readonly lastCopiedSeq: number; readonly created: number }
      >();
      if (
        tables.has("session_v2") &&
        tables.has("session_message") &&
        (yield* columnsOf("session_message")).has("seq") &&
        (yield* columnsOf("session_v2")).has("fork_boundary")
      ) {
        const resolved = yield* sql.unsafe<{
          readonly id: unknown;
          readonly parent: unknown;
          readonly created: unknown;
          readonly last_copied_seq: unknown;
        }>(
          `SELECT fork.id, fork.fork_session_id AS parent, fork.time_created AS created,
             (SELECT MAX(copied.seq) FROM session_message AS copied
              WHERE copied.session_id = fork.fork_session_id
                AND CASE json_extract(fork.fork_boundary, '$.type')
                  WHEN 'through' THEN copied.seq <= boundary.seq
                  WHEN 'before' THEN copied.seq < boundary.seq
                END) AS last_copied_seq
           FROM session_v2 AS fork
           JOIN session_message AS boundary
             ON boundary.session_id = fork.fork_session_id
            AND boundary.id = json_extract(fork.fork_boundary, '$.messageID')
           WHERE fork.fork_session_id IS NOT NULL AND json_valid(fork.fork_boundary)`,
        );
        for (const row of resolved) {
          if (typeof row.last_copied_seq !== "number" || typeof row.created !== "number") continue;
          forks.set(text(row.id), {
            parent: text(row.parent),
            lastCopiedSeq: row.last_copied_seq,
            created: row.created,
          });
        }
      }
      const original = (sessionId: string, seq: number, created: number) => {
        const visited = new Set<string>();
        let session = sessionId;
        for (
          let fork = forks.get(session);
          fork !== undefined &&
          seq <= fork.lastCopiedSeq &&
          created < fork.created &&
          !visited.has(session);
          fork = forks.get(session)
        ) {
          visited.add(session);
          session = fork.parent;
        }
        return `${session}:${seq}`;
      };
      const originals = new Set<string>();
      const droppedCopies = new Set<string>();
      for (const table of ["message", "session_message"] as const) {
        if (!tables.has(table)) continue;
        const columns = yield* columnsOf(table);
        const timestamp = columns.has("time_created") ? "time_created" : "NULL";
        const updated = columns.has("time_updated") ? "time_updated" : "NULL";
        const lineage =
          table === "session_message" && forks.size > 0 && columns.has("seq") ? "seq" : "NULL";
        // Without time_updated an in-place edit can keep the length, so any database write counts.
        const version = updated === "NULL" ? fullStamp : identity;
        // OpenCode 2 records a compaction request's spend on its compaction message.
        const predicates =
          table === "session_message" ? ["type IN ('assistant', 'compaction')"] : [];
        if (timestamp !== "NULL") predicates.push("time_created >= ?");
        // List rowids and change markers so SQLite can use time indexes without reading message
        // bodies; octet_length comes from the record header.
        const listed = (yield* sql.unsafe<{
          readonly row_id: number;
          readonly id: unknown;
          readonly updated: unknown;
          readonly size: unknown;
          readonly created: unknown;
          readonly seq: unknown;
        }>(
          `SELECT rowid AS row_id, id, ${updated} AS updated, octet_length(data) AS size,
             ${timestamp} AS created, ${lineage} AS seq
           FROM ${table}
           ${predicates.length ? `WHERE ${predicates.join(" AND ")}` : ""}`,
          timestamp === "NULL" ? [] : [sinceMs],
        )).toSorted((a, b) => a.row_id - b.row_id);
        databaseRows += listed.length;
        const key = `${file.path}\0${table}`;
        const previous = rowCache.get(key);
        const reusable = previous?.version === version ? previous.rows : undefined;
        const cached = new Map<number, CachedRow>();
        const misses: typeof listed = [];
        let forkCopies = false;
        for (const row of listed) {
          const hit = reusable?.get(row.row_id);
          if (hit && hit.updated === row.updated && hit.size === row.size && hit.id === row.id) {
            cached.set(row.row_id, hit);
            forkCopies ||= hit.forkCopy;
          } else misses.push(row);
        }
        // OpenCode 1 records no fork origin. Its fork copies each message under a new id and
        // keeps the creation time, so a copied reply predates the session that holds it.
        const sessionCreated =
          table === "message" && sessionsRecordCreation
            ? "(SELECT time_created FROM session WHERE session.id = message.session_id)"
            : "NULL";
        // Filter and project in SQLite: user diffs and assistant bodies can be hundreds of MB.
        const validAssistant = `CASE WHEN typeof(data) = 'text' AND json_valid(data)
          THEN json_type(data, '$.role') IS NULL OR data ->> '$.role' = 'assistant' END`;
        // Omit per-page spans; the enclosing scan records row and page counts.
        for (let start = 0; start < misses.length; start += MESSAGE_PAGE_SIZE) {
          const page = misses.slice(start, start + MESSAGE_PAGE_SIZE);
          databasePages++;
          const rows = yield* sql
            .unsafe<{
              readonly row_id: number;
              readonly id: unknown;
              readonly session_id: unknown;
              readonly data: unknown;
              readonly created: unknown;
              readonly session_created: unknown;
            }>(
              `SELECT rowid AS row_id, id, session_id, ${timestamp} AS created,
                 ${sessionCreated} AS session_created, json_object(
                 'tokens', data -> '$.tokens', 'cost', data -> '$.cost',
                 'model', data -> '$.model', 'modelID', data -> '$.modelID',
                 'providerID', data -> '$.providerID',
                 'time', data -> '$.time', 'id', data -> '$.id', 'sessionID', data -> '$.sessionID'
               ) AS data
               FROM ${table}
               WHERE rowid IN (${page.map(() => "?").join(", ")}) AND ${validAssistant}
               ORDER BY rowid`,
              page.map((row) => row.row_id),
            )
            .pipe(Effect.withTracerEnabled(false));
          const parsed = new Map<number, UsageRecord | null>();
          const copied = new Set<number>();
          for (const row of rows) {
            const record = parseOpenCodeMessage(text(row.data), {
              id: text(row.id),
              sessionId: text(row.session_id),
              ...(typeof row.created === "number" ? { timestampMs: row.created } : {}),
            });
            parsed.set(row.row_id, record);
            if (
              record !== null &&
              typeof row.session_created === "number" &&
              record.timestampMs < row.session_created
            ) {
              copied.add(row.row_id);
              forkCopies = true;
            }
          }
          // Rows the SQL filter dropped are cached as empty so they are not read again either.
          for (const row of page) {
            cached.set(row.row_id, {
              id: row.id,
              updated: row.updated,
              size: row.size,
              created: row.created,
              record: parsed.get(row.row_id) ?? null,
              forkCopy: copied.has(row.row_id),
            });
          }
          yield* Effect.yieldNow;
        }
        // A copy is dropped only while the reply it repeats is here too, so a fork whose
        // source session was deleted still counts once. Skipped unless a fork is listed.
        const counted = new Set<string>();
        if (forkCopies) {
          const copiedKeys = new Set<string>();
          for (const row of listed) {
            const entry = cached.get(row.row_id)!;
            if (entry.forkCopy && entry.record) copiedKeys.add(copiedUsageKey(entry.record));
          }
          for (const row of listed) {
            const entry = cached.get(row.row_id)!;
            if (entry.forkCopy || entry.record === null) continue;
            const key = copiedUsageKey(entry.record);
            if (copiedKeys.has(key)) counted.add(key);
          }
        }
        for (const row of listed) {
          const { record, forkCopy } = cached.get(row.row_id)!;
          if (record !== null && record.dedupeKey !== null) {
            if (droppedCopies.has(record.dedupeKey)) continue;
            if (forkCopy) {
              const key = copiedUsageKey(record);
              if (counted.has(key)) {
                droppedCopies.add(record.dedupeKey);
                continue;
              }
              counted.add(key);
            }
          }
          if (record !== null && typeof row.seq === "number") {
            const copyOf = original(record.sessionId, row.seq, record.timestampMs);
            if (originals.has(copyOf)) continue;
            originals.add(copyOf);
          }
          if (record !== null && record.timestampMs >= sinceMs) dbRecords.push(record);
          append(file.records, record);
        }
        // Rows before this window were not listed; keep them for a wider window until retention.
        for (const [rowId, entry] of reusable ?? []) {
          const created = entry.created;
          if (typeof created === "number" && created < sinceMs && created >= retentionCutoffMs)
            cached.set(rowId, entry);
        }
        rowCache.set(key, { version, rows: cached });
      }
    }).pipe(
      (read) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(read)),
      NodeSqliteClient.readOnly,
      Effect.provide(
        // This scan needs one connection. Open it and run its transaction on the same worker.
        NodeSqliteClient.layer({ filename: file.path, readonly: true, writerWorker: true }).pipe(
          Layer.catch(() => NodeSqliteClient.layer({ filename: file.path, readonly: true })),
        ),
      ),
      Effect.catchTags({
        SqlError: () => {
          error = true;
          sqlFailed = true;
          return Effect.void;
        },
      }),
    );
    if (!sqlFailed) {
      dbSnapshotCache.set(file.path, {
        fullStamp,
        coveredSinceMs: sinceMs,
        missingTables,
        records: dbRecords,
      });
      snapshotChanged = true;
    }
  }

  const directories = [path.join(root, "storage", "message")];
  while (directories.length > 0) {
    const directory = directories.pop()!;
    yield* Effect.gen(function* () {
      const entries = yield* fileSystem.readDirectoryEntries(directory);
      for (let start = 0; start < entries.length; start += LEGACY_STAT_BATCH) {
        const batch = entries.slice(start, start + LEGACY_STAT_BATCH).filter(({ name, type }) => {
          if (type === "Directory") {
            directories.push(path.join(directory, name));
            return false;
          }
          if (type === "Unknown") return true;
          if (type !== "File" || !name.endsWith(".json")) return false;
          return !found || !seen.has(`opencode:${name.slice(0, -5)}`);
        });
        // Only message files need a modification time. Never follow links in the legacy tree.
        const infos = yield* Effect.forEach(
          batch,
          ({ name }) =>
            fileSystem.lstat(path.join(directory, name)).pipe(
              Effect.catchTags({
                PlatformError: (cause) =>
                  isNotFound(cause) ? Effect.succeed(null) : Effect.fail(cause),
              }),
              Effect.exit,
            ),
          { concurrency: LEGACY_STAT_CONCURRENCY },
        );
        for (const [index, { name }] of batch.entries()) {
          const entry = path.join(directory, name);
          const info = yield* infos[index]!;
          if (info?.type === "Directory") {
            directories.push(entry);
          } else if (info?.type === "File" && name.endsWith(".json")) {
            const id = name.slice(0, -5);
            // Messages cannot postdate file mtime; older files hold no in-window usage.
            const skip =
              seen.has(`opencode:${id}`) ||
              Option.exists(info.mtime, (mtime) => mtime.getTime() < sinceMs);
            if (found && skip) continue;
            found = true;
            if (skip) continue;
            const file = { path: entry, records: [] as UsageRecord[] };
            files.push(file);
            yield* fileSystem.readFileString(entry).pipe(
              Effect.map((source) => append(file.records, parseOpenCodeMessage(source, { id }))),
              Effect.catchTags({
                PlatformError: (cause) => {
                  if (!isNotFound(cause)) error = true;
                  return Effect.void;
                },
              }),
            );
          }
        }
      }
    }).pipe(
      Effect.catchTags({
        PlatformError: (cause) => {
          if (!isNotFound(cause)) error = true;
          return Effect.void;
        },
      }),
    );
  }
  if (!error) {
    const liveDbPaths = new Set(databases.map((name) => path.join(root, name)));
    const prefix = `${root}${path.sep}`;
    for (const dbPath of dbSnapshotCache.keys()) {
      if (!dbPath.startsWith(prefix)) continue;
      const name = dbPath.slice(prefix.length);
      if (name.includes(path.sep) || !OPENCODE_DB_NAME_PATTERN.test(name)) continue;
      if (!liveDbPaths.has(dbPath)) {
        dbSnapshotCache.delete(dbPath);
        snapshotChanged = true;
      }
    }
  }
  // A kept root would answer the next cached read as ok, hiding this failure.
  if (error) rootScanCache.delete(root);
  if (snapshotChanged && options?.stateDir !== undefined) {
    yield* schedulePersistForStateDir(options.stateDir);
  }
  const result = { files, missing: !found && !error, error };
  if (!error) {
    const scannedAtMs = yield* Clock.currentTimeMillis;
    const previousRoot = rootScanCache.get(root);
    const keepWider =
      !snapshotChanged &&
      files.length === databases.length &&
      previousRoot !== undefined &&
      previousRoot.coveredSinceMs < sinceMs &&
      files.length === previousRoot.files.length &&
      files.every((file, index) => previousRoot.files[index]?.path === file.path);
    const coveredSinceMs = keepWider ? previousRoot.coveredSinceMs : sinceMs;
    const cachedFiles = keepWider ? previousRoot.files : files;
    rootScanCache.set(root, {
      scannedAtMs,
      coveredSinceMs,
      files: cachedFiles,
      missing: result.missing,
      error: false,
    });
  }
  yield* Effect.annotateCurrentSpan({
    "usage.database_rows": databaseRows,
    "usage.database_pages": databasePages,
  });
  return result;
}, scanLock.withPermit);

const resolveOpenCodeDataDirs = Effect.fn("resolveOpenCodeDataDirs")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const roots = environment["OPENCODE_DATA_DIR"]
    ?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const dataHome = environment["XDG_DATA_HOME"]?.trim();
  const defaults = [
    path.join(
      dataHome && path.isAbsolute(dataHome)
        ? dataHome
        : path.join(homeDirectory, ".local", "share"),
      "opencode",
    ),
  ];
  const canonical = new Set<string>();
  for (const root of roots?.length ? roots : defaults) {
    const resolved = path.resolve(expandHomePath(root, homeDirectory));
    canonical.add(yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved)));
  }
  return [...canonical];
});

export type OpenCodeUsageReaderEnv = FileSystem.FileSystem | Path.Path;

const purgeOpenCodeUsageCache = Effect.fn("purgeOpenCodeUsageCache")(function* (input: {
  readonly allowedDirs: ReadonlySet<string>;
  readonly stateDir?: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (input.stateDir !== undefined) {
    yield* loadDiskCacheForStateDir(input.stateDir);
    yield* awaitOpenCodeUsageCachePersisted(input.stateDir);
  }
  const allowed = [...input.allowedDirs];
  const isWithinAllowed = (targetPath: string) =>
    allowed.some((dir) => {
      const relative = path.relative(dir, targetPath);
      return (
        relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
      );
    });
  for (const root of rootScanCache.keys()) {
    if (!isWithinAllowed(root)) rootScanCache.delete(root);
  }
  for (const key of rowCache.keys()) {
    const dbPath = key.slice(0, key.indexOf("\0"));
    if (!isWithinAllowed(dbPath)) rowCache.delete(key);
  }
  let removed = false;
  for (const dbPath of dbSnapshotCache.keys()) {
    if (!isWithinAllowed(dbPath)) {
      dbSnapshotCache.delete(dbPath);
      removed = true;
    }
  }
  if (input.stateDir === undefined || (!removed && allowed.length > 0)) return;
  const cachePath = path.join(input.stateDir, OPENCODE_CACHE_FILE_NAME);
  const state = persistStateByDir.get(input.stateDir);
  const writeEffect =
    dbSnapshotCache.size === 0
      ? fileSystem.remove(cachePath).pipe(Effect.ignore)
      : Effect.sync(() => encodeOpenCodeCache(dbSnapshotCache)).pipe(
          Effect.flatMap((contents) =>
            writeFileStringAtomically({ filePath: cachePath, contents }),
          ),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.ignore,
        );
  if (state !== undefined) {
    state.dirty = false;
    yield* state.lock.withPermit(writeEffect);
  } else {
    yield* writeEffect;
  }
});

export const openCodeUsageReader: ProviderUsageReader<OpenCodeSettings, OpenCodeUsageReaderEnv> = {
  kind: "scan",
  provider: "opencode",
  awaitPersisted: awaitOpenCodeUsageCachePersisted,
  purgeUnused: Effect.fn("openCodeUsageReader.purgeUnused")(function* ({ instances, stateDir }) {
    const allowedDirs = new Set<string>();
    for (const instance of instances) {
      for (const dir of yield* resolveOpenCodeDataDirs(instance.environment)) {
        allowedDirs.add(dir);
      }
    }
    yield* purgeOpenCodeUsageCache({
      allowedDirs,
      ...(stateDir === undefined ? {} : { stateDir }),
    });
  }),
  scan: Effect.fn("openCodeUsageReader.scan")(function* ({
    instances,
    windowStartMs,
    retentionCutoffMs,
    fromMemory,
    maxStaleMs,
    stateDir,
  }) {
    if (stateDir !== undefined) yield* loadDiskCacheForStateDir(stateDir);
    const path = yield* Path.Path;
    const roots = new Set<string>();
    const instanceIdsByDir = new Map<string, ProviderInstanceId[]>();
    for (const instance of instances) {
      for (const root of yield* resolveOpenCodeDataDirs(instance.environment)) {
        roots.add(root);
        const owners = instanceIdsByDir.get(root) ?? [];
        if (!owners.includes(instance.instanceId)) owners.push(instance.instanceId);
        instanceIdsByDir.set(root, owners);
      }
    }
    const filterFiles = (
      files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[],
    ) =>
      files.map((file) => ({
        path: file.path,
        records: file.records.filter((record) => record.timestampMs >= windowStartMs),
      }));
    const nowMs = yield* Clock.currentTimeMillis;
    return yield* Effect.forEach(
      roots,
      (dir) =>
        Effect.gen(function* () {
          const instanceIds = instanceIdsByDir.get(dir);
          const ownerField = instanceIds === undefined ? {} : { instanceIds };
          const cachedRoot = rootScanCache.get(dir);
          if (
            maxStaleMs !== undefined &&
            maxStaleMs > 0 &&
            cachedRoot !== undefined &&
            cachedRoot.coveredSinceMs <= windowStartMs &&
            nowMs - cachedRoot.scannedAtMs <= maxStaleMs
          ) {
            return {
              dir,
              ...ownerField,
              files: cachedRoot.missing && !cachedRoot.error ? null : filterFiles(cachedRoot.files),
              status: cachedRoot.error ? ("partial" as const) : ("ok" as const),
              ...(cachedRoot.error ? { message: "Some OpenCode history could not be read." } : {}),
            };
          }
          if (fromMemory === true) {
            if (cachedRoot !== undefined && cachedRoot.coveredSinceMs <= windowStartMs) {
              const filtered =
                cachedRoot.missing && !cachedRoot.error ? null : filterFiles(cachedRoot.files);
              return {
                dir,
                ...ownerField,
                files: filtered,
                status: cachedRoot.error ? ("partial" as const) : ("ok" as const),
                ...(cachedRoot.error
                  ? { message: "Some OpenCode history could not be read." }
                  : {}),
                refreshing: true as const,
              };
            }
            const prefix = `${dir}${path.sep}`;
            const diskFiles: Array<{
              path: string;
              name: string;
              missingTables: boolean;
              records: readonly UsageRecord[];
            }> = [];
            let allCoverWindow = true;
            for (const [dbPath, snapshot] of dbSnapshotCache) {
              if (!dbPath.startsWith(prefix)) continue;
              const name = dbPath.slice(prefix.length);
              if (name.includes(path.sep) || !OPENCODE_DB_NAME_PATTERN.test(name)) continue;
              if (snapshot.coveredSinceMs > windowStartMs) {
                allCoverWindow = false;
                break;
              }
              diskFiles.push({
                path: dbPath,
                name,
                missingTables: snapshot.missingTables,
                records: snapshot.records.filter((record) => record.timestampMs >= windowStartMs),
              });
            }
            if (allCoverWindow && diskFiles.length > 0) {
              diskFiles.sort((a, b) =>
                a.name === "opencode.db"
                  ? -1
                  : b.name === "opencode.db"
                    ? 1
                    : a.name.localeCompare(b.name),
              );
              const seen = new Set<string>();
              const dedupedFiles = diskFiles.map(({ path: filePath, records }) => ({
                path: filePath,
                records: records.filter((record) => {
                  if (record.dedupeKey === null) return true;
                  if (seen.has(record.dedupeKey)) return false;
                  seen.add(record.dedupeKey);
                  return true;
                }),
              }));
              const hasMissingTables = diskFiles.some((file) => file.missingTables);
              if (dedupedFiles.some((file) => file.records.length > 0)) {
                return {
                  dir,
                  ...ownerField,
                  files: dedupedFiles,
                  status: hasMissingTables ? ("partial" as const) : ("ok" as const),
                  ...(hasMissingTables
                    ? { message: "Some OpenCode history could not be read." }
                    : {}),
                  refreshing: true as const,
                };
              }
            }
          }
          const result = yield* readOpenCodeUsage(
            dir,
            windowStartMs,
            retentionCutoffMs,
            stateDir === undefined ? undefined : { stateDir },
          );
          return {
            dir,
            ...ownerField,
            files: result.missing && !result.error ? null : result.files,
            status: result.error ? ("partial" as const) : ("ok" as const),
            ...(result.error ? { message: "Some OpenCode history could not be read." } : {}),
          };
        }),
      { concurrency: "unbounded" },
    );
  }),
};
