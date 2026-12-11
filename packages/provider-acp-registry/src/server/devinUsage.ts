import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import type { AcpRegistrySettings } from "../settings.ts";

export function isDevinAcpConfig(config: AcpRegistrySettings | undefined): boolean {
  return (
    config !== undefined && config.source !== "local" && config.agentId.toLowerCase() === "devin"
  );
}

export type DevinUsageEnv = FileSystem.FileSystem | Path.Path;

export const resolveDevinDataDir = Effect.fn("resolveDevinDataDir")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const base =
    platform === "win32"
      ? environment.APPDATA?.trim() || path.join(home, "AppData", "Roaming")
      : environment.XDG_DATA_HOME?.trim()
        ? expandHomePath(environment.XDG_DATA_HOME.trim(), home)
        : path.join(home, ".local", "share");
  const resolved = path.resolve(path.join(base, "devin", "cli"));
  return yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
});

interface DevinUsageRow {
  readonly row_id: unknown;
  readonly session_id: unknown;
  readonly created_at: unknown;
  readonly session_model: unknown;
  readonly generation_model: unknown;
  readonly request_id: unknown;
  readonly message_created_at: unknown;
  readonly num_tokens: unknown;
  readonly metrics_json: unknown;
}

interface DevinUsageReadResult {
  readonly records: readonly UsageRecord[];
  readonly missing: boolean;
  readonly error: boolean;
}

const object = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function parseMetrics(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      return object(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return object(value);
}

const DEVIN_USAGE_QUERY = `
SELECT
  m.row_id,
  m.session_id,
  m.created_at,
  s.model AS session_model,
  json_extract(m.chat_message, '$.metadata.generation_model') AS generation_model,
  json_extract(m.chat_message, '$.metadata.request_id') AS request_id,
  json_extract(m.chat_message, '$.metadata.created_at') AS message_created_at,
  json_extract(m.chat_message, '$.metadata.num_tokens') AS num_tokens,
  json_extract(m.chat_message, '$.metadata.metrics') AS metrics_json
FROM message_nodes m
LEFT JOIN sessions s ON m.session_id = s.id
WHERE m.created_at >= ?
  AND json_valid(m.chat_message)
  AND json_extract(m.chat_message, '$.role') = 'assistant'
  AND json_extract(m.chat_message, '$.metadata.metrics') IS NOT NULL
ORDER BY m.row_id
`;

export const readDevinUsage = Effect.fn("readDevinUsage")(function* (
  dbPath: string,
  sinceMs: number,
): Effect.fn.Return<DevinUsageReadResult, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* fileSystem.stat(dbPath).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        Effect.succeed(
          cause.reason._tag === "NotFound" ? ("missing" as const) : ("error" as const),
        ),
    }),
  );
  if (info === "missing") return { records: [], missing: true, error: false };
  if (info === "error" || info.type !== "File") {
    return { records: [], missing: false, error: true };
  }

  const read = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe("PRAGMA busy_timeout = 100");
    const tableRows = yield* sql.unsafe<{ readonly name: unknown }>(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    );
    const tables = new Set(tableRows.map((row) => row.name));
    if (!tables.has("message_nodes") || !tables.has("sessions")) {
      return { records: [], missing: false, error: true };
    }
    const rows = yield* sql.unsafe<DevinUsageRow>(DEVIN_USAGE_QUERY, [
      Math.floor(Math.max(0, sinceMs) / 1000) - 60,
    ]);
    const records: UsageRecord[] = [];
    const seenRequestIds = new Set<string>();
    for (const row of rows) {
      const metrics = parseMetrics(row.metrics_json);
      if (metrics === null) continue;
      const totals = {
        uncachedInputTokens: tokenCount(metrics.input_tokens),
        cachedInputTokens: tokenCount(metrics.cache_read_tokens),
        cacheCreationTokens: tokenCount(metrics.cache_creation_tokens),
        outputTokens: tokenCount(metrics.output_tokens) || tokenCount(row.num_tokens),
        reasoningTokens: 0,
      };
      if (totalTokens(totals) === 0) continue;

      const generationModel =
        typeof row.generation_model === "string" ? row.generation_model.trim() : "";
      const sessionModel = typeof row.session_model === "string" ? row.session_model.trim() : "";
      const model =
        generationModel && generationModel !== "adaptive"
          ? generationModel
          : sessionModel && sessionModel !== "adaptive"
            ? sessionModel
            : generationModel || sessionModel || "unknown";

      const timestampMs =
        parseTimestampMs(row.message_created_at) ??
        (typeof row.created_at === "number" && Number.isFinite(row.created_at)
          ? Math.trunc(row.created_at * 1000)
          : null);
      if (timestampMs === null || timestampMs < sinceMs) continue;

      const metadataRequestId = typeof metrics.request_id === "string" ? metrics.request_id : "";
      const requestId =
        (typeof row.request_id === "string" && row.request_id.trim()) ||
        metadataRequestId.trim() ||
        "";
      if (requestId) {
        if (seenRequestIds.has(requestId)) continue;
        seenRequestIds.add(requestId);
      }
      const rowId =
        typeof row.row_id === "number" || typeof row.row_id === "bigint" ? row.row_id : "";
      const sessionId = typeof row.session_id === "string" ? row.session_id : "";
      records.push({
        provider: "devin",
        timestampMs,
        model,
        sessionId,
        totals,
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey: requestId ? `devin:request:${requestId}` : `devin:${sessionId}:${String(rowId)}`,
      });
    }
    return { records, missing: false, error: false };
  }).pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
    Effect.catchTags({
      SqlError: () => Effect.succeed({ records: [], missing: false, error: true }),
    }),
  );
  return yield* read;
});

interface DevinSnapshot {
  readonly stamp: string;
  readonly coveredSinceMs: number;
  readonly scannedAtMs: number;
  readonly records: readonly UsageRecord[];
  readonly missing: boolean;
  readonly error: boolean;
}

const snapshotCache = new Map<string, DevinSnapshot>();

const statStamp = Effect.fnUntraced(function* (target: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const info = yield* fileSystem.stat(target).pipe(Effect.option);
  if (Option.isNone(info)) return "missing";
  return `${info.value.size}:${Option.getOrUndefined(info.value.mtime)?.getTime() ?? 0}`;
});

const databaseStamp = Effect.fnUntraced(function* (dbPath: string) {
  const main = yield* statStamp(dbPath);
  const wal = yield* statStamp(`${dbPath}-wal`);
  return `${main}|${wal}`;
});

export const devinUsageReader: ProviderUsageReader<AcpRegistrySettings, DevinUsageEnv> = {
  kind: "scan",
  provider: "devin",
  isAvailable: ({ config }) => isDevinAcpConfig(config),
  scan: Effect.fn("devinUsageReader.scan")(function* ({
    instances,
    windowStartMs,
    fromMemory,
    maxStaleMs,
  }) {
    const path = yield* Path.Path;
    const dirs = new Set<string>();
    for (const instance of instances) {
      dirs.add(yield* resolveDevinDataDir(instance.environment));
    }
    const nowMs = yield* Clock.currentTimeMillis;
    return yield* Effect.forEach(
      dirs,
      (dir) =>
        Effect.gen(function* () {
          const dbPath = path.join(dir, "sessions.db");
          const cached = snapshotCache.get(dbPath);
          const cachedScan = (snapshot: DevinSnapshot, refreshing?: true) =>
            snapshot.missing && !snapshot.error
              ? {
                  dir,
                  files: null,
                  status: "missing" as const,
                  ...(refreshing === true ? { refreshing } : {}),
                }
              : {
                  dir,
                  files: [
                    {
                      path: dbPath,
                      records: snapshot.records.filter(
                        (record) => record.timestampMs >= windowStartMs,
                      ),
                    },
                  ],
                  status: "ok" as const,
                  ...(refreshing === true ? { refreshing } : {}),
                };
          if (
            fromMemory === true &&
            cached !== undefined &&
            cached.coveredSinceMs <= windowStartMs
          ) {
            return cachedScan(cached, true);
          }
          if (
            maxStaleMs !== undefined &&
            maxStaleMs > 0 &&
            cached !== undefined &&
            cached.coveredSinceMs <= windowStartMs &&
            nowMs - cached.scannedAtMs <= maxStaleMs
          ) {
            return cachedScan(cached);
          }
          const stamp = yield* databaseStamp(dbPath);
          if (
            cached !== undefined &&
            cached.stamp === stamp &&
            cached.coveredSinceMs <= windowStartMs
          ) {
            return cachedScan(cached);
          }
          const result = yield* readDevinUsage(dbPath, windowStartMs);
          if (!result.error) {
            snapshotCache.set(dbPath, {
              stamp,
              coveredSinceMs: windowStartMs,
              scannedAtMs: yield* Clock.currentTimeMillis,
              records: result.records,
              missing: result.missing,
              error: result.error,
            });
          } else {
            snapshotCache.delete(dbPath);
          }
          if (result.missing && !result.error) {
            return { dir, files: null, status: "missing" as const };
          }
          if (result.error) {
            return {
              dir,
              files: null,
              status: "failed" as const,
              message: "Devin CLI usage database could not be read.",
            };
          }
          return {
            dir,
            files: [
              {
                path: dbPath,
                records: result.records.filter((record) => record.timestampMs >= windowStartMs),
              },
            ],
            status: "ok" as const,
          };
        }),
      { concurrency: "unbounded" },
    );
  }),
};
