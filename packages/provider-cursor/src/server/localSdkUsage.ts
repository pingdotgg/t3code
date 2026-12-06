// @effect-diagnostics-next-line nodeBuiltinImport:off -- Uses nanosecond stat timestamps (mtimeNs/ctimeNs) for reliable SQLite + WAL snapshot caching.
import type * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Uses nanosecond stat timestamps (mtimeNs/ctimeNs) for reliable SQLite + WAL snapshot caching.
import * as NodeFSP from "node:fs/promises";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageScan,
  type UsageRecord,
  type UsageSpeed,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { cursorRateModel } from "./accountUsage.ts";

const CURSOR_LOCAL_PARTIAL_ERROR = "Some local Cursor usage history could not be read.";
// Buffer local start times against a fast local clock without hiding runs started after a remote cutoff.
const REMOTE_WATERMARK_SKEW_MS = 60 * 1000;
const DISCOVER_CONCURRENCY = 8;
const WINDOWS_MAX_PATH_WITH_SIDEKICK = 259 - 8;

export interface CursorRemoteWatermark {
  readonly byModel: ReadonlyMap<string, number>;
  readonly overallMs: number | undefined;
}

interface LocalCursorRunEntry {
  readonly startedAtMs: number;
  readonly record: UsageRecord;
}

interface CachedLocalDbSnapshot {
  readonly fullStamp: string;
  readonly coveredSinceMs: number;
  readonly runs: readonly LocalCursorRunEntry[];
}

interface CachedRootScan {
  readonly scannedAtMs: number;
  readonly coveredSinceMs: number;
  readonly dbPaths: readonly string[];
}

interface CursorLocalRunRow {
  readonly run_id: unknown;
  readonly agent_id: unknown;
  readonly model: unknown;
  readonly model_params_json: unknown;
  readonly usage_json: unknown;
  readonly started_at: unknown;
  readonly finished_at: unknown;
  readonly cancelled_at: unknown;
  readonly updated_at: unknown;
  readonly created_at: unknown;
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseJsonUnknown(source: unknown): unknown {
  if (typeof source !== "string" || source.trim().length === 0) return undefined;
  try {
    return JSON.parse(source);
  } catch {
    return undefined;
  }
}

function parseRunSpeed(model: string, modelParamsJson: unknown): UsageSpeed {
  const parsed = parseJsonUnknown(modelParamsJson);
  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      const param = object(entry);
      if (param.id === "fast" && (param.value === "true" || param.value === true)) {
        return "fast";
      }
    }
  }
  return model.endsWith("-fast") ? "fast" : "standard";
}

function isAutoPlaceholderModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return normalized === "default" || normalized === "auto";
}

function firstValidTimestampMs(values: readonly unknown[]): number | null {
  for (const value of values) {
    const parsed = parseTimestampMs(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

// Keep Auto placeholder models ("default"/"auto") so local token totals stay intact even when unpriced.
function parseCursorLocalSdkRunRow(row: CursorLocalRunRow): LocalCursorRunEntry | null {
  if (typeof row.model !== "string") return null;
  const model = row.model.trim();
  if (model.length === 0) return null;

  const usageRaw = parseJsonUnknown(row.usage_json);
  if (usageRaw === null || typeof usageRaw !== "object" || Array.isArray(usageRaw)) return null;
  const usage = usageRaw as Record<string, unknown>;

  const timestampMs = firstValidTimestampMs([
    row.finished_at,
    row.cancelled_at,
    row.updated_at,
    row.started_at,
    row.created_at,
  ]);
  if (timestampMs === null) return null;
  const startedAtMs = parseTimestampMs(row.started_at) ?? timestampMs;

  const cachedInputTokens = tokenCount(usage.cacheReadTokens);
  const cacheCreationTokens = tokenCount(usage.cacheWriteTokens);
  // Cursor SDK's inputTokens already include cache reads and writes.
  const uncachedInputTokens = Math.max(
    0,
    tokenCount(usage.inputTokens) - cachedInputTokens - cacheCreationTokens,
  );
  const outputTokens = tokenCount(usage.outputTokens);
  const reasoningTokens = Math.min(outputTokens, tokenCount(usage.reasoningTokens));
  const totals = {
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
  };
  if (totalTokens(totals) === 0) return null;

  const runId = typeof row.run_id === "string" ? row.run_id.trim() : "";
  const sessionId = typeof row.agent_id === "string" ? row.agent_id.trim() : "";

  return {
    startedAtMs,
    record: {
      provider: "cursor",
      timestampMs,
      model,
      rateModel: cursorRateModel(model),
      sessionId,
      totals,
      reportedCostUsd: null,
      speed: parseRunSpeed(model, row.model_params_json),
      dedupeKey: runId.length > 0 ? `cursor-sdk:${runId}` : null,
    },
  };
}

const isNotFound = (cause: PlatformError.PlatformError) => cause.reason._tag === "NotFound";

const preciseStat = (target: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.stat(target, { bigint: true }),
    catch: () => undefined,
  }).pipe(Effect.option);

const formatStat = (info: Option.Option<NodeFS.BigIntStats>) =>
  Option.match(info, {
    onNone: () => "none",
    onSome: (stat) => `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
  });

function readEnvCaseInsensitive(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = environment[name]?.trim();
  if (direct) return direct;
  const target = name.toUpperCase();
  for (const [key, value] of Object.entries(environment)) {
    if (key.toUpperCase() === target && value?.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

export function resolveCursorLocalSdkProjectsDir(
  environment: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
  path: Path.Path,
): string {
  // @cursor/sdk's SqliteLocalAgentStore stores databases under os.homedir()/.cursor/projects.
  const userHome =
    platform === "win32"
      ? (readEnvCaseInsensitive(environment, "USERPROFILE") ??
        readEnvCaseInsensitive(environment, "HOME") ??
        home)
      : environment.HOME?.trim() || environment.USERPROFILE?.trim() || home;
  return path.resolve(userHome, ".cursor", "projects");
}

export const makeCursorLocalSdkUsageReader = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const scanLock = yield* Semaphore.make(1);
  const dbCache = new Map<string, CachedLocalDbSnapshot>();
  const rootCache = new Map<string, CachedRootScan>();

  // Untraced per-entry stat helpers: discoverStoreDatabases owns the enclosing span.
  const isSymbolicLink = Effect.fnUntraced(function* (target: string) {
    return yield* Effect.isSuccess(fileSystem.readLink(target));
  });

  const nonSymlinkEntryType = Effect.fnUntraced(function* (target: string) {
    const info = yield* fileSystem.stat(target).pipe(
      Effect.map((stat) => stat.type),
      Effect.catchTags({
        PlatformError: (cause) =>
          isNotFound(cause) ? Effect.succeed("Missing" as const) : Effect.fail(cause),
      }),
    );
    if (info === "Missing") return "Missing" as const;
    return (yield* isSymbolicLink(target)) ? ("SymbolicLink" as const) : info;
  });

  const mergeWatermarks = (
    left: CursorRemoteWatermark | undefined,
    right: CursorRemoteWatermark,
  ): CursorRemoteWatermark => {
    if (left === undefined) return right;
    const byModel = new Map(left.byModel);
    for (const [model, ms] of right.byModel) {
      byModel.set(model, Math.max(byModel.get(model) ?? ms, ms));
    }
    const overallMs =
      left.overallMs === undefined
        ? right.overallMs
        : right.overallMs === undefined
          ? left.overallMs
          : Math.max(left.overallMs, right.overallMs);
    return { byModel, overallMs };
  };

  const openPath = (dbPath: string): string =>
    platform === "win32" && dbPath.length > WINDOWS_MAX_PATH_WITH_SIDEKICK
      ? path.toNamespacedPath(path.resolve(dbPath))
      : dbPath;

  const discoverStoreDatabases = Effect.fn("CursorLocalSdkUsage.discoverStoreDatabases")(function* (
    projectsDir: string,
  ) {
    let failed = false;
    const readSubdirs = (dir: string) =>
      fileSystem.readDirectory(dir).pipe(
        Effect.catchTags({
          PlatformError: (cause) => {
            if (!isNotFound(cause)) failed = true;
            return Effect.succeed([] as ReadonlyArray<string>);
          },
        }),
      );

    const workspaces = yield* readSubdirs(projectsDir);
    const perWorkspace = yield* Effect.forEach(
      workspaces,
      Effect.fnUntraced(function* (workspace) {
        const workspaceDir = path.join(projectsDir, workspace);
        const storeRoot = path.join(workspaceDir, "sdk-agent-store");
        // Check sdk-agent-store directly so non-SDK Cursor IDE workspaces cost a single stat.
        const storeKind = yield* nonSymlinkEntryType(storeRoot).pipe(
          Effect.catch(() => {
            failed = true;
            return Effect.succeed("Missing" as const);
          }),
        );
        if (storeKind !== "Directory") return [] as string[];
        if (yield* isSymbolicLink(workspaceDir)) return [] as string[];

        const storeHashes = yield* readSubdirs(storeRoot);
        const found: string[] = [];
        for (const hash of storeHashes) {
          const hashDir = path.join(storeRoot, hash);
          const dbPath = path.join(hashDir, "index.db");
          const dbKind = yield* nonSymlinkEntryType(dbPath).pipe(
            Effect.catch(() => {
              failed = true;
              return Effect.succeed("Missing" as const);
            }),
          );
          if (dbKind !== "File") continue;
          if (yield* isSymbolicLink(hashDir)) continue;
          found.push(dbPath);
        }
        return found;
      }),
      { concurrency: DISCOVER_CONCURRENCY },
    );

    const dbPaths = perWorkspace.flat().toSorted();
    return { dbPaths, failed };
  });

  const readDatabase = Effect.fn("CursorLocalSdkUsage.readDatabase")(function* (
    dbPath: string,
    readSinceMs: number,
  ) {
    const fsPath = openPath(dbPath);
    // Taken before opening SQLite so a concurrent SDK write invalidates this snapshot.
    const [main, wal] = yield* Effect.forEach([fsPath, `${fsPath}-wal`], preciseStat);
    const identity = Option.match(main!, {
      onNone: () => "none",
      onSome: (stat) => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}/${formatStat(main!)}`,
    });
    const fullStamp = `${identity}/${formatStat(wal!)}`;
    const cached = dbCache.get(dbPath);
    if (
      cached !== undefined &&
      cached.fullStamp === fullStamp &&
      cached.coveredSinceMs <= readSinceMs
    ) {
      return { runs: cached.runs, failed: false };
    }

    const runs: LocalCursorRunEntry[] = [];
    let failed = false;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe("PRAGMA busy_timeout = 100");
      const tables = new Set(
        (yield* sql.unsafe<{ readonly name: unknown }>(
          "SELECT name FROM sqlite_master WHERE type = 'table'",
        )).map((row) => row.name),
      );
      if (!tables.has("runs")) return;

      const columns = new Set(
        (yield* sql.unsafe<{ readonly name: unknown }>("PRAGMA table_info(runs)")).map(
          (row) => row.name,
        ),
      );
      if (!columns.has("model") || !columns.has("usage_json")) return;

      const col = (name: string) => (columns.has(name) ? name : `NULL AS ${name}`);
      const rows = yield* sql.unsafe<CursorLocalRunRow>(
        `SELECT ${col("run_id")}, ${col("agent_id")}, ${col("model")}, ${col("model_params_json")},
                ${col("usage_json")}, ${col("started_at")}, ${col("finished_at")},
                ${col("cancelled_at")}, ${col("updated_at")}, ${col("created_at")}
         FROM runs
         WHERE usage_json IS NOT NULL`,
      );
      for (const row of rows) {
        const parsed = parseCursorLocalSdkRunRow(row);
        if (parsed === null || parsed.record.timestampMs < readSinceMs) continue;
        runs.push(parsed);
      }
    }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: fsPath, readonly: true })),
      Effect.scoped,
      Effect.catchCause(() =>
        Effect.sync(() => {
          failed = true;
        }),
      ),
    );

    if (failed) {
      return { runs: cached?.runs ?? [], failed: true };
    }
    const coveredSinceMs =
      cached !== undefined && cached.fullStamp === fullStamp
        ? Math.min(cached.coveredSinceMs, readSinceMs)
        : readSinceMs;
    dbCache.set(dbPath, { fullStamp, coveredSinceMs, runs });
    return { runs, failed: false };
  });

  const scan = Effect.fn("CursorLocalSdkUsage.scan")(function* (input: {
    readonly targets: ReadonlyArray<{
      readonly projectsDir: string;
      readonly watermark: CursorRemoteWatermark;
    }>;
    readonly windowStartMs: number;
    readonly retentionCutoffMs: number;
    readonly fromMemory?: boolean;
    readonly maxStaleMs?: number;
  }): Effect.fn.Return<ReadonlyArray<ProviderUsageScan>> {
    const { targets, windowStartMs, retentionCutoffMs, fromMemory = false, maxStaleMs } = input;
    const readSinceMs = Math.min(windowStartMs, retentionCutoffMs);
    const nowMs = yield* Clock.currentTimeMillis;
    const scans: ProviderUsageScan[] = [];
    // Aliased projects dirs share one store, so their remote watermarks must merge, not shadow.
    const watermarksByRoot = new Map<string, CursorRemoteWatermark>();
    for (const { projectsDir, watermark } of targets) {
      const dir = yield* fileSystem
        .realPath(projectsDir)
        .pipe(Effect.orElseSucceed(() => projectsDir));
      watermarksByRoot.set(dir, mergeWatermarks(watermarksByRoot.get(dir), watermark));
    }

    const filterRuns = (
      runs: readonly LocalCursorRunEntry[],
      watermark: CursorRemoteWatermark,
    ): UsageRecord[] => {
      const kept: UsageRecord[] = [];
      for (const entry of runs) {
        const { record } = entry;
        if (record.timestampMs < windowStartMs) continue;
        // Remote account usage covers requests through its newest event; Auto placeholders check overall remote.
        const remoteCutoffMs = isAutoPlaceholderModel(record.model)
          ? watermark.overallMs
          : watermark.byModel.get(record.rateModel ?? cursorRateModel(record.model));
        if (
          remoteCutoffMs !== undefined &&
          Math.min(entry.startedAtMs, record.timestampMs) - REMOTE_WATERMARK_SKEW_MS <=
            remoteCutoffMs
        ) {
          continue;
        }
        kept.push(record);
      }
      return kept;
    };

    const cachedScanFor = (
      dir: string,
      cachedRoot: CachedRootScan,
      watermark: CursorRemoteWatermark,
      refreshing: boolean,
    ): ProviderUsageScan | null => {
      if (cachedRoot.dbPaths.length === 0) return null;
      const files: Array<{ readonly path: string; readonly records: readonly UsageRecord[] }> = [];
      for (const dbPath of cachedRoot.dbPaths) {
        const snapshot = dbCache.get(dbPath);
        if (snapshot === undefined) continue;
        files.push({ path: dbPath, records: filterRuns(snapshot.runs, watermark) });
      }
      return {
        dir,
        files,
        status: "ok",
        ...(refreshing ? { refreshing: true as const } : {}),
      };
    };

    for (const [dir, watermark] of watermarksByRoot) {
      const cachedRoot = rootCache.get(dir);
      if (
        !fromMemory &&
        maxStaleMs !== undefined &&
        maxStaleMs > 0 &&
        cachedRoot !== undefined &&
        cachedRoot.coveredSinceMs <= windowStartMs &&
        nowMs - cachedRoot.scannedAtMs <= maxStaleMs
      ) {
        const scanResult = cachedScanFor(dir, cachedRoot, watermark, false);
        if (scanResult !== null) scans.push(scanResult);
        continue;
      }

      if (fromMemory && cachedRoot !== undefined && cachedRoot.coveredSinceMs <= windowStartMs) {
        const scanResult = cachedScanFor(dir, cachedRoot, watermark, true);
        if (
          scanResult !== null &&
          scanResult.files !== null &&
          scanResult.files.some((file) => file.records.length > 0)
        ) {
          scans.push(scanResult);
          continue;
        }
      }

      const discovered = yield* discoverStoreDatabases(dir);
      if (!discovered.failed) {
        const discoveredSet = new Set(discovered.dbPaths);
        const dirPrefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
        for (const cachedPath of dbCache.keys()) {
          if (cachedPath.startsWith(dirPrefix) && !discoveredSet.has(cachedPath)) {
            dbCache.delete(cachedPath);
          }
        }
      }
      let failed = discovered.failed;
      const files: Array<{ readonly path: string; readonly records: readonly UsageRecord[] }> = [];
      for (const dbPath of discovered.dbPaths) {
        const result = yield* readDatabase(dbPath, readSinceMs);
        if (result.failed) failed = true;
        files.push({ path: dbPath, records: filterRuns(result.runs, watermark) });
      }
      if (failed) {
        rootCache.delete(dir);
      } else {
        // A root covers only as far back as its narrowest database snapshot.
        let coveredSinceMs = Number.NEGATIVE_INFINITY;
        for (const dbPath of discovered.dbPaths) {
          coveredSinceMs = Math.max(
            coveredSinceMs,
            dbCache.get(dbPath)?.coveredSinceMs ?? readSinceMs,
          );
        }
        rootCache.set(dir, {
          scannedAtMs: nowMs,
          coveredSinceMs: Number.isFinite(coveredSinceMs) ? coveredSinceMs : readSinceMs,
          dbPaths: discovered.dbPaths,
        });
      }

      if (discovered.dbPaths.length === 0 && !failed) continue;
      scans.push({
        dir,
        files,
        status: failed ? "partial" : "ok",
        ...(failed ? { message: CURSOR_LOCAL_PARTIAL_ERROR } : {}),
      });
    }

    return scans;
  }, scanLock.withPermit);

  return { scan };
});
