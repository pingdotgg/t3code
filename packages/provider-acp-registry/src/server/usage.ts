import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { UsageProviderKind } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import type { AcpRegistrySettings } from "../settings.ts";

// Slice B adds "kilo" to UsageProviderKind; the cast keeps this slice independently type-checkable.
const KILO_PROVIDER = "kilo" as UsageProviderKind;
const KILO_DB_NAME_PATTERN = /^kilo(?:-[a-zA-Z0-9_-]+)?\.db$/;
const KILO_COMMAND_PATTERN = /^kilo(\.exe|\.cmd)?$/i;

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function commandBasename(commandPath: string): string {
  const normalized = commandPath.replaceAll("\\", "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

function isKiloInstance(instance: { readonly config: AcpRegistrySettings | undefined }): boolean {
  const settings = instance.config;
  if (settings === undefined) return false;
  if (settings.agentId === "kilo") return true;
  return (
    settings.source === "local" && KILO_COMMAND_PATTERN.test(commandBasename(settings.commandPath))
  );
}

function parseKiloMessage(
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
  if (message.role !== "assistant") return null;
  const model = text(message.modelID);
  if (!model) return null;
  const time = object(message.time);
  const timestampMs = fallback.timestampMs ?? message.time_created ?? time.created;
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs)) return null;
  const usage = object(message.tokens);
  const cache = object(usage.cache);
  const totals = {
    uncachedInputTokens: tokenCount(usage.input),
    cachedInputTokens: tokenCount(cache.read),
    cacheCreationTokens: tokenCount(cache.write),
    outputTokens: tokenCount(usage.output),
    reasoningTokens: tokenCount(usage.reasoning),
  };
  if (totalTokens(totals) === 0) return null;
  const providerId = text(message.providerID);
  const id = fallback.id || text(message.id);
  const cost = message.cost;
  return {
    provider: KILO_PROVIDER,
    timestampMs,
    model,
    ...(providerId ? { rateModel: `${providerId}/${model}` } : {}),
    sessionId: fallback.sessionId || text(message.sessionID),
    totals,
    reportedCostUsd: typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : null,
    speed: "standard",
    dedupeKey: id ? `kilo:${id}` : null,
  };
}

interface KiloUsageReadResult {
  readonly files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[];
  readonly missing: boolean;
  readonly partial: boolean;
}

interface CachedRootScan {
  readonly scannedAtMs: number;
  readonly coveredSinceMs: number;
  readonly files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[];
  readonly missing: boolean;
  readonly partial: boolean;
}

const rootScanCache = new Map<string, CachedRootScan>();

const readKiloUsage = Effect.fn("readKiloUsage")(function* (
  root: string,
  sinceMs: number,
): Effect.fn.Return<KiloUsageReadResult, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: { path: string; records: UsageRecord[] }[] = [];
  const seen = new Set<string>();
  let partial = false;
  const append = (records: UsageRecord[], record: UsageRecord | null) => {
    if (record === null || record.timestampMs < sinceMs) return;
    if (record.dedupeKey !== null) {
      if (seen.has(record.dedupeKey)) return;
      seen.add(record.dedupeKey);
    }
    records.push(record);
  };

  const databases = yield* fileSystem.readDirectory(root).pipe(
    Effect.map((names) =>
      names
        .filter((name) => KILO_DB_NAME_PATTERN.test(name))
        .sort((a, b) => (a === "kilo.db" ? -1 : b === "kilo.db" ? 1 : a.localeCompare(b))),
    ),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (cause.reason._tag !== "NotFound") partial = true;
        return Effect.succeed([]);
      },
    }),
  );

  for (const name of databases) {
    const file = { path: path.join(root, name), records: [] as UsageRecord[] };
    files.push(file);
    let missingTables = false;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Fail promptly on live-writer locks instead of stalling the server.
      yield* sql.unsafe("PRAGMA busy_timeout = 100");
      const tables = new Set(
        (yield* sql.unsafe<{ readonly name: unknown }>(
          "SELECT name FROM sqlite_master WHERE type = 'table'",
        )).map((row) => row.name),
      );
      if (!tables.has("message")) {
        missingTables = true;
        return;
      }
      const columns = new Set(
        (yield* sql.unsafe<{ readonly name: unknown }>("PRAGMA table_info(message)")).map(
          (row) => row.name,
        ),
      );
      if (!columns.has("data")) {
        missingTables = true;
        return;
      }
      const timestamp = columns.has("time_created") ? "time_created" : "NULL";
      const selected = [
        "data",
        columns.has("id") ? "id" : "NULL AS id",
        columns.has("session_id") ? "session_id" : "NULL AS session_id",
        `${timestamp} AS created`,
      ];
      const predicates = [
        "typeof(data) = 'text'",
        "json_valid(data)",
        // Guarded so malformed JSON never reaches json_extract.
        "CASE WHEN json_valid(data) THEN json_extract(data, '$.role') = 'assistant' END",
      ];
      if (timestamp !== "NULL") predicates.push("time_created >= ?");
      const rows = yield* sql.unsafe<{
        readonly id: unknown;
        readonly session_id: unknown;
        readonly data: unknown;
        readonly created: unknown;
      }>(
        `SELECT ${selected.join(", ")} FROM message WHERE ${predicates.join(" AND ")}`,
        timestamp === "NULL" ? [] : [sinceMs],
      );
      for (const row of rows) {
        append(
          file.records,
          parseKiloMessage(text(row.data), {
            id: text(row.id),
            sessionId: text(row.session_id),
            ...(typeof row.created === "number" ? { timestampMs: row.created } : {}),
          }),
        );
      }
    }).pipe(
      (read) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(read)),
      NodeSqliteClient.readOnly,
      Effect.provide(NodeSqliteClient.layer({ filename: file.path, readonly: true })),
      Effect.catchTags({
        SqlError: () => {
          partial = true;
          return Effect.void;
        },
      }),
    );
    if (missingTables) partial = true;
  }

  return { files, missing: files.length === 0 && !partial, partial };
});

const resolveKiloDataDirs = Effect.fn("resolveKiloDataDirs")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const dataHome = environment["XDG_DATA_HOME"]?.trim();
  const root = path.join(
    dataHome && path.isAbsolute(dataHome) ? dataHome : path.join(homeDirectory, ".local", "share"),
    "kilo",
  );
  const resolved = path.resolve(expandHomePath(root, homeDirectory));
  return [yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved))];
});

export type KiloUsageReaderEnv = FileSystem.FileSystem | Path.Path;

export const kiloUsageReader: ProviderUsageReader<AcpRegistrySettings, KiloUsageReaderEnv> = {
  kind: "scan",
  provider: KILO_PROVIDER,
  scan: Effect.fn("kiloUsageReader.scan")(function* ({
    instances,
    windowStartMs,
    fromMemory,
    maxStaleMs,
  }) {
    const kiloSettings = instances.filter(isKiloInstance);
    if (kiloSettings.length === 0) return [];
    const roots = new Set<string>();
    for (const instance of kiloSettings) {
      for (const root of yield* resolveKiloDataDirs(instance.environment)) roots.add(root);
    }
    const filterFiles = (
      files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[],
    ) =>
      files.map((file) => ({
        path: file.path,
        records: file.records.filter((record) => record.timestampMs >= windowStartMs),
      }));
    const fromCache = (dir: string, cached: CachedRootScan, refreshing: boolean) => ({
      dir,
      files: cached.missing && !cached.partial ? null : filterFiles(cached.files),
      status: cached.partial
        ? ("partial" as const)
        : cached.missing
          ? ("missing" as const)
          : ("ok" as const),
      ...(cached.partial ? { message: "Some Kilo history could not be read." } : {}),
      ...(refreshing ? { refreshing: true as const } : {}),
    });
    const nowMs = yield* Clock.currentTimeMillis;
    return yield* Effect.forEach(
      roots,
      (dir) =>
        Effect.gen(function* () {
          const cached = rootScanCache.get(dir);
          const covers = cached !== undefined && cached.coveredSinceMs <= windowStartMs;
          if (
            covers &&
            maxStaleMs !== undefined &&
            maxStaleMs > 0 &&
            nowMs - cached.scannedAtMs <= maxStaleMs
          ) {
            return fromCache(dir, cached, false);
          }
          if (covers && fromMemory === true) {
            return fromCache(dir, cached, true);
          }
          const result = yield* readKiloUsage(dir, windowStartMs);
          if (result.partial) {
            rootScanCache.delete(dir);
          } else {
            rootScanCache.set(dir, {
              scannedAtMs: nowMs,
              coveredSinceMs: windowStartMs,
              files: result.files,
              missing: result.missing,
              partial: false,
            });
          }
          return {
            dir,
            files: result.missing ? null : result.files,
            status: result.partial
              ? ("partial" as const)
              : result.missing
                ? ("missing" as const)
                : ("ok" as const),
            ...(result.partial ? { message: "Some Kilo history could not be read." } : {}),
          };
        }),
      { concurrency: "unbounded" },
    );
  }),
};
