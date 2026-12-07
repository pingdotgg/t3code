// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous digest inside the pure usage summary builder.
import * as NodeCrypto from "node:crypto";
import {
  defaultInstanceIdForDriver,
  providerInstanceConfigEnabledFlag,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ThreadId,
  type UsageAccessRequest,
  USAGE_CONTRACT_VERSION,
  type ServerSettings as ServerSettingsValue,
  type UsageProviderKind,
  type UsageSource,
  type UsagePricing,
  UsageSummary,
  type UsageSummaryInput,
  UsageReadError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientResponse } from "effect/http";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { formatMalformedUsageWarning } from "@t3tools/shared/usageFormat";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BUILT_IN_USAGE_DRIVERS, type BuiltInUsageReadersEnv } from "../provider/builtInDrivers.ts";
import type { ProviderDriver } from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type {
  ProviderUsageInstance,
  TranscriptUsageFormat,
  UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { grokUsageFormat } from "./grokTranscriptUsage.ts";
import {
  canonicalModelFilter,
  keepsUsageRecord,
  makeUsageDayFormatter,
  preAggregateFileRecords,
  resolveModelAliases,
  usageTimestampFilter,
  UsageAggregator,
  type PreAggregatedFileRollup,
} from "./usageAggregation.ts";
import { resolveThreadUsageScope, type UsageSessions } from "./threadUsageScope.ts";
import {
  createOverrideRateTable,
  isUnlistedModel,
  parseRateTable,
  type RateTable,
} from "./usagePricing.ts";
import { piLaunchSessionDir } from "@t3tools/provider-pi/server/usage";
import {
  DESKTOP_HOST_SCOPE_ENV,
  hashCacheDiscriminator,
  listTranscriptFiles,
  readDirectoryVolumeId,
  readPhysicalSourceId,
  readTranscriptRecords,
} from "./usageTranscriptReader.ts";
import {
  decodeScanCache,
  dedupeWithinFile,
  LEGACY_SCAN_CACHE_FILE_NAMES,
  makeScanCacheWriter,
  SCAN_CACHE_FILE_NAME,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";

const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const LITELLM_RATES_API_URL =
  "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main";

const RATES_TTL_MS = 24 * 60 * 60 * 1000;

const RATES_REFRESH_FLOOR_MS = 60 * 1000;

// mtime slack includes writes just before local midnight on the window's first day.
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const MAX_HOURLY_WINDOW_MS = 24 * 60 * 60 * 1000;

const STALE_TEMP_DIRECTORY_MS = 60 * 60 * 1000;

const TRANSCRIPT_READ_CONCURRENCY = 4;
const TRANSCRIPT_DIR_CONCURRENCY = 4;
const PERSIST_DEBOUNCE_MS = 2_000;
const SUMMARY_CACHE_CAPACITY = 16;
const PERSISTED_SUMMARY_LIMIT = 6;
const SUMMARY_DISK_CACHE_FILE_NAME = "usage-summary-cache-v1.json";
const FILE_ROLLUP_CONTEXT_LIMIT = 2;
const SCOPED_WALK_SETTLE_MS = 2_000;
// A reused walk misses usage written after it, so a settled thread reuses one only this long.
const SCOPED_WALK_REUSE_MS = 60_000;
const CURSOR_ATTRIBUTION_GAP_MESSAGE =
  "Some Cursor account usage could not be matched to this thread's conversations; the thread total may be incomplete.";

const transcriptReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "transcripts" ? [{ driver, reader: driver.usage }] : [],
);

const scanReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "scan" ? [{ driver, reader: driver.usage }] : [],
);

const legacyGrokInstances = (settings: ServerSettingsValue) =>
  Object.entries(settings.providerInstances).filter(
    ([, instance]) =>
      instance.driver === "grok" &&
      instance.usageAccess === "allowed" &&
      grokInstanceEnabled(instance),
  );

const providerRateModels = new Map(
  BUILT_IN_USAGE_DRIVERS.flatMap(({ usage }) =>
    usage?.rateModel === undefined ? [] : [[usage.provider, usage.rateModel] as const],
  ),
);

const transcriptFormats = new Map(
  transcriptReaders.map(({ reader }) => [reader.provider, reader.format] as const),
);
transcriptFormats.set("grok", grokUsageFormat);

interface TranscriptSource {
  readonly provider: UsageProviderKind;
  readonly format: TranscriptUsageFormat<unknown>;
  readonly dir: string;
  readonly instanceIds: Set<ProviderInstanceId>;
  readonly sourceDir?: string;
  readonly volumeId: string;
  readonly physicalSourceId?: string;
  readonly fileName?: string;
}

const RatesCacheFile = Schema.Struct({
  fetchedAtMs: Schema.Number,
  document: Schema.Unknown,
});
const decodeRatesCache = Schema.decodeUnknownEffect(Schema.fromJsonString(RatesCacheFile));
const encodeRatesCache = Schema.encodeEffect(Schema.fromJsonString(RatesCacheFile));

const PersistedSummaryCacheFile = Schema.Struct({
  version: Schema.Literal(1),
  contractVersion: Schema.Number,
  scanCacheSize: Schema.Number,
  scanCacheMtimeMs: Schema.Number,
  ratesCacheSize: Schema.Number,
  ratesCacheMtimeMs: Schema.Number,
  entries: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      summary: UsageSummary,
    }),
  ),
});
const decodePersistedSummaryCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedSummaryCacheFile),
);
const encodePersistedSummaryCache = Schema.encodeEffect(
  Schema.fromJsonString(PersistedSummaryCacheFile),
);

const ScanCacheJson = Schema.fromJsonString(Schema.Unknown);
const decodeScanCacheFile = Schema.decodeUnknownEffect(ScanCacheJson);
const encodeUsageKey = Schema.encodeSync(ScanCacheJson);
const CachedSource = Schema.Struct({ dir: Schema.String, volumeId: Schema.String });

// The retired Grok driver always resolves as disabled, so its usage follows the saved flags instead.
function grokInstanceEnabled(
  instance: Pick<ProviderInstanceConfig, "enabled" | "config">,
): boolean {
  const configEnabled = providerInstanceConfigEnabledFlag(instance.config);
  return (
    instance.enabled !== false &&
    configEnabled !== false &&
    (instance.enabled === true || configEnabled === true)
  );
}

function isLaterRead(a: CachedFile, b: CachedFile): boolean {
  return a.mtimeMs > b.mtimeMs || (a.mtimeMs === b.mtimeMs && a.size > b.size);
}

const sharedSessionProviders: ReadonlySet<UsageProviderKind> = new Set(
  transcriptReaders.flatMap(({ reader }) =>
    reader.format.sharedSessionsAcrossFiles ? [reader.provider] : [],
  ),
);

interface FileMeta {
  readonly minTimestampMs: number;
  readonly maxTimestampMs: number;
  readonly uniqueDedupeKeys: readonly string[];
  readonly hasDedupeKey: boolean;
  readonly allHaveDedupeKey: boolean;
  readonly hasInternalDuplicateKey: boolean;
  readonly hasUnresolvedTier: boolean;
  readonly models: readonly { readonly model: string; readonly rateModel?: string }[];
  readonly sessionIds: readonly string[];
  isolatedAtCollisionVersion: number;
  isolated: boolean;
}

const fileMetaCache = new WeakMap<CachedFile, FileMeta>();

function getFileMeta(entry: CachedFile): FileMeta {
  let meta = fileMetaCache.get(entry);
  if (meta !== undefined) return meta;
  let minTimestampMs = Number.POSITIVE_INFINITY;
  let maxTimestampMs = Number.NEGATIVE_INFINITY;
  let hasUnresolvedTier = false;
  let allHaveDedupeKey = true;
  let hasInternalDuplicateKey = false;
  const dedupeKeys = new Set<string>();
  const sessionIds = new Set<string>();
  const modelSeen = new Set<string>();
  const models: Array<{ readonly model: string; readonly rateModel?: string }> = [];
  const visit = (records: readonly UsageRecord[]) => {
    for (const record of records) {
      if (record.timestampMs < minTimestampMs) minTimestampMs = record.timestampMs;
      if (record.timestampMs > maxTimestampMs) maxTimestampMs = record.timestampMs;
      if (record.dedupeKey !== null) {
        if (dedupeKeys.has(record.dedupeKey)) hasInternalDuplicateKey = true;
        else dedupeKeys.add(record.dedupeKey);
      } else {
        allHaveDedupeKey = false;
      }
      if (record.unresolvedServiceTierTurnId !== undefined) hasUnresolvedTier = true;
      if (record.sessionId.length > 0) sessionIds.add(record.sessionId);
      const modelKey =
        record.rateModel === undefined ? record.model : `${record.model}\0${record.rateModel}`;
      if (!modelSeen.has(modelKey)) {
        modelSeen.add(modelKey);
        models.push(
          record.rateModel === undefined
            ? { model: record.model }
            : { model: record.model, rateModel: record.rateModel },
        );
      }
    }
  };
  visit(entry.records);
  visit(entry.tailRecords);
  const uniqueDedupeKeys = [...dedupeKeys];
  meta = {
    minTimestampMs,
    maxTimestampMs,
    uniqueDedupeKeys,
    hasDedupeKey: uniqueDedupeKeys.length > 0,
    allHaveDedupeKey,
    hasInternalDuplicateKey,
    hasUnresolvedTier,
    models,
    sessionIds: [...sessionIds],
    isolatedAtCollisionVersion: -1,
    isolated: false,
  };
  fileMetaCache.set(entry, meta);
  return meta;
}

// Only shared sessions need cross-file dedupe; per-file occurrence counts make other keys unique.
function sharedSessions(
  files: readonly {
    readonly records: readonly UsageRecord[];
    readonly cached?: CachedFile;
  }[],
): ReadonlySet<string> {
  const firstFile = new Map<string, number>();
  const shared = new Set<string>();
  for (const [index, file] of files.entries()) {
    if (file.cached !== undefined) {
      if (!sharedSessionProviders.has(file.cached.provider)) continue;
      for (const sessionId of getFileMeta(file.cached).sessionIds) {
        const first = firstFile.get(sessionId);
        if (first === undefined) firstFile.set(sessionId, index);
        else if (first !== index) shared.add(sessionId);
      }
      continue;
    }
    let previous = "";
    for (const { provider, sessionId } of file.records) {
      if (!sharedSessionProviders.has(provider) || sessionId === previous || sessionId.length === 0)
        continue;
      previous = sessionId;
      const first = firstFile.get(sessionId);
      if (first === undefined) firstFile.set(sessionId, index);
      else if (first !== index) shared.add(sessionId);
    }
  }
  return shared;
}
const decodeCachedSources = Schema.decodeUnknownOption(
  Schema.Struct({
    sources: Schema.Record(Schema.String, CachedSource),
    coveredSince: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  }),
);

/** A summary request once its thread, if any, is resolved to sessions. */
type UsageScanInput = Omit<UsageSummaryInput, "threadId">;

interface ScopedUsageScan {
  readonly threadId: ThreadId;
  readonly sessionsByInstance: ReadonlyMap<ProviderInstanceId, UsageSessions>;
  readonly settledAtMs: number | null;
  readonly activityKey: string;
}

export class UsageService extends Context.Service<
  UsageService,
  {
    readonly readSummary: (input: UsageSummaryInput) => Effect.Effect<UsageSummary, UsageReadError>;
    readonly refreshRates: Effect.Effect<UsagePricing>;
  }
>()("t3/usage/UsageService") {}

export const make = Effect.gen(function* () {
  const serviceScope = yield* Effect.scope;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const hostScope = hostEnvironment[DESKTOP_HOST_SCOPE_ENV]?.trim();
  // A mount or a directory's on-disk name does not change under a running server.
  // A miss is not cached: the directory may not exist yet.
  const physicalSourceIds = new Map<string, Promise<string | undefined>>();
  const physicalSourceId = (dir: string) =>
    Effect.promise(() => {
      const cached = physicalSourceIds.get(dir);
      if (cached !== undefined) return cached;
      const id = readPhysicalSourceId(dir, hostScope, hostPlatform);
      physicalSourceIds.set(dir, id);
      void id.then((resolved) => {
        if (resolved === undefined && physicalSourceIds.get(dir) === id) {
          physicalSourceIds.delete(dir);
        }
      });
      return id;
    });
  const hostname = yield* HostProcess.Hostname;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const readerContext = yield* Effect.context<BuiltInUsageReadersEnv>();

  const fileCache: ScanCache = new Map();
  let fileCacheVersion = 0;
  let persistedFileCacheVersion = -1;
  let dedupeCollisionVersion = 0;
  const dedupeKeyCounts = new Map<string, number>();
  const fileRollupCache = new WeakMap<CachedFile, Map<string, PreAggregatedFileRollup>>();

  const removeDedupeCounts = (entry: CachedFile) => {
    for (const key of getFileMeta(entry).uniqueDedupeKeys) {
      const count = dedupeKeyCounts.get(key);
      if (count === undefined) continue;
      if (count <= 1) dedupeKeyCounts.delete(key);
      else {
        dedupeKeyCounts.set(key, count - 1);
        if (count === 2) dedupeCollisionVersion += 1;
      }
    }
  };
  const addDedupeCounts = (entry: CachedFile) => {
    for (const key of getFileMeta(entry).uniqueDedupeKeys) {
      const next = (dedupeKeyCounts.get(key) ?? 0) + 1;
      dedupeKeyCounts.set(key, next);
      if (next === 2) dedupeCollisionVersion += 1;
    }
  };
  const setFileCache = (filePath: string, entry: CachedFile) => {
    const previous = fileCache.get(filePath);
    if (previous !== undefined) {
      removeDedupeCounts(previous);
      if (previous.provider !== entry.provider) {
        // Another provider took over this path in fileCache; invalidate the old provider's
        // freshness markers for enclosing directories so maxStaleMs cannot reuse empty cache.
        const prevPrefix = `${previous.provider}\0`;
        for (const key of lastFullScans.keys()) {
          if (
            key.startsWith(prevPrefix) &&
            isWithinDirectory(filePath, key.slice(prevPrefix.length))
          ) {
            lastFullScans.delete(key);
          }
        }
      }
    }
    addDedupeCounts(entry);
    fileCache.set(filePath, entry);
    fileCacheVersion += 1;
    if (scanCacheLoaded) scanCacheChangedSinceBoot = true;
  };
  const deleteFileCache = (filePath: string): boolean => {
    const previous = fileCache.get(filePath);
    if (previous === undefined) return false;
    removeDedupeCounts(previous);
    fileCache.delete(filePath);
    fileCacheVersion += 1;
    if (scanCacheLoaded) scanCacheChangedSinceBoot = true;
    return true;
  };
  const isIsolatedCachedFile = (entry: CachedFile): boolean => {
    if (entry.tailRecords.length > 0) return false;
    const meta = getFileMeta(entry);
    if (meta.hasUnresolvedTier || meta.hasInternalDuplicateKey) return false;
    if (meta.isolatedAtCollisionVersion === dedupeCollisionVersion) return meta.isolated;
    let isolated = true;
    for (const key of meta.uniqueDedupeKeys) {
      if (dedupeKeyCounts.get(key) !== 1) {
        isolated = false;
        break;
      }
    }
    meta.isolated = isolated;
    meta.isolatedAtCollisionVersion = dedupeCollisionVersion;
    return isolated;
  };

  let lastWalk:
    | {
        startedAtMs: number;
        windowStartMs: number;
        dirsKey: string;
        threadId: ThreadId | undefined;
        activityKey: string | undefined;
        /** Roots the walk found missing; a reuse lists them again in case they appeared. */
        absentDirs: Set<string>;
        /** Live transcript paths found by the walk, to detect retention cutoffs on reuse. */
        livePaths: Set<string>;
        done: Deferred.Deferred<void>;
      }
    | undefined;
  // Reads from concurrent windows can still hold the original record after it is corrected.
  const resolvedRecords = new WeakMap<UsageRecord, UsageRecord>();
  const correctedRecord = (record: UsageRecord) => resolvedRecords.get(record) ?? record;
  const correctedBatch = (records: readonly UsageRecord[]) =>
    records.some((record) => resolvedRecords.has(record)) ? records.map(correctedRecord) : records;
  const sourceCache = new Map<string, typeof CachedSource.Type>();
  // Earliest window start a complete scan read each transcript directory from.
  const coveredSince = new Map<string, number>();
  // Recent completed disk scans per transcript directory (widest + latest) for `maxStaleMs` reuse.
  const lastFullScans = new Map<
    string,
    Array<{ readonly scannedAtMs: number; readonly windowStartMs: number }>
  >();
  let lastScanReaderFreshAtMs = 0;
  const coverageKey = (source: TranscriptSource) => `${source.provider}\0${source.dir}`;
  let cacheDirty = false;
  const cover = (source: TranscriptSource, windowStartMs: number) => {
    if ((coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs) return;
    coveredSince.set(coverageKey(source), windowStartMs);
    cacheDirty = true;
  };
  const recordFullScan = (source: TranscriptSource, windowStartMs: number, scannedAtMs: number) => {
    const key = coverageKey(source);
    const current = lastFullScans.get(key) ?? [];
    // Drop entries superseded by this scan (narrower or equal window, older timestamp) and cap history.
    const kept = current.filter((entry) => entry.windowStartMs < windowStartMs).slice(-31);
    kept.push({ scannedAtMs, windowStartMs });
    lastFullScans.set(key, kept);
  };
  const freshFullScanAtMs = (
    source: TranscriptSource,
    windowStartMs: number,
    nowMs: number,
    maxStaleMs: number,
  ): number | undefined => {
    const entries = lastFullScans.get(coverageKey(source));
    if (entries === undefined) return undefined;
    let newest: number | undefined;
    for (const entry of entries) {
      if (entry.windowStartMs <= windowStartMs && nowMs - entry.scannedAtMs <= maxStaleMs) {
        if (newest === undefined || entry.scannedAtMs > newest) newest = entry.scannedAtMs;
      }
    }
    return newest;
  };
  const isWithinDirectory = (filePath: string, dir: string) => {
    const relative = path.relative(dir, filePath);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };

  const ratesCachePath = path.join(config.stateDir, "usage-model-rates.json");
  const scanCachePath = path.join(config.stateDir, SCAN_CACHE_FILE_NAME);
  const summaryCachePath = path.join(config.stateDir, SUMMARY_DISK_CACHE_FILE_NAME);
  const statFingerprint = (filePath: string) =>
    fileSystem.stat(filePath).pipe(
      Effect.map((info) => ({
        size: Number(info.size),
        mtimeMs: Option.getOrUndefined(info.mtime)?.getTime() ?? 0,
      })),
      Effect.catchCause(() => Effect.succeed({ size: 0, mtimeMs: 0 })),
    );
  const writeCacheFile = (filePath: string, contents: string | Iterable<string>) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const hostIdPath = path.join(config.baseDir, "usage-host-id");
  const explicitHostId = hostEnvironment["T3CODE_HOST_ID"]?.trim();
  const hostId =
    explicitHostId ||
    (yield* fileSystem.readFileString(hostIdPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* fileSystem.makeDirectory(config.baseDir, { recursive: true });
              const tempDirectory = yield* fileSystem.makeTempDirectoryScoped({
                directory: config.baseDir,
                prefix: "usage-host-id.",
              });
              const tempFile = path.join(tempDirectory, "identity");
              yield* fileSystem.writeFileString(tempFile, `${hostname}\n`);
              // Publish complete contents without replacing another initializer's identity.
              yield* fileSystem.link(tempFile, hostIdPath).pipe(
                Effect.catchIf(
                  (error) => error.reason._tag === "AlreadyExists",
                  () => Effect.void,
                ),
              );
              return yield* fileSystem.readFileString(hostIdPath);
            }),
          ),
      ),
      Effect.map((value) => value.trim() || hostname),
      Effect.orElseSucceed(() => hostname),
    ));
  let rates: RateTable = new Map();
  let ratesVersion = 0;
  let persistedRatesVersion = 0;
  let ratesFileUpdatedSinceBoot = false;
  let ratesFetchedAtMs: number | null = null;
  let ratesLastFailedAtMs: number | null = null;
  let ratesStatus: UsagePricing["status"] = "unavailable";
  let backgroundRatesRefreshRunning = false;
  const ratesLock = yield* Semaphore.make(1);

  const pricing = (): UsagePricing => ({
    status: ratesStatus,
    source: LITELLM_RATES_URL,
    fetchedAt:
      ratesFetchedAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ratesFetchedAtMs)),
    knownModels: rates.size,
  });

  const fetchRates = (url: string, accept = "application/json") =>
    httpClient.get(url, { headers: { accept } }).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.map((document) => {
        const parsed = parseRateTable(document);
        return parsed.size > 0 ? { document, parsed } : null;
      }),
      Effect.timeout(10_000),
      Effect.catchCause(() => Effect.succeed(null)),
    );

  // Outside ratesLock, which a slow fetch holds: a provisional answer prices with these.
  const loadSavedRates = yield* Effect.cached(
    fileSystem.readFileString(ratesCachePath).pipe(
      Effect.flatMap((raw) => decodeRatesCache(raw)),
      Effect.map((saved) => {
        const parsed = parseRateTable(saved.document);
        if (parsed.size === 0) return;
        rates = parsed;
        ratesVersion += 1;
        persistedRatesVersion = ratesVersion;
        ratesFetchedAtMs = saved.fetchedAtMs;
        ratesStatus = "cached";
      }),
      Effect.ignoreCause,
    ),
  );

  const fetchAndSaveRates = Effect.fn("UsageService.fetchAndSaveRates")(function* () {
    const now = yield* Clock.currentTimeMillis;
    let fetched = yield* fetchRates(LITELLM_RATES_URL);
    if (fetched === null) {
      fetched = yield* fetchRates(LITELLM_RATES_API_URL, "application/vnd.github.raw+json");
    }
    if (fetched === null) {
      ratesLastFailedAtMs = yield* Clock.currentTimeMillis;
      if (rates.size > 0) ratesStatus = "cached";
      return;
    }

    rates = fetched.parsed;
    ratesVersion += 1;
    ratesFileUpdatedSinceBoot = true;
    ratesFetchedAtMs = now;
    ratesLastFailedAtMs = null;
    ratesStatus = "fresh";

    const savedRatesVersion = ratesVersion;
    yield* encodeRatesCache({ fetchedAtMs: now, document: fetched.document }).pipe(
      Effect.flatMap((contents) => writeCacheFile(ratesCachePath, contents)),
      Effect.tap(() =>
        Effect.sync(() => {
          persistedRatesVersion = savedRatesVersion;
        }),
      ),
      Effect.ignoreCause,
    );
  });

  const ensureRates = Effect.fn("UsageService.ensureRates")(function* (force: boolean) {
    yield* loadSavedRates;
    const now = yield* Clock.currentTimeMillis;
    const maxAgeMs = force ? RATES_REFRESH_FLOOR_MS : RATES_TTL_MS;
    if (ratesFetchedAtMs !== null && now - ratesFetchedAtMs < maxAgeMs) return;
    if (ratesLastFailedAtMs !== null && now - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS) return;

    // When cached rates are already available, refresh stale tables in the background so a slow
    // GitHub fetch never stalls Usage tab loads; forced refreshes and cold starts still await.
    if (!force && rates.size > 0) {
      ratesStatus = "cached";
      yield* Effect.uninterruptible(
        Effect.suspend(() => {
          if (backgroundRatesRefreshRunning) return Effect.void;
          backgroundRatesRefreshRunning = true;
          return ratesLock
            .withPermit(
              Effect.gen(function* () {
                const insideNow = yield* Clock.currentTimeMillis;
                if (ratesFetchedAtMs !== null && insideNow - ratesFetchedAtMs < RATES_TTL_MS) {
                  return;
                }
                if (
                  ratesLastFailedAtMs !== null &&
                  insideNow - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS
                ) {
                  return;
                }
                yield* fetchAndSaveRates();
              }),
            )
            .pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  backgroundRatesRefreshRunning = false;
                }),
              ),
              Effect.forkDetach,
              Effect.asVoid,
            );
        }),
      );
      return;
    }

    yield* ratesLock.withPermit(
      Effect.gen(function* () {
        const insideNow = yield* Clock.currentTimeMillis;
        if (ratesFetchedAtMs !== null && insideNow - ratesFetchedAtMs < maxAgeMs) return;
        if (
          ratesLastFailedAtMs !== null &&
          insideNow - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS
        ) {
          return;
        }
        yield* fetchAndSaveRates();
      }),
    );
  });

  // Rates are kept for RATES_TTL_MS, so a model released after the table was fetched would stay unpriced
  // that long. A scan that meets a model the table does not list refetches early: once per model against
  // a fresh table, with loadRates keeping RATES_REFRESH_FLOOR_MS between attempts.
  const checkedUnlistedModels = new Set<string>();
  const refreshForUnlistedModels = Effect.fn("UsageService.refreshForUnlistedModels")(function* (
    models: ReadonlySet<string>,
  ) {
    const unlisted = [...models].filter(
      (model) => !checkedUnlistedModels.has(model) && isUnlistedModel(rates, model),
    );
    if (unlisted.length === 0) return;
    yield* ensureRates(true);
    const now = yield* Clock.currentTimeMillis;
    // A failed fetch leaves the models unchecked, so a later scan tries again.
    if (ratesFetchedAtMs === null || now - ratesFetchedAtMs >= RATES_REFRESH_FLOOR_MS) return;
    for (const model of unlisted) checkedUnlistedModels.add(model);
  });

  const refreshRates = ensureRates(true).pipe(
    Effect.map(pricing),
    Effect.withSpan("UsageService.refreshRates"),
  );

  const readSettings = settingsService.getSettings.pipe(
    Effect.catchCause(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Server settings could not be read.",
          cause: Cause.squash(cause),
        }),
    ),
  );

  // Only enabled instances, and only those the user allowed; the rest are never read.
  const usageInstances = Effect.fn("UsageService.usageInstances")(function* <Config>(
    driver: ProviderDriver<Config, unknown, unknown>,
    settings: ServerSettingsValue,
    access: "allowed" | "unasked" = "allowed",
  ) {
    const entries = Object.entries(settings.providerInstances).filter(
      ([, instance]) => instance.driver === driver.driverKind,
    );
    const defaultId = defaultInstanceIdForDriver(driver.driverKind);
    if (
      driver.metadata.hasDefaultInstance !== false &&
      !Object.hasOwn(settings.providerInstances, defaultId)
    ) {
      entries.push([defaultId, { driver: driver.driverKind }]);
    }
    const decodeConfig = Schema.decodeUnknownOption(driver.configSchema);
    return yield* Effect.forEach(
      entries.filter(
        ([, instance]) =>
          resolveProviderInstanceEnabled(instance) &&
          (access === "allowed"
            ? instance.usageAccess === "allowed"
            : instance.usageAccess === undefined),
      ),
      Effect.fnUntraced(function* ([id, instance]) {
        const instanceConfig: ProviderUsageInstance<Config> = {
          instanceId: ProviderInstanceId.make(id),
          config: Option.getOrUndefined(decodeConfig(instance.config ?? {})),
          environment: yield* mergeProviderInstanceEnvironment(
            instance.environment,
            hostEnvironment,
          ),
          configured: Object.hasOwn(settings.providerInstances, id),
        };
        return instanceConfig;
      }),
    );
  });

  // Enabled instances nobody has answered for yet. Finding a transcript folder only resolves paths.
  const accessRequests = Effect.fn("UsageService.accessRequests")(function* (
    settings: ServerSettingsValue,
  ) {
    const requests: Array<UsageAccessRequest> = [];
    for (const driver of BUILT_IN_USAGE_DRIVERS) {
      const reader = driver.usage;
      if (reader === undefined) continue;
      for (const instance of yield* usageInstances(driver, settings, "unasked")) {
        const paths =
          reader.kind === "transcripts"
            ? (yield* reader.directories(instance, { awaitRefresh: false })).flatMap((entry) =>
                entry.refreshing ? [] : [entry.dir],
              )
            : [];
        requests.push({
          instanceId: instance.instanceId,
          driver: driver.driverKind,
          provider: reader.provider,
          paths,
        });
      }
    }
    return requests;
  });

  const buildSummary = Effect.fn("UsageService.buildSummary")(function* (
    input: UsageScanInput,
    settings: ServerSettingsValue,
    buckets: UsageSummary["buckets"],
    sources: UsageSummary["sources"],
    summaryPricing: UsagePricing,
    startedAtMs: number,
  ) {
    const readAt = yield* DateTime.now;
    const finishedAtMs = yield* Clock.currentTimeMillis;
    return {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: DateTime.formatIso(readAt),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets,
      sources,
      pricing: summaryPricing,
      scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
      accessRequests: yield* accessRequests(settings).pipe(Effect.provideContext(readerContext)),
      revision: computeUsageSummaryRevision(input, buckets),
    } satisfies UsageSummary;
  });

  const resolveTranscriptDirs = Effect.fn("UsageService.resolveTranscriptDirs")(function* (
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
  ) {
    const dirs: Array<TranscriptSource> = [];
    const pending: Array<ScannedDir> = [];
    const seen = new Set<string>();
    const resolveSourcePath = (provider: UsageProviderKind, directory: string) =>
      fileSystem
        .realPath(directory)
        .pipe(
          Effect.orElseSucceed(
            () => sourceCache.get(`${provider}\0${directory}`)?.dir ?? directory,
          ),
        );
    const sources = yield* Effect.forEach(transcriptReaders, ({ driver, reader }) =>
      Effect.gen(function* () {
        const instances = yield* usageInstances(driver, settings);
        const directories = yield* Effect.forEach(instances, (instance) =>
          Effect.map(reader.directories(instance, { awaitRefresh }), (entries) =>
            entries.map((entry) => ({ ...entry, instanceId: instance.instanceId })),
          ),
        );
        return {
          provider: reader.provider,
          format: reader.format,
          directories: directories.flat(),
        };
      }),
    );
    // The retired ACP driver still has transcripts on disk. Honor existing usage grants.
    const grokDirectories = yield* Effect.forEach(legacyGrokInstances(settings), ([id, instance]) =>
      Effect.gen(function* () {
        const environment = yield* mergeProviderInstanceEnvironment(
          instance.environment?.filter(({ name }) => name.toUpperCase() === "GROK_HOME"),
          hostEnvironment,
        );
        const home = yield* HostProcess.HomeDirectory;
        return {
          dir: path.resolve(
            expandHomePath(environment.GROK_HOME?.trim() || path.join(home, ".grok"), home),
            "sessions",
          ),
          fileName: "updates.jsonl",
          instanceId: ProviderInstanceId.make(id),
        };
      }),
    );
    sources.push({ provider: "grok", format: grokUsageFormat, directories: grokDirectories });
    for (const { provider, format, directories } of sources) {
      for (const { dir: directory, sourceDir, fileName, refreshing, instanceId } of directories) {
        if (refreshing) {
          if (sourceDir !== undefined) continue;
          const key = `${provider}\0${directory}`;
          if (seen.has(key)) {
            pending
              .find((entry) => `${entry.provider}\0${entry.dir}` === key)
              ?.instanceIds?.add(instanceId);
            continue;
          }
          seen.add(key);
          pending.push({
            provider,
            dir: directory,
            instanceIds: new Set([instanceId]),
            volumeId: "",
            files: [],
            refreshing,
          });
          continue;
        }
        const sourceKey = provider + "\0" + directory;
        const previous = sourceCache.get(sourceKey);
        const dir = yield* resolveSourcePath(provider, directory);
        const resolvedSourceDir =
          sourceDir === undefined ? undefined : yield* resolveSourcePath(provider, sourceDir);
        const currentVolumeId = yield* Effect.promise(() => readDirectoryVolumeId(dir));
        const needsHistoryCheck =
          previous?.dir === dir &&
          previous.volumeId !== "" &&
          currentVolumeId !== "" &&
          previous.volumeId !== currentVolumeId;
        const hasRetainedHistory =
          needsHistoryCheck &&
          fileCache
            .entries()
            .some(
              ([filePath, entry]) =>
                entry.provider === provider &&
                entry.mtimeMs >= retentionCutoffMs &&
                (entry.records.length + entry.tailRecords.length > 0 ||
                  entry.malformedRecords.length > 0) &&
                isWithinDirectory(filePath, dir),
            );
        const volumeId =
          previous?.dir === dir && (hasRetainedHistory || !currentVolumeId)
            ? previous.volumeId || currentVolumeId
            : currentVolumeId;
        if (previous?.dir !== dir || previous.volumeId !== volumeId) {
          sourceCache.set(sourceKey, { dir, volumeId });
          cacheDirty = true;
        }
        const key = `${provider}\0${dir}`;
        if (seen.has(key)) {
          const existing = dirs.find((entry) => `${entry.provider}\0${entry.dir}` === key);
          if (existing !== undefined) {
            existing.instanceIds.add(instanceId);
          }
          continue;
        }
        seen.add(key);
        const sourceId = yield* physicalSourceId(dir);
        dirs.push({
          provider,
          format,
          dir,
          instanceIds: new Set([instanceId]),
          ...(resolvedSourceDir === undefined ? {} : { sourceDir: resolvedSourceDir }),
          volumeId,
          ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
          ...(fileName === undefined ? {} : { fileName }),
        });
      }
    }
    return { dirs, pending };
  });

  let scanCacheLoaded = false;
  // Share first loads so concurrent readers cannot scan against a still-empty cache.
  const ensureScanCacheLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const readDocument = (filePath: string) =>
        fileSystem.readFileString(filePath).pipe(
          Effect.flatMap((raw) => decodeScanCacheFile(raw)),
          Effect.catchCause(() => Effect.succeed(null)),
        );
      let document = yield* readDocument(scanCachePath);
      const current = document !== null;
      for (const fileName of LEGACY_SCAN_CACHE_FILE_NAMES) {
        if (document !== null) break;
        document = yield* readDocument(path.join(config.stateDir, fileName));
        cacheDirty = document !== null;
      }
      if (document === null) {
        scanCacheLoaded = true;
        return;
      }
      const decoded = decodeScanCache(document, transcriptFormats);
      for (const [path, entry] of decoded) setFileCache(path, entry);
      if (current && !cacheDirty) persistedFileCacheVersion = fileCacheVersion;
      scanCacheLoaded = true;
      const saved = (document as { readonly files?: unknown }).files;
      const complete =
        typeof saved === "object" && saved !== null && Object.keys(saved).length === decoded.size;
      const sources = decodeCachedSources(document);
      if (Option.isSome(sources)) {
        for (const [key, source] of Object.entries(sources.value.sources))
          sourceCache.set(key, source);
        // Coverage describes the saved files, so it needs every one, in this version's format.
        if (current && complete && fileCache.size > 0) {
          for (const [key, since] of Object.entries(sources.value.coveredSince ?? {}))
            coveredSince.set(key, since);
        }
      }
    }),
  );

  interface PersistedSummaryEntry {
    readonly summary: UsageSummary;
    readonly ratesVersion: number;
    readonly fileCacheVersion: number;
    readonly fromDisk?: boolean;
  }

  const persistedSummaries = new Map<string, PersistedSummaryEntry>();
  let summaryCacheDirty = false;
  let scanCacheChangedSinceBoot = false;
  let persistedSummaryMeta: {
    readonly scanCacheSize: number;
    readonly scanCacheMtimeMs: number;
    readonly ratesCacheSize: number;
    readonly ratesCacheMtimeMs: number;
  } | null = null;

  const SAFE_USAGE_ENV_KEYS = new Set([
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "HOME",
    "USERPROFILE",
    "PI_CODING_AGENT_DIR",
    "PI_CODING_AGENT_SESSION_DIR",
    "GROK_HOME",
    "OPENCODE_DATA_DIR",
    "XDG_DATA_HOME",
    "ANTIGRAVITY_DATA_DIR",
    "MUSE_HOME",
  ]);

  const persistedSummarySettings = (settings: ServerSettingsValue) => ({
    usageHistoryRetentionDays: settings.usageHistoryRetentionDays,
    usagePriceOverrides: settings.usagePriceOverrides,
    usageModelAliases: settings.usageModelAliases,
    providerInstances: Object.entries(settings.providerInstances)
      .map(([id, instance]) => {
        const instanceConfig =
          typeof instance.config === "object" && instance.config !== null
            ? (instance.config as Record<string, unknown>)
            : undefined;
        const normalizeEnvName = (name: string) =>
          hostPlatform === "win32" ? name.toUpperCase() : name;
        const safeEnvMap = new Map<string, string | null>();
        for (const variable of instance.environment ?? []) {
          const normalizedName = normalizeEnvName(variable.name);
          if (!SAFE_USAGE_ENV_KEYS.has(normalizedName)) continue;
          // Like mergeProviderInstanceEnvironment, an unresolved secret reference unsets the name.
          if (typeof variable.value !== "string") {
            safeEnvMap.set(normalizedName, null);
            continue;
          }
          const encodedValue = variable.sensitive
            ? `sha256:${hashCacheDiscriminator(variable.value)}`
            : variable.value;
          safeEnvMap.set(normalizedName, encodedValue);
        }
        const safeEnv = [...safeEnvMap.entries()].sort(([a], [b]) => a.localeCompare(b));
        const piSessionDir =
          instance.driver === "pi" && typeof instanceConfig?.["launchArgs"] === "string"
            ? (piLaunchSessionDir(instanceConfig["launchArgs"]) ?? null)
            : null;
        const cursorKeyVar =
          instance.driver === "cursor"
            ? instance.environment?.findLast(
                (variable) => normalizeEnvName(variable.name) === "CURSOR_API_KEY",
              )
            : undefined;
        const cursorKey = typeof cursorKeyVar?.value === "string" ? cursorKeyVar.value.trim() : "";
        // An unresolved secret unsets the name instead of inheriting it, so it needs its own key.
        const cursorAccountDiscriminator =
          cursorKeyVar !== undefined && typeof cursorKeyVar.value !== "string"
            ? "unresolved"
            : cursorKey.length > 0
              ? `sha256:${hashCacheDiscriminator(cursorKey)}`
              : null;
        return [
          id,
          instance.driver,
          instance.driver === "grok"
            ? grokInstanceEnabled(instance)
            : resolveProviderInstanceEnabled(instance),
          instance.usageAccess ?? null,
          typeof instanceConfig?.["setupMode"] === "string" ? instanceConfig["setupMode"] : null,
          typeof instanceConfig?.["homePath"] === "string" ? instanceConfig["homePath"] : null,
          typeof instanceConfig?.["binaryPath"] === "string" ? instanceConfig["binaryPath"] : null,
          piSessionDir,
          cursorAccountDiscriminator,
          safeEnv,
        ] as const;
      })
      .sort(([a], [b]) => a.localeCompare(b)),
  });

  const persistedSummaryKey = (input: UsageSummaryInput, settings: ServerSettingsValue) =>
    JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.modelFilter ?? null,
      persistedSummarySettings(settings),
    ]);

  const rememberPersistedSummary = (
    key: string,
    summary: UsageSummary,
    entryRatesVersion: number,
    entryFileCacheVersion: number,
  ) => {
    if (persistedSummaries.has(key)) persistedSummaries.delete(key);
    persistedSummaries.set(key, {
      summary,
      ratesVersion: entryRatesVersion,
      fileCacheVersion: entryFileCacheVersion,
    });
    if (persistedSummaries.size > PERSISTED_SUMMARY_LIMIT) {
      const oldest = persistedSummaries.keys().next().value;
      if (oldest !== undefined) persistedSummaries.delete(oldest);
    }
    summaryCacheDirty = true;
  };

  const ensurePersistedSummariesLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const raw = yield* fileSystem.readFileString(summaryCachePath);
      const saved = yield* decodePersistedSummaryCache(raw);
      if (saved.contractVersion !== USAGE_CONTRACT_VERSION) return;
      const [scanStat, ratesStat] = yield* Effect.all([
        statFingerprint(scanCachePath),
        statFingerprint(ratesCachePath),
      ]);
      // Drop stale disk snapshots on load so a later flush can never re-stamp them as valid.
      if (
        scanStat.size === 0 ||
        scanStat.size !== saved.scanCacheSize ||
        scanStat.mtimeMs !== saved.scanCacheMtimeMs ||
        ratesStat.size !== saved.ratesCacheSize ||
        ratesStat.mtimeMs !== saved.ratesCacheMtimeMs
      ) {
        return;
      }
      persistedSummaryMeta = {
        scanCacheSize: saved.scanCacheSize,
        scanCacheMtimeMs: saved.scanCacheMtimeMs,
        ratesCacheSize: saved.ratesCacheSize,
        ratesCacheMtimeMs: saved.ratesCacheMtimeMs,
      };
      for (const entry of saved.entries) {
        if (!persistedSummaries.has(entry.key)) {
          persistedSummaries.set(entry.key, {
            summary: entry.summary,
            ratesVersion: -1,
            fileCacheVersion: -1,
            fromDisk: true,
          });
        }
      }
    }).pipe(Effect.ignoreCause),
  );

  const writeScanCache = makeScanCacheWriter();
  // Serialize writes so concurrently finished window scans cannot overwrite newer snapshots.
  const persistLock = yield* Semaphore.make(1);

  // The saved cache supersedes older versions. Temp folders an aborted write left behind are
  // removed once idle for an hour, so a write in progress from another server survives.
  let supersededFilesRemoved = false;
  const removeSupersededCacheFiles = Effect.gen(function* () {
    for (const fileName of LEGACY_SCAN_CACHE_FILE_NAMES) {
      yield* fileSystem.remove(path.join(config.stateDir, fileName)).pipe(Effect.ignore);
    }
    const tempPrefixes = [SCAN_CACHE_FILE_NAME, ...LEGACY_SCAN_CACHE_FILE_NAMES].map(
      (fileName) => `${fileName}.`,
    );
    const staleBeforeMs = (yield* Clock.currentTimeMillis) - STALE_TEMP_DIRECTORY_MS;
    for (const name of yield* fileSystem.readDirectory(config.stateDir)) {
      if (!tempPrefixes.some((prefix) => name.startsWith(prefix))) continue;
      const tempPath = path.join(config.stateDir, name);
      yield* fileSystem.stat(tempPath).pipe(
        Effect.flatMap((info) => {
          const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
          return info.type === "Directory" && mtimeMs !== undefined && mtimeMs <= staleBeforeMs
            ? fileSystem.remove(tempPath, { recursive: true })
            : Effect.void;
        }),
        Effect.ignore,
      );
    }
  }).pipe(Effect.ignore);

  // Clear dirty before encoding to retain concurrent changes; restore it on failure for retry.
  const persistCaches = Effect.gen(function* () {
    if (cacheDirty) {
      cacheDirty = false;
      const snapshotFileCacheVersion = fileCacheVersion;
      yield* Effect.sync(() =>
        writeScanCache(fileCache, {
          sources: Object.fromEntries(sourceCache),
          coveredSince: Object.fromEntries(coveredSince),
        }),
      ).pipe(
        Effect.flatMap((contents) => writeCacheFile(scanCachePath, contents)),
        Effect.tap(() =>
          Effect.sync(() => {
            persistedFileCacheVersion = snapshotFileCacheVersion;
          }),
        ),
        Effect.andThen(
          Effect.suspend(() => {
            if (supersededFilesRemoved) return Effect.void;
            supersededFilesRemoved = true;
            return removeSupersededCacheFiles;
          }),
        ),
        Effect.catchCause(() =>
          Effect.sync(() => {
            cacheDirty = true;
          }),
        ),
      );
    }
    if (
      summaryCacheDirty &&
      persistedSummaries.size > 0 &&
      !cacheDirty &&
      persistedFileCacheVersion === fileCacheVersion &&
      persistedRatesVersion === ratesVersion
    ) {
      const [scanStat, ratesStat] = yield* Effect.all([
        statFingerprint(scanCachePath),
        statFingerprint(ratesCachePath),
      ]);
      // Keep summaryCacheDirty set if the scan cache snapshot is not on disk yet or drifted from
      // in-memory state, so the next flush writes both together.
      if (
        !cacheDirty &&
        persistedFileCacheVersion === fileCacheVersion &&
        persistedRatesVersion === ratesVersion &&
        scanStat.size > 0
      ) {
        summaryCacheDirty = false;
        const matchingEntries: Array<{ readonly key: string; readonly summary: UsageSummary }> = [];
        for (const [key, entry] of persistedSummaries) {
          const matches = entry.fromDisk
            ? !ratesFileUpdatedSinceBoot && !scanCacheChangedSinceBoot
            : entry.ratesVersion === ratesVersion && entry.fileCacheVersion === fileCacheVersion;
          if (matches) {
            matchingEntries.push({ key, summary: entry.summary });
          } else {
            persistedSummaries.delete(key);
          }
        }
        if (matchingEntries.length > 0) {
          const payload = {
            version: 1 as const,
            contractVersion: USAGE_CONTRACT_VERSION,
            scanCacheSize: scanStat.size,
            scanCacheMtimeMs: scanStat.mtimeMs,
            ratesCacheSize: ratesStat.size,
            ratesCacheMtimeMs: ratesStat.mtimeMs,
            entries: matchingEntries,
          };
          yield* encodePersistedSummaryCache(payload).pipe(
            Effect.flatMap((contents) => writeCacheFile(summaryCachePath, contents)),
            Effect.catchCause(() =>
              Effect.sync(() => {
                summaryCacheDirty = true;
              }),
            ),
          );
        }
      }
    }
  }).pipe(persistLock.withPermit, Effect.withSpan("UsageService.persistCaches"));

  let persistDebounceFiber: Fiber.Fiber<void> | undefined;
  const pendingPersists = new Set<Fiber.Fiber<void>>();
  const trackPersist = (effect: Effect.Effect<void>) =>
    Effect.forkDetach(effect).pipe(
      Effect.map((fiber) => {
        pendingPersists.add(fiber);
        fiber.addObserver(() => pendingPersists.delete(fiber));
        return fiber;
      }),
    );
  const schedulePersist = Effect.suspend(() => {
    if ((!cacheDirty && !summaryCacheDirty) || persistDebounceFiber !== undefined)
      return Effect.void;
    return Effect.forkDetach(
      Effect.sleep(Duration.millis(PERSIST_DEBOUNCE_MS)).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            persistDebounceFiber = undefined;
          }),
        ),
        Effect.andThen(trackPersist(persistCaches)),
        Effect.asVoid,
      ),
    ).pipe(
      Effect.map((fiber) => {
        persistDebounceFiber = fiber;
      }),
    );
  });
  const awaitPersisted = Effect.suspend(() => {
    const waiting = persistDebounceFiber;
    persistDebounceFiber = undefined;
    return (waiting !== undefined ? Fiber.interrupt(waiting) : Effect.void).pipe(
      Effect.andThen(Fiber.awaitAll([...pendingPersists])),
      Effect.andThen(
        Effect.suspend(() =>
          cacheDirty || summaryCacheDirty
            ? trackPersist(persistCaches).pipe(Effect.flatMap(Fiber.await))
            : Effect.void,
        ),
      ),
      Effect.andThen(
        Effect.forEach(
          scanReaders,
          ({ reader }) =>
            reader.awaitPersisted === undefined
              ? Effect.void
              : reader.awaitPersisted(config.stateDir).pipe(Effect.provideContext(readerContext)),
          { concurrency: "unbounded", discard: true },
        ),
      ),
      Effect.asVoid,
    );
  });
  yield* Effect.addFinalizer(() => awaitPersisted);

  /**
   * Reads run concurrently, and the caller stores updates in walk order rather
   * than completion order: saved records of deleted transcripts aggregate in
   * cache order, where the first copy of a duplicate decides its bucket. Untraced: a scan
   * reads thousands of files, so scanTranscriptDir records the counts instead.
   */
  const readFileRecords = Effect.fnUntraced(function* (
    filePath: string,
    size: number,
    mtimeMs: number,
    provider: UsageProviderKind,
    format: TranscriptUsageFormat<unknown>,
  ): Effect.fn.Return<{
    readonly records: readonly UsageRecord[];
    readonly malformedRecords: readonly number[];
    readonly cached?: CachedFile;
    readonly failed?: true;
    readonly update?: { readonly entry: CachedFile; readonly replaces: CachedFile | undefined };
  }> {
    const cached = fileCache.get(filePath);
    // Provider is part of the identity: if both providers were ever pointed
    // at one directory, a hit parsed by the other parser must not be reused.
    if (
      cached &&
      cached.size === size &&
      cached.mtimeMs === mtimeMs &&
      cached.provider === provider
    ) {
      return {
        records:
          cached.tailRecords.length === 0
            ? cached.records
            : [...cached.records, ...cached.tailRecords],
        malformedRecords: cached.malformedRecords,
        cached,
      };
    }

    // Only a strictly grown file may resume. Same size with a new mtime, or
    // a shrunken file, means rewritten content; re-parse it whole.
    const resumeFrom =
      cached !== undefined && cached.provider === provider && size > cached.size
        ? cached.position
        : undefined;

    const parsed = yield* Effect.promise(() => readTranscriptRecords(filePath, format, resumeFrom));
    // A read failure is not an empty transcript: caching it under this
    // (size, mtime) would silently drop the file's usage until it changes.
    if (parsed === null)
      return {
        records: cached?.provider === provider ? [...cached.records, ...cached.tailRecords] : [],
        malformedRecords: cached?.provider === provider ? cached.malformedRecords : [],
        failed: true,
      };

    const identity = (record: UsageRecord) =>
      encodeUsageKey([
        record.provider,
        record.sessionId,
        record.timestampMs,
        record.model,
        record.rateModel,
        record.totals,
        record.reportedCostUsd,
        record.dedupeKey,
      ]);
    if (!parsed.resumed && cached !== undefined && cached.provider === provider) {
      // A whole-file re-parse re-emits saved requests unresolved. Keep their saved tier
      // corrections, since the history that resolved them may no longer be available.
      // Equal requests keep their own corrections by matching occurrences in order.
      const saved = new Map<string, UsageRecord[]>();
      for (const previous of [...cached.records, ...cached.tailRecords]) {
        const corrected = correctedRecord(previous);
        const key = identity(corrected);
        const occurrences = saved.get(key);
        if (occurrences === undefined) saved.set(key, [corrected]);
        else occurrences.push(corrected);
      }
      for (const record of [...parsed.records, ...parsed.tailRecords]) {
        const corrected = saved.get(identity(record))?.shift();
        if (
          record.unresolvedServiceTierTurnId !== undefined &&
          corrected !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    if (parsed.resumed && cached !== undefined && cached.tailRecords.length > 0) {
      // Completing a tentative line reparses it. Reuse its saved correction only when the
      // same usage is emitted again, without putting inferred tiers in the parser state.
      const reparsed = [...parsed.records, ...parsed.tailRecords];
      for (const [index, previous] of cached.tailRecords.entries()) {
        const record = reparsed[index];
        const corrected = correctedRecord(previous);
        if (
          record?.unresolvedServiceTierTurnId !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined &&
          identity(record) === identity(corrected)
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    const base = parsed.resumed && cached !== undefined ? cached.records : [];
    const records = dedupeWithinFile([...base, ...parsed.records]);
    const tailRecords = parsed.tailRecords;

    return {
      records: tailRecords.length === 0 ? records : [...records, ...tailRecords],
      malformedRecords: parsed.malformedRecords,
      update: {
        entry: {
          size,
          mtimeMs,
          provider,
          records,
          tailRecords,
          malformedRecords: parsed.malformedRecords,
          position: parsed.position,
        },
        replaces: cached,
      },
    };
  });

  interface ScannedFile {
    readonly path: string;
    readonly records: readonly UsageRecord[];
    readonly malformedRecords: readonly number[];
    readonly cached?: CachedFile;
  }

  interface ScannedDir {
    readonly provider: UsageProviderKind;
    readonly dir: string;
    readonly instanceIds?: Set<ProviderInstanceId>;
    readonly sourceDir?: string;
    readonly volumeId: string;
    readonly physicalSourceId?: string;
    readonly hostId?: string;
    readonly status?: UsageSource["status"];
    readonly message?: string;
    readonly files: readonly ScannedFile[] | null;
    /** Every transcript path the walk listed, in walk order, whatever its mtime. */
    readonly walked?: readonly string[];
    readonly refreshing?: true;
  }

  const scanTranscriptDir = Effect.fn("UsageService.scanTranscriptDir")(function* (
    source: TranscriptSource,
    windowStartMs: number,
    skipWalk: boolean,
  ) {
    const { provider, format, dir, sourceDir, volumeId, physicalSourceId, fileName } = source;
    const identity = {
      provider,
      dir,
      instanceIds: source.instanceIds,
      ...(sourceDir === undefined ? {} : { sourceDir }),
      volumeId,
      ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
    };
    const exists = yield* fileSystem
      .exists(dir)
      .pipe(Effect.catchCause(() => Effect.succeed(false)));
    if (!exists) {
      if (!skipWalk) {
        cover(source, windowStartMs);
        recordFullScan(source, windowStartMs, yield* Clock.currentTimeMillis);
      }
      return { ...identity, files: null } satisfies ScannedDir;
    }
    if (skipWalk) return { ...identity, files: [] } satisfies ScannedDir;
    const { files, walked, failedPaths } = yield* Effect.promise(() =>
      listTranscriptFiles(dir, windowStartMs, fileName === undefined ? undefined : { fileName }),
    );
    const read = yield* Effect.forEach(
      files,
      (file) =>
        readFileRecords(file.path, file.size, file.mtimeMs, provider, format).pipe(
          Effect.map((result) => ({ path: file.path, ...result })),
        ),
      { concurrency: TRANSCRIPT_READ_CONCURRENCY },
    );
    const parsedFiles: ScannedFile[] = read.map(
      ({ path, records, malformedRecords, cached, update }) => {
        if (update === undefined) {
          return cached === undefined
            ? { path, records, malformedRecords }
            : { path, records, malformedRecords, cached };
        }
        // A scan of another window may have cached its own read of this file
        // meanwhile. Then keep whichever read saw the later file, so a slower
        // scan never replaces newer usage with older.
        const current = fileCache.get(path);
        if (
          current === update.replaces ||
          current === undefined ||
          isLaterRead(update.entry, current)
        ) {
          const stored: CachedFile = {
            ...update.entry,
            records: correctedBatch(update.entry.records),
            tailRecords: correctedBatch(update.entry.tailRecords),
          };
          setFileCache(path, stored);
          cacheDirty = true;
          return { path, records, malformedRecords, cached: stored };
        }
        return { path, records, malformedRecords };
      },
    );
    const livePaths = new Set(files.map((file) => file.path));
    for (const file of read) {
      if (file.failed || !file.path.endsWith(".jsonl.zst")) continue;
      const originalPath = file.path.slice(0, -4);
      // A successfully read archive replaces the original's saved records and diagnostics.
      if (!livePaths.has(originalPath) && deleteFileCache(originalPath)) cacheDirty = true;
    }
    const unread = failedPaths + read.filter((file) => file.failed).length;
    if (unread === 0) {
      cover(source, windowStartMs);
      recordFullScan(source, windowStartMs, yield* Clock.currentTimeMillis);
    }
    yield* Effect.annotateCurrentSpan({
      "usage.files": files.length,
      "usage.files_parsed": read.filter((file) => file.update !== undefined).length,
    });
    return {
      ...identity,
      files: parsedFiles,
      walked,
      ...(unread > 0
        ? {
            status: "partial",
            message: `${unread} transcript path(s) could not be read; usage may be incomplete.`,
          }
        : {}),
    } satisfies ScannedDir;
  });

  const collectDirs = Effect.fn("UsageService.collectDirs")(function* (
    { dirs, pending }: Effect.Success<ReturnType<typeof resolveTranscriptDirs>>,
    windowStartMs: number,
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
    transcriptsFromMemory: boolean,
    rewalkDirs: ReadonlySet<string>,
    scansFromMemory: boolean,
    startedAtMs: number,
    maxStaleMs: number | undefined,
  ) {
    let oldestReusedScanAtMs = startedAtMs;
    const scanReadersCouldReuse =
      !scansFromMemory &&
      maxStaleMs !== undefined &&
      maxStaleMs > 0 &&
      lastScanReaderFreshAtMs > 0 &&
      startedAtMs - lastScanReaderFreshAtMs <= maxStaleMs;
    if (scanReadersCouldReuse && lastScanReaderFreshAtMs < oldestReusedScanAtMs) {
      oldestReusedScanAtMs = lastScanReaderFreshAtMs;
    }

    const scans = Effect.forEach(
      scanReaders,
      ({ driver, reader }) =>
        usageInstances(driver, settings).pipe(
          Effect.flatMap((instances) =>
            reader.scan({
              instances,
              settings,
              windowStartMs,
              retentionCutoffMs,
              awaitRefresh,
              fromMemory: scansFromMemory,
              ...(scanReadersCouldReuse && maxStaleMs !== undefined ? { maxStaleMs } : {}),
              stateDir: config.stateDir,
            }),
          ),
          Effect.flatMap((sources) =>
            Effect.forEach(sources, ({ volumeId, instanceIds, ...source }) =>
              Effect.map(
                // A reader's own volumeId names a remote account, not a local directory.
                volumeId === undefined
                  ? Effect.all([
                      Effect.promise(() => readDirectoryVolumeId(source.dir)),
                      physicalSourceId(source.dir),
                    ])
                  : Effect.succeed<[string, string | undefined]>([volumeId, undefined]),
                ([resolved, sourceId]): ScannedDir => ({
                  ...source,
                  files: source.files?.map((file) => ({ ...file, malformedRecords: [] })) ?? null,
                  provider: reader.provider,
                  volumeId: resolved,
                  ...(instanceIds === undefined ? {} : { instanceIds: new Set(instanceIds) }),
                  ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
                }),
              ),
            ),
          ),
          Effect.provideContext(readerContext),
        ),
      { concurrency: "unbounded" },
    );

    // Scan independent transcript directories concurrently with bounded concurrency; Effect.forEach preserves order.
    const [transcripts, scanDirs] = yield* Effect.all(
      [
        Effect.forEach(
          dirs,
          (dir) => {
            const freshAt =
              !transcriptsFromMemory &&
              maxStaleMs !== undefined &&
              maxStaleMs > 0 &&
              !dirs.some(
                (other) =>
                  other.provider !== dir.provider &&
                  (isWithinDirectory(other.dir, dir.dir) || isWithinDirectory(dir.dir, other.dir)),
              )
                ? freshFullScanAtMs(dir, windowStartMs, startedAtMs, maxStaleMs)
                : undefined;
            if (freshAt !== undefined && freshAt < oldestReusedScanAtMs) {
              oldestReusedScanAtMs = freshAt;
            }
            return scanTranscriptDir(
              dir,
              windowStartMs,
              (transcriptsFromMemory && !rewalkDirs.has(dir.dir)) || freshAt !== undefined,
            );
          },
          { concurrency: TRANSCRIPT_DIR_CONCURRENCY },
        ),
        scans,
      ],
      { concurrency: "unbounded" },
    );
    const flattenedScanDirs = scanDirs.flat();
    if (
      !scansFromMemory &&
      !scanReadersCouldReuse &&
      !flattenedScanDirs.some(
        (source) =>
          source.refreshing === true || source.status === "partial" || source.status === "failed",
      )
    ) {
      lastScanReaderFreshAtMs = Math.max(lastScanReaderFreshAtMs, startedAtMs);
    }
    const scanned: readonly ScannedDir[] = [...transcripts, ...pending, ...flattenedScanDirs];
    return { scanned, effectiveScannedAtMs: oldestReusedScanAtMs };
  });

  const summaryCache = new Map<
    string,
    { readonly summary: UsageSummary; readonly scannedAtMs: number }
  >();

  const summaryCacheKey = (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    ratesVer: number,
    cacheVer: number,
  ) =>
    JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      input.untilTime ?? null,
      input.modelFilter ?? null,
      settings,
      ratesVer,
      cacheVer,
    ]);

  const rememberSummary = (key: string, summary: UsageSummary, scannedAtMs: number) => {
    if (summaryCache.has(key)) summaryCache.delete(key);
    summaryCache.set(key, { summary, scannedAtMs });
    if (summaryCache.size > SUMMARY_CACHE_CAPACITY) {
      const oldest = summaryCache.keys().next().value;
      if (oldest !== undefined) summaryCache.delete(oldest);
    }
  };

  const scanSummary = Effect.fn("UsageService.scanSummary")(function* (
    input: UsageScanInput,
    settings: ServerSettingsValue,
    provisional: boolean,
    scope: ScopedUsageScan | undefined,
  ) {
    if (input.sinceDay > input.untilDay) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
      });
    }

    let hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null = null;
    if (input.resolution === "hour") {
      const sinceTime =
        input.sinceTime === undefined ? Option.none() : DateTime.make(input.sinceTime);
      const untilTime =
        input.untilTime === undefined ? Option.none() : DateTime.make(input.untilTime);
      if (Option.isNone(sinceTime) || Option.isNone(untilTime)) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage requires valid sinceTime and untilTime instants",
        });
      }
      const sinceTimeMs = DateTime.toEpochMillis(sinceTime.value);
      const untilTimeMs = DateTime.toEpochMillis(untilTime.value);
      const durationMs = untilTimeMs - sinceTimeMs;
      if (durationMs <= 0 || durationMs > MAX_HOURLY_WINDOW_MS) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage window must be greater than zero and at most 24 hours",
        });
      }
      hourlyWindow = { sinceTimeMs, untilTimeMs };
    }

    const startedAtMs = yield* Clock.currentTimeMillis;
    if (scope?.sessionsByInstance.size === 0) {
      const aggregator = new UsageAggregator({
        timeZone: input.timeZone,
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        resolution: input.resolution ?? "day",
        ...hourlyWindow,
        rates,
        ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
      });
      return {
        summary: yield* buildSummary(
          input,
          settings,
          aggregator.finish().buckets,
          [],
          pricing(),
          startedAtMs,
        ),
        fromMemory: false,
      };
    }

    const windowStart = DateTime.make(`${input.sinceDay}T00:00:00Z`);
    if (Option.isNone(windowStart)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is not a valid date`,
      });
    }

    // On a restarted server before the large scan cache is parsed, answer a provisional daily
    // read straight from the persisted summary snapshot (validated against scan/rates cache stat)
    // and warm the raw caches in the background for the follow-up exact scan.
    if (scope === undefined && provisional && input.resolution !== "hour" && !scanCacheLoaded) {
      yield* ensurePersistedSummariesLoaded;
      const saved = persistedSummaries.get(persistedSummaryKey(input, settings))?.summary;
      if (saved !== undefined && persistedSummaryMeta !== null) {
        const [scanStat, ratesStat] = yield* Effect.all([
          statFingerprint(scanCachePath),
          statFingerprint(ratesCachePath),
        ]);
        if (
          scanStat.size > 0 &&
          scanStat.size === persistedSummaryMeta.scanCacheSize &&
          scanStat.mtimeMs === persistedSummaryMeta.scanCacheMtimeMs &&
          ratesStat.size === persistedSummaryMeta.ratesCacheSize &&
          ratesStat.mtimeMs === persistedSummaryMeta.ratesCacheMtimeMs
        ) {
          const countedSources = new Set<string>();
          for (const bucket of saved.buckets) {
            countedSources.add(`${bucket.provider}\0${bucket.sourcePath ?? ""}`);
          }
          let markedRefreshing = false;
          const markedSources = saved.sources.map((source) => {
            const hasBuckets =
              countedSources.has(
                `${source.fingerprint.provider}\0${source.fingerprint.resolvedHomePath}`,
              ) || countedSources.has(`${source.fingerprint.provider}\0`);
            if (hasBuckets) {
              markedRefreshing = true;
              return { ...source, refreshing: true as const };
            }
            return source;
          });
          if (markedRefreshing) {
            yield* Effect.all([ensureScanCacheLoaded, loadSavedRates], { concurrency: 2 }).pipe(
              Effect.forkIn(serviceScope),
            );
            const finishedAtMs = yield* Clock.currentTimeMillis;
            // readAt stays the scan time: clients let the newest read win when two servers share a directory.
            return {
              summary: {
                ...saved,
                sources: markedSources,
                scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
                revision: saved.revision ?? computeUsageSummaryRevision(input, saved.buckets),
              },
              fromMemory: true,
            };
          }
        }
      }
    }

    yield* ensureScanCacheLoaded;
    const maxStaleMs = provisional ? undefined : input.maxStaleMs;
    if (scope === undefined && maxStaleMs !== undefined && maxStaleMs > 0) {
      yield* loadSavedRates;
      const cachedSummary = summaryCache.get(
        summaryCacheKey(input, settings, ratesVersion, fileCacheVersion),
      );
      if (cachedSummary !== undefined && startedAtMs - cachedSummary.scannedAtMs <= maxStaleMs) {
        return {
          summary: { ...cachedSummary.summary, scanDurationMs: 0 },
          fromMemory: false,
        };
      }
    }

    const windowStartMs =
      (hourlyWindow?.sinceTimeMs ?? DateTime.toEpochMillis(windowStart.value)) - MTIME_SLACK_MS;

    const retentionCutoffMs =
      settings.usageHistoryRetentionDays === "unlimited"
        ? 0
        : Math.max(0, startedAtMs - settings.usageHistoryRetentionDays * 24 * 60 * 60 * 1000);

    const inWindow = usageTimestampFilter({ ...input, ...hourlyWindow });
    const windowEndMs =
      hourlyWindow?.untilTimeMs ??
      Date.parse(`${input.untilDay}T00:00:00Z`) + 86400000 + MTIME_SLACK_MS;
    const strictTzMarginMs = 15 * 60 * 60 * 1000;
    const strictWindowMinMs =
      hourlyWindow?.sinceTimeMs ?? Date.parse(`${input.sinceDay}T00:00:00Z`) + strictTzMarginMs;
    const strictWindowMaxMs =
      hourlyWindow !== null
        ? hourlyWindow.untilTimeMs - 1
        : Date.parse(`${input.untilDay}T00:00:00Z`) + 86400000 - strictTzMarginMs;

    // Saved paths are files below a scanned root, so their folder decides; folders repeat thousands of times.
    const withinDir = (dir: string) => {
      const foldersWithin = new Map<string, boolean>();
      return (filePath: string) => {
        const folder = path.dirname(filePath);
        let within = foldersWithin.get(folder);
        if (within === undefined) {
          within = isWithinDirectory(folder, dir);
          foldersWithin.set(folder, within);
        }
        return within;
      };
    };
    // Usage two transcripts share counts in the first one, so saved files take the order an exact
    // scan reads them in: walked files in walk order, then the directory's deleted files.
    const orderWalkedFiles = (scannedDirs: readonly ScannedDir[]) => {
      for (const { provider, dir, walked } of scannedDirs) {
        if (walked === undefined) continue;
        const within = withinDir(dir);
        const saved = [...fileCache.keys()];
        const members = new Set(
          saved.filter(
            (filePath) => fileCache.get(filePath)!.provider === provider && within(filePath),
          ),
        );
        if (members.size < 2) continue;
        const listed = new Set(walked);
        const target = [
          ...walked.filter((filePath) => members.has(filePath)),
          ...saved.filter((filePath) => members.has(filePath) && !listed.has(filePath)),
        ];
        let next = 0;
        const ordered = saved.map((filePath) =>
          members.has(filePath) ? target[next++]! : filePath,
        );
        if (ordered.every((filePath, index) => filePath === saved[index])) continue;
        const entries = new Map(fileCache);
        fileCache.clear();
        for (const filePath of ordered) fileCache.set(filePath, entries.get(filePath)!);
        fileCacheVersion += 1;
        if (scanCacheLoaded) scanCacheChangedSinceBoot = true;
        cacheDirty = true;
      }
    };

    const awaitRefresh = input.awaitRefresh === true;
    const collect = Effect.gen(function* () {
      const resolved = yield* resolveTranscriptDirs(settings, retentionCutoffMs, awaitRefresh).pipe(
        Effect.provideContext(readerContext),
      );
      // A window no complete scan has read would show partial totals, so every directory must cover it.
      // Saved files are keyed by path, so overlapping roots can keep only one provider's parse.
      const normalizedDirs = resolved.dirs.map((source) => path.resolve(source.dir));
      const distinctRoots = !normalizedDirs.some((dir, index) =>
        normalizedDirs.some(
          (other, otherIndex) => otherIndex !== index && isWithinDirectory(other, dir),
        ),
      );
      const coversWindow = () =>
        resolved.dirs.every(
          (source) => (coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs,
        );
      const fromMemory = provisional && resolved.dirs.length > 0 && distinctRoots && coversWindow();
      const dirsKey = encodeUsageKey(
        resolved.dirs.map(({ provider, dir, fileName }) => [provider, dir, fileName ?? null]),
      );
      const scanDirs = Effect.gen(function* () {
        let skipWalk = fromMemory;
        let rewalkDirs: ReadonlySet<string> = new Set();
        const candidate = lastWalk;
        if (
          scope !== undefined &&
          scope.settledAtMs !== null &&
          !fromMemory &&
          !awaitRefresh &&
          distinctRoots &&
          resolved.pending.length === 0 &&
          candidate?.dirsKey === dirsKey &&
          candidate.windowStartMs <= windowStartMs &&
          candidate.startedAtMs >= scope.settledAtMs + SCOPED_WALK_SETTLE_MS &&
          startedAtMs - candidate.startedAtMs <= SCOPED_WALK_REUSE_MS &&
          (candidate.threadId !== scope.threadId || candidate.activityKey === scope.activityKey)
        ) {
          yield* Deferred.await(candidate.done);
          const resumedAtMs = yield* Clock.currentTimeMillis;
          const retentionExcludesCandidateLive = () => {
            if (retentionCutoffMs <= windowStartMs) return false;
            for (const filePath of candidate.livePaths) {
              const mtimeMs = fileCache.get(filePath)?.mtimeMs;
              if (
                mtimeMs === undefined ||
                (mtimeMs >= windowStartMs && mtimeMs < retentionCutoffMs)
              ) {
                return true;
              }
            }
            return false;
          };
          skipWalk =
            lastWalk === candidate &&
            resumedAtMs - candidate.startedAtMs <= SCOPED_WALK_REUSE_MS &&
            coversWindow() &&
            !retentionExcludesCandidateLive();
          if (skipWalk) rewalkDirs = candidate.absentDirs;
        }
        const scan = collectDirs(
          resolved,
          windowStartMs,
          settings,
          retentionCutoffMs,
          awaitRefresh,
          skipWalk,
          rewalkDirs,
          provisional,
          startedAtMs,
          maxStaleMs,
        ).pipe(Effect.tap((collected) => Effect.sync(() => orderWalkedFiles(collected.scanned))));
        if (skipWalk) return yield* scan;

        return yield* Effect.acquireUseRelease(
          Effect.map(Clock.currentTimeMillis, (walkStartedAtMs) => {
            const walk = {
              startedAtMs: walkStartedAtMs,
              windowStartMs,
              dirsKey,
              threadId: scope?.threadId,
              activityKey: scope?.activityKey,
              absentDirs: new Set<string>(),
              livePaths: new Set<string>(),
              done: Deferred.makeUnsafe<void>(),
            };
            lastWalk = walk;
            return walk;
          }),
          (walk) =>
            scan.pipe(
              Effect.tap((collected) =>
                Effect.sync(() => {
                  for (const [index, { dir }] of resolved.dirs.entries()) {
                    const files = collected.scanned[index]?.files;
                    if (files === null) walk.absentDirs.add(dir);
                    else if (files !== undefined) {
                      for (const file of files) walk.livePaths.add(file.path);
                    }
                  }
                }),
              ),
            ),
          (walk, exit) =>
            Effect.sync(() => {
              // A walk that reused an earlier full scan did not read files written after it started.
              if (
                lastWalk === walk &&
                (Exit.isFailure(exit) ||
                  exit.value.effectiveScannedAtMs < startedAtMs ||
                  exit.value.scanned.some(
                    ({ walked, status }) => walked !== undefined && status === "partial",
                  ))
              ) {
                lastWalk = undefined;
              }
            }).pipe(Effect.andThen(Deferred.succeed(walk.done, undefined))),
        );
      });
      const [, collected] = yield* Effect.all(
        [fromMemory ? loadSavedRates : provisional ? ensureRates(false) : Effect.void, scanDirs],
        { concurrency: 2 },
      );
      return {
        scannedDirs: collected.scanned,
        effectiveScannedAtMs: collected.effectiveScannedAtMs,
        fromMemory,
      };
    });
    const [{ scannedDirs, effectiveScannedAtMs, fromMemory }] = yield* Effect.all(
      [collect, provisional ? Effect.void : ensureRates(false)],
      { concurrency: 2 },
    );

    const priceOverrides = createOverrideRateTable(settings.usagePriceOverrides);
    const modelAliases = resolveModelAliases(settings.usageModelAliases);
    const sources: UsageSource[] = [];
    const isDaily = input.resolution !== "hour";

    // Deleted transcripts' saved usage still aggregates and deduplicates normally.
    const retainedSinceMs = Math.max(windowStartMs, retentionCutoffMs);
    interface DirFileEntry extends ScannedFile {
      readonly preFiltered: boolean;
    }

    const filesByDir: DirFileEntry[][] = scannedDirs.map(({ provider, dir, files }) => {
      const retainedFiles: ScannedFile[] = [...(files ?? [])];
      if (transcriptFormats.has(provider)) {
        const livePaths = new Set(retainedFiles.map((file) => file.path));
        const isRetained = withinDir(dir);
        for (const [filePath, entry] of fileCache) {
          if (
            entry.provider !== provider ||
            entry.mtimeMs < retainedSinceMs ||
            livePaths.has(filePath) ||
            !isRetained(filePath)
          )
            continue;
          retainedFiles.push({
            path: filePath,
            records:
              entry.tailRecords.length === 0
                ? entry.records
                : [...entry.records, ...entry.tailRecords],
            malformedRecords: entry.malformedRecords,
            cached: entry,
          });
        }
      }
      const kept: DirFileEntry[] = [];
      for (const file of retainedFiles) {
        if (isDaily && file.cached !== undefined) {
          const meta = getFileMeta(file.cached);
          if (
            !meta.hasDedupeKey &&
            (meta.maxTimestampMs < windowStartMs || meta.minTimestampMs > windowEndMs)
          ) {
            const malformed =
              file.malformedRecords.length === 0 ? [] : file.malformedRecords.filter(inWindow);
            if (malformed.length > 0) {
              kept.push({
                path: file.path,
                records: [],
                malformedRecords: malformed,
                preFiltered: true,
              });
            }
            continue;
          }
          if (isIsolatedCachedFile(file.cached)) {
            kept.push({ ...file, preFiltered: false });
            continue;
          }
        }
        // A keyed copy outside the window still claims its key, so a later copy is not counted.
        const records = file.records.filter(
          (record) => record.dedupeKey !== null || inWindow(record.timestampMs),
        );
        const malformedRecords =
          file.malformedRecords.length === 0 ? [] : file.malformedRecords.filter(inWindow);
        if (records.length > 0 || malformedRecords.length > 0) {
          kept.push({ ...file, records, malformedRecords, preFiltered: true });
        }
      }
      return kept;
    });

    // The models priced below, as UsageAggregator resolves them: an alias replaces rateModel.
    const rateModels = new Set<string>();
    const addRateModel = (rawModel: string, rateModel: string | undefined) => {
      const alias = modelAliases.get(rawModel);
      const model = alias ?? rawModel;
      if (priceOverrides.has(model.trim())) return;
      rateModels.add(alias === undefined ? (rateModel ?? model) : model);
    };
    for (const files of filesByDir) {
      for (const file of files) {
        if (
          file.cached !== undefined &&
          !file.preFiltered &&
          !getFileMeta(file.cached).hasUnresolvedTier
        ) {
          const meta = getFileMeta(file.cached);
          if (
            meta.allHaveDedupeKey ||
            (meta.minTimestampMs >= strictWindowMinMs && meta.maxTimestampMs <= strictWindowMaxMs)
          ) {
            for (const item of meta.models) addRateModel(item.model, item.rateModel);
            continue;
          }
          for (const record of file.records) {
            if (record.dedupeKey !== null || inWindow(record.timestampMs)) {
              addRateModel(record.model, record.rateModel);
            }
          }
          continue;
        }
        for (const record of file.records) addRateModel(record.model, record.rateModel);
      }
    }
    // Capture fileCacheVersion before refreshForUnlistedModels or resolveServiceTiers can yield
    // to concurrent scans that replace collected file snapshots.
    let scanFileCacheVersion = fileCacheVersion;
    // A saved answer prices with saved rates and the full scan after it refetches.
    if (!fromMemory) yield* refreshForUnlistedModels(rateModels);

    // Snapshot rates and pricing metadata together before resolveServiceTiers can yield to a concurrent refresh.
    const scanRates = rates;
    const scanRatesVersion = ratesVersion;
    const summaryPricing = pricing();
    const rateModelResolver = (provider: UsageProviderKind, model: string) =>
      providerRateModels.get(provider)?.(model);

    const aggregator = new UsageAggregator({
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      resolution: input.resolution ?? "day",
      ...hourlyWindow,
      rates: scanRates,
      priceOverrides,
      modelAliases,
      rateModel: rateModelResolver,
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
    });

    let resolvedAny = false;
    for (const { reader } of transcriptReaders) {
      if (reader.resolveServiceTiers === undefined || fromMemory) continue;
      const pending = new Set<UsageRecord>();
      for (const [index, files] of filesByDir.entries()) {
        if (scannedDirs[index]?.provider !== reader.provider) continue;
        for (const file of files) {
          if (file.cached !== undefined && !getFileMeta(file.cached).hasUnresolvedTier) continue;
          for (const raw of file.records) {
            const record = correctedRecord(raw);
            if (
              record.provider === reader.provider &&
              record.unresolvedServiceTierTurnId !== undefined &&
              record.timestampMs >= windowStartMs &&
              record.timestampMs < windowEndMs
            ) {
              pending.add(record);
            }
          }
        }
      }
      if (pending.size === 0) continue;
      const resolved = yield* reader
        .resolveServiceTiers([...pending])
        .pipe(Effect.provideContext(readerContext));
      for (const [record, speed] of resolved) {
        const { unresolvedServiceTierTurnId: _turnId, ...rest } = record;
        resolvedRecords.set(record, { ...rest, speed });
        resolvedAny = true;
      }
    }
    const replacedCachedEntries = new Map<CachedFile, CachedFile>();
    if (resolvedAny) {
      for (const [filePath, entry] of fileCache) {
        const records = correctedBatch(entry.records);
        const tailRecords = correctedBatch(entry.tailRecords);
        if (records === entry.records && tailRecords === entry.tailRecords) continue;
        // Update the current entry by identity; a slow resolver cannot restore an older file.
        const updated: CachedFile = { ...entry, records, tailRecords };
        setFileCache(filePath, updated);
        scanFileCacheVersion += 1;
        replacedCachedEntries.set(entry, updated);
        cacheDirty = true;
      }
    }

    const allFiles: DirFileEntry[] = [];
    const activeCachedFiles = new Map<DirFileEntry, CachedFile>();
    const seenCachedFiles = new Set<CachedFile>();
    const duplicateCachedFiles = new Set<CachedFile>();
    const externalCollisions = new Set<string>();
    let staleFileSnapshot = false;
    for (const [dirIndex, files] of filesByDir.entries()) {
      const dirProvider = scannedDirs[dirIndex]!.provider;
      const isTranscriptProvider = transcriptFormats.has(dirProvider);
      for (const file of files) {
        allFiles.push(file);
        const resolvedCached =
          file.cached === undefined
            ? undefined
            : (replacedCachedEntries.get(file.cached) ?? file.cached);
        const currentCached = fileCache.get(file.path);
        // If a concurrent scan replaced or removed this file in fileCache while yields ran,
        // treat this snapshot as uncached so dedupe keys collide safely and skip summary caching.
        const activeCached =
          resolvedCached !== undefined && currentCached === resolvedCached
            ? resolvedCached
            : undefined;
        if (activeCached !== undefined) {
          activeCachedFiles.set(file, activeCached);
          if (seenCachedFiles.has(activeCached)) duplicateCachedFiles.add(activeCached);
          else seenCachedFiles.add(activeCached);
        } else {
          const overwrittenBySameProvider =
            currentCached === undefined || currentCached.provider === dirProvider;
          if (
            (resolvedCached !== undefined && overwrittenBySameProvider) ||
            (isTranscriptProvider && file.records.length > 0 && overwrittenBySameProvider)
          ) {
            staleFileSnapshot = true;
          }
          for (const record of file.records) {
            if (record.dedupeKey !== null && dedupeKeyCounts.has(record.dedupeKey)) {
              externalCollisions.add(record.dedupeKey);
            }
          }
        }
      }
    }
    const crossFileSessions = sharedSessions(allFiles);

    const rollupContextKey = isDaily
      ? encodeUsageKey([
          input.timeZone,
          scanRatesVersion,
          settings.usagePriceOverrides,
          settings.usageModelAliases,
          input.modelFilter ?? null,
        ])
      : "";
    const rollupDayFormatter = isDaily ? makeUsageDayFormatter(input.timeZone) : undefined;
    const getOrBuildRollup = (entry: CachedFile): PreAggregatedFileRollup => {
      let byContext = fileRollupCache.get(entry);
      const existing = byContext?.get(rollupContextKey);
      if (existing !== undefined) return existing;
      const rollup = preAggregateFileRecords(
        entry.records,
        {
          timeZone: input.timeZone,
          rates: scanRates,
          priceOverrides,
          modelAliases,
          rateModel: rateModelResolver,
          ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
        },
        rollupDayFormatter,
      );
      if (byContext === undefined) {
        byContext = new Map();
        fileRollupCache.set(entry, byContext);
      } else if (byContext.size >= FILE_ROLLUP_CONTEXT_LIMIT) {
        const oldestKey = byContext.keys().next().value;
        if (oldestKey !== undefined) byContext.delete(oldestKey);
      }
      byContext.set(rollupContextKey, rollup);
      return rollup;
    };

    const sourceStats = scannedDirs.map(({ files, status, message, refreshing }) => ({
      present: files !== null,
      status,
      messages: message === undefined ? [] : [message],
      refreshing,
      scannedFiles: 0,
      skippedFiles: 0,
      malformedRecords: 0,
      sessionIds: new Set<string>(),
      counted: false,
      relevant: false,
    }));
    const sourceIndexes = new Map<string, number>();
    for (const [index, { provider, dir }] of scannedDirs.entries()) {
      const key = `${provider}\0${dir}`;
      if (!sourceIndexes.has(key)) sourceIndexes.set(key, index);
    }

    for (const [index, { provider, dir, sourceDir, instanceIds }] of scannedDirs.entries()) {
      const stats = sourceStats[index]!;
      const sessionMaps =
        scope === undefined
          ? undefined
          : [...(instanceIds ?? [])].flatMap((instanceId) => {
              const sessions = scope.sessionsByInstance.get(instanceId);
              return sessions === undefined || sessions.size === 0 ? [] : [sessions];
            });
      stats.relevant = sessionMaps !== undefined && sessionMaps.length > 0;
      const belongsToThread = (sessionId: string) =>
        sessionMaps?.some((sessions) => sessions.has(sessionId)) ?? true;
      const threadWindows = sessionMaps?.flatMap((sessions) => [...sessions.values()].flat()) ?? [];
      const overlapsThread = (timestampMs: number) =>
        threadWindows.some(
          (window) =>
            window.startMs <= timestampMs && (window.endMs === null || timestampMs < window.endMs),
        );
      // Cursor account events carry the conversation they billed, if any. One with no usable
      // conversation, or a source none of whose events match, may be this thread's usage.
      const cursorAttribution =
        sessionMaps !== undefined && provider === "cursor"
          ? { matched: false, blank: false, foreign: false }
          : undefined;

      for (const file of filesByDir[index] ?? []) {
        const cached = activeCachedFiles.get(file);
        const canUseRollup =
          scope === undefined &&
          isDaily &&
          cached !== undefined &&
          isIsolatedCachedFile(cached) &&
          !duplicateCachedFiles.has(cached) &&
          (externalCollisions.size === 0 ||
            !getFileMeta(cached).uniqueDedupeKeys.some((key) => externalCollisions.has(key))) &&
          !(
            sharedSessionProviders.has(provider) &&
            getFileMeta(cached).sessionIds.some((id) => crossFileSessions.has(id))
          );

        if (canUseRollup) {
          const rollup = getOrBuildRollup(cached);
          const malformedInWindow = file.preFiltered
            ? file.malformedRecords.length
            : file.malformedRecords.length === 0
              ? 0
              : file.malformedRecords.filter(inWindow).length;
          const hasRelevant =
            getFileMeta(cached).hasDedupeKey ||
            rollup.rawDays.some((day) => day >= input.sinceDay && day <= input.untilDay);
          if (!hasRelevant && malformedInWindow === 0) continue;
          stats.malformedRecords += malformedInWindow;
          if (!hasRelevant) {
            stats.skippedFiles += 1;
            continue;
          }
          stats.scannedFiles += 1;
          for (const bucket of rollup.buckets) {
            if (aggregator.addPreAggregated(bucket, sourceDir ?? dir)) {
              stats.counted = true;
              for (const sessionId of bucket.sessionIds) stats.sessionIds.add(sessionId);
            }
          }
          continue;
        }

        const records = file.preFiltered
          ? file.records
          : file.records.filter(
              (record) => record.dedupeKey !== null || inWindow(record.timestampMs),
            );
        const fileMalformed = file.preFiltered
          ? file.malformedRecords
          : file.malformedRecords.length === 0
            ? []
            : file.malformedRecords.filter(inWindow);
        if (records.length === 0 && fileMalformed.length === 0) continue;

        // A thread's gap comes only from transcripts it wrote, not from the rest of the directory.
        const fileBelongsToThread =
          sessionMaps === undefined ||
          belongsToThread(file.path) ||
          file.records.some((record) => belongsToThread(record.sessionId));
        if (fileBelongsToThread) stats.malformedRecords += fileMalformed.length;
        if (records.length === 0) {
          stats.skippedFiles += 1;
          continue;
        }
        stats.scannedFiles += 1;
        const fileScope =
          sessionMaps === undefined
            ? undefined
            : { sessions: sessionMaps, transcriptPath: file.path };
        const eventOccurrences = new Map<string, number>();
        for (const rawRecord of records) {
          const record = correctedRecord(rawRecord);
          let usageRecord = record;
          if (
            sharedSessionProviders.has(record.provider) &&
            crossFileSessions.has(record.sessionId)
          ) {
            // Dedupe moved copies but retain repeated equal events within a file, including second-precision timestamps.
            const key = encodeUsageKey([
              record.provider,
              record.sessionId,
              record.timestampMs,
              record.model,
              record.totals,
            ]);
            const occurrence = (eventOccurrences.get(key) ?? 0) + 1;
            eventOccurrences.set(key, occurrence);
            usageRecord = { ...record, dedupeKey: key + ":" + occurrence };
          }
          if (aggregator.add(usageRecord, sourceDir ?? dir, fileScope)) {
            stats.counted = true;
            if (record.sessionId.length > 0) stats.sessionIds.add(record.sessionId);
          }
          if (cursorAttribution === undefined) continue;
          const blank = record.sessionId.trim().length === 0;
          if (!blank && belongsToThread(record.sessionId)) cursorAttribution.matched = true;
          else if (
            inWindow(record.timestampMs) &&
            keepsUsageRecord(input.modelFilter, record) &&
            overlapsThread(record.timestampMs)
          ) {
            if (blank) cursorAttribution.blank = true;
            else cursorAttribution.foreign = true;
          }
        }
      }

      if (
        cursorAttribution !== undefined &&
        (cursorAttribution.blank || (cursorAttribution.foreign && !cursorAttribution.matched))
      ) {
        if (stats.status !== "failed") stats.status = "partial";
        stats.messages.push(CURSOR_ATTRIBUTION_GAP_MESSAGE);
      }

      if (sourceDir === undefined) continue;
      const targetIndex = sourceIndexes.get(`${provider}\0${sourceDir}`);
      if (targetIndex === undefined) continue;
      const target = sourceStats[targetIndex]!;
      target.scannedFiles += stats.scannedFiles;
      target.skippedFiles += stats.skippedFiles;
      target.malformedRecords += stats.malformedRecords;
      target.counted ||= stats.counted;
      target.refreshing ||= stats.refreshing;
      target.present ||= stats.present;
      target.relevant ||= stats.relevant;
      for (const sessionId of stats.sessionIds) target.sessionIds.add(sessionId);
      if (stats.status === "failed" || (stats.status === "partial" && target.status !== "failed")) {
        target.status = stats.status;
      }
      target.messages.push(...stats.messages);
    }

    for (const [
      index,
      { provider, dir, volumeId, physicalSourceId, hostId: sourceHostId, sourceDir },
    ] of scannedDirs.entries()) {
      if (sourceDir !== undefined) continue;
      const stats = sourceStats[index]!;
      if (scope !== undefined && !stats.relevant) continue;
      const missing = !stats.present && stats.scannedFiles === 0;
      const sourceMessage =
        [...new Set(stats.messages)].join(" ") ||
        (missing ? "No transcript directory on this environment." : null);
      sources.push({
        fingerprint: {
          hostId: sourceHostId ?? hostId,
          provider,
          resolvedHomePath: dir,
          volumeId,
          ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
        },
        status:
          stats.status === "failed" || stats.status === "partial"
            ? stats.status
            : missing
              ? "missing"
              : stats.malformedRecords > 0
                ? stats.status === undefined || stats.status === "ok"
                  ? "partial"
                  : stats.status
                : (stats.status ?? "ok"),
        scannedFiles: stats.scannedFiles,
        skippedFiles: stats.skippedFiles,
        malformedRecords: stats.malformedRecords,
        distinctSessions: stats.sessionIds.size,
        message:
          stats.malformedRecords > 0
            ? [sourceMessage, formatMalformedUsageWarning(stats.malformedRecords)]
                .filter(Boolean)
                .join(" ")
            : sourceMessage,
        // A saved answer misses what changed since its scan, so the client must ask again. An
        // empty source stays unmarked: it would only flash a loading row.
        ...(stats.refreshing || (fromMemory && stats.counted && transcriptFormats.has(provider))
          ? { refreshing: true }
          : {}),
      });
    }

    yield* settingsService
      .withSettingsSnapshot((currentSettings) =>
        Effect.sync(() => {
          if (settings.usageHistoryRetentionDays === currentSettings.usageHistoryRetentionDays) {
            let pruned = 0;
            for (const [filePath, entry] of fileCache) {
              if (entry.mtimeMs < retentionCutoffMs && deleteFileCache(filePath)) {
                pruned += 1;
                scanFileCacheVersion += 1;
              }
            }
            if (pruned > 0) {
              cacheDirty = true;
              // Pruned files are no longer saved, so nothing before the cutoff stays covered.
              for (const [key, since] of coveredSince) {
                if (since < retentionCutoffMs) coveredSince.set(key, retentionCutoffMs);
              }
              for (const [key, entries] of lastFullScans) {
                lastFullScans.set(
                  key,
                  entries.map((entry) =>
                    entry.windowStartMs < retentionCutoffMs
                      ? { ...entry, windowStartMs: retentionCutoffMs }
                      : entry,
                  ),
                );
              }
            }
          }
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to read settings before pruning the usage cache", { cause }),
        ),
      );

    const aggregated = aggregator.finish();
    // Reused scans keep their scan time: clients let the newest read win when two servers share a directory.
    const readAt =
      effectiveScannedAtMs < startedAtMs
        ? DateTime.makeUnsafe(effectiveScannedAtMs)
        : yield* DateTime.now;
    const finishedAtMs = yield* Clock.currentTimeMillis;
    const pendingAccessRequests = yield* accessRequests(settings).pipe(
      Effect.provideContext(readerContext),
    );
    const revision = computeUsageSummaryRevision(input, aggregated.buckets);

    const summary = {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: DateTime.formatIso(readAt),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets: aggregated.buckets,
      sources,
      pricing: summaryPricing,
      scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
      accessRequests: pendingAccessRequests,
      revision,
    } satisfies UsageSummary;

    const isSettledSummary =
      scope === undefined &&
      !fromMemory &&
      !staleFileSnapshot &&
      scanFileCacheVersion === fileCacheVersion &&
      pendingAccessRequests.length === 0 &&
      !sources.some(
        (source) =>
          source.refreshing === true || source.status === "partial" || source.status === "failed",
      );
    if (isSettledSummary) {
      rememberSummary(
        summaryCacheKey(input, settings, scanRatesVersion, scanFileCacheVersion),
        summary,
        effectiveScannedAtMs,
      );
      if (isDaily) {
        rememberPersistedSummary(
          persistedSummaryKey(input, settings),
          summary,
          scanRatesVersion,
          scanFileCacheVersion,
        );
      }
    }

    return { summary, fromMemory };
  });

  const readWindow = Effect.fn("UsageService.readWindow")(function* (
    input: UsageScanInput,
    settings: ServerSettingsValue,
    provisional: boolean,
    scope: ScopedUsageScan | undefined,
  ) {
    const { summary, fromMemory } = yield* scanSummary(input, settings, provisional, scope);
    // With nothing marked refreshing the client would keep a saved answer as final.
    return fromMemory && !summary.sources.some((source) => source.refreshing === true)
      ? (yield* scanSummary(input, settings, false, scope)).summary
      : summary;
  });

  const inflightScans = new Map<string, Deferred.Deferred<UsageSummary, UsageReadError>>();

  const scanKey = (
    input: UsageScanInput,
    settings: ServerSettingsValue,
    provisional: boolean,
    scope: ScopedUsageScan | undefined,
  ): string =>
    encodeUsageKey([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      input.untilTime ?? null,
      settings,
      input.awaitRefresh === true,
      provisional,
      input.modelFilter ?? null,
      !provisional ? (input.maxStaleMs ?? 0) : 0,
      scope === undefined
        ? null
        : [
            scope.threadId,
            scope.activityKey,
            [...scope.sessionsByInstance]
              .sort(([left], [right]) => left.localeCompare(right))
              .map(([instanceId, sessions]) => [
                instanceId,
                [...sessions]
                  .sort(([left], [right]) => left.localeCompare(right))
                  .map(([sessionId, windows]) => [
                    sessionId,
                    [...windows]
                      .sort(
                        (left, right) =>
                          left.startMs - right.startMs ||
                          (left.endMs ?? Infinity) - (right.endMs ?? Infinity),
                      )
                      .map(({ startMs, endMs }) => [startMs, endMs]),
                  ]),
              ]),
          ],
    ]);

  const prepareThreadScope = Effect.fn("UsageService.prepareThreadScope")(function* (
    settings: ServerSettingsValue,
    threadId: ThreadId,
  ) {
    const readableInstanceIds = new Set(
      legacyGrokInstances(settings).map(([id]) => ProviderInstanceId.make(id)),
    );
    for (const { driver } of [...transcriptReaders, ...scanReaders]) {
      for (const { instanceId } of yield* usageInstances(driver, settings)) {
        readableInstanceIds.add(instanceId);
      }
    }
    const aliasesByInstance = new Map<ProviderInstanceId, Map<string, string>>();
    const threadScope = yield* resolveThreadUsageScope(
      projectionStore,
      threadId,
      Effect.fnUntraced(function* (instanceId, sessionId) {
        if (!readableInstanceIds.has(instanceId) || !path.isAbsolute(sessionId)) return sessionId;
        const canonical = yield* fileSystem
          .realPath(sessionId)
          .pipe(Effect.orElseSucceed(() => sessionId));
        if (canonical === sessionId) return canonical;
        let aliases = aliasesByInstance.get(instanceId);
        if (aliases === undefined) {
          aliases = new Map();
          aliasesByInstance.set(instanceId, aliases);
        }
        const parent = path.dirname(sessionId);
        const canonicalParent = yield* fileSystem
          .realPath(parent)
          .pipe(Effect.orElseSucceed(() => parent));
        // The walk resolves its root but can still report a symlinked file by its listed name.
        aliases.set(path.join(canonicalParent, path.basename(sessionId)), canonical);
        return canonical;
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new UsageReadError({
            reason: "scanFailed",
            detail: "Could not read the thread's usage scope",
            cause,
          }),
      ),
    );
    const sessionsByInstance = new Map<ProviderInstanceId, UsageSessions>();
    for (const [instanceId, sessions] of threadScope.sessionsByInstance) {
      if (!readableInstanceIds.has(instanceId)) continue;
      const aliases = aliasesByInstance.get(instanceId);
      if (aliases === undefined) {
        sessionsByInstance.set(instanceId, sessions);
        continue;
      }
      const withAliases = new Map(sessions);
      for (const [alias, canonical] of aliases) {
        const windows = sessions.get(canonical);
        if (windows !== undefined) withAliases.set(alias, windows);
      }
      sessionsByInstance.set(instanceId, withAliases);
    }
    const scope: ScopedUsageScan = {
      threadId,
      sessionsByInstance,
      settledAtMs: threadScope.settledAtMs,
      activityKey: encodeUsageKey([threadScope.activityMs, threadScope.completedRunIds]),
    };
    const coverage = {
      threads: threadScope.threads,
      remoteTasks: threadScope.remoteTasks,
      inferredTasks: threadScope.inferredTasks,
      activeThreadIds: threadScope.activeThreadIds,
      unreadThreads: [...threadScope.instancesByThread.values()].filter((instanceIds) =>
        [...instanceIds].some((instanceId) => !readableInstanceIds.has(instanceId)),
      ).length,
    };
    return { scope, coverage };
  });

  const readSummary = Effect.fn("UsageService.readSummary")(function* (
    requested: UsageSummaryInput,
  ) {
    const { modelFilter: requestedFilter, ifRevision, threadId, ...unfiltered } = requested;
    const modelFilter = canonicalModelFilter(requestedFilter);
    const input = modelFilter === undefined ? unfiltered : { ...unfiltered, modelFilter };
    const settings = yield* readSettings;
    const prepared =
      threadId === undefined ? undefined : yield* prepareThreadScope(settings, threadId);
    const scope = prepared?.scope;
    const provisional = input.provisional === true && input.awaitRefresh !== true;
    const key = scanKey(input, settings, provisional, scope);
    const deferred = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const existing = inflightScans.get(key);
        if (existing !== undefined) return existing;

        // Register and fork atomically so cancellation cannot leave a Deferred without a scan.
        const created = Deferred.makeUnsafe<UsageSummary, UsageReadError>();
        inflightScans.set(key, created);
        // Detach so caller departure cannot cancel shared scans; finished scans warm the cache.
        // Register writes before releasing waiters, but start writing after delivering their summary.
        yield* readWindow(input, settings, provisional, scope).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => inflightScans.delete(key)).pipe(
              Effect.andThen(Exit.isSuccess(exit) ? schedulePersist : Effect.void),
              Effect.andThen(Deferred.done(created, exit)),
            ),
          ),
          Effect.forkDetach,
        );
        return created;
      }),
    );
    const summary = yield* Deferred.await(deferred);
    const scoped =
      prepared === undefined ? summary : { ...summary, threadScope: prepared.coverage };
    if (
      ifRevision !== undefined &&
      scoped.revision !== undefined &&
      ifRevision === scoped.revision
    ) {
      return { ...scoped, buckets: [], notModified: true } satisfies UsageSummary;
    }
    return scoped;
  });

  return { readSummary, refreshRates, awaitPersisted } as const;
});

const encodeRevisionPayload = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function computeUsageSummaryRevision(input: UsageSummaryInput, buckets: unknown): string {
  return NodeCrypto.createHash("sha256")
    .update(
      encodeRevisionPayload([
        USAGE_CONTRACT_VERSION,
        input.timeZone,
        input.sinceDay,
        input.untilDay,
        input.resolution ?? "day",
        input.sinceTime ?? null,
        input.untilTime ?? null,
        input.modelFilter ?? null,
        buckets,
      ]),
    )
    .digest("base64url");
}

export const layer = Layer.effect(UsageService, make);
