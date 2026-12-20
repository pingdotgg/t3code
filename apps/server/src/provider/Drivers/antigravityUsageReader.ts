// oxlint-disable effecttsgo/node-builtin-import -- Uses node:fs stats (ctime), dirent walks, and direct readonly node:sqlite reads for high-throughput conversation scanning.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import { pipe } from "effect/Function";

import {
  parseTimestampMs,
  tokenCount,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

type FieldValue = number | bigint | Uint8Array;
type Fields = Map<number, FieldValue[]>;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const statFile = NodeUtil.promisify(NodeFS.stat);
const lstatFile = NodeUtil.promisify(NodeFS.lstat);
const STAT_CONCURRENCY = 32;

const ROOT_FIELDS: ReadonlySet<number> = new Set([1]);
const GEN_FIELDS: ReadonlySet<number> = new Set([3, 4, 9, 17, 19, 21]);
const STEP_FIELDS: ReadonlySet<number> = new Set([1, 8, 9, 24, 28]);
const STEP_MODEL_FIELDS: ReadonlySet<number> = new Set([1, 8, 12]);
const USAGE_FIELDS: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 7, 9, 10, 11, 12]);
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

function metadata(bytes: Uint8Array, step: boolean): Metadata {
  const root = fields(bytes, step ? STEP_FIELDS : ROOT_FIELDS);
  if (!step && bytesAt(root, 1) === undefined) {
    throw new Error("Missing Antigravity generation metadata");
  }
  const data = step ? root : nested(root, 1, GEN_FIELDS);
  const model = step ? nested(data, 24, STEP_MODEL_FIELDS) : data;
  const usage = bytesAt(data, step ? 9 : 4);
  // Copy the usage bytes: subarrays kept in usages would hold each row's whole blob alive.
  const primaryUsage = usage === undefined ? undefined : fields(usage.slice(), USAGE_FIELDS);
  const usages = primaryUsage === undefined ? [] : [primaryUsage];
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) throw new Error("Invalid retry metadata");
    const retryUsage = bytesAt(fields(retry, RETRY_FIELDS), 2);
    if (retryUsage !== undefined) usages.push(fields(retryUsage.slice(), USAGE_FIELDS));
  }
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
const TRANSCRIPT_CHUNK_BYTES = 256 * 1024;
const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const TRANSCRIPT_USAGE_MARKER = Buffer.from('_tokens"');
const TRANSCRIPT_FILE_NAMES = ["transcript.jsonl", "transcript_full.jsonl"] as const;

const isTranscriptPath = (filePath: string) => filePath.endsWith(".jsonl");

export const brainDirectoryFor = (pathService: Path.Path, directory: string) =>
  pathService.basename(directory) === "conversations"
    ? pathService.join(pathService.dirname(directory), "brain")
    : pathService.join(directory, "brain");

const readTranscript = Effect.fn("readTranscript")(function* (
  path: string,
  sessionId: string,
  fallbackTimestamp: number,
) {
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => NodeFSP.open(path, "r"),
      catch: (cause) => new AntigravityDatabaseDecodeError({ path, cause }),
    }),
    (handle) =>
      Effect.gen(function* () {
        const candidates: UsageCandidate[] = [];
        let firstModel = "";
        let lastModel = "";
        const parseLine = (rawLine: Buffer) => {
          if (!rawLine.includes(TRANSCRIPT_USAGE_MARKER)) return;
          const trimmed =
            rawLine.length > 0 && rawLine[rawLine.length - 1] === CARRIAGE_RETURN
              ? rawLine.subarray(0, -1)
              : rawLine;
          let parsed: unknown;
          try {
            parsed = JSON.parse(trimmed.toString("utf8"));
          } catch {
            return;
          }
          if (typeof parsed !== "object" || parsed === null) return;
          const entry = parsed as Record<string, unknown>;
          if (entry["type"] !== "PLANNER_RESPONSE" && entry["type"] !== "CHECKPOINT") return;
          const rawModel = typeof entry["model"] === "string" ? modelName(entry["model"]) : "";
          if (rawModel.length > 0) {
            if (firstModel.length === 0) firstModel = rawModel;
            lastModel = rawModel;
          }
          const uncachedInputTokens = tokenCount(entry["input_tokens"]);
          const cachedInputTokens = tokenCount(entry["cache_read_tokens"]);
          const cacheCreationTokens = tokenCount(entry["cache_creation_tokens"]);
          const outputTokens = tokenCount(entry["output_tokens"]);
          if (uncachedInputTokens + cachedInputTokens + cacheCreationTokens + outputTokens === 0) {
            return;
          }
          const reasoningTokens = Math.min(outputTokens, tokenCount(entry["thinking_tokens"]));
          const parsedTimestampMs = parseTimestampMs(entry["created_at"]);
          const model = rawModel || lastModel;
          const key = `antigravity:transcript:${sessionId}:${candidates.length}:${uncachedInputTokens}:${cachedInputTokens}:${cacheCreationTokens}:${outputTokens}`;
          candidates.push({
            record: {
              provider: "antigravity",
              sessionId,
              timestampMs: parsedTimestampMs ?? fallbackTimestamp,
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
              dedupeKey: key,
            },
            modelId: 0,
            modelQuality: isConcreteModel(model) ? 4 : model ? 1 : 0,
            keys: [key],
            timestampQuality: parsedTimestampMs !== null ? 2 : 0,
          });
        };

        const buffer = Buffer.allocUnsafe(TRANSCRIPT_CHUNK_BYTES);
        let position = 0;
        let pendingChunks: Buffer[] = [];
        let pendingBytes = 0;
        while (true) {
          const bytesRead = yield* Effect.tryPromise({
            try: async () => (await handle.read(buffer, 0, buffer.length, position)).bytesRead,
            catch: (cause) => new AntigravityDatabaseDecodeError({ path, cause }),
          });
          if (bytesRead === 0) break;
          position += bytesRead;
          const chunk = buffer.subarray(0, bytesRead);
          let lineStart = 0;
          while (lineStart < chunk.length) {
            const newlineIndex = chunk.indexOf(NEWLINE, lineStart);
            if (newlineIndex === -1) {
              const tail = chunk.subarray(lineStart);
              if (tail.length > 0) {
                pendingChunks.push(Buffer.from(tail));
                pendingBytes += tail.length;
              }
              break;
            }
            const segment = chunk.subarray(lineStart, newlineIndex);
            if (pendingBytes === 0) {
              parseLine(segment);
            } else {
              if (segment.length > 0) {
                pendingChunks.push(Buffer.from(segment));
                pendingBytes += segment.length;
              }
              parseLine(
                pendingChunks.length === 1
                  ? pendingChunks[0]!
                  : Buffer.concat(pendingChunks, pendingBytes),
              );
              pendingChunks = [];
              pendingBytes = 0;
            }
            lineStart = newlineIndex + 1;
          }
          yield* Effect.yieldNow;
        }
        if (pendingBytes > 0) {
          parseLine(
            pendingChunks.length === 1
              ? pendingChunks[0]!
              : Buffer.concat(pendingChunks, pendingBytes),
          );
        }
        if (firstModel.length > 0) {
          const quality = isConcreteModel(firstModel) ? 4 : 1;
          for (const candidate of candidates) {
            if (candidate.record.model.length === 0) {
              candidate.record = { ...candidate.record, model: firstModel };
              candidate.modelQuality = quality;
            }
          }
        }
        return {
          candidates,
          models: new Map<number, string | null>(),
        } satisfies NonNullable<AntigravityDatabaseData>;
      }),
    (handle) => Effect.promise(() => handle.close().catch(() => undefined)),
  );
});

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
              pipe(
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
          return {
            candidates: usageCandidates(
              sessionId,
              generations,
              steps,
              trajectoryTimestamp,
              fallbackTimestamp,
            ),
            models,
          };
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
        const outputTokens = Math.max(numberAt(usage, 3), numberAt(usage, 9) + numberAt(usage, 10));
        const totals = {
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
        )
          continue;
        const keys = ([11, 12, 7] as const).flatMap((key) => {
          const id = textAt(usage, key);
          return id ? [`antigravity:${key}:${id}`] : [];
        });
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

export type AntigravityDatabaseData = Effect.Success<ReturnType<typeof readDatabase>>;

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
  resolved: AntigravityResolvedSnapshot | undefined;
  /** Transient warm-restart resolution staged until the next exact scan; never persisted or treated as fresh. */
  provisional: AntigravityProvisionalResolution | undefined;
  lastScannedAtMs: number;
  dirty: boolean;
}

/** Fingerprint canonical DB/WAL paths by size, mtime and ctime; WAL holds new rows, and ctime catches restored mtimes. */
export const makeAntigravityUsageCache = (): AntigravityUsageCache => ({
  databases: new Map(),
  resolved: undefined,
  provisional: undefined,
  lastScannedAtMs: 0,
  dirty: false,
});

export const ANTIGRAVITY_CACHE_FILE_NAME = "usage-antigravity-cache-v1.json";
const ANTIGRAVITY_CACHE_VERSION = 4 as const;

type SerializedCandidate = readonly [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null,
  modelId: number,
  modelQuality: number,
  timestampQuality: number,
  keys: readonly string[],
];

interface SerializedDatabaseEntry {
  readonly f: string;
  readonly n?: true;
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
        candidate.record.dedupeKey,
        candidate.modelId,
        candidate.modelQuality,
        candidate.timestampQuality,
        candidate.keys,
      ]),
    };
  }
  return JSON.stringify({ version: ANTIGRAVITY_CACHE_VERSION, strings, databases });
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export function decodeAntigravityUsageCache(document: unknown): Map<string, CachedDatabase> {
  const databases = new Map<string, CachedDatabase>();
  if (typeof document !== "object" || document === null) return databases;
  const root = document as {
    readonly version?: unknown;
    readonly strings?: unknown;
    readonly databases?: unknown;
  };
  const strings = root.strings;
  if (
    root.version !== ANTIGRAVITY_CACHE_VERSION ||
    !Array.isArray(strings) ||
    !strings.every((value): value is string => typeof value === "string") ||
    typeof root.databases !== "object" ||
    root.databases === null
  ) {
    return databases;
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
    if (!Array.isArray(entry.m) || !Array.isArray(entry.c)) continue;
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
        dedupeKey,
        modelId,
        modelQuality,
        timestampQuality,
        keys,
      ] = row as readonly unknown[];
      const model = stringAt(modelIndex);
      const sessionId = stringAt(sessionIndex);
      const isNonNegativeInt = (value: unknown): value is number =>
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
      if (
        !isFiniteNumber(timestampMs) ||
        model === undefined ||
        sessionId === undefined ||
        !isNonNegativeInt(uncachedInputTokens) ||
        !isNonNegativeInt(cachedInputTokens) ||
        !isNonNegativeInt(cacheCreationTokens) ||
        !isNonNegativeInt(outputTokens) ||
        !isNonNegativeInt(reasoningTokens) ||
        (dedupeKey !== null && typeof dedupeKey !== "string") ||
        !isNonNegativeInt(modelId) ||
        !isNonNegativeInt(modelQuality) ||
        !isNonNegativeInt(timestampQuality) ||
        !Array.isArray(keys) ||
        !keys.every((key): key is string => typeof key === "string")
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
    databases.set(canonical, { fingerprint: entry.f, data: { candidates, models } });
  }
  return databases;
}

const tokenSignature = (totals: UsageRecord["totals"]) =>
  `${totals.uncachedInputTokens}:${totals.cachedInputTokens}:${totals.outputTokens}`;

const resolveCandidates = Effect.fn("readAntigravityUsage.resolveCandidates")(function* (
  pending: ReadonlyArray<{
    readonly root: string;
    readonly path: string;
    readonly data: NonNullable<AntigravityDatabaseData>;
  }>,
) {
  const models = new Map<number, string | null>();
  for (const { path, data } of pending) {
    if (isTranscriptPath(path)) continue;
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
    const first = target.owner < source.owner ? target : source;
    const bestModel =
      source.modelQuality === target.modelQuality
        ? first
        : source.modelQuality > target.modelQuality
          ? source
          : target;
    const bestTime =
      source.timestampQuality > target.timestampQuality ||
      (source.timestampQuality === target.timestampQuality &&
        source.record.timestampMs < target.record.timestampMs)
        ? source
        : target;
    const x = target.record.totals;
    const y = source.record.totals;
    target.record = {
      ...first.record,
      model: bestModel.record.model,
      timestampMs: bestTime.record.timestampMs,
      totals: {
        uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
        cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
        cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
        outputTokens: Math.max(x.outputTokens, y.outputTokens),
        reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
      },
    };
    target.timestampQuality = bestTime.timestampQuality;
    target.modelQuality = bestModel.modelQuality;
    target.owner = first.owner;
    target.fileIndex = first.fileIndex;
    target.size += source.size;
    source.parent = a;
    return a;
  };
  const append = (candidate: UsageCandidate, fileIndex: number) => {
    const index = groups.length;
    groups.push({ ...candidate, parent: index, size: 1, owner: index, fileIndex });
    for (const key of candidate.keys) {
      const existing = identities.get(key);
      if (existing !== undefined) merge(index, existing);
      identities.set(key, index);
    }
  };

  // Track each session's own deduplicated DB calls before cross-session fork merges reassign owners,
  // so matching transcript lines against a forked parent's DB still recognizes its surviving calls.
  interface SessionDbState {
    readonly groups: Array<{ parent: number; totals: UsageRecord["totals"] }>;
    readonly identities: Map<string, number>;
    fallbackModel: string;
  }
  const sessionDbStates = new Map<string, SessionDbState>();
  const recordSessionDbCall = (candidate: UsageCandidate, resolvedModel: string) => {
    let state = sessionDbStates.get(candidate.record.sessionId);
    if (state === undefined) {
      state = { groups: [], identities: new Map(), fallbackModel: "" };
      sessionDbStates.set(candidate.record.sessionId, state);
    }
    if (resolvedModel.length > 0 && !resolvedModel.startsWith("antigravity-")) {
      state.fallbackModel = resolvedModel;
    }
    const findInSession = (index: number): number => {
      let root = index;
      while (state.groups[root]!.parent !== root) root = state.groups[root]!.parent;
      while (index !== root) {
        const parent = state.groups[index]!.parent;
        state.groups[index]!.parent = root;
        index = parent;
      }
      return root;
    };
    const current = state.groups.length;
    state.groups.push({ parent: current, totals: candidate.record.totals });
    for (const key of candidate.keys) {
      const existing = state.identities.get(key);
      if (existing !== undefined) {
        const a = findInSession(existing);
        const b = findInSession(current);
        if (a !== b) {
          const x = state.groups[a]!.totals;
          const y = state.groups[b]!.totals;
          state.groups[a]!.totals = {
            uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
            cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
            cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
            outputTokens: Math.max(x.outputTokens, y.outputTokens),
            reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
          };
          state.groups[b]!.parent = a;
        }
      }
      state.identities.set(key, current);
    }
  };

  for (const [fileIndex, { path, data }] of pending.entries()) {
    if (isTranscriptPath(path)) continue;
    for (const [index, candidate] of data.candidates.entries()) {
      const learned = models.get(candidate.modelId);
      const fallback = learned === null ? undefined : MODEL_IDS[candidate.modelId];
      const model =
        (candidate.modelQuality === 4 ? candidate.record.model : "") ||
        learned ||
        fallback ||
        candidate.record.model ||
        (candidate.modelId > 0 ? `antigravity-model-${candidate.modelId}` : "antigravity-unknown");
      recordSessionDbCall(candidate, model);
      append(
        {
          ...candidate,
          record: { ...candidate.record, model },
          modelQuality:
            candidate.modelQuality === 4 ? 4 : learned ? 3 : fallback ? 2 : candidate.modelQuality,
        },
        fileIndex,
      );
      if (index % 256 === 255) yield* Effect.yieldNow;
    }
  }

  const dbCallsBySession = new Map<
    string,
    { readonly tokenCounts: ReadonlyMap<string, number>; readonly fallbackModel: string }
  >();
  for (const [sessionId, state] of sessionDbStates) {
    const tokenCounts = new Map<string, number>();
    for (const [index, group] of state.groups.entries()) {
      if (group.parent !== index) continue;
      const sig = tokenSignature(group.totals);
      tokenCounts.set(sig, (tokenCounts.get(sig) ?? 0) + 1);
    }
    dbCallsBySession.set(sessionId, { tokenCounts, fallbackModel: state.fallbackModel });
  }

  for (const [fileIndex, { path, data }] of pending.entries()) {
    if (!isTranscriptPath(path) || data.candidates.length === 0) continue;
    const sessionId = data.candidates[0]!.record.sessionId;
    const sessionDb = dbCallsBySession.get(sessionId);
    const remaining = sessionDb === undefined ? undefined : new Map(sessionDb.tokenCounts);
    const keep = Array.from({ length: data.candidates.length }, () => false);
    // Match surviving DB calls from the end backward so earlier rewound turns retain their timestamps and models.
    for (let index = data.candidates.length - 1; index >= 0; index -= 1) {
      const sig = tokenSignature(data.candidates[index]!.record.totals);
      const count = remaining?.get(sig) ?? 0;
      if (count > 0) {
        remaining!.set(sig, count - 1);
      } else {
        keep[index] = true;
      }
    }
    for (const [index, candidate] of data.candidates.entries()) {
      if (keep[index]) {
        const model = candidate.record.model || sessionDb?.fallbackModel || "antigravity-unknown";
        append(
          {
            ...candidate,
            record: { ...candidate.record, model },
            modelQuality: isConcreteModel(model) ? 4 : model !== "antigravity-unknown" ? 1 : 0,
          },
          fileIndex,
        );
      }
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

interface DiscoveredSource {
  readonly kind: "database" | "transcript";
  readonly root: string;
  readonly path: string;
  readonly canonical: string;
  readonly sessionId: string;
  readonly preStatted?: {
    readonly fingerprint: string | null;
    readonly mtimeMs: number;
  };
}

interface StattedSource extends DiscoveredSource {
  readonly fingerprint: string | null;
  readonly mtimeMs: number;
}

async function statSources(
  discovered: readonly DiscoveredSource[],
): Promise<readonly StattedSource[]> {
  const results: Array<StattedSource | undefined> = Array.from({ length: discovered.length });
  const queue = discovered.entries();
  const worker = async (): Promise<void> => {
    for (const [index, item] of queue) {
      if (item.preStatted !== undefined) {
        results[index] = {
          ...item,
          fingerprint: item.preStatted.fingerprint,
          mtimeMs: item.preStatted.mtimeMs,
        };
        continue;
      }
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
  return results as readonly StattedSource[];
}

interface BrainSessionDir {
  readonly sessionId: string;
  readonly logsDir: string;
  readonly canonicalLogsDir: string;
}

interface ProbedTranscript {
  readonly sessionId: string;
  readonly path: string;
  readonly canonical: string;
  readonly fingerprint: string | null;
  readonly mtimeMs: number;
}

async function probeBrainTranscripts(
  pathService: Path.Path,
  sessions: readonly BrainSessionDir[],
): Promise<readonly (ProbedTranscript | undefined)[]> {
  const results: Array<ProbedTranscript | undefined> = Array.from({ length: sessions.length });
  const queue = sessions.entries();
  const worker = async (): Promise<void> => {
    for (const [index, session] of queue) {
      for (const fileName of TRANSCRIPT_FILE_NAMES) {
        const candidatePath = pathService.join(session.logsDir, fileName);
        try {
          const stat = await lstatFile(candidatePath);
          if (stat.isSymbolicLink() || !stat.isFile()) break;
          results[index] = {
            sessionId: session.sessionId,
            path: candidatePath,
            canonical: pathService.join(session.canonicalLogsDir, fileName),
            fingerprint: `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`,
            mtimeMs: stat.mtimeMs,
          };
          break;
        } catch (cause: unknown) {
          const code =
            typeof cause === "object" && cause !== null && "code" in cause
              ? (cause as { readonly code?: unknown }).code
              : undefined;
          if (code === "ENOENT" || code === "ENOTDIR") continue;
          results[index] = {
            sessionId: session.sessionId,
            path: candidatePath,
            canonical: pathService.join(session.canonicalLogsDir, fileName),
            fingerprint: null,
            mtimeMs: 0,
          };
          break;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, sessions.length) }, worker));
  return results;
}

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
  // Build a provisional view from disk-loaded databases without touching the filesystem.
  const isWithin = (filePath: string, root: string) => {
    const relative = pathService.relative(root, filePath);
    return (
      relative !== ".." &&
      !relative.startsWith(`..${pathService.sep}`) &&
      !pathService.isAbsolute(relative)
    );
  };
  const pending: Array<{
    root: string;
    path: string;
    data: NonNullable<AntigravityDatabaseData>;
  }> = [];
  const existingDirs = new Set<string>();
  const visited = new Set<string>();
  const compareSegments = (a: readonly string[], b: readonly string[]) => {
    const min = Math.min(a.length, b.length);
    for (let index = 0; index < min; index += 1) {
      const cmp = a[index]!.localeCompare(b[index]!);
      if (cmp !== 0) return cmp;
    }
    return a.length - b.length;
  };
  const collectCached = (root: string, baseDir: string, transcripts: boolean) => {
    const withinDir: Array<{ readonly canonical: string; readonly segments: readonly string[] }> =
      [];
    for (const canonical of cache.databases.keys()) {
      if (
        visited.has(canonical) ||
        isTranscriptPath(canonical) !== transcripts ||
        !isWithin(canonical, baseDir)
      ) {
        continue;
      }
      withinDir.push({
        canonical,
        segments: pathService.relative(baseDir, canonical).split(pathService.sep),
      });
    }
    withinDir.sort((a, b) => compareSegments(a.segments, b.segments));
    for (const { canonical } of withinDir) {
      visited.add(canonical);
      existingDirs.add(root);
      const entry = cache.databases.get(canonical);
      if (entry?.data !== null && entry?.data !== undefined) {
        pending.push({ root, path: canonical, data: entry.data });
      }
    }
  };
  for (const root of roots) {
    // Match readAntigravityUsage's walk order (databases first, then brain transcripts) so
    // equal-quality dedupe tie-breaks and provisional reuse match a fresh disk scan.
    collectCached(root, root, false);
    collectCached(root, brainDirectoryFor(pathService, root), true);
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
  const discovered: DiscoveredSource[] = [];

  interface ListedEntry {
    readonly name: string;
    readonly isSymlink: boolean;
    readonly isDir: boolean;
    readonly isFile: boolean;
    readonly typeKnown: boolean;
  }

  const listDirectory = (directory: string, ignoreMissing: boolean) =>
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
        const code =
          typeof cause === "object" && cause !== null && "code" in cause
            ? (cause as { readonly code?: unknown }).code
            : undefined;
        // If readdir({ withFileTypes: true }) raced with a vanishing child, fall back to a
        // names-only listing so per-entry lstat handles the race without dropping siblings.
        if (code === "ENOENT") {
          if (ignoreMissing) return null;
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
            const retryCode =
              typeof retryCause === "object" && retryCause !== null && "code" in retryCause
                ? (retryCause as { readonly code?: unknown }).code
                : undefined;
            if (retryCode !== "ENOENT") errors.push(directory);
            return null;
          }
        }
        if (ignoreMissing && code === "ENOTDIR") return null;
        errors.push(directory);
        return null;
      }
    });

  const walk = Effect.fn("antigravityUsageReader.walk")(function* (
    directory: string,
    root: string,
    canonicalDirectory: string,
  ): Effect.fn.Return<void> {
    const entries = yield* listDirectory(directory, false);
    if (entries === null) return;
    if (directory === root) existingDirs.add(root);
    const skipBrainAtRoot = directory === root && pathService.basename(root) !== "conversations";
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      // Like a directory listing's entry types: symlinks are neither files nor directories.
      if (entry.isSymlink) continue;
      if (skipBrainAtRoot && entry.name === "brain") continue;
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
        discovered.push({
          kind: "database",
          root,
          path: entryPath,
          canonical,
          sessionId: pathService.basename(entryPath, ".db"),
        });
      }
    }
  });

  const walkBrain = Effect.fn("antigravityUsageReader.walkBrain")(function* (
    brainDirectory: string,
    root: string,
    canonicalBrainDirectory: string,
  ): Effect.fn.Return<void> {
    const entries = yield* listDirectory(brainDirectory, true);
    if (entries === null) return;
    existingDirs.add(root);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const sessions: BrainSessionDir[] = [];
    for (const entry of entries) {
      if (entry.isSymlink) continue;
      const entryPath = pathService.join(brainDirectory, entry.name);
      let { isDir, typeKnown } = entry;
      if (!typeKnown) {
        const stat = yield* Effect.tryPromise({
          try: () => lstatFile(entryPath),
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));
        if (stat !== null) {
          if (stat.isSymbolicLink()) continue;
          isDir = stat.isDirectory();
        }
      }
      if (!isDir) continue;
      sessions.push({
        sessionId: entry.name,
        logsDir: pathService.join(entryPath, ".system_generated", "logs"),
        canonicalLogsDir: pathService.join(
          canonicalBrainDirectory,
          entry.name,
          ".system_generated",
          "logs",
        ),
      });
    }
    if (sessions.length === 0) return;
    const probed = yield* Effect.promise(() => probeBrainTranscripts(pathService, sessions));
    for (const item of probed) {
      if (item === undefined || visited.has(item.canonical)) continue;
      visited.add(item.canonical);
      discovered.push({
        kind: "transcript",
        root,
        path: item.path,
        canonical: item.canonical,
        sessionId: item.sessionId,
        preStatted: { fingerprint: item.fingerprint, mtimeMs: item.mtimeMs },
      });
    }
  });

  for (const root of roots) {
    const canonicalRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
    yield* walk(root, root, canonicalRoot);
    const brainRoot = brainDirectoryFor(pathService, root);
    const canonicalBrainRoot = yield* fileSystem
      .realPath(brainRoot)
      .pipe(Effect.orElseSucceed(() => brainDirectoryFor(pathService, canonicalRoot)));
    yield* walkBrain(brainRoot, root, canonicalBrainRoot);
  }

  const statted = yield* Effect.promise(() => statSources(discovered));

  if (cache !== undefined) {
    for (const key of cache.databases.keys()) {
      if (!visited.has(key)) {
        cache.databases.delete(key);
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
      const readEffect =
        item.kind === "transcript"
          ? readTranscript(item.path, item.sessionId, item.mtimeMs)
          : readDatabase(item.path, item.sessionId, item.mtimeMs);
      const read = yield* readEffect.pipe(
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
      pending.push({ root: item.root, path: item.path, data });
    }
  }

  const signature =
    signatureParts !== undefined
      ? `${errors.join("\0")}\u0001${signatureParts.join("\u0002")}`
      : `${errors.join("\0")}\u0001${statted
          .filter((item) => item.fingerprint !== null)
          .map((item) => `${item.root}\0${item.canonical}\0${item.fingerprint}`)
          .join("\u0002")}`;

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
