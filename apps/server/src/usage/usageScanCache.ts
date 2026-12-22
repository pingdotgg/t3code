import type { UsageProviderKind } from "@t3tools/contracts";
import type {
  TranscriptUsageFormat,
  UsageRecord,
  UsageSpeed,
} from "@t3tools/provider-core/server/usage";
import * as Schema from "effect/Schema";

import { CLAUDE_SYNTHETIC_MODEL } from "../provider/Drivers/claudeUsage.ts";
import { mergeUsageCopies } from "./usageAggregation.ts";
import {
  GUARD_LENGTH,
  hashCacheDiscriminator,
  type TranscriptParsePosition,
} from "./usageTranscriptReader.ts";

const USAGE_SCAN_CACHE_VERSION = 22 as const;
const SPEED_COMPATIBLE_SINCE_VERSION = 4;

/**
 * An older server sharing that directory cannot read a newer cache and would
 * replace it, dropping saved usage for deleted transcripts. Separate files keep
 * the newer one; older files are removed once it is saved.
 */
export const SCAN_CACHE_FILE_NAME = "usage-scan-cache-v22.json";
/** Older versions that saved a `.changes` file next to their snapshot. */
export const LEGACY_SCAN_CACHE_FILE_NAMES_WITH_CHANGES = [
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

export interface CachedFile {
  readonly size: number;
  readonly mtimeMs: number;
  readonly provider: UsageProviderKind;
  readonly records: readonly UsageRecord[];
  /** Unterminated tail records stay separate because incremental parsing rereads them. */
  readonly tailRecords: readonly UsageRecord[];
  /** Whole-file timestamps, including diagnostics from the tentative tail. */
  readonly malformedRecords: readonly number[];
  readonly position: TranscriptParsePosition;
}

export type ScanCache = Map<string, CachedFile>;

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
  readonly r: readonly SerializedRecord[];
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

function serializeFile(entry: CachedFile, tables: InternTables): SerializedFile {
  const serializeRecord = (record: UsageRecord): SerializedRecord => [
    record.timestampMs,
    intern(tables.models, tables.modelIndex, record.model),
    intern(tables.sessions, tables.sessionIndex, record.sessionId),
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
  return {
    s: entry.size,
    m: entry.mtimeMs,
    p: entry.provider,
    r: entry.records.map(serializeRecord),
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
export function makeScanCacheWriter(): (
  cache: ScanCache,
  extra: Readonly<Record<string, unknown>>,
) => Iterable<string> {
  const tables = makeInternTables();
  function* encode(entries: readonly (readonly [string, CachedFile])[], extra: object) {
    yield '{"files":{';
    for (const [index, [path, entry]] of entries.entries()) {
      yield `${index === 0 ? "" : ","}${JSON.stringify(path)}:${JSON.stringify(serializeFile(entry, tables))}`;
    }
    // Encoded after the files, which may have added to the intern tables.
    const tail = JSON.stringify({
      ...extra,
      version: USAGE_SCAN_CACHE_VERSION,
      grokTurnFallback: true,
      piCacheWrite1h: true,
      models: tables.models,
      sessions: tables.sessions,
    });
    yield `},${tail.slice(1)}`;
  }
  // Snapshot now: the encoding runs later, while the file is written.
  return (cache, extra) => encode([...cache], extra);
}

type PathRange = [start: number, count: number];
const isPathOrder = Schema.is(Schema.Array(Schema.Tuple([Schema.Int, Schema.Int])));

function rowCount(entry: CachedFile) {
  return 1 + entry.records.length + entry.tailRecords.length + entry.malformedRecords.length;
}

/** Ranges index the base keys followed by newly added keys. Gaps remove files. */
export function scanCacheBase(id: string, files: ScanCache, paths = [...files.keys()]) {
  const indexes = new Map<string, number>();
  const rowsByIndex: number[] = [];
  let baseRows = 0;
  for (const path of paths) {
    indexes.set(path, indexes.size);
    const entry = files.get(path);
    const rows = entry === undefined ? 0 : rowCount(entry);
    rowsByIndex.push(rows);
    baseRows += rows;
  }
  const entries = new WeakSet(files.values());
  // A missing or reordered key would shift every subsequent ordinal, even in a valid range.
  const baseHash = hashCacheDiscriminator(JSON.stringify(paths));
  const orderHash = (
    patchPaths: readonly string[],
    order: readonly (readonly number[])[] | undefined,
  ) => hashCacheDiscriminator(JSON.stringify([baseHash, patchPaths, order]));
  return {
    id,
    changes(current: ScanCache) {
      const changes: ScanCache = new Map();
      const ranges: PathRange[] = [];
      let next = indexes.size;
      let totalRows = 0;
      let changedRows = 0;
      let removedRows = baseRows;
      for (const [path, entry] of current) {
        const index = indexes.get(path) ?? next++;
        const last = ranges.at(-1);
        if (last !== undefined && last[0] + last[1] === index) last[1]++;
        else ranges.push([index, 1]);
        if (index < indexes.size) removedRows -= rowsByIndex[index]!;
        const rows = rowCount(entry);
        totalRows += rows;
        if (index >= indexes.size || !entries.has(entry)) {
          changedRows += rows;
          changes.set(path, entry);
        }
      }
      if ((changedRows + removedRows) * 4 >= Math.max(baseRows, totalRows)) return undefined;
      const order = ranges.length === 1 && current.size === next ? undefined : ranges;
      return { files: changes, order, orderHash: orderHash([...changes.keys()], order) };
    },
    restoreOrder(
      overlaid: ScanCache,
      patch: {
        files: ScanCache;
        paths: readonly string[];
        order: unknown;
        orderHash: unknown;
      },
    ) {
      const { order } = patch;
      if (order !== undefined && !isPathOrder(order)) return undefined;
      if (patch.orderHash !== orderHash(patch.paths, order)) return undefined;
      if (order === undefined) return overlaid;
      const paths: (string | undefined)[] = [...indexes.keys()];
      for (const path of patch.paths) if (!indexes.has(path)) paths.push(path);
      const restored: ScanCache = new Map();
      for (const [start, count] of order) {
        if (start < 0 || count <= 0 || start + count > paths.length) return undefined;
        for (let i = start; i < start + count; i++) {
          const path = paths[i];
          if (path === undefined) return undefined;
          paths[i] = undefined;
          const entry = overlaid.get(path);
          if (entry !== undefined) restored.set(path, entry);
        }
      }
      for (const path of patch.files.keys()) if (!restored.has(path)) return undefined;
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
): ScanCache {
  const cache: ScanCache = new Map();
  const isValidState = makeStateValidators(formats);
  if (typeof document !== "object" || document === null) return cache;

  const root = document as Partial<SerializedCache>;
  const version = root.version;
  if (
    typeof version !== "number" ||
    version < SPEED_COMPATIBLE_SINCE_VERSION ||
    version > USAGE_SCAN_CACHE_VERSION
  ) {
    return cache;
  }
  if (!isRecordArray(root.models) || !isRecordArray(root.sessions)) return cache;
  if (typeof root.files !== "object" || root.files === null) return cache;

  if (!root.models.every((value) => typeof value === "string")) return cache;
  if (!root.sessions.every((value) => typeof value === "string")) return cache;
  const models = root.models as readonly string[];
  const sessions = root.sessions as readonly string[];

  // Reject entire corrupt entries; partial survivors would appear warm and hide usage until the file changes.
  const decodeRecords = (
    rows: readonly unknown[],
    provider: UsageProviderKind,
  ): UsageRecord[] | null => {
    const records: UsageRecord[] = [];
    const isClaude = provider === "claude";
    const isLegacyGrok = provider === "grok" && version < 17;
    const supportsUnresolvedTier = version >= 7;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!Array.isArray(row) || row.length < 11) return null;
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
      // parser cannot remove their previously saved local placeholders.
      if (isClaude && model === CLAUDE_SYNTHETIC_MODEL) continue;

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

  for (const [path, raw] of Object.entries(root.files)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Partial<SerializedFile>;
    if (typeof entry.s !== "number" || typeof entry.m !== "number") continue;
    if (entry.p === undefined) continue;
    const format = formats.get(entry.p);
    if (format === undefined) continue;
    if (!isRecordArray(entry.r) || !isRecordArray(entry.t)) continue;
    const malformedCount = entry.mr === undefined ? 0 : entry.mr;
    if (!Number.isSafeInteger(malformedCount) || malformedCount < 0) continue;
    const malformedRecords = entry.mt ?? (malformedCount === 0 ? [] : undefined);
    if (
      malformedRecords !== undefined &&
      (!Array.isArray(malformedRecords) ||
        malformedRecords.length !== malformedCount ||
        !malformedRecords.every(Number.isFinite))
    )
      continue;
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
      continue;
    }
    // Keep history for deleted rollouts, but re-parse incompatible reducer state: v13 1h cache
    // writes, v14 Codex ledgers, v15 rewound Codex counters, v17 time-keyed Grok turns, v18 Grok
    // modelCalls, v19 Claude thinking tokens, v21 Grok negative model costs, `grokTurnFallback`
    // all-zero Grok model counts, `piCacheWrite1h` Pi one-hour cache writes.
    const legacy =
      (entry.p === "claude" && version < 19) ||
      (entry.p === "grok" && (version < 21 || root.grokTurnFallback !== true)) ||
      (entry.p === "pi" && root.piCacheWrite1h !== true) ||
      (format.state !== undefined &&
        (version < 6 ||
          (entry.p === "codex" && (version < 14 || (version < 15 && malformedCount > 0)))));
    // A corrupt state disqualifies the entry: resuming with it would attach
    // appended usage to the wrong model or replay fork-copied history.
    if (!legacy && !isValidState.get(entry.p)?.(entry.cs)) continue;
    // Before v16 a Codex baseline can lack the time of its latest move, or carry an older one,
    // and that time keeps a re-emitted older snapshot from billing twice. A grown file re-parses
    // whole instead of resuming.
    const resumable = !legacy && !undated && !(entry.p === "codex" && version < 16);

    const provider = entry.p;
    const records = decodeRecords(entry.r, provider);
    const tailRecords = decodeRecords(entry.t, provider);
    if (records === null || tailRecords === null) continue;

    cache.set(path, {
      size: legacy || undated ? -1 : entry.s,
      mtimeMs: entry.m,
      provider,
      records,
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
    });
  }

  return cache;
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
