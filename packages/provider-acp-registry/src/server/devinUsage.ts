// @effect-diagnostics nodeBuiltinImport:off -- Devin's local SQLite history is opened read-only.
import * as NodeSqlite from "node:sqlite";

import {
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type UsageRecord,
  type ProviderUsageScan,
} from "@t3tools/provider-core/server/usage";
import { AcpRegistrySettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Path from "effect/Path";

const parseRecord = (row: {
  row_id: number;
  session_id: string;
  chat_message: string;
  created_at: number | null;
  session_model: string | null;
}): UsageRecord | undefined => {
  let message: unknown;
  try {
    message = JSON.parse(row.chat_message);
  } catch {
    return undefined;
  }
  if (message === null || typeof message !== "object") return undefined;
  const chat = message as { role?: unknown; metadata?: Record<string, unknown> };
  if (chat.role !== "assistant" || !chat.metadata || typeof chat.metadata !== "object")
    return undefined;
  const metadata = chat.metadata;
  const metrics =
    metadata.metrics && typeof metadata.metrics === "object"
      ? (metadata.metrics as Record<string, unknown>)
      : {};
  const generationModel =
    typeof metadata.generation_model === "string" ? metadata.generation_model.trim() : "";
  const model =
    generationModel && generationModel !== "adaptive"
      ? generationModel
      : typeof row.session_model === "string" && row.session_model !== "adaptive"
        ? row.session_model.trim()
        : "";
  if (!model) return undefined;
  const input = tokenCount(metrics.input_tokens);
  const cachedInputTokens = Math.min(input, tokenCount(metrics.cache_read_tokens));
  const cacheCreationTokens = Math.min(
    input - cachedInputTokens,
    tokenCount(metrics.cache_creation_tokens),
  );
  const outputTokens = tokenCount(metrics.output_tokens) || tokenCount(metadata.num_tokens);
  const totals = {
    uncachedInputTokens: input - cachedInputTokens - cacheCreationTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens: 0,
  };
  if (totalTokens(totals) === 0) return undefined;
  if (typeof row.created_at !== "number" || !Number.isFinite(row.created_at)) return undefined;
  return {
    provider: "devin",
    timestampMs: Math.trunc(row.created_at * 1000),
    model,
    sessionId: row.session_id,
    totals,
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: `devin:${row.session_id}:${row.row_id}`,
  };
};

export function readDevinDatabase(
  databasePath: string,
  sinceMs: number,
): {
  readonly records: readonly UsageRecord[];
  readonly failed: boolean;
} {
  let database: NodeSqlite.DatabaseSync | undefined;
  try {
    database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
    const rows = database
      .prepare(`
      SELECT m.row_id, m.session_id, m.chat_message, m.created_at, s.model AS session_model
      FROM message_nodes m JOIN sessions s ON m.session_id = s.id
      WHERE m.created_at >= ?
      ORDER BY m.row_id
    `)
      .all(Math.floor(sinceMs / 1000)) as unknown as Array<{
      row_id: number;
      session_id: string;
      chat_message: string;
      created_at: number | null;
      session_model: string | null;
    }>;
    const requestIds = new Set<string>();
    const records: UsageRecord[] = [];
    for (const row of rows) {
      const parsed = parseRecord(row);
      if (!parsed || parsed.timestampMs < sinceMs) continue;
      const json = JSON.parse(row.chat_message) as {
        metadata?: { metrics?: { request_id?: unknown } };
      };
      const requestId = json.metadata?.metrics?.request_id;
      if (typeof requestId === "string" && requestId.length > 0) {
        if (requestIds.has(requestId)) continue;
        requestIds.add(requestId);
      }
      records.push(
        typeof requestId === "string" && requestId.length > 0
          ? { ...parsed, dedupeKey: `devin:request:${requestId}` }
          : parsed,
      );
    }
    return { records, failed: false };
  } catch {
    return { records: [], failed: true };
  } finally {
    database?.close();
  }
}

export type DevinUsageEnv =
  | typeof HostProcess.HomeDirectory
  | typeof HostProcess.Environment
  | typeof HostProcess.Platform
  | Path.Path;

export const devinUsageReader: ProviderUsageReader<AcpRegistrySettings, DevinUsageEnv> = {
  kind: "scan",
  provider: "devin",
  isAvailable: ({ config }) =>
    config?.source === "registry" && config.agentId.toLowerCase() === "devin",
  scan: Effect.fn("devinUsageReader.scan")(function* ({ instances, retentionCutoffMs }) {
    if (instances.length === 0) return [];
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const environment = yield* HostProcess.Environment;
    const platform = yield* HostProcess.Platform;
    const dataHome = environment.XDG_DATA_HOME?.trim();
    const dbPath =
      platform === "win32"
        ? path.join(
            environment.APPDATA || path.join(home, "AppData", "Roaming"),
            "devin",
            "cli",
            "sessions.db",
          )
        : path.join(dataHome || path.join(home, ".local", "share"), "devin", "cli", "sessions.db");
    const result = readDevinDatabase(dbPath, retentionCutoffMs);
    const source: ProviderUsageScan = {
      dir: path.dirname(dbPath),
      files: result.failed ? null : [{ path: dbPath, records: result.records }],
      ...(result.failed
        ? { status: "missing", message: "Devin CLI usage database could not be read." }
        : {}),
    };
    return [source];
  }),
};
