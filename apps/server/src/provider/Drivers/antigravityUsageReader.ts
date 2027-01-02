// oxlint-disable effecttsgo/node-builtin-import -- Uses node:fs stats (ctime), dirent walks, and direct readonly node:sqlite reads for high-throughput conversation scanning.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";
import * as NodeStringDecoder from "node:string_decoder";
import * as NodeUtil from "node:util";
import * as Function from "effect/Function";

import type { UsageTokenTotals } from "@t3tools/contracts/usage";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { createTranscriptJsonReader } from "../../project/AgentSessionJson.ts";

type FieldValue = number | bigint | Uint8Array;
type Fields = Map<number, FieldValue[]>;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const statFile = NodeUtil.promisify(NodeFS.stat);
const lstatFile = NodeUtil.promisify(NodeFS.lstat);
const STAT_CONCURRENCY = 32;

const ROOT_FIELDS: ReadonlySet<number> = new Set([1]);
const GEN_FIELDS: ReadonlySet<number> = new Set([3, 4, 9, 17, 19, 21]);
const STEP_FIELDS: ReadonlySet<number> = new Set([1, 8, 9, 24, 28]);
const STEP_USAGE_FIELDS: ReadonlySet<number> = new Set([9, 28]);
const STEP_MODEL_FIELDS: ReadonlySet<number> = new Set([1, 8, 12]);
const USAGE_FIELDS: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 7, 9, 10, 11, 12]);
const ANTIGRAVITY_KEY_FIELDS = [11, 12, 7] as const;
const RETRY_FIELDS: ReadonlySet<number> = new Set([2]);
const TIME_WRAPPER_FIELDS: ReadonlySet<number> = new Set([4]);
const TIMESTAMP_FIELDS: ReadonlySet<number> = new Set([1, 2]);
const TRAJECTORY_FIELDS: ReadonlySet<number> = new Set([2]);

function fields(bytes: Uint8Array, wanted?: ReadonlySet<number>): Fields {
  let offset = 0;
  const result: Fields = new Map();
  const varint = () => {
    const first = bytes[offset++];
    if (first === undefined) throw new Error("Invalid Antigravity protobuf varint");
    if (first < 128) return first;
    let value = BigInt(first & 127);
    for (let shift = 7n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) {
        throw new Error("Invalid Antigravity protobuf varint");
      }
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) {
        return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
      }
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  while (offset < bytes.length) {
    const tag = varint();
    if (typeof tag !== "number") throw new Error("Invalid protobuf field");
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (number === 0) throw new Error("Invalid protobuf field");
    let value: FieldValue;
    if (wire === 0) {
      value = varint();
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (typeof length !== "number") throw new Error("Invalid protobuf field length");
      if (length > bytes.length - offset) throw new Error("Truncated protobuf field");
      if (wire !== 2 || (wanted !== undefined && !wanted.has(number))) {
        offset += length;
        continue;
      }
      value = bytes.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
    if (wanted !== undefined && !wanted.has(number)) continue;
    const entries = result.get(number);
    if (entries === undefined) result.set(number, [value]);
    else entries.push(value);
  }
  return result;
}

const numberAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return typeof entry === "number" ? entry : 0;
};
const bytesAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return entry instanceof Uint8Array ? entry : undefined;
};
const nested = (value: Fields, key: number, wanted?: ReadonlySet<number>) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? new Map<number, FieldValue[]>() : fields(bytes, wanted);
};
const textAt = (value: Fields, key: number) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? "" : utf8Decoder.decode(bytes).trim();
};
const timestamp = (value: Fields) => {
  const seconds = numberAt(value, 1);
  return seconds > 0 ? seconds * 1000 + Math.floor(numberAt(value, 2) / 1_000_000) : null;
};

// Offline fallback for records without names. New names are learned from the scanned metadata.
// Cross-checked against ccusage's Antigravity parser and mrexodia/agent-cost-dashboard.
const MODEL_IDS: Record<number, string> = {
  246: "gemini-2.5-pro",
  312: "gemini-2.5-flash",
  313: "gemini-2.5-flash-thinking",
  329: "gemini-2.5-flash-thinking",
  330: "gemini-2.5-flash-lite",
  281: "claude-sonnet-4",
  282: "claude-sonnet-4",
  290: "claude-opus-4",
  291: "claude-opus-4",
  333: "claude-sonnet-4-5",
  334: "claude-sonnet-4-5",
  340: "claude-haiku-4-5",
  341: "claude-haiku-4-5",
  342: "gpt-oss-120b-medium",
  1026: "claude-opus-4-6",
  1035: "claude-sonnet-4-6",
  1016: "gemini-3.1-pro",
  1036: "gemini-3.1-pro",
  1037: "gemini-3.1-pro",
  1018: "gemini-3-flash-preview",
  1084: "gemini-3-flash-preview",
  1047: "gemini-3-flash-preview",
  1020: "gemini-3.5-flash-medium",
  1021: "gemini-3.1-flash-image",
  1050: "gemini-3.1-flash-lite",
  1071: "gemini-3.6-flash-high",
  1072: "gemini-3.6-flash-medium",
  1073: "gemini-3.6-flash-low",
  1132: "gemini-3.5-flash-high",
  1133: "gemini-3.5-flash-high",
  1187: "gemini-3.5-flash-extra-low",
  1196: "gemini-3.6-flash",
  1266: "gemini-3.6-flash",
  1298: "gemini-3.7-flash-high",
  1299: "gemini-3.7-flash-medium",
  1300: "gemini-3.7-flash-low",
  1301: "gemini-3.7-flash-tiered",
  1318: "gemini-3.8-flash-high",
  1319: "gemini-3.8-flash-medium",
  1320: "gemini-3.8-flash-low",
  1322: "gemini-3.8-flash-tiered",
  1402: "claude-opus-5-5",
  1417: "gemini-4-argon",
  1418: "gemini-4-argon",
  1419: "gemini-4-argon",
  1427: "gemini-4-carbon",
  1437: "gemini-4-carbon",
  1525: "gemini-4-hydrogen",
  1526: "gemini-4-hydrogen",
  1527: "gemini-4-hydrogen",
  1532: "gemini-4-neon",
  1533: "gemini-4-neon",
  1537: "gemini-pro-orchestrator-neon",
  1667: "gemini-pro-orchestrator",
  1669: "gemini-4-hydrogen-orchestrator",
  1681: "gemini-pro-orchestrator-argon",
};

// Effort and routing variants share the base model's price. `-h` is
// Gemini-only: LiteLLM prices other `-h` ids (e.g. glm-4.7-h) separately.
export const antigravityRateModel = (model: string) => {
  const base =
    model.startsWith("gemini-") && /-[bh]$/.test(model)
      ? model.slice(0, -2)
      : model.replace(
          /-(?:extra-low|low|medium|high|tiered|control|thinking|agent|orchestrator|trial|n|r)$/,
          "",
        );
  return /^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
    ? "gemini-3.5-flash"
    : model === "gemini-3.7-flash-safety-le"
      ? "gemini-3.7-flash"
      : model === "gemini-pro-orchestrator-neon"
        ? "gemini-4-neon"
        : model === "gemini-pro-orchestrator-argon" || model === "gemini-pro-orchestrator-g1-pro"
          ? "gemini-4-argon"
          : model === "gemini-pro-orchestrator"
            ? "gemini-4-carbon"
            : base === "gemini-3-flash"
              ? "gemini-3-flash-preview"
              : base;
};

function withRateModel(record: UsageRecord): UsageRecord {
  const rateModel = antigravityRateModel(record.model);
  return rateModel === record.model ? record : { ...record, rateModel };
}

function modelName(name: string): string {
  if (name) {
    const normalized = name
      .toLowerCase()
      .replace(/\s*\(([^)]*)\)\s*$/, "-$1")
      .replace(/\s+/g, "-");
    if (normalized.startsWith("claude-")) {
      return normalized
        .replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, "claude-$2-$1")
        .replaceAll(".", "-");
    }
    return normalized;
  }
  return "";
}

function isConcreteModel(model: string): boolean {
  return (
    /^(?:gemini-\d|claude-(?:sonnet|opus|haiku)-\d|gpt-)/.test(model) &&
    !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
  );
}

function rememberModel(models: Map<number, string | null>, id: number, model: string | null) {
  const previous = models.get(id);
  if (previous === undefined) models.set(id, model);
  else if (
    previous !== model &&
    (previous === null ||
      model === null ||
      antigravityRateModel(previous) !== antigravityRateModel(model))
  )
    models.set(id, null);
}

interface Metadata {
  model: string;
  modelId: number;
  timestampMs: number | null;
  usages: Fields[];
}

function extractUsages(data: Fields, step: boolean) {
  const usage = bytesAt(data, step ? 9 : 4);
  // Copy the usage bytes: subarrays kept in usages would hold each row's whole blob alive.
  const primaryUsage = usage === undefined ? undefined : fields(usage.slice(), USAGE_FIELDS);
  const usages = primaryUsage === undefined ? [] : [primaryUsage];
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) throw new Error("Invalid retry metadata");
    const retryUsage = bytesAt(fields(retry, RETRY_FIELDS), 2);
    if (retryUsage !== undefined) usages.push(fields(retryUsage.slice(), USAGE_FIELDS));
  }
  return { primaryUsage, usages };
}

function maxUsageTotals(x: UsageTokenTotals, y: UsageTokenTotals): UsageTokenTotals {
  return {
    uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
    cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
    cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
    outputTokens: Math.max(x.outputTokens, y.outputTokens),
    reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
  };
}

export interface AntigravityStepUsageEntry {
  readonly totals: UsageTokenTotals;
  readonly keys: readonly string[];
}

function parseUsageEntry(usage: Fields): AntigravityStepUsageEntry | undefined {
  const outputTokens = Math.max(numberAt(usage, 3), numberAt(usage, 9) + numberAt(usage, 10));
  const totals: UsageTokenTotals = {
    uncachedInputTokens: numberAt(usage, 2),
    cachedInputTokens: numberAt(usage, 5),
    cacheCreationTokens: numberAt(usage, 4),
    outputTokens,
    reasoningTokens: Math.min(outputTokens, numberAt(usage, 9)),
  };
  if (
    totals.uncachedInputTokens +
      totals.cachedInputTokens +
      totals.cacheCreationTokens +
      outputTokens ===
    0
  ) {
    return undefined;
  }
  const keys = ANTIGRAVITY_KEY_FIELDS.flatMap((key) => {
    const id = textAt(usage, key);
    return id ? [`antigravity:${key}:${id}`] : [];
  });
  return { totals, keys };
}

/** Decodes non-zero model usage entries (primary field 9 + field 28 retries) from a `steps.metadata` blob. */
export function decodeAntigravityStepMetadataUsage(
  bytes: Uint8Array,
): readonly AntigravityStepUsageEntry[] {
  const { usages } = extractUsages(fields(bytes, STEP_USAGE_FIELDS), true);
  const entries: AntigravityStepUsageEntry[] = [];
  for (const usage of usages) {
    const parsed = parseUsageEntry(usage);
    if (parsed !== undefined) entries.push(parsed);
  }
  return entries;
}

/** Sums usage entries, counting entries that share a request key once with per-counter max. */
export function sumAntigravityUsageEntries(
  entries: readonly AntigravityStepUsageEntry[],
): UsageTokenTotals | undefined {
  const requests = new Set<AntigravityStepUsageEntry>();
  const requestByKey = new Map<string, AntigravityStepUsageEntry>();
  for (const entry of entries) {
    let request = entry;
    for (const key of entry.keys) {
      const known = requestByKey.get(key);
      if (known === undefined || !requests.delete(known)) continue;
      request = {
        totals: maxUsageTotals(known.totals, request.totals),
        keys: [...known.keys, ...request.keys],
      };
    }
    requests.add(request);
    for (const key of request.keys) requestByKey.set(key, request);
  }
  let sum: UsageTokenTotals | undefined;
  for (const { totals } of requests) {
    sum =
      sum === undefined
        ? totals
        : {
            uncachedInputTokens: sum.uncachedInputTokens + totals.uncachedInputTokens,
            cachedInputTokens: sum.cachedInputTokens + totals.cachedInputTokens,
            cacheCreationTokens: sum.cacheCreationTokens + totals.cacheCreationTokens,
            outputTokens: sum.outputTokens + totals.outputTokens,
            reasoningTokens: sum.reasoningTokens + totals.reasoningTokens,
          };
  }
  return sum;
}

function metadata(bytes: Uint8Array, step: boolean): Metadata {
  const root = fields(bytes, step ? STEP_FIELDS : ROOT_FIELDS);
  if (!step && bytesAt(root, 1) === undefined) {
    throw new Error("Missing Antigravity generation metadata");
  }
  const data = step ? root : nested(root, 1, GEN_FIELDS);
  const model = step ? nested(data, 24, STEP_MODEL_FIELDS) : data;
  const { primaryUsage, usages } = extractUsages(data, step);
  const names = [textAt(model, step ? 12 : 19), textAt(model, step ? 8 : 21)].map(modelName);
  return {
    model:
      names.find(isConcreteModel) ?? names.find((name) => name && !/^model[_-]/.test(name)) ?? "",
    modelId:
      numberAt(model, step ? 1 : 3) || (primaryUsage === undefined ? 0 : numberAt(primaryUsage, 1)),
    timestampMs: step
      ? (timestamp(nested(data, 8, TIMESTAMP_FIELDS)) ??
        timestamp(nested(data, 1, TIMESTAMP_FIELDS)))
      : timestamp(nested(nested(data, 9, TIME_WRAPPER_FIELDS), 4, TIMESTAMP_FIELDS)),
    usages,
  };
}

function blob(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("Invalid Antigravity metadata blob");
  return value;
}

export interface UsageCandidate {
  record: UsageRecord;
  modelId: number;
  modelQuality: number;
  keys: readonly string[];
  timestampQuality: number;
}

class AntigravityDatabaseDecodeError extends Schema.TaggedError<AntigravityDatabaseDecodeError>()(
  "AntigravityDatabaseDecodeError",
  { path: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Antigravity usage could not be decoded from ${this.path}.`;
  }
}

/** Bound each turn by rows and blob bytes; blobs over INLINE_BLOB_BYTES are fetched alone by rowid. */
const GENERATION_BATCH_ROWS = 64;
const STEP_BATCH_ROWS = 256;
const BATCH_BYTES = 512 * 1024;
const INLINE_BLOB_BYTES = 128 * 1024;

// typeof() and length() read only SQLite's record header, keeping oversized blobs and non-blob text unread.
// Return 1 for oversized blobs and 0 for other non-blob/non-null types so JS distinguishes them without an extra column.
const metadataScan = (table: "gen_metadata" | "steps", column: "data" | "metadata") =>
  `SELECT rowid AS row_id, idx,
    CASE typeof(${column})
      WHEN 'null' THEN NULL
      WHEN 'blob' THEN CASE WHEN length(${column}) > ${INLINE_BLOB_BYTES} THEN 1 ELSE ${column} END
      ELSE 0
    END AS data
  FROM ${table} ORDER BY rowid`;

const readDatabase = Effect.fn("readDatabase")(function* (
  path: string,
  sessionId: string,
  fallbackTimestamp: number,
) {
  const decode = <A>(evaluate: () => A) =>
    Effect.try({
      try: evaluate,
      catch: (cause) => new AntigravityDatabaseDecodeError({ path, cause }),
    });
  return yield* Effect.acquireUseRelease(
    decode(() => {
      const db = new NodeSqlite.DatabaseSync(path, { readOnly: true, allowExtension: false });
      try {
        db.exec("PRAGMA busy_timeout = 100");
        db.exec("BEGIN");
        return db;
      } catch (cause) {
        try {
          db.close();
        } catch {}
        throw cause;
      }
    }),
    (db) =>
      Effect.gen(function* () {
        const tables = yield* decode(
          () =>
            new Set(
              db
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                .all()
                .map((row) => row["name"]),
            ),
        );
        // Not a conversation store, e.g. agy's conversation_summaries.db index.
        if (!tables.has("gen_metadata") && !tables.has("steps")) return null;
        // Stream in rowid order regardless of indexes; idx normally aliases rowid, but sort for layouts where it does not.
        // Both table scans share the readDatabase span.
        const readMetadata = Effect.fnUntraced(function* (
          table: "gen_metadata" | "steps",
          column: "data" | "metadata",
          batchRows: number,
          step: boolean,
        ) {
          return yield* Effect.acquireUseRelease(
            decode(() => db.prepare(metadataScan(table, column)).iterate()),
            (rows) =>
              Effect.gen(function* () {
                const entries: Array<{ idx: number; entry: Metadata }> = [];
                let lookup: NodeSqlite.StatementSync | undefined;
                const push = (idx: unknown, data: unknown) => {
                  if (step && data === null) return;
                  if (typeof idx !== "number") throw new Error("Invalid Antigravity metadata idx");
                  entries.push({ idx, entry: metadata(blob(data), step) });
                };
                while (true) {
                  const batch = yield* decode(() => {
                    let count = 0;
                    let bytes = 0;
                    while (count < batchRows && bytes + INLINE_BLOB_BYTES <= BATCH_BYTES) {
                      const next = rows.next();
                      if (next.done) return { count, done: true, oversized: undefined };
                      count += 1;
                      const row = next.value;
                      const data = row["data"];
                      if (data === 1) {
                        if (typeof row["idx"] !== "number") {
                          throw new Error("Invalid Antigravity metadata idx");
                        }
                        return { count, done: false, oversized: row };
                      }
                      if (data instanceof Uint8Array) bytes += data.byteLength;
                      push(row["idx"], data);
                    }
                    return { count, done: false, oversized: undefined };
                  });
                  if (batch.count > 0) yield* Effect.yieldNow;
                  if (batch.done) break;
                  const oversized = batch.oversized;
                  if (oversized === undefined) continue;
                  yield* decode(() => {
                    lookup ??= db.prepare(`SELECT ${column} AS data FROM ${table} WHERE rowid = ?`);
                    const rowId = oversized["row_id"];
                    push(
                      oversized["idx"],
                      lookup.get(typeof rowId === "number" ? rowId : null)?.["data"],
                    );
                  });
                  yield* Effect.yieldNow;
                }
                return entries.sort((a, b) => a.idx - b.idx);
              }),
            (rows) =>
              Effect.sync(() => {
                try {
                  rows.return?.();
                } catch {}
              }),
          );
        });
        const generations = tables.has("gen_metadata")
          ? yield* readMetadata("gen_metadata", "data", GENERATION_BATCH_ROWS, false)
          : [];
        let trajectoryTimestamp: number | null = null;
        if (tables.has("trajectory_metadata_blob")) {
          const rows = yield* decode(() =>
            db.prepare("SELECT data FROM trajectory_metadata_blob").all(),
          );
          for (const row of rows) {
            trajectoryTimestamp ??= yield* decode(() =>
              Function.pipe(
                blob(row["data"]),
                (bytes) => fields(bytes, TRAJECTORY_FIELDS),
                (message) => nested(message, 2, TIMESTAMP_FIELDS),
                timestamp,
              ),
            );
          }
        }
        const steps = tables.has("steps")
          ? yield* readMetadata("steps", "metadata", STEP_BATCH_ROWS, true)
          : [];
        return yield* decode(() => {
          const models = new Map<number, string | null>();
          for (const { entry } of [...generations, ...steps]) {
            if (entry.modelId > 0 && isConcreteModel(entry.model))
              rememberModel(models, entry.modelId, entry.model);
          }
          return foldDatabase(
            usageCandidates(sessionId, generations, steps, trajectoryTimestamp, fallbackTimestamp),
            models,
          );
        });
      }),
    (db) =>
      Effect.sync(() => {
        try {
          db.exec("ROLLBACK");
        } catch {}
        try {
          db.close();
        } catch {}
      }),
  );
});

function usageCandidates(
  sessionId: string,
  generations: ReadonlyArray<{ idx: number; entry: Metadata }>,
  steps: ReadonlyArray<{ idx: number; entry: Metadata }>,
  trajectoryTimestamp: number | null,
  fallbackTimestamp: number,
): UsageCandidate[] {
  const records: UsageCandidate[] = [];
  const generationModels = new Map(generations.map(({ idx, entry }) => [idx, entry]));
  for (const [source, entries] of [
    ["step", steps],
    ["generation", generations],
  ] as const) {
    for (const [index, { idx, entry }] of entries.entries()) {
      for (const [usageIndex, usage] of entry.usages.entries()) {
        const modelId = numberAt(usage, 1) || entry.modelId;
        const generation = source === "step" ? generationModels.get(idx) : undefined;
        // A retry can use a different model than its enclosing generation or step.
        const matches = (metadata: Metadata) => modelId === 0 || metadata.modelId === modelId;
        const model =
          matches(entry) && entry.model
            ? entry.model
            : generation && matches(generation)
              ? generation.model
              : "";
        const parsed = parseUsageEntry(usage);
        if (parsed === undefined) continue;
        const { totals, keys } = parsed;
        const record: UsageRecord = {
          provider: "antigravity",
          sessionId,
          timestampMs: entry.timestampMs ?? trajectoryTimestamp ?? fallbackTimestamp,
          model,
          totals,
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: keys[0] ?? `antigravity:${sessionId}:${source}:${index}:${usageIndex}`,
        };
        records.push({
          record,
          modelId,
          modelQuality: isConcreteModel(model) ? 4 : model ? 1 : 0,
          keys,
          timestampQuality: entry.timestampMs !== null ? 2 : trajectoryTimestamp !== null ? 1 : 0,
        });
      }
    }
  }
  return records;
}

/** Merges two candidates for the same request; `first` is the one read earlier. */
function mergeCandidates(first: UsageCandidate, second: UsageCandidate) {
  const bestModel = second.modelQuality > first.modelQuality ? second : first;
  const bestTime =
    second.timestampQuality > first.timestampQuality ||
    (second.timestampQuality === first.timestampQuality &&
      second.record.timestampMs < first.record.timestampMs)
      ? second
      : first;
  return {
    record: {
      ...first.record,
      model: bestModel.record.model,
      timestampMs: bestTime.record.timestampMs,
      totals: maxUsageTotals(first.record.totals, second.record.totals),
    },
    modelQuality: bestModel.modelQuality,
    timestampQuality: bestTime.timestampQuality,
  };
}

const sameKeys = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((key, index) => key === b[index]);

// A row folds into an earlier one with the same keys only when it can never supply the model, so
// `resolveCandidates` returns what it would for the raw rows, whatever other databases add.
function foldDatabase(
  candidates: readonly UsageCandidate[],
  models: ReadonlyMap<number, string | null>,
) {
  const kept: UsageCandidate[] = [];
  const latestByFirstKey = new Map<string, number>();
  // Folding keeps the earlier time of two rows, but retention goes by the latest one.
  let latestTimestampMs: number | null = null;
  for (const candidate of candidates) {
    latestTimestampMs = Math.max(latestTimestampMs ?? -Infinity, candidate.record.timestampMs);
    const firstKey = candidate.keys[0];
    const index = firstKey === undefined ? undefined : latestByFirstKey.get(firstKey);
    const earlier = index === undefined ? undefined : kept[index];
    if (
      index !== undefined &&
      earlier !== undefined &&
      (earlier.modelQuality === 4 ||
        (earlier.modelId === candidate.modelId &&
          earlier.modelQuality >= candidate.modelQuality)) &&
      sameKeys(earlier.keys, candidate.keys)
    ) {
      kept[index] = { ...earlier, ...mergeCandidates(earlier, candidate) };
      continue;
    }
    if (firstKey !== undefined) latestByFirstKey.set(firstKey, kept.length);
    kept.push(candidate);
  }
  return { candidates: kept, models, latestTimestampMs };
}

export interface AntigravityParsedSource {
  readonly candidates: readonly UsageCandidate[];
  readonly models: ReadonlyMap<number, string | null>;
  readonly latestTimestampMs: number | null;
  readonly isTranscript?: true;
}

export type AntigravityDatabaseData = AntigravityParsedSource | null;

const TRANSCRIPT_FILE_NAMES = ["transcript.jsonl", "transcript_full.jsonl"] as const;
const TRANSCRIPT_READ_CHUNK_BYTES = 256 * 1024;
const TRANSCRIPT_STREAMING_THRESHOLD_BYTES = 1024 * 1024;
const TRANSCRIPT_TOKENS_MARKER = Buffer.from("_tokens");
const NEWLINE_BYTE = 0x0a;
const CARRIAGE_RETURN_BYTE = 0x0d;
const TRANSCRIPT_STEP_TYPES: ReadonlySet<string> = new Set(["PLANNER_RESPONSE", "CHECKPOINT"]);
const TRANSCRIPT_SELECTED_FIELDS: ReadonlySet<string> = new Set([
  "type",
  "step_index",
  "created_at",
  "model",
  "response_id",
  "input_tokens",
  "cache_read_tokens",
  "cache_creation_tokens",
  "output_tokens",
  "reasoning_tokens",
]);

const selectTranscriptField = (path: ReadonlyArray<string | number | null>): boolean =>
  path.length === 0 ||
  (path.length === 1 && typeof path[0] === "string" && TRANSCRIPT_SELECTED_FIELDS.has(path[0]));

const isNonNegativeSafeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const nonNegativeInt = (value: unknown): number => (isNonNegativeSafeInt(value) ? value : 0);

const errorCode = (cause: unknown): unknown =>
  typeof cause === "object" && cause !== null && "code" in cause
    ? (cause as { readonly code?: unknown }).code
    : undefined;

export function antigravityBrainDirectoryFor(pathService: Path.Path, root: string): string {
  return pathService.basename(root) === "conversations"
    ? pathService.join(pathService.dirname(root), "brain")
    : pathService.join(root, "brain");
}

const readBrainTranscript = Effect.fn("readBrainTranscript")(function* (
  filePath: string,
  sessionId: string,
  fallbackTimestamp: number,
  previousFallbackTimestamps?: ReadonlyMap<string, number>,
) {
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () =>
        NodeFSP.open(filePath, NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0)),
      catch: (cause) => new AntigravityDatabaseDecodeError({ path: filePath, cause }),
    }),
    (handle) =>
      Effect.gen(function* () {
        const candidates: UsageCandidate[] = [];
        const seenBaseKeys = new Map<string, number>();
        let latestTimestampMs: number | null = null;

        const recordObject = (raw: unknown) => {
          if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return;
          const obj = raw as Record<string, unknown>;
          if (typeof obj["type"] !== "string" || !TRANSCRIPT_STEP_TYPES.has(obj["type"])) return;
          const uncachedInputTokens = nonNegativeInt(obj["input_tokens"]);
          const cachedInputTokens = nonNegativeInt(obj["cache_read_tokens"]);
          const cacheCreationTokens = nonNegativeInt(obj["cache_creation_tokens"]);
          const outputTokens = nonNegativeInt(obj["output_tokens"]);
          const reasoningTokens = Math.min(outputTokens, nonNegativeInt(obj["reasoning_tokens"]));
          if (uncachedInputTokens + cachedInputTokens + cacheCreationTokens + outputTokens === 0) {
            return;
          }
          const parsedTime =
            typeof obj["created_at"] === "string" ? Date.parse(obj["created_at"]) : Number.NaN;
          const hasTimestamp = Number.isFinite(parsedTime) && parsedTime > 0;
          const rawModel = typeof obj["model"] === "string" ? modelName(obj["model"].trim()) : "";
          const model = rawModel && !/^model[_-]/.test(rawModel) ? rawModel : "";
          const modelQuality = isConcreteModel(model) ? 4 : model ? 1 : 0;
          const rawResponseId =
            typeof obj["response_id"] === "string" ? obj["response_id"].trim() : "";
          let keys: readonly string[];
          let dedupeKey: string;
          if (rawResponseId.length > 0) {
            keys = ANTIGRAVITY_KEY_FIELDS.map((field) => `antigravity:${field}:${rawResponseId}`);
            dedupeKey = keys[0]!;
          } else {
            const stepPart = isNonNegativeSafeInt(obj["step_index"])
              ? String(obj["step_index"])
              : "x";
            const baseKey = `antigravity:transcript:${sessionId}:${stepPart}:${hasTimestamp ? parsedTime : "fallback"}:${uncachedInputTokens}:${cachedInputTokens}:${outputTokens}`;
            const occurrence = seenBaseKeys.get(baseKey) ?? 0;
            seenBaseKeys.set(baseKey, occurrence + 1);
            const syntheticKey = occurrence === 0 ? baseKey : `${baseKey}:${occurrence}`;
            keys = [syntheticKey];
            dedupeKey = syntheticKey;
          }
          const timestampMs = hasTimestamp
            ? parsedTime
            : (previousFallbackTimestamps?.get(dedupeKey) ?? fallbackTimestamp);
          latestTimestampMs = Math.max(latestTimestampMs ?? -Infinity, timestampMs);
          candidates.push({
            record: {
              provider: "antigravity",
              sessionId,
              timestampMs,
              model,
              totals: {
                uncachedInputTokens,
                cachedInputTokens,
                cacheCreationTokens,
                outputTokens,
                reasoningTokens,
              },
              reportedCostUsd: null,
              speed: "standard",
              dedupeKey,
            },
            modelId: 0,
            modelQuality,
            keys,
            timestampQuality: hasTimestamp ? 2 : 0,
          });
        };

        const parseSmallLine = (lineBuffer: Buffer) => {
          if (!lineBuffer.includes(TRANSCRIPT_TOKENS_MARKER)) return;
          const content =
            lineBuffer.length > 0 && lineBuffer[lineBuffer.length - 1] === CARRIAGE_RETURN_BYTE
              ? lineBuffer.subarray(0, -1)
              : lineBuffer;
          if (content.length === 0) return;
          try {
            recordObject(JSON.parse(content.toString("utf8")));
          } catch {
            // Skip malformed or partially flushed lines without discarding earlier calls.
          }
        };

        let pendingChunks: Buffer[] = [];
        let pendingBytes = 0;
        let streaming: ReturnType<typeof createTranscriptJsonReader> | undefined;
        let decoder: NodeStringDecoder.StringDecoder | undefined;
        let streamingFailed = false;

        const append = (segment: Buffer) => {
          if (streamingFailed) return;
          if (!streaming && pendingBytes + segment.length <= TRANSCRIPT_STREAMING_THRESHOLD_BYTES) {
            if (segment.length > 0) pendingChunks.push(Buffer.from(segment));
            pendingBytes += segment.length;
            return;
          }
          if (!streaming) {
            streaming = createTranscriptJsonReader(() => {}, selectTranscriptField, {
              maxDepth: Infinity,
            });
            decoder = new NodeStringDecoder.StringDecoder("utf8");
            try {
              for (const pending of pendingChunks) streaming.write(decoder.write(pending));
            } catch {
              streamingFailed = true;
            }
            pendingChunks = [];
            pendingBytes = 0;
            if (streamingFailed) return;
          }
          try {
            streaming.write(decoder!.write(segment));
          } catch {
            streamingFailed = true;
          }
        };

        const finishLine = () => {
          if (streaming) {
            if (!streamingFailed) {
              try {
                streaming.write(decoder!.end());
                recordObject(streaming.finish());
              } catch {}
            }
          } else if (pendingBytes > 0) {
            const line =
              pendingChunks.length === 1
                ? pendingChunks[0]!
                : Buffer.concat(pendingChunks, pendingBytes);
            parseSmallLine(line);
          }
          pendingChunks = [];
          pendingBytes = 0;
          streaming = undefined;
          decoder = undefined;
          streamingFailed = false;
        };

        const buffer = Buffer.allocUnsafe(TRANSCRIPT_READ_CHUNK_BYTES);
        let position = 0;
        while (true) {
          const { bytesRead } = yield* Effect.tryPromise({
            try: () => handle.read(buffer, 0, buffer.length, position),
            catch: (cause) => new AntigravityDatabaseDecodeError({ path: filePath, cause }),
          });
          if (bytesRead === 0) break;
          position += bytesRead;
          const chunk = buffer.subarray(0, bytesRead);
          let lineStart = 0;
          while (lineStart < chunk.length) {
            const newlineIndex = chunk.indexOf(NEWLINE_BYTE, lineStart);
            if (newlineIndex === -1) {
              append(chunk.subarray(lineStart));
              break;
            }
            if (!streaming && pendingBytes === 0) {
              parseSmallLine(chunk.subarray(lineStart, newlineIndex));
            } else {
              append(chunk.subarray(lineStart, newlineIndex));
              finishLine();
            }
            lineStart = newlineIndex + 1;
          }
          yield* Effect.yieldNow;
        }
        finishLine();
        return {
          candidates,
          models: new Map<number, string | null>(),
          latestTimestampMs,
          isTranscript: true as const,
        };
      }),
    (handle) => Effect.promise(() => handle.close().catch(() => undefined)),
  );
});

export interface CachedDatabase {
  readonly fingerprint: string;
  readonly data: AntigravityDatabaseData;
}

export interface AntigravityUsageFile {
  readonly root: string;
  readonly path: string;
  readonly records: readonly UsageRecord[];
}

export interface AntigravityResolvedSnapshot {
  readonly rootsKey: string;
  readonly signature: string;
  readonly files: readonly AntigravityUsageFile[];
  readonly errors: readonly string[];
  readonly existingDirs: ReadonlySet<string>;
}

interface AntigravityProvisionalResolution {
  readonly inputs: readonly NonNullable<AntigravityDatabaseData>[];
  readonly records: readonly (readonly UsageRecord[])[];
}

export interface AntigravityUsageCache {
  readonly databases: Map<string, CachedDatabase>;
  /** Canonical targets for symlinked `<dataRoot>/brain` folders so `fromMemory` reads match disk cache keys. */
  readonly brainRoots: Map<string, string>;
  resolved: AntigravityResolvedSnapshot | undefined;
  /** Transient warm-restart resolution staged until the next exact scan; never persisted or treated as fresh. */
  provisional: AntigravityProvisionalResolution | undefined;
  lastScannedAtMs: number;
  dirty: boolean;
}

/** Fingerprint canonical DB/WAL paths by size, mtime and ctime; WAL holds new rows, and ctime catches restored mtimes. */
export const makeAntigravityUsageCache = (): AntigravityUsageCache => ({
  databases: new Map(),
  brainRoots: new Map(),
  resolved: undefined,
  provisional: undefined,
  lastScannedAtMs: 0,
  dirty: false,
});

export const ANTIGRAVITY_CACHE_FILE_NAME = "usage-antigravity-cache-v1.json";
const ANTIGRAVITY_CACHE_VERSION = 5 as const;
// Versions 3 and 4 remain readable on upgrade so cached deleted databases stay counted.
const ANTIGRAVITY_FOLDED_DB_CACHE_VERSION = 4 as const;
const ANTIGRAVITY_UNFOLDED_CACHE_VERSION = 3 as const;

type SerializedCandidateKeys = readonly [mask: number, sharedId: string] | readonly string[];

type SerializedCandidate = readonly [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null | 0,
  modelId: number,
  modelQuality: number,
  timestampQuality: number,
  keys: SerializedCandidateKeys,
];

const unpackCandidateKeys = (mask: number, sharedId: string) =>
  ANTIGRAVITY_KEY_FIELDS.flatMap((field, bit) =>
    (mask & (1 << bit)) === 0 ? [] : [`antigravity:${field}:${sharedId}`],
  );

function encodeCandidateKeys(keys: readonly string[]): SerializedCandidateKeys {
  const firstKey = keys[0];
  if (firstKey === undefined) return keys;
  const sharedId = firstKey.slice(firstKey.indexOf(":", "antigravity:".length) + 1);
  let mask = 0;
  let matched = 0;
  for (const [bit, field] of ANTIGRAVITY_KEY_FIELDS.entries()) {
    if (keys[matched] !== `antigravity:${field}:${sharedId}`) continue;
    mask |= 1 << bit;
    matched += 1;
  }
  return matched === keys.length ? [mask, sharedId] : keys;
}

function decodeCandidateKeys(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const [mask, sharedId] = raw as readonly unknown[];
  if (raw.length === 2 && typeof mask === "number" && typeof sharedId === "string") {
    return Number.isInteger(mask) && mask >= 1 && mask <= 7
      ? unpackCandidateKeys(mask, sharedId)
      : undefined;
  }
  return raw.every((key): key is string => typeof key === "string") ? raw : undefined;
}

interface SerializedDatabaseEntry {
  readonly f: string;
  readonly n?: true;
  readonly s?: true;
  readonly t?: number | null;
  readonly m?: readonly (readonly [number, number | null])[];
  readonly c?: readonly SerializedCandidate[];
}

export function encodeAntigravityUsageCache(cache: AntigravityUsageCache): string {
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
  const databases: Record<string, SerializedDatabaseEntry> = {};
  for (const [canonical, entry] of cache.databases) {
    if (entry.data === null) {
      databases[canonical] = { f: entry.fingerprint, n: true };
      continue;
    }
    const models: Array<readonly [number, number | null]> = [];
    for (const [id, model] of entry.data.models) {
      models.push([id, model === null ? null : intern(model)]);
    }
    databases[canonical] = {
      f: entry.fingerprint,
      ...(entry.data.isTranscript ? { s: true as const } : {}),
      t: entry.data.latestTimestampMs,
      m: models,
      c: entry.data.candidates.map((candidate) => [
        candidate.record.timestampMs,
        intern(candidate.record.model),
        intern(candidate.record.sessionId),
        candidate.record.totals.uncachedInputTokens,
        candidate.record.totals.cachedInputTokens,
        candidate.record.totals.cacheCreationTokens,
        candidate.record.totals.outputTokens,
        candidate.record.totals.reasoningTokens,
        candidate.keys.length > 0 && candidate.record.dedupeKey === candidate.keys[0]
          ? 0
          : candidate.record.dedupeKey,
        candidate.modelId,
        candidate.modelQuality,
        candidate.timestampQuality,
        encodeCandidateKeys(candidate.keys),
      ]),
    };
  }
  const brainRoots =
    cache.brainRoots.size > 0 ? Object.fromEntries(cache.brainRoots.entries()) : undefined;
  return JSON.stringify({
    version: ANTIGRAVITY_CACHE_VERSION,
    strings,
    databases,
    ...(brainRoots === undefined ? {} : { brainRoots }),
  });
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function decodeAntigravityUsageCacheDocument(document: unknown): {
  readonly databases: Map<string, CachedDatabase>;
  readonly brainRoots: Map<string, string>;
} {
  const databases = new Map<string, CachedDatabase>();
  const brainRoots = new Map<string, string>();
  if (typeof document !== "object" || document === null) return { databases, brainRoots };
  const root = document as {
    readonly version?: unknown;
    readonly strings?: unknown;
    readonly databases?: unknown;
    readonly brainRoots?: unknown;
  };
  const strings = root.strings;
  if (
    (root.version !== ANTIGRAVITY_CACHE_VERSION &&
      root.version !== ANTIGRAVITY_FOLDED_DB_CACHE_VERSION &&
      root.version !== ANTIGRAVITY_UNFOLDED_CACHE_VERSION) ||
    !Array.isArray(strings) ||
    !strings.every((value): value is string => typeof value === "string") ||
    typeof root.databases !== "object" ||
    root.databases === null
  ) {
    return { databases, brainRoots };
  }
  if (
    root.version === ANTIGRAVITY_CACHE_VERSION &&
    typeof root.brainRoots === "object" &&
    root.brainRoots !== null &&
    !Array.isArray(root.brainRoots)
  ) {
    for (const [alias, canonical] of Object.entries(root.brainRoots as Record<string, unknown>)) {
      if (typeof canonical === "string" && canonical.length > 0 && alias !== canonical) {
        brainRoots.set(alias, canonical);
      }
    }
  }
  const stringAt = (index: unknown): string | undefined =>
    typeof index === "number" ? strings[index] : undefined;

  for (const [canonical, raw] of Object.entries(root.databases as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Partial<SerializedDatabaseEntry>;
    if (typeof entry.f !== "string") continue;
    if (entry.n === true) {
      databases.set(canonical, { fingerprint: entry.f, data: null });
      continue;
    }
    if (entry.s !== undefined && entry.s !== true) continue;
    const isTranscript = root.version === ANTIGRAVITY_CACHE_VERSION && entry.s === true;
    if (!Array.isArray(entry.m) || !Array.isArray(entry.c)) continue;
    const unfolded = root.version === ANTIGRAVITY_UNFOLDED_CACHE_VERSION;
    const latestTimestampMs = entry.t;
    if (!unfolded && latestTimestampMs !== null && !isFiniteNumber(latestTimestampMs)) continue;
    const models = new Map<number, string | null>();
    let valid = true;
    for (const row of entry.m) {
      if (!Array.isArray(row) || row.length !== 2 || !isFiniteNumber(row[0])) {
        valid = false;
        break;
      }
      const value = row[1] === null ? null : stringAt(row[1]);
      if (row[1] !== null && value === undefined) {
        valid = false;
        break;
      }
      models.set(row[0], value ?? null);
    }
    if (!valid) continue;
    const candidates: UsageCandidate[] = [];
    for (const row of entry.c) {
      if (!Array.isArray(row) || row.length !== 13) {
        valid = false;
        break;
      }
      const [
        timestampMs,
        modelIndex,
        sessionIndex,
        uncachedInputTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens,
        rawDedupeKey,
        modelId,
        modelQuality,
        timestampQuality,
        rawKeys,
      ] = row as readonly unknown[];
      const model = stringAt(modelIndex);
      const sessionId = stringAt(sessionIndex);
      const keys = decodeCandidateKeys(rawKeys);
      const dedupeKey =
        rawDedupeKey === 0
          ? keys?.[0]
          : rawDedupeKey === null || typeof rawDedupeKey === "string"
            ? rawDedupeKey
            : undefined;
      if (
        !isFiniteNumber(timestampMs) ||
        model === undefined ||
        sessionId === undefined ||
        !isNonNegativeSafeInt(uncachedInputTokens) ||
        !isNonNegativeSafeInt(cachedInputTokens) ||
        !isNonNegativeSafeInt(cacheCreationTokens) ||
        !isNonNegativeSafeInt(outputTokens) ||
        !isNonNegativeSafeInt(reasoningTokens) ||
        dedupeKey === undefined ||
        !isNonNegativeSafeInt(modelId) ||
        !isNonNegativeSafeInt(modelQuality) ||
        !isNonNegativeSafeInt(timestampQuality) ||
        keys === undefined
      ) {
        valid = false;
        break;
      }
      candidates.push({
        record: {
          provider: "antigravity",
          sessionId,
          timestampMs,
          model,
          totals: {
            uncachedInputTokens,
            cachedInputTokens,
            cacheCreationTokens,
            outputTokens,
            reasoningTokens,
          },
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey,
        },
        modelId,
        modelQuality,
        keys,
        timestampQuality,
      });
    }
    if (!valid) continue;
    databases.set(canonical, {
      fingerprint: entry.f,
      data: isTranscript
        ? { candidates, models, latestTimestampMs: latestTimestampMs ?? null, isTranscript: true }
        : unfolded || latestTimestampMs === undefined
          ? foldDatabase(candidates, models)
          : { candidates, models, latestTimestampMs },
    });
  }
  return { databases, brainRoots };
}

export function decodeAntigravityUsageCache(document: unknown): Map<string, CachedDatabase> {
  return decodeAntigravityUsageCacheDocument(document).databases;
}

export function loadAntigravityUsageCache(cache: AntigravityUsageCache, document: unknown): void {
  const decoded = decodeAntigravityUsageCacheDocument(document);
  for (const [canonical, entry] of decoded.databases) {
    cache.databases.set(canonical, entry);
  }
  for (const [alias, canonical] of decoded.brainRoots) {
    cache.brainRoots.set(alias, canonical);
  }
}

const tokenSignature = (totals: UsageTokenTotals) =>
  `${totals.uncachedInputTokens}:${totals.cachedInputTokens}:${totals.outputTokens}`;

const resolveCandidates = Effect.fn("readAntigravityUsage.resolveCandidates")(function* (
  pending: ReadonlyArray<{
    readonly root: string;
    readonly path: string;
    readonly data: NonNullable<AntigravityDatabaseData>;
  }>,
) {
  const models = new Map<number, string | null>();
  for (const { data } of pending) {
    if (data.isTranscript) continue;
    for (const [id, model] of data.models) rememberModel(models, id, model);
  }
  const files: Array<{ root: string; path: string; records: UsageRecord[] }> = pending.map(
    ({ root, path }) => ({ root, path, records: [] }),
  );
  const identities = new Map<string, number>();
  const groups: Array<
    UsageCandidate & { parent: number; size: number; owner: number; fileIndex: number }
  > = [];
  const find = (index: number): number => {
    let root = index;
    while (groups[root]!.parent !== root) root = groups[root]!.parent;
    while (index !== root) {
      const parent = groups[index]!.parent;
      groups[index]!.parent = root;
      index = parent;
    }
    return root;
  };
  const merge = (left: number, right: number): number => {
    let a = find(left);
    let b = find(right);
    if (a === b) return a;
    if (groups[a]!.size < groups[b]!.size) [a, b] = [b, a];
    const target = groups[a]!;
    const source = groups[b]!;
    const [first, second] = target.owner < source.owner ? [target, source] : [source, target];
    Object.assign(target, mergeCandidates(first, second), {
      owner: first.owner,
      fileIndex: first.fileIndex,
    });
    target.size += source.size;
    source.parent = a;
    return a;
  };
  const append = (candidate: UsageCandidate, fileIndex: number): number => {
    const index = groups.length;
    groups.push({ ...candidate, parent: index, size: 1, owner: index, fileIndex });
    for (const key of candidate.keys) {
      const existing = identities.get(key);
      if (existing !== undefined) merge(index, existing);
      identities.set(key, index);
    }
    return index;
  };
  const dbMembersBySession = new Map<string, number[]>();
  for (const [fileIndex, { data }] of pending.entries()) {
    if (data.isTranscript) continue;
    for (const [index, candidate] of data.candidates.entries()) {
      const learned = models.get(candidate.modelId);
      const fallback = learned === null ? undefined : MODEL_IDS[candidate.modelId];
      const model =
        (candidate.modelQuality === 4 ? candidate.record.model : "") ||
        learned ||
        fallback ||
        candidate.record.model ||
        (candidate.modelId > 0 ? `antigravity-model-${candidate.modelId}` : "antigravity-unknown");
      const groupIndex = append(
        {
          ...candidate,
          record: { ...candidate.record, model },
          modelQuality:
            candidate.modelQuality === 4 ? 4 : learned ? 3 : fallback ? 2 : candidate.modelQuality,
        },
        fileIndex,
      );
      const sessionId = candidate.record.sessionId;
      let members = dbMembersBySession.get(sessionId);
      if (members === undefined) {
        members = [];
        dbMembersBySession.set(sessionId, members);
      }
      members.push(groupIndex);
      if (index % 256 === 255) yield* Effect.yieldNow;
    }
  }

  const dbIdentities = new Set(identities.keys());
  const dbRootsBySession = new Map<string, readonly number[]>();
  for (const [sessionId, memberIndices] of dbMembersBySession) {
    const uniqueRoots = new Set<number>();
    for (const memberIndex of memberIndices) uniqueRoots.add(find(memberIndex));
    dbRootsBySession.set(sessionId, [...uniqueRoots]);
  }

  // Keep `.db` records authoritative (preserving reasoningTokens, retries, and model IDs).
  // For each brain transcript, match exact DB request keys first, then pair equal token signatures
  // by closest valid timestamp and compatible model before falling back to reverse file order.
  const isProviderKey = (key: string) => !key.startsWith("antigravity:transcript:");
  const matchBaseModel = (model: string): string | undefined => {
    if (!model || model === "antigravity-unknown" || model.startsWith("antigravity-model-")) {
      return undefined;
    }
    return antigravityRateModel(model).replace(/-(?:xhigh|minimal)$/, "");
  };
  const modelsCompatible = (a: string | undefined, b: string | undefined): boolean =>
    a === undefined || b === undefined || a === b;
  for (const [fileIndex, { data }] of pending.entries()) {
    if (!data.isTranscript || data.candidates.length === 0) continue;
    const sessionId = data.candidates[0]!.record.sessionId;
    const sessionDbRoots = dbRootsBySession.get(sessionId);
    const availableRoots =
      sessionDbRoots === undefined ? undefined : new Set<number>(sessionDbRoots);

    const matched = new Uint8Array(data.candidates.length);
    for (let index = data.candidates.length - 1; index >= 0; index -= 1) {
      const candidate = data.candidates[index]!;
      let dbGroup: number | undefined;
      for (const key of candidate.keys) {
        if (!dbIdentities.has(key)) continue;
        const existing = identities.get(key);
        if (existing !== undefined) {
          dbGroup = find(existing);
          break;
        }
      }
      if (dbGroup !== undefined) {
        matched[index] = 1;
        availableRoots?.delete(dbGroup);
      }
    }

    const matchedProviderKeys = new Set<string>();
    if (availableRoots !== undefined && availableRoots.size > 0) {
      interface UnmatchedDbGroup {
        readonly keyed: boolean;
        readonly timestampMs: number;
        readonly hasTimestamp: boolean;
        readonly model: string | undefined;
        used: boolean;
      }
      const dbBySig = new Map<string, UnmatchedDbGroup[]>();
      for (const rootIndex of availableRoots) {
        const group = groups[rootIndex]!;
        const sig = tokenSignature(group.record.totals);
        let bucket = dbBySig.get(sig);
        if (bucket === undefined) {
          bucket = [];
          dbBySig.set(sig, bucket);
        }
        bucket.push({
          keyed: group.keys.length > 0,
          timestampMs: group.record.timestampMs,
          hasTimestamp: group.timestampQuality > 0,
          model: matchBaseModel(group.record.model),
          used: false,
        });
      }

      const txSigs: Array<string | undefined> = Array.from({ length: data.candidates.length });
      const txProviderKeys: Array<readonly string[] | undefined> = Array.from({
        length: data.candidates.length,
      });
      const txModels: Array<string | undefined> = Array.from({ length: data.candidates.length });
      const timedPairs: Array<{
        readonly candidateIndex: number;
        readonly dbEntry: UnmatchedDbGroup;
        readonly timeDelta: number;
        readonly modelCompatible: boolean;
      }> = [];

      for (let index = 0; index < data.candidates.length; index += 1) {
        if (matched[index] === 1) continue;
        const candidate = data.candidates[index]!;
        const sig = tokenSignature(candidate.record.totals);
        const bucket = dbBySig.get(sig);
        if (bucket === undefined) continue;
        const providerKeys = candidate.keys.filter(isProviderKey);
        const candidateModel = matchBaseModel(candidate.record.model);
        txSigs[index] = sig;
        txProviderKeys[index] = providerKeys;
        txModels[index] = candidateModel;
        if (candidate.timestampQuality === 0) continue;
        for (const dbEntry of bucket) {
          if (!dbEntry.hasTimestamp) continue;
          if (providerKeys.length > 0 && dbEntry.keyed) continue;
          timedPairs.push({
            candidateIndex: index,
            dbEntry,
            timeDelta: Math.abs(candidate.record.timestampMs - dbEntry.timestampMs),
            modelCompatible: modelsCompatible(candidateModel, dbEntry.model),
          });
        }
      }

      // Prefer closest valid timestamp pairs (breaking ties by model compatibility, keyed DB row,
      // then later entry). Model compatibility stays a soft preference because Antigravity logs
      // some worker/effort models under different aliases in transcripts vs. SQLite.
      timedPairs.sort(
        (a, b) =>
          a.timeDelta - b.timeDelta ||
          Number(b.modelCompatible) - Number(a.modelCompatible) ||
          Number(b.dbEntry.keyed) - Number(a.dbEntry.keyed) ||
          b.candidateIndex - a.candidateIndex,
      );
      for (const pair of timedPairs) {
        if (matched[pair.candidateIndex] === 1 || pair.dbEntry.used) continue;
        const providerKeys = txProviderKeys[pair.candidateIndex]!;
        if (providerKeys.some((key) => matchedProviderKeys.has(key))) {
          matched[pair.candidateIndex] = 1;
          continue;
        }
        pair.dbEntry.used = true;
        matched[pair.candidateIndex] = 1;
        for (const key of providerKeys) matchedProviderKeys.add(key);
      }

      for (const requireCompatibleModel of [true, false]) {
        for (let index = data.candidates.length - 1; index >= 0; index -= 1) {
          if (matched[index] === 1) continue;
          const sig = txSigs[index];
          if (sig === undefined) continue;
          const bucket = dbBySig.get(sig)!;
          const providerKeys = txProviderKeys[index]!;
          const candidateModel = txModels[index];
          const acceptsModel = (entry: UnmatchedDbGroup) =>
            !requireCompatibleModel || modelsCompatible(candidateModel, entry.model);
          // A keyed transcript call that missed exact matching must not be dropped against a
          // differently-keyed DB row (such as an omitted retry); it can only match a keyless DB row.
          if (providerKeys.length > 0) {
            if (providerKeys.some((key) => matchedProviderKeys.has(key))) {
              matched[index] = 1;
              continue;
            }
            const dbEntry = bucket.find(
              (entry) => !entry.used && !entry.keyed && acceptsModel(entry),
            );
            if (dbEntry !== undefined) {
              dbEntry.used = true;
              matched[index] = 1;
              for (const key of providerKeys) matchedProviderKeys.add(key);
            }
            continue;
          }
          const dbEntry =
            bucket.find((entry) => !entry.used && entry.keyed && acceptsModel(entry)) ??
            bucket.find((entry) => !entry.used && !entry.keyed && acceptsModel(entry));
          if (dbEntry !== undefined) {
            dbEntry.used = true;
            matched[index] = 1;
          }
        }
      }
    }

    for (let index = 0; index < data.candidates.length; index += 1) {
      if (matched[index] === 1) continue;
      const candidate = data.candidates[index]!;
      if (
        matchedProviderKeys.size > 0 &&
        candidate.keys.some((key) => matchedProviderKeys.has(key))
      ) {
        continue;
      }
      const model = candidate.record.model || "antigravity-unknown";
      append(
        {
          ...candidate,
          record: { ...candidate.record, model },
        },
        fileIndex,
      );
      if (index % 256 === 255) yield* Effect.yieldNow;
    }
  }

  for (const [index, group] of groups.entries()) {
    if (group.parent === index) {
      files[group.fileIndex]!.records.push(withRateModel(group.record));
    }
  }
  return files as readonly AntigravityUsageFile[];
});

// `resolveCandidates` computes records solely from the ordered `data` objects; only root/path vary.
function reuseProvisionalResolution(
  provisional: AntigravityProvisionalResolution | undefined,
  pending: ReadonlyArray<{
    readonly root: string;
    readonly path: string;
    readonly data: NonNullable<AntigravityDatabaseData>;
  }>,
): readonly AntigravityUsageFile[] | undefined {
  if (provisional === undefined || provisional.inputs.length !== pending.length) return undefined;
  for (let index = 0; index < pending.length; index += 1) {
    if (provisional.inputs[index] !== pending[index]!.data) return undefined;
  }
  return pending.map(({ root, path }, index) => ({
    root,
    path,
    records: provisional.records[index]!,
  }));
}

function filterFilesBySinceMs(
  files: readonly AntigravityUsageFile[],
  sinceMs: number,
): readonly AntigravityUsageFile[] {
  if (sinceMs <= 0) return files;
  return files.map((file) => ({
    root: file.root,
    path: file.path,
    records: file.records.filter((record) => record.timestampMs >= sinceMs),
  }));
}

interface DiscoveredDb {
  readonly root: string;
  readonly path: string;
  readonly canonical: string;
}

interface StattedDb extends DiscoveredDb {
  readonly fingerprint: string | null;
  readonly mtimeMs: number;
}

async function statDatabases(discovered: readonly DiscoveredDb[]): Promise<readonly StattedDb[]> {
  const results: Array<StattedDb | undefined> = Array.from({ length: discovered.length });
  const queue = discovered.entries();
  const worker = async (): Promise<void> => {
    for (const [index, item] of queue) {
      try {
        const stat = await statFile(item.path);
        const mainPart = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        let walPart = "-";
        try {
          const wal = await statFile(`${item.path}-wal`);
          // Our own read-only open creates an empty WAL; it holds no commits, so match a missing one.
          if (wal.size > 0) walPart = `${wal.size}:${wal.mtimeMs}:${wal.ctimeMs}`;
        } catch {}
        results[index] = {
          ...item,
          fingerprint: `${mainPart}/${walPart}`,
          mtimeMs: stat.mtimeMs,
        };
      } catch {
        results[index] = { ...item, fingerprint: null, mtimeMs: 0 };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, discovered.length) }, worker));
  return results as readonly StattedDb[];
}

interface DiscoveredTranscript {
  readonly root: string;
  readonly path: string;
  readonly canonical: string;
  readonly sessionId: string;
  readonly fingerprint: string;
  readonly mtimeMs: number;
}

async function probeBrainSessions(
  pathService: Path.Path,
  root: string,
  brainDir: string,
  canonicalBrainDir: string,
  sessionIds: readonly string[],
): Promise<{
  readonly found: readonly DiscoveredTranscript[];
  readonly errors: readonly string[];
}> {
  const picked: Array<DiscoveredTranscript | undefined> = Array.from({ length: sessionIds.length });
  const errors: string[] = [];
  const queue = sessionIds.entries();
  const worker = async (): Promise<void> => {
    for (const [index, sessionId] of queue) {
      const systemDir = pathService.join(brainDir, sessionId, ".system_generated");
      try {
        const systemStat = await lstatFile(systemDir);
        if (systemStat.isSymbolicLink() || !systemStat.isDirectory()) continue;
      } catch (cause) {
        const code = errorCode(cause);
        if (code !== "ENOENT" && code !== "ENOTDIR") errors.push(systemDir);
        continue;
      }
      const logsDir = pathService.join(systemDir, "logs");
      try {
        const logsStat = await lstatFile(logsDir);
        if (logsStat.isSymbolicLink() || !logsStat.isDirectory()) continue;
      } catch (cause) {
        const code = errorCode(cause);
        if (code !== "ENOENT" && code !== "ENOTDIR") errors.push(logsDir);
        continue;
      }
      const canonicalLogsDir = pathService.join(
        canonicalBrainDir,
        sessionId,
        ".system_generated",
        "logs",
      );
      for (const fileName of TRANSCRIPT_FILE_NAMES) {
        const candidatePath = pathService.join(logsDir, fileName);
        try {
          const stat = await lstatFile(candidatePath);
          // Reject symlinks or directories and still fall back to the next candidate filename.
          if (stat.isSymbolicLink() || !stat.isFile()) continue;
          picked[index] = {
            root,
            path: candidatePath,
            canonical: pathService.join(canonicalLogsDir, fileName),
            sessionId,
            fingerprint: `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`,
            mtimeMs: stat.mtimeMs,
          };
          break;
        } catch (cause) {
          const code = errorCode(cause);
          if (code !== "ENOENT" && code !== "ENOTDIR") errors.push(candidatePath);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, sessionIds.length) }, worker));
  return {
    found: picked.filter((item): item is DiscoveredTranscript => item !== undefined),
    errors,
  };
}

const isWithin = (pathService: Path.Path, filePath: string, root: string) => {
  const relative = pathService.relative(root, filePath);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${pathService.sep}`) &&
    !pathService.isAbsolute(relative)
  );
};

const compareSegments = (a: readonly string[], b: readonly string[]) => {
  const min = Math.min(a.length, b.length);
  for (let index = 0; index < min; index += 1) {
    const cmp = a[index]!.localeCompare(b[index]!);
    if (cmp !== 0) return cmp;
  }
  return a.length - b.length;
};

export const readAntigravityUsageFromCache = Effect.fn("readAntigravityUsageFromCache")(function* (
  roots: readonly string[],
  sinceMs: number,
  cache: AntigravityUsageCache,
) {
  const pathService = yield* Path.Path;
  const rootsKey = roots.join("\0");
  if (cache.resolved?.rootsKey === rootsKey) {
    return {
      files: filterFilesBySinceMs(cache.resolved.files, sinceMs),
      errors: cache.resolved.errors,
      existingDirs: cache.resolved.existingDirs,
    };
  }
  // Build a provisional view from disk-loaded databases and brain transcripts without touching the filesystem.
  const pending: Array<{
    root: string;
    path: string;
    data: NonNullable<AntigravityDatabaseData>;
  }> = [];
  const existingDirs = new Set<string>();
  const visited = new Set<string>();
  for (const root of roots) {
    // Match readAntigravityUsage's depth-first entry-name walk order so equal-quality dedupe
    // tie-breaks assign the exact same owner model and session as a fresh disk scan.
    const withinRoot: Array<{ readonly canonical: string; readonly segments: readonly string[] }> =
      [];
    for (const [canonical, entry] of cache.databases) {
      if (entry.data?.isTranscript) continue;
      if (visited.has(canonical) || !isWithin(pathService, canonical, root)) continue;
      withinRoot.push({
        canonical,
        segments: pathService.relative(root, canonical).split(pathService.sep),
      });
    }
    withinRoot.sort((a, b) => compareSegments(a.segments, b.segments));
    for (const { canonical } of withinRoot) {
      visited.add(canonical);
      existingDirs.add(root);
      const entry = cache.databases.get(canonical);
      if (entry?.data !== null && entry?.data !== undefined) {
        pending.push({ root, path: canonical, data: entry.data });
      }
    }

    const brainDir = antigravityBrainDirectoryFor(pathService, root);
    const effectiveBrainDir = cache.brainRoots.get(brainDir) ?? brainDir;
    const withinBrain: Array<{ readonly canonical: string; readonly segments: readonly string[] }> =
      [];
    for (const [canonical, entry] of cache.databases) {
      if (!entry.data?.isTranscript || visited.has(canonical)) continue;
      const base = isWithin(pathService, canonical, effectiveBrainDir)
        ? effectiveBrainDir
        : effectiveBrainDir !== brainDir && isWithin(pathService, canonical, brainDir)
          ? brainDir
          : undefined;
      if (base === undefined) continue;
      withinBrain.push({
        canonical,
        segments: pathService.relative(base, canonical).split(pathService.sep),
      });
    }
    withinBrain.sort((a, b) => compareSegments(a.segments, b.segments));
    for (const { canonical } of withinBrain) {
      visited.add(canonical);
      existingDirs.add(root);
      const entry = cache.databases.get(canonical);
      if (entry?.data !== null && entry?.data !== undefined) {
        pending.push({ root, path: canonical, data: entry.data });
      }
    }
  }
  const reused = reuseProvisionalResolution(cache.provisional, pending);
  const files = reused ?? (yield* resolveCandidates(pending));
  if (reused === undefined && cache.resolved === undefined) {
    cache.provisional = {
      inputs: pending.map(({ data }) => data),
      records: files.map((file) => file.records),
    };
  }
  return {
    files: filterFilesBySinceMs(files, sinceMs),
    errors: [] as readonly string[],
    existingDirs,
  };
});

export const readAntigravityUsage = Effect.fn("readAntigravityUsage")(function* (
  conversationsDirectories: string | readonly string[],
  sinceMs: number,
  cache?: AntigravityUsageCache,
  retentionCutoffMs = 0,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const roots =
    typeof conversationsDirectories === "string"
      ? [conversationsDirectories]
      : conversationsDirectories;
  const rootsKey = roots.join("\0");
  const errors: string[] = [];
  const existingDirs = new Set<string>();
  const visited = new Set<string>();
  const visitedTranscriptLogDirs = new Set<string>();
  const discovered: DiscoveredDb[] = [];
  const discoveredTranscripts: DiscoveredTranscript[] = [];
  const canonicalRootByRoot = new Map<string, string>();
  const canonicalBrainByRoot = new Map<string, string>();
  const liveBrainDirs = new Set<string>();

  interface ListedEntry {
    readonly name: string;
    readonly isSymlink: boolean;
    readonly isDir: boolean;
    readonly isFile: boolean;
    readonly typeKnown: boolean;
  }

  const readDirEntries = (directory: string, reportNotDirError: boolean) =>
    Effect.promise(async (): Promise<ListedEntry[] | null> => {
      try {
        const dirents = await NodeFSP.readdir(directory, { withFileTypes: true });
        return dirents.map((entry) => {
          const isDir = entry.isDirectory();
          const isFile = entry.isFile();
          const typeKnown =
            isDir ||
            isFile ||
            entry.isFIFO() ||
            entry.isSocket() ||
            entry.isBlockDevice() ||
            entry.isCharacterDevice();
          return {
            name: entry.name,
            isSymlink: entry.isSymbolicLink(),
            isDir,
            isFile,
            typeKnown,
          };
        });
      } catch (cause: unknown) {
        const code = errorCode(cause);
        // If readdir({ withFileTypes: true }) raced with a vanishing child, fall back to a
        // names-only listing so per-entry lstat handles the race without dropping siblings.
        if (code === "ENOENT") {
          try {
            const names = await NodeFSP.readdir(directory);
            return names.map((name) => ({
              name,
              isSymlink: false,
              isDir: false,
              isFile: false,
              typeKnown: false,
            }));
          } catch (retryCause: unknown) {
            const retryCode = errorCode(retryCause);
            if (retryCode !== "ENOENT" && (reportNotDirError || retryCode !== "ENOTDIR")) {
              errors.push(directory);
            }
            return null;
          }
        }
        if (reportNotDirError || code !== "ENOTDIR") errors.push(directory);
        return null;
      }
    });

  const walk = Effect.fn("antigravityUsageReader.walk")(function* (
    directory: string,
    root: string,
    canonicalDirectory: string,
  ): Effect.fn.Return<void> {
    const entries = yield* readDirEntries(directory, true);
    if (entries === null) return;
    if (directory === root) existingDirs.add(root);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      // Like a directory listing's entry types: symlinks are neither files nor directories.
      if (entry.isSymlink) continue;
      const entryPath = pathService.join(directory, entry.name);
      let { isDir, isFile, typeKnown } = entry;
      if (!typeKnown) {
        const stat = yield* Effect.tryPromise({
          try: () => lstatFile(entryPath),
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));
        if (stat !== null) {
          if (stat.isSymbolicLink()) continue;
          isDir = stat.isDirectory();
          isFile = stat.isFile();
          typeKnown = true;
        }
      }
      if (isDir) {
        const nextCanonical = pathService.join(canonicalDirectory, entry.name);
        yield* walk(entryPath, root, nextCanonical);
      } else if ((isFile || !typeKnown) && entry.name.endsWith(".db")) {
        const canonical = pathService.join(canonicalDirectory, entry.name);
        if (visited.has(canonical)) continue;
        visited.add(canonical);
        discovered.push({ root, path: entryPath, canonical });
      }
    }
  });

  const probeBrain = Effect.fn("antigravityUsageReader.probeBrain")(function* (root: string) {
    const brainDir = antigravityBrainDirectoryFor(pathService, root);
    const entries = yield* readDirEntries(brainDir, false);
    if (entries === null) return;
    existingDirs.add(root);
    liveBrainDirs.add(brainDir);
    const canonicalBrainDir = yield* fileSystem
      .realPath(brainDir)
      .pipe(Effect.orElseSucceed(() => brainDir));
    canonicalBrainByRoot.set(root, canonicalBrainDir);
    if (cache !== undefined) {
      if (canonicalBrainDir !== brainDir) {
        if (cache.brainRoots.get(brainDir) !== canonicalBrainDir) {
          cache.brainRoots.set(brainDir, canonicalBrainDir);
          cache.dirty = true;
        }
      } else if (cache.brainRoots.delete(brainDir)) {
        cache.dirty = true;
      }
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const sessionIds: string[] = [];
    for (const entry of entries) {
      if (entry.isSymlink) continue;
      let { isDir, typeKnown } = entry;
      if (!typeKnown) {
        const stat = yield* Effect.tryPromise({
          try: () => lstatFile(pathService.join(brainDir, entry.name)),
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));
        if (stat !== null) {
          if (stat.isSymbolicLink()) continue;
          isDir = stat.isDirectory();
        }
      }
      if (isDir) sessionIds.push(entry.name);
    }
    if (sessionIds.length === 0) return;
    const probed = yield* Effect.promise(() =>
      probeBrainSessions(pathService, root, brainDir, canonicalBrainDir, sessionIds),
    );
    for (const error of probed.errors) errors.push(error);
    for (const item of probed.found) {
      if (visited.has(item.canonical)) continue;
      visited.add(item.canonical);
      visitedTranscriptLogDirs.add(pathService.dirname(item.canonical));
      discoveredTranscripts.push(item);
    }
  });

  for (const root of roots) {
    const canonicalRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
    canonicalRootByRoot.set(root, canonicalRoot);
    yield* walk(root, root, canonicalRoot);
    yield* probeBrain(root);
  }

  const statted = yield* Effect.promise(() => statDatabases(discovered));

  const effectiveBrainDirFor = (root: string): string => {
    const live = canonicalBrainByRoot.get(root);
    if (live !== undefined) return live;
    const brainDir = antigravityBrainDirectoryFor(pathService, root);
    return cache?.brainRoots.get(brainDir) ?? brainDir;
  };

  const retained: Array<{
    root: string;
    canonical: string;
    data: NonNullable<AntigravityDatabaseData>;
  }> = [];
  if (cache !== undefined) {
    for (const [canonical, entry] of cache.databases) {
      if (visited.has(canonical)) continue;
      if (entry.data?.isTranscript) {
        // Drop a superseded fallback (e.g. transcript_full.jsonl once transcript.jsonl appears).
        if (visitedTranscriptLogDirs.has(pathService.dirname(canonical))) {
          cache.databases.delete(canonical);
          cache.dirty = true;
          continue;
        }
        const root = roots.find((candidate) => {
          const brainDir = antigravityBrainDirectoryFor(pathService, candidate);
          const effective = effectiveBrainDirFor(candidate);
          return (
            isWithin(pathService, canonical, effective) ||
            (effective !== brainDir && isWithin(pathService, canonical, brainDir))
          );
        });
        if (
          root !== undefined &&
          entry.data.latestTimestampMs !== null &&
          entry.data.latestTimestampMs >= retentionCutoffMs
        ) {
          retained.push({ root, canonical, data: entry.data });
          continue;
        }
        cache.databases.delete(canonical);
        cache.dirty = true;
        continue;
      }
      // Like a deleted Claude or Codex transcript, a deleted database keeps counting
      // until none of its usage is inside the retention window.
      const root = roots.find((candidate) => {
        const canonicalRoot = canonicalRootByRoot.get(candidate) ?? candidate;
        return (
          isWithin(pathService, canonical, canonicalRoot) ||
          (canonicalRoot !== candidate && isWithin(pathService, canonical, candidate))
        );
      });
      if (
        root !== undefined &&
        entry.data &&
        entry.data.latestTimestampMs !== null &&
        entry.data.latestTimestampMs >= retentionCutoffMs
      ) {
        retained.push({ root, canonical, data: entry.data });
        continue;
      }
      cache.databases.delete(canonical);
      cache.dirty = true;
    }
    for (const [brainDir, canonicalBrainDir] of cache.brainRoots) {
      if (liveBrainDirs.has(brainDir)) continue;
      const stillReferenced = retained.some(
        (item) =>
          item.data.isTranscript && isWithin(pathService, item.canonical, canonicalBrainDir),
      );
      if (!stillReferenced) {
        cache.brainRoots.delete(brainDir);
        cache.dirty = true;
      }
    }
  }

  let signatureParts: string[] | undefined;
  let allCacheHit = cache?.resolved?.rootsKey === rootsKey;
  if (allCacheHit) {
    signatureParts = [];
  }
  const pending: Array<{
    root: string;
    path: string;
    canonical: string;
    data: NonNullable<AntigravityDatabaseData>;
  }> = [];

  for (const item of statted) {
    if (item.fingerprint === null) {
      errors.push(item.path);
      allCacheHit = false;
      if (cache?.databases.delete(item.canonical)) cache.dirty = true;
      continue;
    }
    const cached = cache?.databases.get(item.canonical);
    let data: AntigravityDatabaseData;
    if (cached?.fingerprint === item.fingerprint) {
      data = cached.data;
    } else {
      allCacheHit = false;
      const read = yield* readDatabase(
        item.path,
        pathService.basename(item.path, ".db"),
        item.mtimeMs,
      ).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch(() => {
          errors.push(item.path);
          return Effect.succeed({ ok: false as const });
        }),
      );
      if (!read.ok) {
        if (cache?.databases.delete(item.canonical)) cache.dirty = true;
        continue;
      }
      data = read.value;
      if (cache !== undefined) {
        cache.databases.set(item.canonical, { fingerprint: item.fingerprint, data });
        cache.dirty = true;
      }
    }
    if (signatureParts !== undefined) {
      signatureParts.push(`${item.root}\0${item.canonical}\0${item.fingerprint}`);
    }
    if (data !== null) {
      pending.push({ root: item.root, path: item.path, canonical: item.canonical, data });
    }
  }

  for (const item of discoveredTranscripts) {
    const cached = cache?.databases.get(item.canonical);
    let data: AntigravityDatabaseData;
    if (cached?.fingerprint === item.fingerprint && cached.data?.isTranscript) {
      data = cached.data;
    } else {
      allCacheHit = false;
      let previousFallbackTimestamps: Map<string, number> | undefined;
      if (cached?.data?.isTranscript === true) {
        for (const candidate of cached.data.candidates) {
          const key = candidate.record.dedupeKey;
          if (candidate.timestampQuality !== 0 || key === null) continue;
          previousFallbackTimestamps ??= new Map();
          if (!previousFallbackTimestamps.has(key)) {
            previousFallbackTimestamps.set(key, candidate.record.timestampMs);
          }
        }
      }
      const read = yield* readBrainTranscript(
        item.path,
        item.sessionId,
        item.mtimeMs,
        previousFallbackTimestamps,
      ).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch(() => {
          errors.push(item.path);
          return Effect.succeed({ ok: false as const });
        }),
      );
      if (!read.ok) {
        if (cache?.databases.delete(item.canonical)) cache.dirty = true;
        continue;
      }
      data = read.value;
      if (cache !== undefined) {
        cache.databases.set(item.canonical, { fingerprint: item.fingerprint, data });
        cache.dirty = true;
      }
    }
    if (signatureParts !== undefined) {
      signatureParts.push(`${item.root}\0${item.canonical}\0${item.fingerprint}`);
    }
    if (data !== null) {
      pending.push({ root: item.root, path: item.path, canonical: item.canonical, data });
    }
  }

  for (const { root } of retained) existingDirs.add(root);

  const retainedSignature = retained
    .map(({ root, canonical }) => `${root}\0${canonical}`)
    .join("\u0002");
  const signature =
    signatureParts !== undefined
      ? `${errors.join("\0")}\u0001${signatureParts.join("\u0002")}\u0003${retainedSignature}`
      : `${errors.join("\0")}\u0001${[
          ...statted
            .filter((item) => item.fingerprint !== null)
            .map((item) => `${item.root}\0${item.canonical}\0${item.fingerprint}`),
          ...discoveredTranscripts.map(
            (item) => `${item.root}\0${item.canonical}\0${item.fingerprint}`,
          ),
        ].join("\u0002")}\u0003${retainedSignature}`;

  const provisional = cache?.provisional;
  if (cache !== undefined) cache.provisional = undefined;

  if (allCacheHit && cache?.resolved !== undefined && cache.resolved.signature === signature) {
    cache.resolved = { ...cache.resolved, rootsKey, existingDirs };
    return {
      files: filterFilesBySinceMs(cache.resolved.files, sinceMs),
      errors: cache.resolved.errors,
      existingDirs,
    };
  }

  if (retained.length > 0 || (discoveredTranscripts.length > 0 && roots.length > 1)) {
    for (const { root, canonical, data } of retained) {
      pending.push({ root, path: canonical, canonical, data });
    }
    // Same order as readAntigravityUsageFromCache (per root: .db files first, then brain transcripts)
    // so equal-quality dedupe tie-breaks and provisional resolution reuse agree.
    const rootIndexes = new Map(roots.map((root, index) => [root, index]));
    const keyed = pending.map((item) => {
      let base: string;
      if (item.data.isTranscript) {
        const effective = effectiveBrainDirFor(item.root);
        base = isWithin(pathService, item.canonical, effective)
          ? effective
          : antigravityBrainDirectoryFor(pathService, item.root);
      } else {
        const canonicalRoot = canonicalRootByRoot.get(item.root) ?? item.root;
        base = isWithin(pathService, item.canonical, canonicalRoot) ? canonicalRoot : item.root;
      }
      return {
        item,
        rootIndex: rootIndexes.get(item.root) ?? -1,
        isTranscript: item.data.isTranscript ? 1 : 0,
        segments: pathService.relative(base, item.canonical).split(pathService.sep),
      };
    });
    keyed.sort(
      (a, b) =>
        a.rootIndex - b.rootIndex ||
        a.isTranscript - b.isTranscript ||
        compareSegments(a.segments, b.segments),
    );
    for (let index = 0; index < keyed.length; index += 1) {
      pending[index] = keyed[index]!.item;
    }
  }

  const allFiles =
    reuseProvisionalResolution(provisional, pending) ?? (yield* resolveCandidates(pending));
  if (cache !== undefined) {
    cache.resolved = {
      rootsKey,
      signature,
      files: allFiles,
      errors: [...errors],
      existingDirs,
    };
  }
  return { files: filterFilesBySinceMs(allFiles, sinceMs), errors, existingDirs };
});
