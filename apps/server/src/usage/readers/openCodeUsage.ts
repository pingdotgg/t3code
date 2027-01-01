import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { LocalUsageError } from "@t3tools/contracts";
import { tokenCount, totalTokens, type UsageRecord } from "../usageRecord.ts";
import type { ParsedUsage } from "../transcriptFile.ts";

const object = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) => (typeof value === "string" ? value : "");
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

// LiteLLM lists NVIDIA's vendor-namespaced IDs (z-ai/glm-5.3-flash) unpriced, so they take the
// model maker's own rate; bare names are ambiguous across resellers.
const NVIDIA_MAKER_PREFIXES = new Map([
  ["minimaxai", "minimax"],
  ["moonshotai", "moonshot"],
  ["z-ai", "zai"],
]);

function rateModelOf(provider: string, model: string): string | undefined {
  const slash = model.indexOf("/");
  if (provider === "opencode-go") return slash === -1 ? `opencode_go/${model}` : undefined;
  const maker =
    provider === "nvidia" ? NVIDIA_MAKER_PREFIXES.get(model.slice(0, slash)) : undefined;
  return slash === -1 || maker === undefined ? undefined : `${maker}${model.slice(slash)}`;
}

export function parseOpenCodeMessage(
  value: unknown,
  fallback: { id?: string; sessionId?: string; timestampMs?: number } = {},
): UsageRecord | null {
  const message = object(value);
  if (message.role !== undefined && message.role !== null && message.role !== "assistant")
    return null;
  const usage = object(message.tokens);
  const cache = object(usage.cache);
  const modelReference = object(message.model);
  const model =
    text(modelReference.id) ||
    text(modelReference.modelID) ||
    text(message.modelID) ||
    "opencode-unknown";
  const provider = text(modelReference.providerID) || text(message.providerID);
  const time = object(message.time).created ?? fallback.timestampMs;
  const timestampMs =
    typeof time === "number" && Number.isSafeInteger(time) && time >= 0 ? time : null;
  const reasoningTokens = tokenCount(usage.reasoning);
  const totals = {
    uncachedInputTokens: tokenCount(usage.input),
    cachedInputTokens: tokenCount(cache.read),
    cacheCreationTokens: tokenCount(cache.write),
    outputTokens: tokenCount(usage.output) + reasoningTokens,
    reasoningTokens,
  };
  if (totalTokens(totals) === 0) return null;
  const id = fallback.id || text(message.id);
  const rateModel = rateModelOf(provider, model);
  return {
    provider: "opencode",
    timestampMs,
    model,
    sessionId: fallback.sessionId || text(message.sessionID),
    totals,
    speed: "standard",
    dedupeKey: id.trim() ? `opencode:${id}` : null,
    ...(rateModel ? { rateModel } : {}),
  };
}

type MessageTable = "message" | "session_message";
type Fork = { parent: string; boundary: number | null };
interface DatabaseRow {
  row_id: number;
  id: unknown;
  session_id: unknown;
  created: unknown;
  seq: unknown;
  data: unknown;
}

const columnsOf = (sql: SqlClient.SqlClient, table: MessageTable | "session_v2") =>
  sql
    .unsafe<{ name: string }>(`PRAGMA table_info(${table})`)
    .pipe(Effect.map((rows) => new Set(rows.map((row) => row.name))));

const readForks = Effect.fn("OpenCodeUsage.readForks")(function* (
  sql: SqlClient.SqlClient,
  tables: ReadonlySet<string>,
) {
  const forks = new Map<string, Fork>();
  if (!tables.has("session_v2") || !tables.has("session_message")) return forks;
  const messages = yield* columnsOf(sql, "session_message");
  const sessions = yield* columnsOf(sql, "session_v2");
  if (!messages.has("seq") || !sessions.has("fork_boundary") || !sessions.has("fork_session_id"))
    return forks;
  let after = Number.MIN_SAFE_INTEGER;
  while (true) {
    const rows = yield* sql.unsafe<{
      row_id: number;
      id: unknown;
      parent: unknown;
      boundary: unknown;
    }>(
      `SELECT fork.rowid AS row_id, fork.id, fork.fork_session_id AS parent,
      CASE WHEN json_valid(fork.fork_boundary) THEN CASE json_extract(fork.fork_boundary, '$.type')
        WHEN 'through' THEN boundary.seq WHEN 'before' THEN boundary.seq - 1 END END AS boundary
      FROM session_v2 AS fork LEFT JOIN session_message AS boundary ON boundary.session_id = fork.fork_session_id
        AND boundary.id = CASE WHEN json_valid(fork.fork_boundary) THEN json_extract(fork.fork_boundary, '$.messageID') END
      WHERE fork.rowid > ? AND fork.fork_session_id IS NOT NULL ORDER BY fork.rowid LIMIT 64`,
      [after],
    );
    if (!rows.length) break;
    after = rows.at(-1)!.row_id;
    for (const row of rows)
      if (typeof row.id === "string" && typeof row.parent === "string")
        forks.set(row.id, {
          parent: row.parent,
          boundary: typeof row.boundary === "number" ? row.boundary : null,
        });
  }
  return forks;
});

function originalMessage(record: UsageRecord, seq: unknown, forks: ReadonlyMap<string, Fork>) {
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || !record.sessionId) return record;
  let session = record.sessionId;
  const visited = new Set<string>();
  for (let fork = forks.get(session); fork; fork = forks.get(session)) {
    if (visited.has(session) || fork.boundary === null) return { ...record, dedupeKey: null };
    if (seq > fork.boundary) break;
    visited.add(session);
    session = fork.parent;
  }
  const identity = `opencode:${session}:${seq}`;
  return {
    ...record,
    dedupeKey: identity,
    aliases: [identity, ...(record.dedupeKey ? [record.dedupeKey] : [])],
  };
}

function parsePage(rows: readonly DatabaseRow[], forks: ReadonlyMap<string, Fork>): ParsedUsage {
  const records: UsageRecord[] = [];
  let malformed = 0;
  for (const row of rows) {
    if (typeof row.data !== "string") {
      malformed++;
      continue;
    }
    try {
      const record = parseOpenCodeMessage(decode(row.data), {
        ...(typeof row.id === "string" ? { id: row.id } : {}),
        ...(typeof row.session_id === "string" ? { sessionId: row.session_id } : {}),
        ...(typeof row.created === "number" ? { timestampMs: row.created } : {}),
      });
      if (record) records.push(originalMessage(record, row.seq, forks));
    } catch {
      malformed++;
    }
  }
  return { records, malformed };
}

function tablePages(
  sql: SqlClient.SqlClient,
  table: MessageTable,
  columns: ReadonlySet<string>,
  forks: ReadonlyMap<string, Fork>,
) {
  const created = columns.has("time_created") ? "time_created" : "NULL";
  const seq = columns.has("seq") ? "seq" : "NULL";
  const selected =
    table === "session_message" && columns.has("type")
      ? "AND type IN ('assistant', 'compaction')"
      : "";
  const query = `WITH page AS (SELECT rowid AS row_id, id, session_id, ${created} AS created, ${seq} AS seq,
    CASE WHEN typeof(data) = 'text' AND json_valid(data) THEN json_object('tokens', data -> '$.tokens', 'model', data -> '$.model',
      'modelID', data -> '$.modelID', 'providerID', data -> '$.providerID', 'time', data -> '$.time',
      'role', data -> '$.role', 'id', data -> '$.id', 'sessionID', data -> '$.sessionID') END AS metadata
    FROM ${table} WHERE rowid > ? ${selected} ORDER BY rowid LIMIT 64)
    SELECT row_id, id, session_id, created, seq, CASE WHEN octet_length(metadata) <= 524288 THEN metadata END AS data FROM page`;
  return Stream.unfold(Number.MIN_SAFE_INTEGER, (after) =>
    sql.unsafe<DatabaseRow>(query, [after]).pipe(
      Effect.map((rows) =>
        rows.length ? ([parsePage(rows, forks), rows.at(-1)!.row_id] as const) : undefined,
      ),
      Effect.withTracerEnabled(false),
    ),
  );
}

export function openCodeDatabase(path: string) {
  return Stream.unwrap(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const tables = new Set(
        (yield* sql.unsafe<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table'",
        )).map((row) => row.name),
      );
      const names = (["message", "session_message"] as const).filter((table) => tables.has(table));
      if (!names.length)
        return yield* new LocalUsageError({
          detail: "The local OpenCode database format is unsupported.",
        });
      const forks = yield* readForks(sql, tables);
      return Stream.fromIterable(names).pipe(
        Stream.flatMap((table) =>
          Stream.unwrap(
            columnsOf(sql, table).pipe(
              Effect.map((columns) => tablePages(sql, table, columns, forks)),
            ),
          ),
        ),
      );
    }),
  ).pipe(
    Stream.provide(NodeSqliteClient.layer({ filename: path, readonly: true, writerWorker: true })),
  );
}

export const OPEN_CODE_FIELDS = {
  tokens: true,
  model: true,
  modelID: true,
  providerID: true,
  time: { created: true },
  role: true,
  id: true,
  sessionID: true,
} as const;
