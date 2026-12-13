import { type AntigravitySettings, ProviderInstanceId, UsageReadError } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type {
  ProviderUsageInstance,
  ProviderUsageReader,
  ProviderUsageScan,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { makeUsageCacheStore } from "../../usage/usageCacheStore.ts";
import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import {
  ANTIGRAVITY_CACHE_FILE_NAME,
  LEGACY_ANTIGRAVITY_CACHE_FILE_NAME,
  type CachedDatabase,
  antigravityRateModel,
  decodeAntigravityUsageCache,
  encodeAntigravityUsageCache,
  isValidAntigravityUsageCacheDocument,
  makeAntigravityUsageCache,
  readAntigravityUsage,
  readAntigravityUsageFromCache,
} from "./antigravityUsageReader.ts";

const PERSIST_DEBOUNCE_MS = 2_000;
const decodeCacheFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown as unknown as Schema.Codec<unknown>),
);

export class AntigravityUsage extends Context.Service<
  AntigravityUsage,
  {
    readonly scan: (input: {
      readonly instances: ReadonlyArray<ProviderUsageInstance<AntigravitySettings>>;
      /** Configured instances that are off or not allowed; their T3-managed profiles stay unread. */
      readonly unreadInstanceIds: ReadonlyArray<ProviderInstanceId>;
      readonly windowStartMs: number;
      readonly fromMemory?: boolean;
      readonly maxStaleMs?: number;
    }) => Effect.Effect<ReadonlyArray<ProviderUsageScan>, UsageReadError>;
    readonly awaitPersisted: Effect.Effect<void>;
  }
>()("t3/provider/Drivers/AntigravityUsage") {}

const make = Effect.gen(function* () {
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost.ProviderHost;
  const cache = makeAntigravityUsageCache();
  const cachePath = path.join(host.paths.stateDir, ANTIGRAVITY_CACHE_FILE_NAME);
  const legacyPath = path.join(host.paths.stateDir, LEGACY_ANTIGRAVITY_CACHE_FILE_NAME);
  const store = makeUsageCacheStore<CachedDatabase>({
    filePath: cachePath,
    collection: "databases",
    rows: (entry) => entry.data?.candidates.length ?? 0,
    encode: (databases, extra) => encodeAntigravityUsageCache({ databases }, extra),
    decode: decodeAntigravityUsageCache,
    validateDocument: isValidAntigravityUsageCacheDocument,
  });
  const loadLock = yield* Semaphore.make(1);
  const scanLock = yield* Semaphore.make(1);
  const persistLock = yield* Semaphore.make(1);

  const parseDatabaseFingerprint = (fingerprint: string) => {
    const [mainPart = "", walPart = "-"] = fingerprint.split("/");
    const parsePart = (part: string) => {
      if (part === "-" || part === "") return { size: 0, mtimeMs: 0, ctimeMs: 0 };
      const [sizeRaw, mtimeRaw, ctimeRaw] = part.split(":");
      const size = Number(sizeRaw);
      const mtimeMs = Number(mtimeRaw);
      const ctimeMs = Number(ctimeRaw);
      return {
        size: Number.isFinite(size) ? size : 0,
        mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
        ctimeMs: Number.isFinite(ctimeMs) ? ctimeMs : 0,
      };
    };
    const main = parsePart(mainPart);
    const wal = parsePart(walPart);
    return {
      mtimeMs: Math.max(main.mtimeMs, wal.mtimeMs),
      ctimeMs: Math.max(main.ctimeMs, wal.ctimeMs),
      size: main.size + wal.size,
    };
  };

  // Only replace a verified local scan when the recovered fingerprint is strictly newer;
  // do not use candidate counts since a restored database can legitimately have fewer records.
  const isNewerCachedDatabase = (candidate: CachedDatabase, existing: CachedDatabase): boolean => {
    const nextMeta = parseDatabaseFingerprint(candidate.fingerprint);
    const currentMeta = parseDatabaseFingerprint(existing.fingerprint);
    return (
      nextMeta.mtimeMs > currentMeta.mtimeMs ||
      (nextMeta.mtimeMs === currentMeta.mtimeMs && nextMeta.ctimeMs > currentMeta.ctimeMs) ||
      (nextMeta.mtimeMs === currentMeta.mtimeMs &&
        nextMeta.ctimeMs === currentMeta.ctimeMs &&
        nextMeta.size > currentMeta.size)
    );
  };

  let loaded = false;
  let loadBlocked = false;
  let migrating = false;
  const degradedLoadedDatabases = new Map<string, CachedDatabase>();
  const ensureLoaded = Effect.suspend(() =>
    loaded && !loadBlocked
      ? Effect.void
      : loadLock.withPermit(
          Effect.gen(function* () {
            if (loaded && !loadBlocked) return;
            const snapshotResult = yield* Effect.result(
              store.read.pipe(Effect.provideService(FileSystem.FileSystem, fileSystem)),
            );
            const snapshot = Result.isSuccess(snapshotResult) ? snapshotResult.success : null;
            let blocked = snapshot !== null ? snapshot.blocked : store.isBlocked();
            let entries: Map<string, CachedDatabase> | null = snapshot?.validEnvelope
              ? snapshot.entries
              : null;
            let loadedLegacy = false;
            if (!blocked && entries === null) {
              const legacyResult = yield* Effect.result(
                fileSystem
                  .readFileString(legacyPath)
                  .pipe(Effect.flatMap(decodeCacheFile), Effect.map(decodeAntigravityUsageCache)),
              );
              if (Result.isSuccess(legacyResult)) {
                entries = legacyResult.success;
                loadedLegacy = true;
              } else if (
                PlatformError.isPlatformError(legacyResult.failure) &&
                legacyResult.failure.reason._tag !== "NotFound"
              ) {
                blocked = true;
              }
            }
            const wasBlocked = loadBlocked;
            loadBlocked = blocked;
            loaded = true;
            if (entries) {
              if (!wasBlocked) {
                for (const [canonical, entry] of entries) {
                  cache.databases.set(canonical, entry);
                  if (blocked) degradedLoadedDatabases.set(canonical, entry);
                }
              } else {
                const merged = new Map<string, CachedDatabase>();
                const nextDegraded = new Map<string, CachedDatabase>();
                for (const [canonical, entry] of entries) {
                  const existing = cache.databases.get(canonical);
                  const useRecovered =
                    existing === undefined ||
                    existing === degradedLoadedDatabases.get(canonical) ||
                    isNewerCachedDatabase(entry, existing);
                  const chosen = useRecovered ? entry : existing;
                  merged.set(canonical, chosen);
                  if (blocked && useRecovered) nextDegraded.set(canonical, chosen);
                }
                for (const [canonical, existing] of cache.databases) {
                  if (!merged.has(canonical)) merged.set(canonical, existing);
                }
                cache.databases.clear();
                for (const [canonical, entry] of merged) cache.databases.set(canonical, entry);
                degradedLoadedDatabases.clear();
                for (const [canonical, entry] of nextDegraded) {
                  degradedLoadedDatabases.set(canonical, entry);
                }
              }
              if (loadedLegacy) {
                migrating = true;
                cache.dirty = true;
              }
            }
            if (!blocked) {
              degradedLoadedDatabases.clear();
            }
            if (wasBlocked && !blocked) {
              cache.lastScannedAtMs = 0;
              cache.resolved = undefined;
            }
          }),
        ),
  );

  const persistNow = Effect.gen(function* () {
    if (loadBlocked) {
      yield* ensureLoaded;
    }
    if (!cache.dirty || loadBlocked) return;
    cache.dirty = false;
    yield* store.write(new Map(cache.databases), {}).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.tap(() => {
        if (!migrating) return Effect.void;
        migrating = false;
        return fileSystem.remove(legacyPath).pipe(Effect.ignore);
      }),
      Effect.catchCause(() =>
        Effect.sync(() => {
          cache.dirty = true;
        }),
      ),
    );
  }).pipe(persistLock.withPermit, Effect.withSpan("AntigravityUsage.persist"));

  let debounceFiber: Fiber.Fiber<void> | undefined;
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
    if (!cache.dirty || debounceFiber !== undefined) return Effect.void;
    return Effect.forkDetach(
      Effect.sleep(Duration.millis(PERSIST_DEBOUNCE_MS)).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            debounceFiber = undefined;
          }),
        ),
        Effect.andThen(trackPersist(persistNow)),
        Effect.asVoid,
      ),
    ).pipe(
      Effect.map((fiber) => {
        debounceFiber = fiber;
      }),
    );
  });

  const awaitPersisted = Effect.suspend(() => {
    const waiting = debounceFiber;
    debounceFiber = undefined;
    return (waiting !== undefined ? Fiber.interrupt(waiting) : Effect.void).pipe(
      Effect.andThen(Fiber.awaitAll([...pendingPersists])),
      Effect.andThen(
        Effect.suspend(() =>
          cache.dirty ? trackPersist(persistNow).pipe(Effect.flatMap(Fiber.await)) : Effect.void,
        ),
      ),
      Effect.asVoid,
    );
  });
  yield* Effect.addFinalizer(() => awaitPersisted);

  const dataRoots = Effect.fn("AntigravityUsage.dataRoots")(function* (
    environment: NodeJS.ProcessEnv,
  ) {
    const home = yield* HostProcess.HomeDirectory;
    const configured = environment["ANTIGRAVITY_DATA_DIR"]
      ?.split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    const defaults = [
      ...["antigravity", "antigravity-cli", "antigravity-ide", "antigravity-backup"].map((name) =>
        path.join(home, ".gemini", name),
      ),
      path.join(home, ".config", "antigravity"),
    ];
    const canonical = new Set<string>();
    for (const root of configured?.length ? configured : defaults) {
      const resolved = path.resolve(expandHomePath(root, home));
      canonical.add(
        yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved)),
      );
    }
    return [...canonical];
  });

  const profileDirectory = (instanceId: ProviderInstanceId) =>
    resolveAntigravityInstanceDirectories(host.paths.stateDir, instanceId).pipe(
      Effect.map((directories) => directories.profile),
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new UsageReadError({
            reason: "scanFailed",
            detail: "Antigravity profile directory could not be resolved.",
            cause,
          }),
      ),
    );

  const buildScanned = (
    dirs: readonly string[],
    result: {
      readonly files: readonly {
        readonly root: string;
        readonly path: string;
        readonly records: readonly import("@t3tools/provider-core/server/usage").UsageRecord[];
      }[];
      readonly errors: readonly string[];
      readonly existingDirs: ReadonlySet<string>;
    },
    markRefreshing: boolean,
    cacheBlocked: boolean,
  ): ProviderUsageScan[] => {
    const scanned: ProviderUsageScan[] = [];
    for (const dir of dirs) {
      const exists = result.existingDirs.has(dir);
      const failed = result.errors.some(
        (error) => error === dir || error.startsWith(`${dir}${path.sep}`),
      );
      const filesForDir =
        !exists && !failed ? null : result.files.filter((file) => file.root === dir);
      const hasRecords =
        filesForDir !== null && filesForDir.some((file) => file.records.length > 0);
      scanned.push({
        dir,
        files: filesForDir,
        status: failed ? "partial" : "ok",
        ...(failed ? { message: "Some Antigravity history could not be read." } : {}),
        ...(cacheBlocked || (markRefreshing && hasRecords) ? { refreshing: true as const } : {}),
      });
    }
    return scanned;
  };

  const scan: AntigravityUsage["Service"]["scan"] = Effect.fn("AntigravityUsage.scan")(function* ({
    instances,
    unreadInstanceIds,
    windowStartMs,
    fromMemory = false,
    maxStaleMs,
  }) {
    // No allowed instance means nothing to count, not even T3's own Antigravity profiles.
    if (instances.length === 0) return [];
    yield* ensureLoaded;
    const roots: Array<string> = [];
    for (const instance of instances) roots.push(...(yield* dataRoots(instance.environment)));
    for (const { instanceId } of instances) {
      roots.push(path.join(yield* profileDirectory(instanceId), "antigravity-acp"));
    }
    const unreadProfiles = new Set<string>();
    for (const instanceId of unreadInstanceIds)
      unreadProfiles.add(yield* profileDirectory(instanceId));
    // Profiles of removed or renamed instances keep their history on disk; keep counting it.
    const profilesDir = path.join(host.paths.stateDir, "providers", "antigravity");
    const profiles = yield* fileSystem
      .readDirectory(profilesDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const profile of profiles) {
      const profileDir = path.join(profilesDir, profile);
      if (!unreadProfiles.has(profileDir)) roots.push(path.join(profileDir, "antigravity-acp"));
    }
    const conversationDirs = new Set<string>();
    for (const root of roots) {
      const resolvedRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
      const nested = path.join(resolvedRoot, "conversations");
      const dir = (yield* fileSystem
        .exists(nested)
        .pipe(Effect.catchCause(() => Effect.succeed(false))))
        ? nested
        : resolvedRoot;
      conversationDirs.add(yield* fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir)));
    }
    const dirs = [...conversationDirs];
    const rootsKey = dirs.join("\0");

    if (fromMemory && (cache.resolved?.rootsKey === rootsKey || cache.databases.size > 0)) {
      const blockedBeforeRead = loadBlocked;
      const cachedResult = yield* readAntigravityUsageFromCache(dirs, windowStartMs, cache).pipe(
        Effect.provideService(Path.Path, path),
      );
      if (cachedResult.files.some((file) => file.records.length > 0)) {
        return buildScanned(dirs, cachedResult, true, blockedBeforeRead || loadBlocked);
      }
    }

    const nowMs = yield* Clock.currentTimeMillis;
    if (
      maxStaleMs !== undefined &&
      maxStaleMs > 0 &&
      cache.resolved?.rootsKey === rootsKey &&
      cache.lastScannedAtMs > 0 &&
      nowMs - cache.lastScannedAtMs <= maxStaleMs
    ) {
      const blockedBeforeRead = loadBlocked;
      const cachedResult = yield* readAntigravityUsageFromCache(dirs, windowStartMs, cache).pipe(
        Effect.provideService(Path.Path, path),
      );
      return buildScanned(dirs, cachedResult, false, blockedBeforeRead || loadBlocked);
    }

    return yield* scanLock.withPermit(
      Effect.gen(function* () {
        const insideNowMs = yield* Clock.currentTimeMillis;
        if (
          maxStaleMs !== undefined &&
          maxStaleMs > 0 &&
          cache.resolved?.rootsKey === rootsKey &&
          cache.lastScannedAtMs > 0 &&
          insideNowMs - cache.lastScannedAtMs <= maxStaleMs
        ) {
          const blockedBeforeRead = loadBlocked;
          const cachedResult = yield* readAntigravityUsageFromCache(
            dirs,
            windowStartMs,
            cache,
          ).pipe(Effect.provideService(Path.Path, path));
          return buildScanned(dirs, cachedResult, false, blockedBeforeRead || loadBlocked);
        }
        const blockedBeforeRead = loadBlocked;
        const result = yield* readAntigravityUsage(dirs, windowStartMs, cache).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        const scanBlocked = blockedBeforeRead || loadBlocked;
        // Never mark a partial scan fresh; a transient DB lock or blocked cache load must retry on the next read.
        cache.lastScannedAtMs =
          result.errors.length === 0 && !scanBlocked ? yield* Clock.currentTimeMillis : 0;
        if (cache.dirty) yield* schedulePersist;
        return buildScanned(dirs, result, false, scanBlocked);
      }),
    );
  });

  return AntigravityUsage.of({ scan, awaitPersisted });
});

export const layer = Layer.effect(AntigravityUsage, make);

export const antigravityUsageReader: ProviderUsageReader<AntigravitySettings, AntigravityUsage> = {
  kind: "scan",
  provider: "antigravity",
  rateModel: antigravityRateModel,
  awaitPersisted: () => AntigravityUsage.pipe(Effect.flatMap((usage) => usage.awaitPersisted)),
  scan: ({ instances, settings, windowStartMs, fromMemory, maxStaleMs }) => {
    const read = new Set(instances.map(({ instanceId }) => instanceId));
    const unreadInstanceIds = Object.entries(settings.providerInstances)
      .filter(
        ([id, instance]) =>
          instance.driver === "antigravity" && !read.has(ProviderInstanceId.make(id)),
      )
      .map(([id]) => ProviderInstanceId.make(id));
    return AntigravityUsage.pipe(
      Effect.flatMap((usage) =>
        usage.scan({
          instances,
          unreadInstanceIds,
          windowStartMs,
          ...(fromMemory === undefined ? {} : { fromMemory }),
          ...(maxStaleMs === undefined ? {} : { maxStaleMs }),
        }),
      ),
    );
  },
};
