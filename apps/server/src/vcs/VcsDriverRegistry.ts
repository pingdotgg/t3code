import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  type VcsDriverKind,
  type VcsError,
  type VcsRepositoryIdentity,
  VcsUnsupportedOperationError,
} from "@t3tools/contracts/vcs";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsProjectConfig from "./VcsProjectConfig.ts";
import * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

const DETECTION_CACHE_CAPACITY = 2_048;
// Cached hits still stat disk, so the TTL bounds only undetectable changes.
const DETECTION_CACHE_TTL = Duration.minutes(5);

export interface VcsDriverResolveInput {
  readonly cwd: string;
  readonly requestedKind?: VcsDriverKind | "auto";
}

export interface VcsDriverHandle {
  readonly kind: VcsDriverKind;
  readonly repository: VcsRepositoryIdentity;
  readonly driver: VcsDriver.VcsDriver["Service"];
}

export class VcsDriverRegistry extends Context.Service<
  VcsDriverRegistry,
  {
    readonly get: (kind: VcsDriverKind) => Effect.Effect<VcsDriver.VcsDriver["Service"], VcsError>;
    readonly detect: (
      input: VcsDriverResolveInput,
    ) => Effect.Effect<VcsDriverHandle | null, VcsError>;
    readonly resolve: (input: VcsDriverResolveInput) => Effect.Effect<VcsDriverHandle, VcsError>;
  }
>()("t3/vcs/VcsDriverRegistry") {}

function normalizeDetectionKind(requestedKind: VcsDriverKind | "auto"): VcsDriverKind {
  return requestedKind === "auto" || requestedKind === "unknown" ? "git" : requestedKind;
}

function detectionCacheKey(cwd: string, kind: VcsDriverKind): string {
  return `${kind}\0${cwd}`;
}

function parseDetectionCacheKey(key: string): {
  readonly cwd: string;
  readonly kind: VcsDriverKind;
} {
  const separatorIndex = key.indexOf("\0");
  return {
    kind: key.slice(0, separatorIndex) as VcsDriverKind,
    cwd: key.slice(separatorIndex + 1),
  };
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectConfig = yield* VcsProjectConfig.VcsProjectConfig;
  const git = yield* GitVcsDriver.makeVcsDriver;
  const drivers: Partial<Record<VcsDriverKind, VcsDriver.VcsDriver["Service"]>> = {
    git,
  };

  const get: VcsDriverRegistry["Service"]["get"] = (kind) => {
    const driver = drivers[kind];
    if (!driver) {
      return Effect.fail(
        new VcsUnsupportedOperationError({
          operation: "VcsDriverRegistry.get",
          kind,
          detail: `No ${kind} VCS driver is registered.`,
        }),
      );
    }
    return Effect.succeed(driver);
  };

  const detectWithDriver = Effect.fn("VcsDriverRegistry.detectWithDriver")(function* (
    kind: VcsDriverKind,
    driver: VcsDriver.VcsDriver["Service"],
    cwd: string,
  ) {
    // Status, review and source control show a repository Git cannot read as none at all.
    // Checkpoints need the failure, so CheckpointStore asks the driver directly.
    const repository = yield* driver.detectRepository(cwd).pipe(
      Effect.catchTags({
        VcsProcessExitError: (error) =>
          error.operation === GitVcsDriver.WORK_TREE_PROBE_OPERATION
            ? Effect.succeed(null)
            : Effect.fail(error),
      }),
    );
    if (!repository) {
      return null;
    }
    return {
      kind,
      repository,
      driver,
    } satisfies VcsDriverHandle;
  });

  // Symlinks can put cwd outside root; then inspect cwd alone.
  const foldersBelowRoot = (cwd: string, rootPath: string) => {
    const relative = path.relative(path.resolve(rootPath), path.resolve(cwd));
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return [cwd];
    }
    return Array.from({ length: relative.split(path.sep).length }, (_, levelsUp) =>
      path.resolve(cwd, ...Array<string>(levelsUp).fill("..")),
    );
  };

  const readDiskState = (cwd: string, repository: VcsRepositoryIdentity) =>
    Effect.all({
      gitEntries: Effect.forEach(foldersBelowRoot(cwd, repository.rootPath), (folder) =>
        fileSystem.exists(path.join(folder, ".git")),
      ),
      repositoryOnDisk: Effect.forEach(
        repository.metadataPath === null
          ? [cwd]
          : [cwd, path.resolve(cwd, repository.metadataPath)],
        (target) => fileSystem.exists(target),
      ).pipe(Effect.map((results) => results.every(Boolean))),
    }).pipe(Effect.orElseSucceed(() => null));

  const ancestorFolders = (resolvedCwd: string) => {
    const folders: Array<string> = [];
    let current = resolvedCwd;
    while (true) {
      folders.push(current);
      const parent = path.dirname(current);
      if (parent === current) return folders;
      current = parent;
    }
  };

  const readNegativeDiskState = (cwd: string, ancestors: ReadonlyArray<string>) =>
    Effect.all({
      realCwd: fileSystem.realPath(cwd),
      hasGitEntry: Effect.forEach(ancestors, (folder) =>
        fileSystem.exists(path.join(folder, ".git")),
      ).pipe(Effect.map((entries) => entries.some(Boolean))),
    }).pipe(Effect.orElseSucceed(() => null));

  type DetectionCacheEntry =
    | {
        readonly found: true;
        readonly handle: VcsDriverHandle;
        readonly gitEntries: ReadonlyArray<boolean>;
      }
    | {
        readonly found: false;
        readonly realCwd: string;
        readonly ancestors: ReadonlyArray<string>;
      };

  const detectionCache = yield* Cache.makeWith<string, DetectionCacheEntry | null, VcsError>(
    (key) =>
      Effect.gen(function* () {
        const { cwd, kind } = parseDetectionCacheKey(key);
        const driver = yield* get(kind);
        const handle = yield* detectWithDriver(kind, driver, cwd);
        if (handle === null) {
          const realCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => null));
          if (realCwd === null) return null;
          const ancestors = ancestorFolders(realCwd);
          const hasGitEntry = yield* Effect.forEach(ancestors, (folder) =>
            fileSystem.exists(path.join(folder, ".git")),
          ).pipe(
            Effect.map((entries) => entries.some(Boolean)),
            Effect.orElseSucceed(() => true),
          );
          // Leave unreadable or redirected repos uncached so repairs are seen on the next probe.
          if (hasGitEntry) return null;
          return { found: false, realCwd, ancestors };
        }
        const disk = yield* readDiskState(cwd, handle.repository);
        return { found: true, handle, gitEntries: disk?.gitEntries ?? [] };
      }),
    {
      capacity: DETECTION_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (detected) => (detected === null ? Duration.zero : DETECTION_CACHE_TTL),
        onFailure: () => Duration.zero,
      }),
    },
  );

  const detect: VcsDriverRegistry["Service"]["detect"] = Effect.fn("VcsDriverRegistry.detect")(
    function* (input) {
      const requestedKind = yield* projectConfig.resolveKind(input);
      const kind = normalizeDetectionKind(requestedKind);
      // Submit must never join a speculative probe, which can be cancelled at any time.
      if (yield* VcsProcess.CheckpointPreparation) {
        return yield* detectWithDriver(kind, yield* get(kind), input.cwd);
      }
      // Share cached Git probes across explicit checkpoint checks ("git") and project auto-detection.
      const key = detectionCacheKey(input.cwd, kind);
      const cached = yield* Cache.get(detectionCache, key);
      if (cached === null) return null;
      if (!cached.found) {
        const disk = yield* readNegativeDiskState(input.cwd, cached.ancestors);
        if (disk !== null && disk.realCwd === cached.realCwd && !disk.hasGitEntry) {
          return null;
        }
        yield* Cache.invalidate(detectionCache, key);
        const refreshed = yield* Cache.get(detectionCache, key);
        return refreshed !== null && refreshed.found ? refreshed.handle : null;
      }
      const disk = yield* readDiskState(input.cwd, cached.handle.repository);
      if (
        disk?.repositoryOnDisk &&
        disk.gitEntries.length === cached.gitEntries.length &&
        disk.gitEntries.every((exists, index) => exists === cached.gitEntries[index])
      ) {
        return cached.handle;
      }
      yield* Cache.invalidate(detectionCache, key);
      const refreshed = yield* Cache.get(detectionCache, key);
      return refreshed !== null && refreshed.found ? refreshed.handle : null;
    },
  );

  // Like an unreadable one, a work tree Git redirects elsewhere reads as none; resolve says why.
  const detectOrNone: VcsDriverRegistry["Service"]["detect"] = (input) =>
    detect(input).pipe(
      Effect.catchTags({ VcsRepositoryDetectionError: () => Effect.succeed(null) }),
    );

  const resolve: VcsDriverRegistry["Service"]["resolve"] = Effect.fn("VcsDriverRegistry.resolve")(
    function* (input) {
      const detected = yield* detect(input);
      if (detected) {
        return detected;
      }

      const requestedKind = input.requestedKind ?? "auto";
      return yield* new VcsUnsupportedOperationError({
        operation: "VcsDriverRegistry.resolve",
        kind: requestedKind === "auto" ? "unknown" : requestedKind,
        detail:
          requestedKind === "auto"
            ? `No supported VCS repository was detected at ${input.cwd}.`
            : `No ${requestedKind} repository was detected at ${input.cwd}.`,
      });
    },
  );

  return VcsDriverRegistry.of({
    get,
    detect: detectOrNone,
    resolve,
  });
});

export const layer = Layer.effect(VcsDriverRegistry, make).pipe(
  Layer.provide(VcsProjectConfig.layer),
);
