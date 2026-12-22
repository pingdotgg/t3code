import { type AntigravitySettings, ProviderInstanceId, UsageReadError } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type {
  ProviderUsageInstance,
  ProviderUsageReader,
  ProviderUsageScan,
} from "@t3tools/provider-core/server/usage";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import {
  ANTIGRAVITY_CACHE_FILE_NAME,
  LEGACY_ANTIGRAVITY_CACHE_FILE_NAME,
  type CachedDatabase,
  antigravityCacheBase,
  antigravityDatabaseMtime,
  antigravityRateModel,
  decodeAntigravityUsageCache,
  encodeAntigravityUsageCache,
  makeAntigravityUsageCache,
  readAntigravityUsage,
  readAntigravityUsageFromCache,
} from "./antigravityUsageReader.ts";

const PERSIST_DEBOUNCE_MS = 2_000;
const decodeCacheFile = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export class AntigravityUsage extends Context.Service<
  AntigravityUsage,
  {
    readonly scan: (input: {
      readonly instances: ReadonlyArray<ProviderUsageInstance<AntigravitySettings>>;
      /** Configured instances that are off or not allowed; their T3-managed profiles stay unread. */
      readonly unreadInstanceIds: ReadonlyArray<ProviderInstanceId>;
      readonly windowStartMs: number;
      readonly retentionCutoffMs: number;
      readonly fromMemory?: boolean;
      readonly maxStaleMs?: number;
    }) => Effect.Effect<ReadonlyArray<ProviderUsageScan>, UsageReadError>;
    readonly awaitPersisted: Effect.Effect<void>;
  }
>()("t3/provider/Drivers/AntigravityUsage") {}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost.ProviderHost;
  const cache = makeAntigravityUsageCache();
  const cachePath = path.join(host.paths.stateDir, ANTIGRAVITY_CACHE_FILE_NAME);
  const scanLock = yield* Semaphore.make(1);
  const persistLock = yield* Semaphore.make(1);

  const changesPath = `${cachePath}.changes`;
  const legacyPath = path.join(host.paths.stateDir, LEGACY_ANTIGRAVITY_CACHE_FILE_NAME);
  let base: ReturnType<typeof antigravityCacheBase> | undefined;
  let legacyState: "migrating" | "damaged" | undefined;
  let damaged = false;
  const readFile = (filePath: string) =>
    fileSystem
      .readFileString(filePath)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
  const ensureLoaded = yield* Effect.cachedWithTTL(
    Effect.gen(function* () {
      const current = yield* readFile(cachePath);
      const legacy = yield* readFile(legacyPath);
      const changes = current === undefined ? undefined : yield* readFile(changesPath);
      const document =
        current === undefined ? undefined : Option.getOrUndefined(decodeCacheFile(current));
      const baseId =
        Predicate.isObject(document) && typeof document.baseId === "string"
          ? document.baseId
          : undefined;
      if (current !== undefined) {
        const { databases, status } = decodeAntigravityUsageCache(document);
        for (const [canonical, entry] of databases) cache.databases.set(canonical, entry);
        if (status === "ok" && baseId !== undefined) {
          base = antigravityCacheBase(baseId, databases);
        } else damaged = true;
      }
      const removedBySidecar = legacy === undefined ? undefined : new Map<string, CachedDatabase>();
      if (changes !== undefined) {
        for (const line of changes.trimEnd().split("\n")) {
          const patch = Option.getOrUndefined(decodeCacheFile(line));
          if (!Predicate.isObject(patch) || typeof patch.baseId !== "string") {
            damaged = true;
            continue;
          }
          if (baseId !== undefined && patch.baseId !== baseId) continue;
          if (Array.isArray(patch.removed)) {
            for (const canonical of patch.removed) {
              if (typeof canonical === "string") {
                const removed = cache.databases.get(canonical);
                if (removed !== undefined) removedBySidecar?.set(canonical, removed);
                cache.databases.delete(canonical);
              } else damaged = true;
            }
            if (patch.databases === undefined) continue;
          }
          const { databases, status } = decodeAntigravityUsageCache(patch);
          if (status !== "ok" || databases.size === 0) damaged = true;
          for (const [canonical, entry] of databases) {
            cache.databases.set(canonical, entry);
            removedBySidecar?.delete(canonical);
          }
        }
      }
      if (damaged) {
        cache.dirty = true;
        if (legacy === undefined) base = undefined;
      }
      if (legacy !== undefined) {
        const { databases, status } = decodeAntigravityUsageCache(
          Option.getOrUndefined(decodeCacheFile(legacy)),
        );
        for (const [canonical, entry] of databases) {
          const existing = cache.databases.get(canonical) ?? removedBySidecar?.get(canonical);
          if (
            existing === undefined ||
            antigravityDatabaseMtime(entry) > antigravityDatabaseMtime(existing)
          ) {
            cache.databases.set(canonical, entry);
            cache.dirty = true;
          }
        }
        legacyState = status === "damaged" ? "damaged" : "migrating";
        if (legacyState === "migrating") cache.dirty = true;
      }
      if (damaged || legacyState === "damaged") {
        yield* Effect.logWarning("Some Antigravity usage cache data could not be decoded.");
      }
    }),
    (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  );

  const persistNow = Effect.gen(function* () {
    if (!cache.dirty) return;
    cache.dirty = false;
    yield* Effect.gen(function* () {
      const changes = base?.changes(cache.databases, legacyState !== undefined);
      if (changes !== undefined) {
        yield* writeFileStringAtomically({ filePath: changesPath, contents: changes });
      } else {
        const id = yield* random.uuidV4();
        // Scans can replace entries while the writer yields between batches.
        const snapshot = new Map(cache.databases);
        yield* writeFileStringAtomically({
          filePath: cachePath,
          contents: encodeAntigravityUsageCache(snapshot, id),
        });
        base = antigravityCacheBase(id, snapshot);
        yield* fileSystem.remove(changesPath, { force: true }).pipe(Effect.ignore({ log: true }));
      }
      damaged = false;
      if (legacyState === "migrating") {
        yield* fileSystem.remove(legacyPath, { force: true });
        legacyState = undefined;
      }
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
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
    cacheIncomplete: boolean,
  ): ProviderUsageScan[] => {
    const scanned: ProviderUsageScan[] = [];
    for (const dir of dirs) {
      const exists = result.existingDirs.has(dir);
      const failed =
        cacheIncomplete ||
        result.errors.some((error) => error === dir || error.startsWith(`${dir}${path.sep}`));
      const filesForDir =
        !exists && !failed ? null : result.files.filter((file) => file.root === dir);
      const hasRecords =
        filesForDir !== null && filesForDir.some((file) => file.records.length > 0);
      scanned.push({
        dir,
        files: filesForDir,
        status: failed ? "partial" : "ok",
        ...(failed ? { message: "Some Antigravity history could not be read." } : {}),
        ...(markRefreshing && hasRecords ? { refreshing: true as const } : {}),
      });
    }
    return scanned;
  };

  const scan: AntigravityUsage["Service"]["scan"] = Effect.fn("AntigravityUsage.scan")(function* ({
    instances,
    unreadInstanceIds,
    windowStartMs,
    retentionCutoffMs,
    fromMemory = false,
    maxStaleMs,
  }) {
    // No allowed instance means nothing to count, not even T3's own Antigravity profiles.
    if (instances.length === 0) return [];
    // A transient read failure must not let a scan overwrite cache-only history.
    const loaded = yield* ensureLoaded.pipe(
      Effect.as(true),
      Effect.catch(() =>
        Effect.logWarning("Could not read the Antigravity usage cache.").pipe(Effect.as(false)),
      ),
    );
    const cacheIncomplete = !loaded || damaged || legacyState === "damaged";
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
    const profiles = yield* fileSystem.readDirectoryEntries(profilesDir).pipe(
      Effect.map(directoryCandidateNames),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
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
      const cachedResult = yield* readAntigravityUsageFromCache(dirs, windowStartMs, cache).pipe(
        Effect.provideService(Path.Path, path),
      );
      if (cachedResult.files.some((file) => file.records.length > 0)) {
        return buildScanned(dirs, cachedResult, true, cacheIncomplete);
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
      const cachedResult = yield* readAntigravityUsageFromCache(dirs, windowStartMs, cache).pipe(
        Effect.provideService(Path.Path, path),
      );
      return buildScanned(dirs, cachedResult, false, cacheIncomplete);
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
          const cachedResult = yield* readAntigravityUsageFromCache(
            dirs,
            windowStartMs,
            cache,
          ).pipe(Effect.provideService(Path.Path, path));
          return buildScanned(dirs, cachedResult, false, cacheIncomplete);
        }
        const result = yield* readAntigravityUsage(
          dirs,
          windowStartMs,
          loaded ? cache : undefined,
          retentionCutoffMs,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        // Never mark a partial scan fresh; a transient DB lock must retry on the next read.
        cache.lastScannedAtMs =
          !cacheIncomplete && result.errors.length === 0 ? yield* Clock.currentTimeMillis : 0;
        if (cache.dirty) yield* schedulePersist;
        return buildScanned(dirs, result, false, cacheIncomplete);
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
  scan: ({ instances, settings, windowStartMs, retentionCutoffMs, fromMemory, maxStaleMs }) => {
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
          retentionCutoffMs,
          ...(fromMemory === undefined ? {} : { fromMemory }),
          ...(maxStaleMs === undefined ? {} : { maxStaleMs }),
        }),
      ),
    );
  },
};
