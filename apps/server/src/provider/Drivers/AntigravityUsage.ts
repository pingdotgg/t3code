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
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  ANTIGRAVITY_SESSIONS_DIR,
  ANTIGRAVITY_SHARED_APP_DATA_DIR,
  antigravityManagedPath,
  antigravityProfileRoot,
  isValidAntigravitySlotId,
} from "../acp/AntigravityProfilePaths.ts";
import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import {
  type AntigravityResolvedSnapshot,
  ANTIGRAVITY_CACHE_FILE_NAME,
  antigravityRateModel,
  decodeAntigravityUsageCache,
  encodeAntigravityUsageCache,
  makeAntigravityUsageCache,
  readAntigravityUsage,
  readAntigravityUsageFromCache,
} from "./antigravityUsageReader.ts";

const PERSIST_DEBOUNCE_MS = 2_000;
const encodeSourcesKey = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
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

interface ScanSources {
  readonly sourceForDirectory: ReadonlyMap<string, string>;
  readonly sessionRoots: ReadonlyMap<string, boolean>;
}

function buildScanned(
  sources: ScanSources,
  result: Pick<AntigravityResolvedSnapshot, "files" | "errors" | "existingDirs">,
  markRefreshing: boolean,
  separator: string,
): ProviderUsageScan[] {
  const scanned: ProviderUsageScan[] = [];
  for (const dir of new Set([
    ...sources.sourceForDirectory.values(),
    ...sources.sessionRoots.keys(),
  ])) {
    const sessionRoot = sources.sessionRoots.get(dir);
    const exists = sessionRoot !== undefined || result.existingDirs.has(dir);
    const failed =
      sessionRoot === true ||
      result.errors.some((error) => error === dir || error.startsWith(`${dir}${separator}`));
    const filesForDir =
      !exists && !failed
        ? null
        : result.files.filter((file) => sources.sourceForDirectory.get(file.root) === dir);
    const hasRecords = filesForDir !== null && filesForDir.some((file) => file.records.length > 0);
    scanned.push({
      dir,
      files: filesForDir,
      status: failed ? "partial" : "ok",
      ...(failed ? { message: "Some Antigravity history could not be read." } : {}),
      ...(markRefreshing && hasRecords ? { refreshing: true as const } : {}),
    });
  }
  return scanned;
}

const make = Effect.gen(function* () {
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost.ProviderHost;
  const cache = makeAntigravityUsageCache();
  const cachePath = path.join(host.paths.stateDir, ANTIGRAVITY_CACHE_FILE_NAME);
  const scanLock = yield* Semaphore.make(1);
  const persistLock = yield* Semaphore.make(1);

  const ensureLoaded = yield* Effect.cached(
    fileSystem.readFileString(cachePath).pipe(
      Effect.flatMap((raw) => decodeCacheFile(raw)),
      Effect.catchCause(() => Effect.succeed(null)),
      Effect.map((document) => {
        for (const [canonical, entry] of decodeAntigravityUsageCache(document)) {
          cache.databases.set(canonical, entry);
        }
      }),
    ),
  );

  const persistNow = Effect.gen(function* () {
    if (!cache.dirty) return;
    cache.dirty = false;
    yield* Effect.sync(() => encodeAntigravityUsageCache(cache)).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: cachePath, contents })),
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
    home: string,
  ) {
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

  const discoverSources = Effect.fn("AntigravityUsage.discoverSources")(function* (
    instances: ReadonlyArray<ProviderUsageInstance<AntigravitySettings>>,
    unreadInstanceIds: ReadonlyArray<ProviderInstanceId>,
    home: string,
  ) {
    const roots: Array<string> = [];
    const profileDirs = new Set<string>();
    for (const instance of instances) {
      roots.push(...(yield* dataRoots(instance.environment, home)));
      profileDirs.add(yield* profileDirectory(instance.instanceId));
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
      if (!unreadProfiles.has(profileDir)) profileDirs.add(profileDir);
    }

    const sessionRoots = new Map<string, boolean>();
    const slotSources = new Map<string, string>();
    for (const profileDir of profileDirs) {
      roots.push(path.join(profileDir, ANTIGRAVITY_SHARED_APP_DATA_DIR));
      const profileRoot = yield* Effect.promise(() => antigravityProfileRoot(profileDir));
      if (profileRoot === undefined) continue;
      const sessionsDir = yield* Effect.promise(() =>
        antigravityManagedPath(profileRoot, [ANTIGRAVITY_SESSIONS_DIR], "directory"),
      );
      if (sessionsDir === undefined || sessionRoots.has(sessionsDir.path)) continue;
      let failed = false;
      const slots = yield* fileSystem.readDirectory(sessionsDir.path).pipe(
        Effect.catchTags({
          PlatformError: (error) => {
            if (error.reason._tag !== "NotFound") failed = true;
            return Effect.succeed([]);
          },
        }),
      );
      const isDirectory = (dir: string) =>
        fileSystem.lstat(dir).pipe(
          Effect.map((info) => info.type === "Directory"),
          Effect.catch((error) => {
            if (error.reason._tag !== "NotFound") failed = true;
            return Effect.succeed(false);
          }),
        );
      for (const slotId of slots.filter(isValidAntigravitySlotId).sort()) {
        const slot = path.join(sessionsDir.path, slotId);
        const conversations = path.join(slot, "conversations");
        if ((yield* isDirectory(slot)) && (yield* isDirectory(conversations))) {
          slotSources.set(conversations, sessionsDir.path);
        }
      }
      sessionRoots.set(sessionsDir.path, failed);
    }
    const sourceForDirectory = new Map<string, string>();
    for (const root of roots) {
      const resolvedRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
      const nested = path.join(resolvedRoot, "conversations");
      const dir = (yield* fileSystem
        .exists(nested)
        .pipe(Effect.catchCause(() => Effect.succeed(false))))
        ? nested
        : resolvedRoot;
      const canonical = yield* fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir));
      if (!sessionRoots.has(canonical)) sourceForDirectory.set(canonical, canonical);
    }
    for (const [dir, source] of slotSources) sourceForDirectory.set(dir, source);
    return { sourceForDirectory, sessionRoots };
  });

  let lastScan: { readonly key: string; readonly sources: ScanSources } | undefined;
  const scan: AntigravityUsage["Service"]["scan"] = Effect.fn("AntigravityUsage.scan")(function* ({
    instances,
    unreadInstanceIds,
    windowStartMs,
    fromMemory = false,
    maxStaleMs,
  }) {
    // No allowed instance means nothing to count, not even T3's own Antigravity profiles.
    if (instances.length === 0) return [];

    const home = yield* HostProcess.HomeDirectory;
    const key = encodeSourcesKey([
      home,
      instances.map(({ instanceId, environment }) => [
        instanceId,
        environment["ANTIGRAVITY_DATA_DIR"],
      ]),
      unreadInstanceIds,
    ]);
    const fromCache = (sources: ScanSources) =>
      readAntigravityUsageFromCache(
        [...sources.sourceForDirectory.keys()],
        windowStartMs,
        cache,
      ).pipe(Effect.provideService(Path.Path, path));
    const cachedScan = Effect.gen(function* () {
      if (lastScan?.key !== key) return;
      const { sources } = lastScan;
      const fresh =
        maxStaleMs !== undefined &&
        maxStaleMs > 0 &&
        cache.lastScannedAtMs > 0 &&
        (yield* Clock.currentTimeMillis) - cache.lastScannedAtMs <= maxStaleMs;
      if (!fromMemory && !fresh) return;
      const result = yield* fromCache(sources);
      const refreshing = fromMemory && result.files.some((file) => file.records.length > 0);
      if (refreshing || fresh) return buildScanned(sources, result, refreshing, path.sep);
    });
    const hit = yield* cachedScan;
    if (hit !== undefined) return hit;
    return yield* scanLock.withPermit(
      Effect.gen(function* () {
        const hit = yield* cachedScan;
        if (hit !== undefined) return hit;
        yield* ensureLoaded;
        const sources = yield* discoverSources(instances, unreadInstanceIds, home);
        if (fromMemory && cache.databases.size > 0) {
          const result = yield* fromCache(sources);
          if (result.files.some((file) => file.records.length > 0)) {
            lastScan = { key, sources };
            cache.lastScannedAtMs = 0;
            return buildScanned(sources, result, true, path.sep);
          }
        }
        const result = yield* readAntigravityUsage(
          [...sources.sourceForDirectory.keys()],
          windowStartMs,
          cache,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        // Never mark a partial scan fresh; a transient DB lock must retry on the next read.
        cache.lastScannedAtMs =
          result.errors.length === 0 && ![...sources.sessionRoots.values()].includes(true)
            ? yield* Clock.currentTimeMillis
            : 0;
        lastScan = { key, sources };
        if (cache.dirty) yield* schedulePersist;
        return buildScanned(sources, result, false, path.sep);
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
