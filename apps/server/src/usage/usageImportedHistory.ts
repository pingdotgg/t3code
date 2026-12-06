import {
  NonNegativeInt,
  TrimmedNonEmptyString,
  UsageProviderKind,
  UsageTokenTotals,
  type UsageSource,
} from "@t3tools/contracts";
import type { UsageRecord, UsageSpeed } from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const IMPORTED_HISTORY_DIR_NAME = "usage-imports" as const;
const IMPORTED_HISTORY_FORMAT_VERSION = 1 as const;

const ImportedUsageSpeed = Schema.Literals(["standard", "fast", "ultrafast"]);

const ImportedUsageSourceMeta = Schema.Struct({
  id: TrimmedNonEmptyString,
  hostId: Schema.optionalKey(TrimmedNonEmptyString),
  volumeId: Schema.optionalKey(Schema.String),
  physicalSourceId: Schema.optionalKey(TrimmedNonEmptyString),
});

const ImportedUsageTokenTotals = UsageTokenTotals.check(
  Schema.makeFilter((totals) => totals.reasoningTokens <= totals.outputTokens),
);

const ImportedUsageRecord = Schema.Struct({
  provider: UsageProviderKind,
  timestampMs: Schema.Finite,
  model: TrimmedNonEmptyString,
  rateModel: Schema.optionalKey(TrimmedNonEmptyString),
  sessionId: Schema.optionalKey(Schema.String),
  totals: ImportedUsageTokenTotals,
  cacheCreation1hTokens: Schema.optionalKey(NonNegativeInt),
  reportedCostUsd: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  speed: Schema.optionalKey(ImportedUsageSpeed),
  modelCalls: Schema.optionalKey(NonNegativeInt),
  dedupeKey: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  importId: Schema.optionalKey(TrimmedNonEmptyString),
});

export const ImportedUsageDocument = Schema.Struct({
  version: Schema.Literal(IMPORTED_HISTORY_FORMAT_VERSION),
  source: ImportedUsageSourceMeta,
  records: Schema.Array(ImportedUsageRecord),
});
export type ImportedUsageDocument = typeof ImportedUsageDocument.Type;

const decodeImportedDocument = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ImportedUsageDocument),
);

interface ImportedSourceFile {
  readonly path: string;
  readonly records: readonly UsageRecord[];
  readonly malformedRecords: readonly number[];
}

export interface ImportedUsageSource {
  readonly provider: UsageProviderKind;
  readonly dir: string;
  readonly volumeId: string;
  readonly physicalSourceId?: string;
  readonly hostId?: string;
  readonly status?: UsageSource["status"];
  readonly message?: string;
  readonly files: readonly ImportedSourceFile[] | null;
  readonly imported: true;
}

interface ParsedImportedSource extends ImportedUsageSource {
  readonly sourceId: string;
}

interface CachedImportFile {
  readonly size: number;
  readonly mtimeMs: number;
  readonly sources: readonly ParsedImportedSource[];
}

function toUsageRecord(record: typeof ImportedUsageRecord.Type): UsageRecord {
  const speed: UsageSpeed = record.speed ?? "standard";
  const dedupeKey =
    record.dedupeKey != null
      ? record.dedupeKey
      : record.importId !== undefined
        ? `import:${record.importId}`
        : null;
  return {
    provider: record.provider,
    timestampMs: record.timestampMs,
    model: record.model,
    ...(record.rateModel === undefined ? {} : { rateModel: record.rateModel }),
    sessionId: record.sessionId ?? "",
    totals: record.totals,
    ...(record.cacheCreation1hTokens !== undefined && record.cacheCreation1hTokens > 0
      ? { cacheCreation1hTokens: record.cacheCreation1hTokens }
      : {}),
    reportedCostUsd: record.reportedCostUsd ?? null,
    speed,
    ...(record.modelCalls !== undefined && record.modelCalls > 1
      ? { modelCalls: record.modelCalls }
      : {}),
    dedupeKey,
  };
}

function documentToSources(
  filePath: string,
  document: ImportedUsageDocument,
): readonly ParsedImportedSource[] {
  const byProvider = new Map<UsageProviderKind, UsageRecord[]>();
  for (const raw of document.records) {
    let bucket = byProvider.get(raw.provider);
    if (bucket === undefined) {
      bucket = [];
      byProvider.set(raw.provider, bucket);
    }
    bucket.push(toUsageRecord(raw));
  }
  const sourceId = document.source.id;
  const dir = `imported:${sourceId}`;
  const volumeId = document.source.volumeId ?? dir;
  const sources: ParsedImportedSource[] = [];
  for (const [provider, records] of byProvider) {
    sources.push({
      sourceId,
      provider,
      dir,
      volumeId,
      ...(document.source.hostId === undefined ? {} : { hostId: document.source.hostId }),
      ...(document.source.physicalSourceId === undefined
        ? {}
        : { physicalSourceId: document.source.physicalSourceId }),
      files: [{ path: filePath, records, malformedRecords: [] }],
      imported: true,
    });
  }
  return sources;
}

function failedImportSource(filePath: string, fileName: string): ParsedImportedSource {
  return {
    sourceId: `failed:${fileName}`,
    provider: "codex",
    dir: `imported:failed:${fileName}`,
    volumeId: `imported:${filePath}`,
    status: "failed",
    message: `Imported usage file '${fileName}' could not be read.`,
    files: null,
    imported: true,
  };
}

// Merge files that share one imported source identity so session counts stay unified, and
// disambiguate `dir` when distinct host/volume/physical identities reuse the same source.id.
function mergeImportedSources(
  entries: readonly ParsedImportedSource[],
): readonly ImportedUsageSource[] {
  const merged: ImportedUsageSource[] = [];
  const byIdentity = new Map<
    string,
    { source: ParsedImportedSource; files: ImportedSourceFile[] }
  >();
  const usedDirs = new Set<string>();

  const claimDir = (provider: UsageProviderKind, baseDir: string): string => {
    let candidate = baseDir;
    let suffix = 1;
    while (usedDirs.has(`${provider}\u0000${candidate}`)) {
      suffix += 1;
      candidate = `${baseDir}#${suffix}`;
    }
    usedDirs.add(`${provider}\u0000${candidate}`);
    return candidate;
  };

  for (const entry of entries) {
    if (entry.files === null) {
      const dir = claimDir(entry.provider, entry.dir);
      merged.push(dir === entry.dir ? entry : { ...entry, dir });
      continue;
    }
    const identityKey = JSON.stringify([
      entry.provider,
      entry.sourceId,
      entry.hostId ?? null,
      entry.volumeId,
      entry.physicalSourceId ?? null,
    ]);
    const existing = byIdentity.get(identityKey);
    if (existing !== undefined) {
      existing.files.push(...entry.files);
      continue;
    }
    const dir = claimDir(entry.provider, entry.dir);
    const files = [...entry.files];
    const combined: ParsedImportedSource = { ...entry, dir, files };
    byIdentity.set(identityKey, { source: combined, files });
    merged.push(combined);
  }
  return merged;
}

export function makeImportedHistoryReader(stateDir: string) {
  const cache = new Map<string, CachedImportFile>();
  const readLock = Semaphore.makeUnsafe(1);
  let generation = 0;

  const readUncached = Effect.fn("usageImportedHistory.read")(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const importsDir = path.join(stateDir, IMPORTED_HISTORY_DIR_NAME);
    const entries = yield* fileSystem.readDirectory(importsDir).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed<readonly string[] | null>(null),
      ),
      Effect.catchCause(() => Effect.succeed<readonly string[] | null>(null)),
    );
    if (entries === null) {
      const changed = cache.size > 0;
      cache.clear();
      if (changed) generation += 1;
      return { sources: [] as readonly ImportedUsageSource[], changed, version: generation };
    }

    const fileNames = entries.filter((name) => name.endsWith(".json")).toSorted();
    const livePaths = new Set<string>();
    const rawResults: ParsedImportedSource[] = [];
    let changed = false;

    for (const fileName of fileNames) {
      const filePath = path.join(importsDir, fileName);
      livePaths.add(filePath);
      const info = yield* fileSystem
        .stat(filePath)
        .pipe(Effect.catchCause(() => Effect.succeed(null)));
      if (info === null || info.type !== "File") {
        if (cache.delete(filePath)) changed = true;
        if (info === null) {
          rawResults.push(failedImportSource(filePath, fileName));
        }
        continue;
      }
      const size = Number(info.size);
      const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
      const cached = cache.get(filePath);
      if (cached !== undefined && cached.size === size && cached.mtimeMs === mtimeMs) {
        rawResults.push(...cached.sources);
        continue;
      }
      changed = true;
      const parsed = yield* fileSystem.readFileString(filePath).pipe(
        Effect.flatMap((raw) => decodeImportedDocument(raw)),
        Effect.map((document) => documentToSources(filePath, document)),
        Effect.catchCause(() => Effect.succeed<readonly ParsedImportedSource[] | null>(null)),
      );
      if (parsed === null) {
        const failed = [failedImportSource(filePath, fileName)];
        cache.set(filePath, { size, mtimeMs, sources: failed });
        rawResults.push(...failed);
        continue;
      }
      cache.set(filePath, { size, mtimeMs, sources: parsed });
      rawResults.push(...parsed);
    }

    for (const cachedPath of cache.keys()) {
      if (!livePaths.has(cachedPath)) {
        cache.delete(cachedPath);
        changed = true;
      }
    }
    if (changed) generation += 1;
    return { sources: mergeImportedSources(rawResults), changed, version: generation };
  });

  const read = () => readLock.withPermit(readUncached());

  const cachedSources = (): readonly ImportedUsageSource[] => {
    const rawResults: ParsedImportedSource[] = [];
    for (const [, entry] of [...cache.entries()].toSorted(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      rawResults.push(...entry.sources);
    }
    return mergeImportedSources(rawResults);
  };

  const version = (): number => generation;

  return { read, cachedSources, version } as const;
}
