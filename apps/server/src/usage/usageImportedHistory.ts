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

const IMPORTED_HISTORY_DIR_NAME = "usage-imports" as const;
const IMPORTED_HISTORY_FORMAT_VERSION = 1 as const;

const ImportedUsageSpeed = Schema.Literals(["standard", "fast", "ultrafast"]);

const ImportedUsageSourceMeta = Schema.Struct({
  id: TrimmedNonEmptyString,
  hostId: Schema.optionalKey(TrimmedNonEmptyString),
  resolvedHomePath: Schema.optionalKey(TrimmedNonEmptyString),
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

export interface ImportedUsageSource {
  readonly provider: UsageProviderKind;
  readonly dir: string;
  readonly volumeId: string;
  readonly physicalSourceId?: string;
  readonly hostId?: string;
  readonly status?: UsageSource["status"];
  readonly message?: string;
  readonly files:
    | readonly {
        readonly path: string;
        readonly records: readonly UsageRecord[];
        readonly malformedRecords: readonly number[];
      }[]
    | null;
  readonly imported: true;
}

interface CachedImportFile {
  readonly size: number;
  readonly mtimeMs: number;
  readonly sources: readonly ImportedUsageSource[];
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
): readonly ImportedUsageSource[] {
  const byProvider = new Map<UsageProviderKind, UsageRecord[]>();
  for (const raw of document.records) {
    let bucket = byProvider.get(raw.provider);
    if (bucket === undefined) {
      bucket = [];
      byProvider.set(raw.provider, bucket);
    }
    bucket.push(toUsageRecord(raw));
  }
  const dir = document.source.resolvedHomePath ?? `imported:${document.source.id}`;
  const volumeId = document.source.volumeId ?? `imported:${document.source.id}`;
  const sources: ImportedUsageSource[] = [];
  for (const [provider, records] of byProvider) {
    sources.push({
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

function failedImportSource(filePath: string, fileName: string): ImportedUsageSource {
  return {
    provider: "codex",
    dir: `imported:${fileName}`,
    volumeId: `imported:${filePath}`,
    status: "failed",
    message: `Imported usage file '${fileName}' could not be read.`,
    files: null,
    imported: true,
  };
}

export function makeImportedHistoryReader(stateDir: string) {
  const cache = new Map<string, CachedImportFile>();

  const read = Effect.fn("usageImportedHistory.read")(function* () {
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
      return { sources: [] as readonly ImportedUsageSource[], changed };
    }

    const fileNames = entries.filter((name) => name.endsWith(".json")).toSorted();
    const livePaths = new Set<string>();
    const results: ImportedUsageSource[] = [];
    let changed = false;

    for (const fileName of fileNames) {
      const filePath = path.join(importsDir, fileName);
      livePaths.add(filePath);
      const info = yield* fileSystem
        .stat(filePath)
        .pipe(Effect.catchCause(() => Effect.succeed(null)));
      if (info === null || info.type !== "File") {
        if (info === null) {
          if (cache.delete(filePath)) changed = true;
          results.push(failedImportSource(filePath, fileName));
        }
        continue;
      }
      const size = Number(info.size);
      const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
      const cached = cache.get(filePath);
      if (cached !== undefined && cached.size === size && cached.mtimeMs === mtimeMs) {
        results.push(...cached.sources);
        continue;
      }
      changed = true;
      const parsed = yield* fileSystem.readFileString(filePath).pipe(
        Effect.flatMap((raw) => decodeImportedDocument(raw)),
        Effect.map((document) => documentToSources(filePath, document)),
        Effect.catchCause(() => Effect.succeed<readonly ImportedUsageSource[] | null>(null)),
      );
      if (parsed === null) {
        cache.delete(filePath);
        results.push(failedImportSource(filePath, fileName));
        continue;
      }
      cache.set(filePath, { size, mtimeMs, sources: parsed });
      results.push(...parsed);
    }

    for (const cachedPath of cache.keys()) {
      if (!livePaths.has(cachedPath)) {
        cache.delete(cachedPath);
        changed = true;
      }
    }
    return { sources: results, changed };
  });

  const cachedSources = (): readonly ImportedUsageSource[] => {
    const results: ImportedUsageSource[] = [];
    for (const entry of cache.values()) results.push(...entry.sources);
    return results;
  };

  return { read, cachedSources } as const;
}
