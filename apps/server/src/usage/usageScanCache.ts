import type { UsageProviderKind } from "@t3tools/contracts";
import type {
  TranscriptUsageFormat,
  UsageRecord,
  UsageSpeed,
} from "@t3tools/provider-core/server/usage";
import * as Schema from "effect/Schema";

import { CLAUDE_SYNTHETIC_MODEL } from "../provider/Drivers/claudeUsage.ts";
import { mergeUsageCopies } from "./usageAggregation.ts";
import { GUARD_LENGTH, type TranscriptParsePosition } from "./usageTranscriptReader.ts";

const USAGE_SCAN_CACHE_VERSION = 21 as const;
const SPEED_COMPATIBLE_SINCE_VERSION = 4;

/**
 * An older server sharing that directory cannot read a newer cache and would
 * replace it, dropping saved usage for deleted transcripts. Separate files keep
 * the newer one; older files are removed once it is saved.
 */
export const SCAN_CACHE_FILE_NAME = "usage-scan-cache-v21.json";
/** Older versions that saved a `.changes` file next to their snapshot. */
export const LEGACY_SCAN_CACHE_FILE_NAMES_WITH_CHANGES = ["usage-scan-cache-v20.json"] as const;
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

/**
 * Entries changed since the base snapshot, or undefined when the base must be rewritten because
 * the delta is large. File order carries dedupe precedence, so a changed order is saved as runs:
 * pairs of a start index in the base's paths and a length, with -1 for paths the base lacks.
 */
export function scanCacheBase(id: string, files: ScanCache) {
  const paths = [...files.keys()];
  const entries = new WeakSet(files.values());
  // Only a cache whose order left the base's needs to look paths up.
  let indexes: Map<string, number> | undefined;
  return {
    id,
    changes(current: ScanCache): { files: ScanCache; order?: number[] } | undefined {
      const changes: ScanCache = new Map();
      const order: number[] = [];
      let expected = 0;
      // Once every saved path was met in place, whatever follows is new: no lookup.
      let inPlaceSoFar = true;
      let totalRows = 0;
      let changedRows = 0;
      for (const [path, entry] of current) {
        let at = expected;
        if (paths[expected] !== path) {
          if (inPlaceSoFar && expected === paths.length) {
            at = -1;
          } else {
            inPlaceSoFar = false;
            indexes ??= new Map(paths.map((saved, index) => [saved, index]));
            at = indexes.get(path) ?? -1;
          }
        }
        if (at !== -1) expected = at + 1;
        const start = order.at(-2);
        const length = order.at(-1) ?? 0;
        if (length > 0 && (at === -1 ? start === -1 : start !== -1 && start! + length === at)) {
          order[order.length - 1] = length + 1;
        } else {
          order.push(at, 1);
        }
        const rows =
          1 + entry.records.length + entry.tailRecords.length + entry.malformedRecords.length;
        totalRows += rows;
        if (!entries.has(entry)) {
          changedRows += rows;
          changes.set(path, entry);
        }
      }
      if (changedRows * 4 >= totalRows || order.length * 2 >= paths.length + 8) return undefined;
      // The base's paths in place, then new ones, is what a changes file means without an order.
      const base = paths.length === 0 ? 0 : 2;
      const inPlace =
        order.length <= base + 2 &&
        (base === 0 || (order[0] === 0 && order[1] === paths.length)) &&
        (order.length === base || order[base] === -1);
      return inPlace ? { files: changes } : { files: changes, order };
    },
  };
}

/**
 * Overlays a changes document on its base, in the order it saved; without one, new paths go last.
 * Writes into `base.files`.
 */
export function applyScanCacheChanges(
  base: { readonly document: unknown; readonly files: ScanCache },
  changes: { readonly document: unknown; readonly files: ScanCache },
): ScanCache {
  const merged = base.files;
  for (const [path, entry] of changes.files) merged.set(path, entry);
  const saved = (document: unknown): Readonly<Record<string, unknown>> =>
    (document as { readonly files?: Readonly<Record<string, unknown>> } | null)?.files ?? {};
  const order = (changes.document as { readonly order?: unknown } | null)?.order;
  if (!Array.isArray(order) || order.length % 2 !== 0) return merged;
  const basePaths = Object.keys(saved(base.document));
  const newPaths = Object.keys(saved(changes.document)).filter(
    (path) => !Object.hasOwn(saved(base.document), path),
  );
  const ordered: ScanCache = new Map();
  let nextNew = 0;
  for (let index = 0; index < order.length; index += 2) {
    const start: unknown = order[index];
    const length: unknown = order[index + 1];
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length)) return merged;
    const from = start === -1 ? nextNew : (start as number);
    const source = start === -1 ? newPaths : basePaths;
    if (from < 0 || (length as number) < 1 || from + (length as number) > source.length) {
      return merged;
    }
    if (start === -1) nextNew = from + (length as number);
    for (let offset = from; offset < from + (length as number); offset++) {
      const entry = merged.get(source[offset]!);
      if (entry !== undefined) ordered.set(source[offset]!, entry);
    }
  }
  return ordered;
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
