import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AntigravitySettings } from "@t3tools/contracts/settings";
import { UsageReadError } from "@t3tools/contracts/usage";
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

import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import {
  ANTIGRAVITY_CACHE_FILE_NAME,
  antigravityRateModel,
  decodeAntigravityUsageCache,
  encodeAntigravityUsageCache,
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
      readonly retentionCutoffMs: number;
      readonly fromMemory?: boolean;
      readonly maxStaleMs?: number;
    }) => Effect.Effect<ReadonlyArray<ProviderUsageScan>, UsageReadError>;
    readonly awaitPersisted: Effect.Effect<void>;
    readonly purgeUnused: (
      instances: ReadonlyArray<ProviderUsageInstance<AntigravitySettings>>,
    ) => Effect.Effect<void, UsageReadError>;
  }
>()("t3/provider/Drivers/AntigravityUsage") {}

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
      readonly zeroRecordDirs: ReadonlySet<string>;
    },
    markRefreshing: boolean,
    instanceIdsByDir: ReadonlyMap<string, ReadonlyArray<ProviderInstanceId>>,
  ): ProviderUsageScan[] => {
    const scanned: ProviderUsageScan[] = [];
    for (const dir of dirs) {
      const exists = result.existingDirs.has(dir);
      const failed = result.errors.some(
        (error) => error === dir || error.startsWith(`${dir}${path.sep}`),
      );
      const emptyDbWarning = !failed && result.zeroRecordDirs.has(dir);
      const filesForDir =
        !exists && !failed ? null : result.files.filter((file) => file.root === dir);
      const hasRecords =
        filesForDir !== null && filesForDir.some((file) => file.records.length > 0);
      const instanceIds = instanceIdsByDir.get(dir);
      scanned.push({
        dir,
        ...(instanceIds === undefined ? {} : { instanceIds }),
        files: filesForDir,
        status: failed || emptyDbWarning ? "partial" : "ok",
        ...(failed
          ? { message: "Some Antigravity history could not be read." }
          : emptyDbWarning
            ? {
                message:
                  "Found Antigravity conversation databases on disk, but 0 usage records could be extracted.",
              }
            : {}),
        ...(markRefreshing && hasRecords ? { refreshing: true as const } : {}),
      });
    }
    return scanned;
  };

  const scan: AntigravityUsage["Service"]["scan"] = Effect.fn("AntigravityUsage.scan")(function* ({
    instances,
    windowStartMs,
    retentionCutoffMs,
    fromMemory = false,
    maxStaleMs,
  }) {
    // No allowed instance means nothing to count, not even T3's own Antigravity profiles.
    if (instances.length === 0) return [];
    yield* ensureLoaded;
    const instanceRoots: Array<{ readonly instanceId: ProviderInstanceId; readonly root: string }> =
      [];
    for (const instance of instances) {
      for (const root of yield* dataRoots(instance.environment)) {
        instanceRoots.push({ instanceId: instance.instanceId, root });
      }
      instanceRoots.push({
        instanceId: instance.instanceId,
        root: path.join(yield* profileDirectory(instance.instanceId), "antigravity-acp"),
      });
    }
    const instanceIdsByDir = new Map<string, ProviderInstanceId[]>();
    for (const { instanceId, root } of instanceRoots) {
      const resolvedRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
      const nested = path.join(resolvedRoot, "conversations");
      const dir = (yield* fileSystem
        .exists(nested)
        .pipe(Effect.catchCause(() => Effect.succeed(false))))
        ? nested
        : resolvedRoot;
      const canonicalDir = yield* fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir));
      const owners = instanceIdsByDir.get(canonicalDir) ?? [];
      if (!owners.includes(instanceId)) owners.push(instanceId);
      instanceIdsByDir.set(canonicalDir, owners);
    }
    const dirs = [...instanceIdsByDir.keys()];
    const rootsKey = dirs.join("\0");

    if (fromMemory && (cache.resolved?.rootsKey === rootsKey || cache.databases.size > 0)) {
      const cachedResult = yield* readAntigravityUsageFromCache(dirs, windowStartMs, cache).pipe(
        Effect.provideService(Path.Path, path),
      );
      if (cachedResult.files.some((file) => file.records.length > 0)) {
        return buildScanned(dirs, cachedResult, true, instanceIdsByDir);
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
      return buildScanned(dirs, cachedResult, false, instanceIdsByDir);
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
          return buildScanned(dirs, cachedResult, false, instanceIdsByDir);
        }
        const result = yield* readAntigravityUsage(
          dirs,
          windowStartMs,
          cache,
          retentionCutoffMs,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        // Never mark a partial scan fresh; a transient DB lock must retry on the next read.
        cache.lastScannedAtMs = result.errors.length === 0 ? yield* Clock.currentTimeMillis : 0;
        if (cache.dirty) yield* schedulePersist;
        return buildScanned(dirs, result, false, instanceIdsByDir);
      }),
    );
  });

  const purgeUnused: AntigravityUsage["Service"]["purgeUnused"] = Effect.fn(
    "AntigravityUsage.purgeUnused",
  )(function* (instances) {
    yield* ensureLoaded;
    yield* scanLock.withPermit(
      Effect.gen(function* () {
        const waiting = debounceFiber;
        debounceFiber = undefined;
        if (waiting !== undefined) yield* Fiber.interrupt(waiting).pipe(Effect.ignore);
        yield* Fiber.awaitAll([...pendingPersists]).pipe(Effect.ignore);

        const roots: Array<string> = [];
        for (const instance of instances) roots.push(...(yield* dataRoots(instance.environment)));
        for (const { instanceId } of instances) {
          roots.push(path.join(yield* profileDirectory(instanceId), "antigravity-acp"));
        }
        const allowedDirs: string[] = [];
        for (const root of roots) {
          const resolvedRoot = yield* fileSystem
            .realPath(root)
            .pipe(Effect.orElseSucceed(() => root));
          const nested = path.join(resolvedRoot, "conversations");
          const dir = (yield* fileSystem
            .exists(nested)
            .pipe(Effect.catchCause(() => Effect.succeed(false))))
            ? nested
            : resolvedRoot;
          allowedDirs.push(yield* fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir)));
        }
        const isWithinAllowed = (filePath: string) =>
          allowedDirs.some((dir) => {
            const relative = path.relative(dir, filePath);
            return (
              relative !== ".." &&
              !relative.startsWith(`..${path.sep}`) &&
              !path.isAbsolute(relative)
            );
          });

        let removed = false;
        for (const canonical of cache.databases.keys()) {
          if (!isWithinAllowed(canonical)) {
            cache.databases.delete(canonical);
            removed = true;
          }
        }
        cache.resolved = undefined;
        cache.lastScannedAtMs = 0;
        if (!removed && allowedDirs.length > 0) return;

        cache.dirty = false;
        yield* persistLock.withPermit(
          cache.databases.size === 0
            ? fileSystem.remove(cachePath).pipe(Effect.ignore)
            : Effect.sync(() => encodeAntigravityUsageCache(cache)).pipe(
                Effect.flatMap((contents) =>
                  writeFileStringAtomically({ filePath: cachePath, contents }),
                ),
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
                Effect.ignore,
              ),
        );
      }),
    );
  });

  return AntigravityUsage.of({ scan, awaitPersisted, purgeUnused });
});

export const layer = Layer.effect(AntigravityUsage, make);

export const antigravityUsageReader: ProviderUsageReader<AntigravitySettings, AntigravityUsage> = {
  kind: "scan",
  provider: "antigravity",
  rateModel: antigravityRateModel,
  awaitPersisted: () => AntigravityUsage.pipe(Effect.flatMap((usage) => usage.awaitPersisted)),
  purgeUnused: ({ instances }) =>
    AntigravityUsage.pipe(
      Effect.flatMap((usage) => usage.purgeUnused(instances).pipe(Effect.ignore)),
    ),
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
