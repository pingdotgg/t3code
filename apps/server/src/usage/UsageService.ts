import {
  defaultInstanceIdForDriver,
  providerInstanceConfigEnabledFlag,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ThreadId,
  type UsageAccessRequest,
  USAGE_CONTRACT_VERSION,
  type ServerSettings as ServerSettingsValue,
  type UsageProviderKind,
  type UsageSource,
  type UsagePricing,
  type UsageSummary,
  type UsageSummaryInput,
  UsageReadError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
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
  resolveModelAliases,
  usageTimestampFilter,
  UsageAggregator,
} from "./usageAggregation.ts";
import { resolveThreadUsageScope, type UsageSessions } from "./threadUsageScope.ts";
import {
  createOverrideRateTable,
  isUnlistedModel,
  parseRateTable,
  type RateTable,
} from "./usagePricing.ts";
import {
  DESKTOP_HOST_SCOPE_ENV,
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
  pruneScanCache,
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
const SCOPED_WALK_SETTLE_MS = 2_000;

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
      instance.enabled !== false &&
      providerInstanceConfigEnabledFlag(instance.config) !== false &&
      (instance.enabled === true || providerInstanceConfigEnabledFlag(instance.config) === true),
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

const ScanCacheJson = Schema.fromJsonString(Schema.Unknown);
const decodeScanCacheFile = Schema.decodeUnknownEffect(ScanCacheJson);
const encodeUsageKey = Schema.encodeSync(ScanCacheJson);
const CachedSource = Schema.Struct({ dir: Schema.String, volumeId: Schema.String });

function isLaterRead(a: CachedFile, b: CachedFile): boolean {
  return a.mtimeMs > b.mtimeMs || (a.mtimeMs === b.mtimeMs && a.size > b.size);
}

const sharedSessionProviders: ReadonlySet<UsageProviderKind> = new Set(
  transcriptReaders.flatMap(({ reader }) =>
    reader.format.sharedSessionsAcrossFiles ? [reader.provider] : [],
  ),
);

// Only shared sessions need cross-file dedupe; per-file occurrence counts make other keys unique.
function sharedSessions(
  files: readonly { readonly records: readonly UsageRecord[] }[],
): ReadonlySet<string> {
  const firstFile = new Map<string, number>();
  const shared = new Set<string>();
  for (const [index, file] of files.entries()) {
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
  let lastWalk:
    | {
        startedAtMs: number;
        windowStartMs: number;
        dirsKey: string;
        threadId: ThreadId | undefined;
        activityKey: string | undefined;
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
  const coverageKey = (source: TranscriptSource) => `${source.provider}\0${source.dir}`;
  let cacheDirty = false;
  const cover = (source: TranscriptSource, windowStartMs: number) => {
    if ((coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs) return;
    coveredSince.set(coverageKey(source), windowStartMs);
    cacheDirty = true;
  };
  const isWithinDirectory = (filePath: string, dir: string) => {
    const relative = path.relative(dir, filePath);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };

  const ratesCachePath = path.join(config.stateDir, "usage-model-rates.json");
  const scanCachePath = path.join(config.stateDir, SCAN_CACHE_FILE_NAME);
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
  let ratesFetchedAtMs: number | null = null;
  let ratesLastFailedAtMs: number | null = null;
  let ratesStatus: UsagePricing["status"] = "unavailable";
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
        ratesFetchedAtMs = saved.fetchedAtMs;
        ratesStatus = "cached";
      }),
      Effect.ignoreCause,
    ),
  );

  const loadRates = Effect.fn("UsageService.loadRates")(function* (force: boolean) {
    const now = yield* Clock.currentTimeMillis;
    const maxAgeMs = force ? RATES_REFRESH_FLOOR_MS : RATES_TTL_MS;
    yield* loadSavedRates;
    if (ratesFetchedAtMs !== null && now - ratesFetchedAtMs < maxAgeMs) return;
    if (ratesLastFailedAtMs !== null && now - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS) return;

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
    ratesFetchedAtMs = now;
    ratesLastFailedAtMs = null;
    ratesStatus = "fresh";

    yield* encodeRatesCache({ fetchedAtMs: now, document: fetched.document }).pipe(
      Effect.flatMap((contents) => writeCacheFile(ratesCachePath, contents)),
      Effect.ignoreCause,
    );
  });

  const ensureRates = (force: boolean) => ratesLock.withPermit(loadRates(force));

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
        const hasRetainedHistory = fileCache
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
      if (document === null) return;
      const decoded = decodeScanCache(document, transcriptFormats);
      for (const [path, entry] of decoded) fileCache.set(path, entry);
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
      yield* Effect.sync(() =>
        writeScanCache(fileCache, {
          sources: Object.fromEntries(sourceCache),
          coveredSince: Object.fromEntries(coveredSince),
        }),
      ).pipe(
        Effect.flatMap((contents) => writeCacheFile(scanCachePath, contents)),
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
  }).pipe(persistLock.withPermit, Effect.withSpan("UsageService.persistCaches"));

  const pendingPersists = new Set<Fiber.Fiber<void>>();
  const schedulePersist = Effect.forkDetach(persistCaches).pipe(
    Effect.map((fiber) => {
      pendingPersists.add(fiber);
      fiber.addObserver(() => pendingPersists.delete(fiber));
    }),
  );
  const awaitPersisted = Effect.suspend(() => Fiber.awaitAll([...pendingPersists])).pipe(
    Effect.asVoid,
  );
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
    readonly files:
      | readonly {
          readonly path: string;
          readonly records: readonly UsageRecord[];
          readonly malformedRecords: readonly number[];
        }[]
      | null;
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
      if (!skipWalk) cover(source, windowStartMs);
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
    const parsedFiles = read.map(({ path, records, malformedRecords, update }) => {
      if (update === undefined) return { path, records, malformedRecords };
      // A scan of another window may have cached its own read of this file
      // meanwhile. Then keep whichever read saw the later file, so a slower
      // scan never replaces newer usage with older.
      const current = fileCache.get(path);
      if (
        current === update.replaces ||
        current === undefined ||
        isLaterRead(update.entry, current)
      ) {
        fileCache.set(path, {
          ...update.entry,
          records: correctedBatch(update.entry.records),
          tailRecords: correctedBatch(update.entry.tailRecords),
        });
        cacheDirty = true;
      }
      return { path, records, malformedRecords };
    });
    const livePaths = new Set(files.map((file) => file.path));
    for (const file of read) {
      if (file.failed || !file.path.endsWith(".jsonl.zst")) continue;
      const originalPath = file.path.slice(0, -4);
      // A successfully read archive replaces the original's saved records and diagnostics.
      if (!livePaths.has(originalPath) && fileCache.delete(originalPath)) cacheDirty = true;
    }
    const unread = failedPaths + read.filter((file) => file.failed).length;
    if (unread === 0) cover(source, windowStartMs);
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
    skipWalk: boolean,
  ) {
    const scans = Effect.forEach(
      scanReaders,
      ({ driver, reader }) =>
        usageInstances(driver, settings).pipe(
          Effect.flatMap((instances) =>
            reader.scan({ instances, settings, windowStartMs, retentionCutoffMs, awaitRefresh }),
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

    // Scan independent sources together, directories sequentially to bound open files; keep order, since the first copy decides a duplicate's bucket.
    const [transcripts, scanDirs] = yield* Effect.all(
      [Effect.forEach(dirs, (dir) => scanTranscriptDir(dir, windowStartMs, skipWalk)), scans],
      { concurrency: "unbounded" },
    );
    const scanned: readonly ScannedDir[] = [...transcripts, ...pending, ...scanDirs.flat()];
    return scanned;
  });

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
    yield* ensureScanCacheLoaded;

    const windowStart = DateTime.make(`${input.sinceDay}T00:00:00Z`);
    if (Option.isNone(windowStart)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is not a valid date`,
      });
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
        cacheDirty = true;
      }
    };

    const awaitRefresh = input.awaitRefresh === true;
    const collect = Effect.gen(function* () {
      const resolved = yield* resolveTranscriptDirs(settings, retentionCutoffMs, awaitRefresh).pipe(
        Effect.provideContext(readerContext),
      );
      // A window no complete scan has read would show partial totals, so every directory must cover it.
      // Saved files are keyed by path, so two providers reading one directory keep only one parse.
      const distinctRoots =
        new Set(resolved.dirs.map((source) => source.dir)).size === resolved.dirs.length;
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
        const candidate = lastWalk;
        if (
          scope !== undefined &&
          scope.settledAtMs !== null &&
          !fromMemory &&
          distinctRoots &&
          resolved.pending.length === 0 &&
          candidate?.dirsKey === dirsKey &&
          candidate.windowStartMs <= windowStartMs &&
          candidate.startedAtMs >= scope.settledAtMs + SCOPED_WALK_SETTLE_MS &&
          (candidate.threadId !== scope.threadId || candidate.activityKey === scope.activityKey)
        ) {
          yield* Deferred.await(candidate.done);
          skipWalk = lastWalk === candidate && coversWindow();
        }
        const scan = collectDirs(
          resolved,
          windowStartMs,
          settings,
          retentionCutoffMs,
          awaitRefresh,
          skipWalk,
        );
        if (skipWalk) return yield* scan;

        return yield* Effect.acquireUseRelease(
          Effect.map(Clock.currentTimeMillis, (startedAtMs) => {
            const walk = {
              startedAtMs,
              windowStartMs,
              dirsKey,
              threadId: scope?.threadId,
              activityKey: scope?.activityKey,
              done: Deferred.makeUnsafe<void>(),
            };
            lastWalk = walk;
            return walk;
          }),
          () =>
            scan.pipe(
              Effect.tap((scannedDirs) => Effect.sync(() => orderWalkedFiles(scannedDirs))),
            ),
          (walk, exit) =>
            Effect.sync(() => {
              if (
                lastWalk === walk &&
                (Exit.isFailure(exit) ||
                  exit.value.some(
                    ({ walked, status }) => walked !== undefined && status === "partial",
                  ))
              ) {
                lastWalk = undefined;
              }
            }).pipe(Effect.andThen(Deferred.succeed(walk.done, undefined))),
        );
      });
      const [, scannedDirs] = yield* Effect.all(
        [fromMemory ? loadSavedRates : provisional ? ensureRates(false) : Effect.void, scanDirs],
        { concurrency: 2 },
      );
      return { scannedDirs, fromMemory };
    });
    const [{ scannedDirs, fromMemory }] = yield* Effect.all(
      [collect, provisional ? Effect.void : ensureRates(false)],
      { concurrency: 2 },
    );

    const priceOverrides = createOverrideRateTable(settings.usagePriceOverrides);
    const modelAliases = resolveModelAliases(settings.usageModelAliases);
    const sources: UsageSource[] = [];

    // Deleted transcripts' saved usage still aggregates and deduplicates normally.
    const retainedSinceMs = Math.max(windowStartMs, retentionCutoffMs);
    const filesByDir = scannedDirs.map(({ provider, dir, files }) => {
      const retainedFiles = [...(files ?? [])];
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
        });
      }
      return retainedFiles.flatMap((file) => {
        // A keyed copy outside the window still claims its key, so a later copy is not counted.
        const records = file.records.filter(
          (record) => record.dedupeKey !== null || inWindow(record.timestampMs),
        );
        const malformedRecords = file.malformedRecords.filter(inWindow);
        return records.length === 0 && malformedRecords.length === 0
          ? []
          : [{ ...file, records, malformedRecords }];
      });
    });

    // The models priced below, as UsageAggregator resolves them: an alias replaces rateModel.
    const rateModels = new Set<string>();
    for (const files of filesByDir) {
      for (const file of files) {
        for (const record of file.records) {
          const alias = modelAliases.get(record.model);
          const model = alias ?? record.model;
          if (priceOverrides.has(model.trim())) continue;
          rateModels.add(alias === undefined ? (record.rateModel ?? model) : model);
        }
      }
    }
    // A saved answer prices with saved rates and the full scan after it refetches.
    if (!fromMemory) yield* refreshForUnlistedModels(rateModels);

    const summaryPricing = pricing();
    const aggregator = new UsageAggregator({
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      resolution: input.resolution ?? "day",
      ...hourlyWindow,
      rates,
      priceOverrides,
      modelAliases,
      rateModel: (provider, model) => providerRateModels.get(provider)?.(model),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
    });

    let resolvedAny = false;
    for (const { reader } of transcriptReaders) {
      if (reader.resolveServiceTiers === undefined || fromMemory) continue;
      const pending = new Set<UsageRecord>();
      for (const [index, files] of filesByDir.entries()) {
        if (scannedDirs[index]?.provider !== reader.provider) continue;
        for (const file of files) {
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
    if (resolvedAny) {
      for (const [filePath, entry] of fileCache) {
        const records = correctedBatch(entry.records);
        const tailRecords = correctedBatch(entry.tailRecords);
        if (records === entry.records && tailRecords === entry.tailRecords) continue;
        // Update the current entry by identity; a slow resolver cannot restore an older file.
        fileCache.set(filePath, { ...entry, records, tailRecords });
        cacheDirty = true;
      }
    }
    const crossFileSessions = sharedSessions(filesByDir.flat());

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
              return sessions === undefined ? [] : [sessions];
            });

      for (const file of filesByDir[index] ?? []) {
        stats.malformedRecords += file.malformedRecords.length;
        if (file.records.length === 0) {
          stats.skippedFiles += 1;
          continue;
        }
        stats.scannedFiles += 1;
        const fileScope =
          sessionMaps === undefined
            ? undefined
            : { sessions: sessionMaps, transcriptPath: file.path };
        const eventOccurrences = new Map<string, number>();
        for (const rawRecord of file.records) {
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
        }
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
            const pruned = pruneScanCache(fileCache, retentionCutoffMs);
            if (pruned > 0) {
              cacheDirty = true;
              // Pruned files are no longer saved, so nothing before the cutoff stays covered.
              for (const [key, since] of coveredSince) {
                if (since < retentionCutoffMs) coveredSince.set(key, retentionCutoffMs);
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

    const summary = yield* buildSummary(
      input,
      settings,
      aggregator.finish().buckets,
      sources,
      summaryPricing,
      startedAtMs,
    );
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
    const { modelFilter: requestedFilter, threadId, ...unfiltered } = requested;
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
    return prepared === undefined ? summary : { ...summary, threadScope: prepared.coverage };
  });

  return { readSummary, refreshRates, awaitPersisted } as const;
});

export const layer = Layer.effect(UsageService, make);
