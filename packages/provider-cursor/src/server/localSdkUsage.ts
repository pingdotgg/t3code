import { totalTokens, tokenCount, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { cursorRateModel } from "./accountUsage.ts";

interface CursorLocalSdkUsageFile {
  readonly path: string;
  readonly records: readonly UsageRecord[];
}

interface CursorSdkRunRow {
  readonly run_id: unknown;
  readonly agent_id: unknown;
  readonly model: unknown;
  readonly usage_json: unknown;
  readonly created_at: unknown;
}

function cursorSdkRunUsageRecord(row: CursorSdkRunRow): UsageRecord | null {
  if (typeof row.run_id !== "string" || typeof row.usage_json !== "string") return null;
  const timestampMs = typeof row.created_at === "string" ? Date.parse(row.created_at) : Number.NaN;
  if (Number.isNaN(timestampMs)) return null;
  let usage: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(row.usage_json);
    if (typeof parsed !== "object" || parsed === null) return null;
    usage = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const cachedInputTokens = tokenCount(usage.cacheReadTokens);
  const cacheCreationTokens = tokenCount(usage.cacheWriteTokens);
  const outputTokens = tokenCount(usage.outputTokens);
  const totals = {
    // The SDK's inputTokens already include cache reads and writes.
    uncachedInputTokens: Math.max(
      0,
      tokenCount(usage.inputTokens) - cachedInputTokens - cacheCreationTokens,
    ),
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens: Math.min(tokenCount(usage.reasoningTokens), outputTokens),
  };
  if (totalTokens(totals) === 0) return null;
  const model = typeof row.model === "string" && row.model !== "" ? row.model : "default";
  return {
    provider: "cursor",
    timestampMs,
    model,
    rateModel: cursorRateModel(model),
    sessionId: typeof row.agent_id === "string" ? row.agent_id : "",
    totals,
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: `cursor-sdk:${row.run_id}`,
  };
}

/**
 * Reads the runs `@cursor/sdk` keeps under `<home>/.cursor/projects/<workspace>/sdk-agent-store`.
 * A store is read again only after its database or write-ahead log changes.
 */
export const makeCursorLocalSdkUsageReader = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const databases = new Map<
    string,
    { readonly stamp: string; readonly records: readonly UsageRecord[] }
  >();
  const scans = new Map<
    string,
    { readonly atMs: number; readonly files: readonly CursorLocalSdkUsageFile[] }
  >();

  const directories = (directory: string) =>
    fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed((): string[] => []));

  const fileStamp = (file: string) =>
    fileSystem.stat(file).pipe(
      Effect.map((info) => `${info.size}:${Option.getOrUndefined(info.mtime)?.getTime() ?? 0}`),
      Effect.orElseSucceed(() => "missing"),
    );

  const readDatabase = Effect.fn("CursorLocalSdkUsage.readDatabase")(function* (database: string) {
    const main = yield* fileStamp(database);
    if (main === "missing") return [];
    const stamp = `${main}|${yield* fileStamp(`${database}-wal`)}`;
    const cached = databases.get(database);
    if (cached?.stamp === stamp) return cached.records;
    const records = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // The SDK may be writing; fail promptly and keep the last read instead of stalling.
      yield* sql.unsafe("PRAGMA busy_timeout = 100");
      const rows = yield* sql.unsafe<CursorSdkRunRow>(
        "SELECT run_id, agent_id, model, usage_json, created_at FROM runs WHERE usage_json IS NOT NULL",
      );
      return rows.flatMap((row) => cursorSdkRunUsageRecord(row) ?? []);
    }).pipe(
      NodeSqliteClient.readOnly,
      Effect.provide(NodeSqliteClient.layer({ filename: database, readonly: true })),
      Effect.catchCause(() => Effect.undefined),
    );
    if (records === undefined) return cached?.records ?? [];
    databases.set(database, { stamp, records });
    return records;
  });

  return Effect.fn("CursorLocalSdkUsage.read")(function* (input: {
    readonly projectsDir: string;
    readonly fromMemory: boolean;
    readonly maxStaleMs: number;
  }) {
    const nowMs = yield* Clock.currentTimeMillis;
    const previous = scans.get(input.projectsDir);
    if (previous !== undefined && (input.fromMemory || nowMs - previous.atMs <= input.maxStaleMs)) {
      return previous.files;
    }
    // A reader that has not scanned yet has nothing to answer from. Skipping the scan would
    // report no local runs with nothing refreshing, which clients take as the final answer.
    const stores = yield* Effect.forEach(
      yield* directories(input.projectsDir),
      (project) => {
        const storeRoot = path.join(input.projectsDir, project, "sdk-agent-store");
        return directories(storeRoot).pipe(
          Effect.map((names) => names.map((name) => path.join(storeRoot, name, "index.db"))),
        );
      },
      { concurrency: 8 },
    );
    const files = yield* Effect.forEach(
      stores.flat(),
      (database) =>
        readDatabase(database).pipe(Effect.map((records) => ({ path: database, records }))),
      { concurrency: 4 },
    );
    const withRecords = files.filter((file) => file.records.length > 0);
    scans.set(input.projectsDir, { atMs: nowMs, files: withRecords });
    return withRecords;
  });
});
