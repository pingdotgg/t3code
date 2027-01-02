import type { UsageProviderKind } from "@t3tools/contracts/usage";
import type {
  TranscriptUsageFormat,
  UsageRecord,
  UsageSpeed,
} from "@t3tools/provider-core/server/usage";
import { PI_FAUX_PROVIDER } from "@t3tools/provider-pi/server/usage";
import * as Schema from "effect/Schema";

import { CLAUDE_SYNTHETIC_MODEL } from "../provider/Drivers/claudeUsage.ts";
import { mergeUsageCopies, type PreAggregatedFileRollup } from "./usageAggregation.ts";
import { GUARD_LENGTH, type TranscriptParsePosition } from "./usageTranscriptReader.ts";

const USAGE_SCAN_CACHE_VERSION = 23 as const;
const SPEED_COMPATIBLE_SINCE_VERSION = 4;

/**
 * An older server sharing that directory cannot read a newer cache and would
 * replace it, dropping saved usage for deleted transcripts. Separate files keep
 * the newer one; older files are removed once it is saved.
 */
export const SCAN_CACHE_FILE_NAME = "usage-scan-cache-v23.json";
/** Older versions that saved a `.changes` file next to their snapshot. */
export const LEGACY_SCAN_CACHE_FILE_NAMES_WITH_CHANGES = [
  "usage-scan-cache-v22.json",
  "usage-scan-cache-v21.json",
  "usage-scan-cache-v20.json",
] as const;
export const LEGACY_SCAN_CACHE_FILE_NAMES = [
  ...LEGACY_SCAN_CACHE_FILE_NAMES_WITH_CHANGES,
  "usage-scan-cache-v19.json",
  "usage-scan-cache-v18.json",
  "usage-scan-cache-v17.json",
  "usage-scan-cache-v16.json",
  "usage-scan-cache-v15.json",
  "usage-scan-cache-v14.json",
  "usage-scan-cache-v13.json",
  "usage-scan-cache-v12.json",
  "usage-scan-cache-v11.json",
  "usage-scan-cache-v10.json",
  "usage-scan-cache-v9.json",
  "usage-scan-cache-v8.json",
  "usage-scan-cache-v7.json",
  "usage-scan-cache-v6.json",
  "usage-scan-cache-v5.json",
  "usage-scan-cache.json",
] as const;

const SPEEDS: readonly UsageSpeed[] = ["standard", "fast", "ultrafast"];

export type SavedRollup = readonly [context: string, totals: PreAggregatedFileRollup];

export interface CachedFile {
  readonly size: number;
  readonly mtimeMs: number;
  readonly provider: UsageProviderKind;
  /** The owning session when Claude forks share the same immutable request records. */
  readonly sessionId?: string;
  /** Indexed snapshots can count rows without reading the transcript's saved records. */
  readonly indexed?: {
    readonly count: number;
    readonly fileId: string | undefined;
    readonly read: () => CachedFile;
    readonly retain: () => void;
    readonly saved: SavedRollup | undefined;
  };
  readonly records: readonly UsageRecord[];
  /** Unterminated tail records stay separate because incremental parsing rereads them. */
  readonly tailRecords: readonly UsageRecord[];
  /** Whole-file timestamps, including diagnostics from the tentative tail. */
  readonly malformedRecords: readonly number[];
  readonly position: TranscriptParsePosition;
}

export type ScanCache = Map<string, CachedFile>;

export interface ScanLayout {
  readonly ranges: Map<string, readonly [offset: number, length: number]>;
  header?: object;
  indexedKeys?: Map<string, Float64Array>;
}

function singleSession(records: readonly UsageRecord[], tail: readonly UsageRecord[]) {
  const id = records[0]?.sessionId;
  return records.every((r) => r.sessionId === id) && tail.every((r) => r.sessionId === id)
    ? id
    : undefined;
}

// Claude rewrites the session id when it forks a transcript. A matching request
// key alone is insufficient: streaming copies can still have different usage.
export function shareClaudeRecords(
  records: readonly UsageRecord[],
  tail: readonly UsageRecord[],
  pool: Pick<Map<string, UsageRecord>, "get" | "set">,
  owner?: string,
): Pick<CachedFile, "records" | "sessionId"> {
  const sessionId = owner ?? singleSession(records, tail);
  if (sessionId === undefined) return { records };
  let shared = owner !== undefined;
  const pooled = records.map((record) => {
    const key = record.dedupeKey;
    if (key === null) return record;
    const saved = pool.get(key);
    if (saved === record) return record;
    if (
      saved !== undefined &&
      saved.timestampMs === record.timestampMs &&
      saved.model === record.model &&
      saved.speed === record.speed &&
      saved.rateModel === record.rateModel &&
      saved.modelCalls === record.modelCalls &&
      saved.unresolvedServiceTierTurnId === record.unresolvedServiceTierTurnId &&
      saved.cacheCreation1hTokens === record.cacheCreation1hTokens &&
      saved.reportedCostUsd === record.reportedCostUsd &&
      saved.totals.uncachedInputTokens === record.totals.uncachedInputTokens &&
      saved.totals.cachedInputTokens === record.totals.cachedInputTokens &&
      saved.totals.cacheCreationTokens === record.totals.cacheCreationTokens &&
      saved.totals.outputTokens === record.totals.outputTokens &&
      saved.totals.reasoningTokens === record.totals.reasoningTokens
    ) {
      shared = true;
      return saved;
    }
    pool.set(key, record);
    return record;
  });
  return shared ? { records: pooled, sessionId } : { records };
}

export function ownRecords(file: CachedFile): readonly UsageRecord[] {
  const sessionId = file.sessionId;
  return sessionId === undefined ? file.records : file.records.map((r) => ({ ...r, sessionId }));
}

type CopyRange = [path: string, start: number, count: number];

type SerializedRecord = readonly [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null,
  reportedCostUsd: number | null,
  speed: number,
  rateModelIndex?: number | null,
  unresolvedServiceTierTurnId?: string | null,
  cacheCreation1hTokens?: number,
  modelCalls?: number,
];

interface SerializedFile {
  readonly s: number;
  readonly m: number;
  readonly p: UsageProviderKind;
  readonly r: readonly (SerializedRecord | CopyRange)[];
  readonly session?: number;
  readonly t: readonly SerializedRecord[];
  readonly mr: number;
  readonly mt?: readonly number[];
  readonly fi?: string;
  readonly o: number;
  readonly gl: number;
  readonly gh: number;
  readonly cs: unknown;
}

interface SerializedCache {
  readonly grokTurnFallback?: boolean;
  readonly piCacheWrite1h?: boolean;
  readonly codexRepeatedSnapshot?: boolean;
  readonly version: number;
  readonly models: readonly string[];
  readonly sessions: readonly string[];
  readonly files: Readonly<Record<string, SerializedFile>>;
}

interface InternTables {
  readonly models: string[];
  readonly sessions: string[];
  readonly modelIndex: Map<string, number>;
  readonly sessionIndex: Map<string, number>;
}

function makeInternTables(): InternTables {
  return { models: [], sessions: [], modelIndex: new Map(), sessionIndex: new Map() };
}

function intern(table: string[], index: Map<string, number>, value: string): number {
  const existing = index.get(value);
  if (existing !== undefined) return existing;
  const next = table.length;
  table.push(value);
  index.set(value, next);
  return next;
}

function serializeFile(
  entry: CachedFile,
  tables: InternTables,
  path: string,
  locations: Map<UsageRecord, CopyRange> | undefined,
): SerializedFile {
  const serializeRecord = (record: UsageRecord): SerializedRecord => [
    record.timestampMs,
    intern(tables.models, tables.modelIndex, record.model),
    intern(tables.sessions, tables.sessionIndex, entry.sessionId ?? record.sessionId),
    record.totals.uncachedInputTokens,
    record.totals.cachedInputTokens,
    record.totals.cacheCreationTokens,
    record.totals.outputTokens,
    record.totals.reasoningTokens,
    record.dedupeKey,
    record.reportedCostUsd,
    SPEEDS.indexOf(record.speed),
    record.rateModel === undefined
      ? null
      : intern(tables.models, tables.modelIndex, record.rateModel),
    ...(record.modelCalls !== undefined && record.modelCalls > 1
      ? ([
          record.unresolvedServiceTierTurnId ?? null,
          record.cacheCreation1hTokens ?? 0,
          record.modelCalls,
        ] as const)
      : record.cacheCreation1hTokens !== undefined
        ? ([record.unresolvedServiceTierTurnId ?? null, record.cacheCreation1hTokens] as const)
        : record.unresolvedServiceTierTurnId !== undefined
          ? ([record.unresolvedServiceTierTurnId] as const)
          : ([] as const)),
  ];
  // Only reference earlier files in this document. A .changes file must stand alone.
  const rows: (SerializedRecord | CopyRange)[] = [];
  // The original can follow its fork in walk order. Only a single-session
  // file can use one session id for all its references.
  const owner =
    locations && entry.provider === "claude"
      ? (entry.sessionId ?? singleSession(entry.records, entry.tailRecords))
      : undefined;
  let range: CopyRange | undefined;
  let session: number | undefined;
  for (const [index, record] of entry.records.entries()) {
    if (locations && owner !== undefined && record.dedupeKey !== null) {
      const location = locations.get(record);
      if (location !== undefined && location[0] !== path) {
        session ??= intern(tables.sessions, tables.sessionIndex, owner);
        if (range && range[0] === location[0] && range[1] + range[2] === location[1]) {
          range[2]++;
        } else {
          range = [...location];
          rows.push(range);
        }
        continue;
      }
      locations.set(record, [path, index, 1]);
    }
    range = undefined;
    rows.push(serializeRecord(record));
  }
  return {
    s: entry.size,
    m: entry.mtimeMs,
    p: entry.provider,
    r: rows,
    ...(session === undefined ? {} : { session }),
    t: entry.tailRecords.map(serializeRecord),
    mr: entry.malformedRecords.length,
    ...(entry.malformedRecords.length === 0 ? {} : { mt: entry.malformedRecords }),
    ...(entry.position.fileId === undefined ? {} : { fi: entry.position.fileId }),
    o: entry.position.resumeOffset,
    gl: entry.position.guardLength,
    gh: entry.position.guardHash,
    cs: entry.position.state,
  };
}

/** Yields the document in pieces so large caches never become one string; growing intern tables preserve indexes, retaining unused strings until restart. */
export function makeScanCacheWriter(
  layout?: ScanLayout,
  hashKeys?: (file: CachedFile, files: number) => Float64Array,
): (cache: ScanCache, extra: Readonly<Record<string, unknown>>) => Iterable<string> {
  const tables = makeInternTables();
  function* encode(entries: readonly (readonly [string, CachedFile])[], extra: object) {
    const locations = entries.some(([, entry]) => entry.sessionId !== undefined)
      ? new Map<UsageRecord, CopyRange>()
      : undefined;
    const prefix = '{"files":{';
    yield prefix;
    let offset = prefix.length;
    for (const [index, [path, entry]] of entries.entries()) {
      const key = `${index === 0 ? "" : ","}${JSON.stringify(path)}:`;
      const raw = entry.indexed?.read() ?? entry;
      // Collect the keys during a full rewrite so indexing never decodes these files twice.
      if (entry.indexed && layout && hashKeys) {
        (layout.indexedKeys ??= new Map()).set(path, hashKeys(raw, entries.length));
      }
      // On-disk records have no object identity in common with other entries.
      const value = JSON.stringify(
        serializeFile(raw, tables, path, entry.indexed ? undefined : locations),
      );
      if (layout) {
        offset += Buffer.byteLength(key);
        const length = Buffer.byteLength(value);
        layout.ranges.set(path, [offset, length]);
        offset += length;
      }
      yield key + value;
    }
    // Encoded after the files, which may have added to the intern tables.
    const header = {
      ...extra,
      version: USAGE_SCAN_CACHE_VERSION,
      grokTurnFallback: true,
      piCacheWrite1h: true,
      codexRepeatedSnapshot: true,
      models: tables.models,
      sessions: tables.sessions,
    };
    if (layout) layout.header = header;
    yield `},${JSON.stringify(header).slice(1)}`;
  }
  // Snapshot now: the encoding runs later, while the file is written.
  return (cache, extra) => encode([...cache], extra);
}

/**
 * Reads a document too large for one string, fed in chunks. The intern tables follow the files, so
 * each file stays as bytes, outside the JS heap, and is parsed when `decodeScanCache` reaches it.
 */
export function makeScanCacheReader(layout?: ScanLayout) {
  let offset = 0;
  const root: Record<string, unknown> = {};
  const files: Record<string, unknown> = {};
  let parts: Uint8Array[] = [];
  let depth = 0;
  let started = false;
  let inString = false;
  let escaped = false;
  let inFiles = false;
  let filePath: string | undefined;

  const take = () => {
    const bytes = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
    parts = [];
    return bytes;
  };
  const text = (bytes: Uint8Array) =>
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
  const endMember = (end: number) => {
    const bytes = take();
    if (!inFiles) {
      const member = text(bytes);
      if (member.trim() !== "") Object.assign(root, JSON.parse(`{${member}}`));
      return;
    }
    if (filePath === undefined) {
      if (text(bytes).trim() !== "") throw new SyntaxError("Malformed usage scan cache");
      return;
    }
    if (layout) {
      layout.ranges.set(filePath, [end - bytes.length, bytes.length]);
      filePath = undefined;
      return;
    }
    Object.defineProperty(files, filePath, {
      configurable: true,
      enumerable: true,
      get: () => {
        try {
          return JSON.parse(text(bytes));
        } catch {
          // Rejected by the decoder like any other corrupt entry.
          return undefined;
        }
      },
    });
    filePath = undefined;
  };

  return {
    push(chunk: Uint8Array) {
      let start = 0;
      const cut = (index: number) => {
        parts.push(chunk.subarray(start, index));
        start = index + 1;
      };
      for (let index = 0; index < chunk.length; index++) {
        const byte = chunk[index]!;
        if (inString) {
          if (escaped) escaped = false;
          else if (byte === 0x5c) escaped = true;
          else if (byte === 0x22) inString = false;
          continue;
        }
        if (depth === 0) {
          if (byte === 0x20 || (byte >= 0x09 && byte <= 0x0d)) continue;
          if (started || byte !== 0x7b) throw new SyntaxError("Malformed usage scan cache");
          started = true;
          depth = 1;
          start = index + 1;
          continue;
        }
        switch (byte) {
          case 0x22: // "
            inString = true;
            break;
          case 0x7b: // {
          case 0x5b: // [
            depth++;
            if (depth === 2 && byte === 0x7b) {
              cut(index);
              const key = take();
              if (text(key).trim() === '"files":') {
                inFiles = true;
                root.files = files;
              } else {
                parts = [key];
                start = index;
              }
            }
            break;
          case 0x7d: // }
          case 0x5d: // ]
            if (depth === 1 || (depth === 2 && inFiles)) {
              cut(index);
              endMember(offset + index);
              inFiles = false;
            }
            depth--;
            break;
          case 0x2c: // ,
            if (depth === 1 || (depth === 2 && inFiles)) {
              cut(index);
              endMember(offset + index);
            }
            break;
          case 0x3a: // :
            if (depth === 2 && inFiles) {
              cut(index);
              filePath = String(JSON.parse(text(take())));
            }
            break;
        }
      }
      if (depth > 0) parts.push(chunk.subarray(start));
      offset += chunk.length;
    },
    /** Throws when the document was cut short. */
    end(): unknown {
      if (!started || depth !== 0) throw new SyntaxError("Truncated usage scan cache");
      if (layout) {
        const { files: _, ...header } = root;
        layout.header = header;
      }
      return root;
    },
  };
}

type PathRange = [start: number, count: number];
const isPathOrder = Schema.is(Schema.Array(Schema.Tuple([Schema.Int, Schema.Int])));

function rowCount(entry: CachedFile) {
  return (
    1 +
    (entry.indexed?.count ?? entry.records.length) +
    entry.tailRecords.length +
    entry.malformedRecords.length
  );
}

/**
 * File order carries dedupe precedence, so a changes file saves it as ranges over the base paths
 * followed by the paths the changes add. A path in no range was removed.
 */
export function scanCacheBase(id: string, files: ScanCache, paths = [...files.keys()]) {
  const indexes = new Map(paths.map((path, index) => [path, index]));
  const entries = new WeakSet(files.values());
  let baseRows = 0;
  for (const entry of files.values()) baseRows += rowCount(entry);
  return {
    id,
    includes: (entry: CachedFile) => entries.has(entry),
    register: (entry: CachedFile) => entries.add(entry),
    /** Undefined when the base must be rewritten: a quarter of either side is new or obsolete. */
    changes(current: ScanCache) {
      const changes: ScanCache = new Map();
      const order: PathRange[] = [];
      let next = indexes.size;
      let totalRows = 0;
      let unchangedRows = 0;
      for (const [path, entry] of current) {
        const baseIndex = indexes.get(path);
        const index = baseIndex ?? next++;
        const last = order.at(-1);
        if (last !== undefined && last[0] + last[1] === index) last[1] += 1;
        else order.push([index, 1]);
        const rows = rowCount(entry);
        totalRows += rows;
        if (baseIndex !== undefined && entries.has(entry)) unchangedRows += rows;
        else changes.set(path, entry);
      }
      if (
        (totalRows - unchangedRows) * 4 >= totalRows ||
        (baseRows - unchangedRows) * 4 >= baseRows
      ) {
        return undefined;
      }
      const appendOnly = order.length === 1 && current.size === next;
      return { files: changes, order: appendOnly ? undefined : order };
    },
    /** Undefined when the saved order does not fit this base. */
    restoreOrder(
      overlaid: ScanCache,
      patch: { readonly paths: readonly string[]; readonly order?: unknown },
    ): ScanCache | undefined {
      if (patch.order === undefined) return overlaid;
      if (!isPathOrder(patch.order)) return undefined;
      const ordered = [...paths, ...patch.paths.filter((path) => !indexes.has(path))];
      const restored: ScanCache = new Map();
      for (const [start, count] of patch.order) {
        if (start < 0 || count <= 0 || start + count > ordered.length) return undefined;
        for (const path of ordered.slice(start, start + count)) {
          const entry = overlaid.get(path);
          if (entry !== undefined) restored.set(path, entry);
        }
      }
      return restored;
    },
  };
}

function isRecordArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function decodeScanCache(
  document: unknown,
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
  pool = new Map<string, UsageRecord>(),
): ScanCache {
  const cache: ScanCache = new Map();
  const decode = makeScanFileDecoder(document, formats, cache, pool);
  if (!decode) return cache;
  const { files } = document as SerializedCache;
  if (typeof files !== "object" || files === null) return cache;
  for (const path of Object.keys(files)) {
    const entry = decode(files[path]);
    if (entry) cache.set(path, entry);
  }
  return cache;
}

// Validate shared tables once, including for random reads of a single saved file.
export function makeScanFileDecoder(
  document: unknown,
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
  cache?: ScanCache,
  pool?: Map<string, UsageRecord>,
) {
  const isValidState = makeStateValidators(formats);
  if (typeof document !== "object" || document === null) return;

  const root = document as Partial<SerializedCache>;
  const version = root.version;
  if (
    typeof version !== "number" ||
    version < SPEED_COMPATIBLE_SINCE_VERSION ||
    version > USAGE_SCAN_CACHE_VERSION
  ) {
    return;
  }
  if (!isRecordArray(root.models) || !isRecordArray(root.sessions)) return;

  if (!root.models.every((value) => typeof value === "string")) return;
  if (!root.sessions.every((value) => typeof value === "string")) return;
  const models = root.models as readonly string[];
  const sessions = root.sessions as readonly string[];

  // Reject entire corrupt entries; partial survivors would appear warm and hide usage until the file changes.
  const decodeRecords = (
    rows: readonly unknown[],
    provider: UsageProviderKind,
    sessionId?: string,
  ): UsageRecord[] | null => {
    const records: UsageRecord[] = [];
    const isClaude = provider === "claude";
    const isPi = provider === "pi";
    const isLegacyGrok = provider === "grok" && version < 17;
    const supportsUnresolvedTier = version >= 7;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!Array.isArray(row)) return null;
      if (sessionId !== undefined && row.length === 3) {
        // Rejecting a source also invalidates forks that reference it. Only a live
        // transcript can restore usage unique to a rejected fork.
        const [path, start, count] = row;
        const source = cache?.get(path);
        if (source?.provider !== "claude") return null;
        const original = source.records;
        if (
          !Number.isSafeInteger(start) ||
          start < 0 ||
          !Number.isSafeInteger(count) ||
          count < 1 ||
          start + count > original.length
        )
          return null;
        for (let j = start; j < start + count; j++) records.push(original[j]!);
        continue;
      }
      if (row.length < 11) return null;
      const timestampMs = row[0];
      const modelIndex = row[1];
      const sessionIndex = row[2];
      const uncached = row[3];
      const cached = row[4];
      const cacheCreation = row[5];
      const output = row[6];
      const reasoning = row[7];
      const dedupeKey = row[8];
      const reportedCostUsd = row[9];
      const speedIndex = row[10];
      const rateModelIndex = row[11];
      const unresolvedServiceTierTurnId = row[12];
      const cacheCreation1h = row.length > 13 && row[13] !== undefined ? row[13] : 0;
      const modelCalls = row.length > 14 && row[14] !== undefined ? row[14] : 1;

      const speed = typeof speedIndex === "number" ? SPEEDS[speedIndex] : undefined;
      const model = typeof modelIndex === "number" ? models[modelIndex] : undefined;
      const rateModel = typeof rateModelIndex === "number" ? models[rateModelIndex] : undefined;
      if (
        typeof timestampMs !== "number" ||
        !Number.isFinite(timestampMs) ||
        model === undefined ||
        (unresolvedServiceTierTurnId != null && typeof unresolvedServiceTierTurnId !== "string") ||
        typeof cacheCreation1h !== "number" ||
        !Number.isFinite(cacheCreation1h) ||
        typeof modelCalls !== "number" ||
        !Number.isFinite(modelCalls) ||
        modelCalls < 0 ||
        (rateModelIndex != null && rateModel === undefined) ||
        typeof uncached !== "number" ||
        !Number.isFinite(uncached) ||
        typeof cached !== "number" ||
        !Number.isFinite(cached) ||
        typeof cacheCreation !== "number" ||
        !Number.isFinite(cacheCreation) ||
        typeof output !== "number" ||
        !Number.isFinite(output) ||
        typeof reasoning !== "number" ||
        !Number.isFinite(reasoning) ||
        speed === undefined
      ) {
        return null;
      }

      // Unchanged and deleted transcripts may only exist in the cache, so the
      // parser cannot remove their previously saved synthetic rows.
      if (isClaude && model === CLAUDE_SYNTHETIC_MODEL) continue;
      if (isPi && model.startsWith(`${PI_FAUX_PROVIDER}/`)) continue;

      const calls = Math.trunc(modelCalls);
      const record: {
        provider: UsageProviderKind;
        timestampMs: number;
        model: string;
        rateModel?: string;
        sessionId: string;
        totals: {
          uncachedInputTokens: number;
          cachedInputTokens: number;
          cacheCreationTokens: number;
          outputTokens: number;
          reasoningTokens: number;
        };
        cacheCreation1hTokens?: number;
        reportedCostUsd: number | null;
        speed: UsageSpeed;
        modelCalls?: number;
        unresolvedServiceTierTurnId?: string;
        dedupeKey: string | null;
      } = {
        provider,
        timestampMs,
        model,
        sessionId: (typeof sessionIndex === "number" ? sessions[sessionIndex] : undefined) ?? "",
        totals: {
          uncachedInputTokens: uncached,
          cachedInputTokens: cached,
          cacheCreationTokens: cacheCreation,
          outputTokens: output,
          reasoningTokens: reasoning,
        },
        reportedCostUsd: typeof reportedCostUsd === "number" ? reportedCostUsd : null,
        speed,
        dedupeKey:
          typeof dedupeKey !== "string"
            ? null
            : // Saved copies of moved transcripts must still match the re-parsed v17 key.
              isLegacyGrok &&
                dedupeKey.endsWith(`:${model}`) &&
                !dedupeKey.endsWith(`:${timestampMs}:${model}`)
              ? `${dedupeKey.slice(0, -model.length)}${timestampMs}:${model}`
              : dedupeKey,
      };
      if (rateModel !== undefined) record.rateModel = rateModel;
      if (cacheCreation1h > 0) record.cacheCreation1hTokens = cacheCreation1h;
      if (calls > 1) record.modelCalls = calls;
      if (supportsUnresolvedTier && unresolvedServiceTierTurnId != null) {
        record.unresolvedServiceTierTurnId = unresolvedServiceTierTurnId;
      }
      records.push(record);
    }
    return records;
  };

  return (raw: unknown): CachedFile | undefined => {
    if (typeof raw !== "object" || raw === null) return;
    const entry = raw as Partial<SerializedFile>;
    if (typeof entry.s !== "number" || typeof entry.m !== "number") return;
    if (entry.p === undefined) return;
    const format = formats.get(entry.p);
    if (format === undefined) return;
    if (!isRecordArray(entry.r) || !isRecordArray(entry.t)) return;
    const malformedCount = entry.mr === undefined ? 0 : entry.mr;
    if (!Number.isSafeInteger(malformedCount) || malformedCount < 0) return;
    const malformedRecords = entry.mt ?? (malformedCount === 0 ? [] : undefined);
    if (
      malformedRecords !== undefined &&
      (!Array.isArray(malformedRecords) ||
        malformedRecords.length !== malformedCount ||
        !malformedRecords.every(Number.isFinite))
    )
      return;
    // A count saved without dates cannot be limited to a window, so the file re-parses whole.
    const undated = malformedRecords === undefined;
    // Position fields feed byte offsets and a Buffer allocation in the reader,
    // so anything outside their real ranges must reject the entry: a bogus
    // guard length would otherwise fail every parse of the file, silently
    // dropping its usage instead of costing the documented cold re-parse.
    if (
      typeof entry.o !== "number" ||
      !Number.isSafeInteger(entry.o) ||
      entry.o < 0 ||
      typeof entry.gl !== "number" ||
      !Number.isSafeInteger(entry.gl) ||
      entry.gl < 0 ||
      entry.gl > GUARD_LENGTH ||
      entry.gl > entry.o ||
      typeof entry.gh !== "number" ||
      !Number.isFinite(entry.gh)
    ) {
      return;
    }
    // Keep history for deleted rollouts, but re-parse incompatible reducer state: v13 1h cache
    // writes, v14 Codex ledgers, v15 rewound Codex counters, v17 time-keyed Grok turns, v18 Grok
    // modelCalls, v19 Claude thinking tokens, v21 Grok negative model costs, `grokTurnFallback`
    // all-zero Grok model counts, `piCacheWrite1h` Pi one-hour cache writes.
    const legacy =
      // Copilot used to skip compactions and saved no session state.
      (entry.p === "githubCopilot" && entry.cs == null) ||
      (entry.p === "claude" && version < 19) ||
      (entry.p === "grok" && (version < 21 || root.grokTurnFallback !== true)) ||
      (entry.p === "pi" && root.piCacheWrite1h !== true) ||
      (format.state !== undefined &&
        (version < 6 ||
          // A repeated Codex snapshot could drop requests without counting a skipped record.
          (entry.p === "codex" && root.codexRepeatedSnapshot !== true)));
    // A corrupt state disqualifies the entry: resuming with it would attach
    // appended usage to the wrong model or replay fork-copied history.
    if (!legacy && !isValidState.get(entry.p)?.(entry.cs)) return;
    const resumable = !legacy && !undated;

    const provider = entry.p;
    const sessionId = typeof entry.session === "number" ? sessions[entry.session] : undefined;
    if (
      entry.session !== undefined &&
      (provider !== "claude" || version < 23 || sessionId === undefined)
    )
      return;
    const records = decodeRecords(entry.r, provider, sessionId);
    const tailRecords = decodeRecords(entry.t, provider);
    if (records === null || tailRecords === null) return;

    return {
      size: legacy || undated ? -1 : entry.s,
      mtimeMs: entry.m,
      provider,
      ...(provider === "claude" && pool
        ? shareClaudeRecords(records, tailRecords, pool, sessionId)
        : { records, ...(sessionId === undefined ? {} : { sessionId }) }),
      tailRecords,
      malformedRecords: malformedRecords ?? [],
      position: resumable
        ? {
            ...(typeof entry.fi === "string" ? { fileId: entry.fi } : {}),
            resumeOffset: entry.o,
            guardLength: entry.gl,
            guardHash: entry.gh,
            state: entry.cs,
          }
        : { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
    };
  };
}

function makeStateValidators(
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
): ReadonlyMap<UsageProviderKind, (value: unknown) => boolean> {
  return new Map(
    [...formats].map(([provider, format]) => {
      const isState = format.state === undefined ? undefined : Schema.is(format.state.schema);
      return [
        provider,
        (value: unknown) => value === null || (isState !== undefined && isState(value)),
      ] as const;
    }),
  );
}

/** Pass only newline-terminated records: an unterminated tail can still change, so the aggregator merges it per scan. */
export function dedupeWithinFile(records: readonly UsageRecord[]): readonly UsageRecord[] {
  const kept: UsageRecord[] = [];
  const firstIndex = new Map<string, number>();
  for (const record of records) {
    if (record.dedupeKey !== null) {
      const index = firstIndex.get(record.dedupeKey);
      if (index !== undefined) {
        kept[index] = mergeUsageCopies(kept[index]!, record);
        continue;
      }
      firstIndex.set(record.dedupeKey, kept.length);
    }
    kept.push(record);
  }
  return kept;
}
