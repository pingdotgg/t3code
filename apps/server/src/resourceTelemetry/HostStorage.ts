import {
  APP_STORAGE_PATH,
  HostStorageError,
  type HostStorageStartInput,
  type HostStorageReport,
  type HostStorageAnalysisState,
  type HostScanDevCachesInput,
  type HostScanDevCachesResult,
  type HostCleanDevCachesInput,
  type HostCleanDevCachesResult,
  type HostScanBuildArtifactsInput,
  type HostScanBuildArtifactsResult,
  type HostCleanBuildArtifactsInput,
  type HostCleanBuildArtifactsResult,
  type HostStorageAnalysis,
  type HostStorageAnalyzeInput,
  type HostStorageManageInput,
} from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isMacTccProtectedPath } from "@t3tools/shared/macFullDiskAccess";
import { isNetworkPath } from "@t3tools/shared/path";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as Stream from "effect/Stream";
import * as Config from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as WorktreeManagement from "../vcs/WorktreeManagement.ts";
import * as DevCaches from "./hostDevCaches.ts";
import * as Artifacts from "./buildArtifacts.ts";
import * as ResourceMonitorBinary from "./ResourceMonitorBinary.ts";
import { createStorageEngine } from "./storageEngine.ts";
import * as HostResources from "./HostResources.ts";
import { makeStorageAnalysis } from "./storageAnalysis.ts";
import {
  analyzeStoragePath,
  directory,
  planStorageChange,
  within,
  type Volume,
} from "./storageFiles.ts";

export class HostStorage extends Context.Service<
  HostStorage,
  {
    readonly scanHostDevCaches: (
      input: HostScanDevCachesInput,
    ) => Effect.Effect<HostScanDevCachesResult, HostStorageError>;
    readonly cleanHostDevCaches: (
      input: HostCleanDevCachesInput,
      beforeChange?: Effect.Effect<void, HostStorageError>,
    ) => Effect.Effect<HostCleanDevCachesResult, HostStorageError>;
    readonly scanBuildArtifacts: (
      input: HostScanBuildArtifactsInput,
    ) => Effect.Effect<HostScanBuildArtifactsResult, HostStorageError>;
    readonly cleanBuildArtifacts: (
      input: HostCleanBuildArtifactsInput,
      beforeChange?: Effect.Effect<void, HostStorageError>,
    ) => Effect.Effect<HostCleanBuildArtifactsResult, HostStorageError>;
    readonly watchAnalysis: (mount: string) => Stream.Stream<HostStorageAnalysisState>;
    readonly startAnalysis: (
      input: HostStorageStartInput,
    ) => Effect.Effect<number, HostStorageError, WorktreeManagement.WorktreeManagement>;
    readonly cancelAnalysis: (mount: string, startedAt: number) => Effect.Effect<void>;
    readonly clearAnalysis: (
      mount: string,
      completedAt: number,
    ) => Effect.Effect<void, HostStorageError>;
    readonly analyze: (
      input: HostStorageAnalyzeInput,
    ) => Effect.Effect<HostStorageAnalysis, HostStorageError>;
    readonly manage: (
      input: HostStorageManageInput,
      beforeChange?: Effect.Effect<void, HostStorageError>,
    ) => Effect.Effect<void, HostStorageError>;
  }
>()("t3/resourceTelemetry/HostStorage") {}

const isHostStorageError = Schema.is(HostStorageError);
const failed = (message: string) => (error: unknown) =>
  isHostStorageError(error) ? error : new HostStorageError({ message });

// The volume list hides virtual filesystems and folds Btrfs subvolumes into one disk.
// A recursive scan still needs to stop before procfs, network mounts and other drives.
function mountBoundaries(text: string, selected: string) {
  const entries = text.split("\n").flatMap((line) => {
    const fields = line.split(" ");
    const separator = fields.indexOf("-", 6);
    if (separator < 0 || !fields[4]) return [];
    const mount = fields[4].replace(/\\([0-7]{3})/g, (_, oct: string) =>
      String.fromCharCode(Number.parseInt(oct, 8)),
    );
    return [{ mount, type: fields[separator + 1], source: fields[separator + 2] }];
  });
  const root = entries.findLast((entry) => entry.mount === selected);
  return entries
    .filter(
      (entry) =>
        entry.type !== "btrfs" || root?.type !== entry.type || root.source !== entry.source,
    )
    .map((entry) => entry.mount);
}

const make = Effect.gen(function* () {
  const host = yield* HostResources.HostResources;
  const config = yield* Config.ServerConfig;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const runner = yield* ProcessRunner.ProcessRunner;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const monitor = yield* ResourceMonitorBinary.ResourceMonitorBinary;
  const engine = createStorageEngine(
    yield* monitor.resolve.pipe(Effect.orElseSucceed(() => undefined)),
    environment.T3CODE_DUA_PATH || "dua",
  );
  const scans = yield* Semaphore.make(4);
  const edits = yield* Semaphore.make(1);

  const edit = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    edits.withPermits(1)(
      Effect.sync(engine.invalidate).pipe(
        Effect.andThen(effect),
        Effect.ensuring(Effect.sync(engine.invalidate)),
      ),
    );
  const storage = Effect.fnUntraced(function* (selected?: string) {
    const snapshot = yield* host.readStorage;
    const allDisks = snapshot.disks ?? [];
    const fullDiskAccess = platform !== "darwin" || snapshot.macFullDiskAccess === true;
    const disks = allDisks.filter(
      (disk) => !isNetworkPath(disk.mount) && (selected === undefined || selected === disk.mount),
    );
    if (selected !== undefined && !disks.length) {
      return yield* new HostStorageError({ message: "This disk is no longer available." });
    }
    const [shells, bindings, mountInfo] = yield* Effect.all(
      [
        projects.listShells(),
        threads.getThreadWorktreePaths({ includeArchived: true }),
        platform === "linux" ? fs.readFileString("/proc/self/mountinfo") : Effect.succeed(null),
      ],
      { concurrency: 3 },
    ).pipe(Effect.mapError(failed("Could not verify the protected folders on this disk.")));
    const realHome = yield* fs.realPath(home).pipe(Effect.orElseSucceed(() => home));
    const real = (target: string) =>
      isNetworkPath(target) || (!fullDiskAccess && isMacTccProtectedPath(target, realHome))
        ? Effect.succeed(target)
        : fs.realPath(target).pipe(Effect.orElseSucceed(() => target));
    const projectRoots = shells.flatMap((project) => [
      project.workspaceRoot,
      ...(project.trackedFolders ?? []).map((folder) => folder.path),
    ]);
    const roots = new Set([
      ...projectRoots,
      ...bindings.map((binding) => binding.worktreePath),
      config.baseDir,
      home,
      path.resolve("."),
    ]);
    const protectedRoots = yield* Effect.forEach(roots, real, { concurrency: 4 });
    const privatePaths = yield* Effect.forEach(
      [
        config.baseDir,
        config.stateDir,
        config.secretsDir,
        path.join(home, ".t3"),
        ...(selected === undefined && platform === "linux"
          ? [path.join(environment.XDG_DATA_HOME || path.join(home, ".local", "share"), "Trash")]
          : []),
      ],
      real,
    );
    const volumes = disks
      .sort((a, b) => b.mount.length - a.mount.length)
      .map(
        ({ mount }) =>
          ({
            mount,
            engine,
            platform,
            home: realHome,
            fullDiskAccess,
            privatePaths,
            protectedRoots,
            mounts:
              mountInfo === null
                ? allDisks.map((disk) => disk.mount)
                : mountBoundaries(mountInfo, mount),
          }) satisfies Volume,
      );
    return { volumes, projectRoots, shells };
  });

  const analyze: HostStorage["Service"]["analyze"] = Effect.fn("HostStorage.analyze")(function* (
    input,
  ) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const version = yield* edits.withPermits(1)(Effect.sync(engine.version));
      const selected = (yield* storage(input.mount)).volumes[0]!;
      const result = yield* Effect.tryPromise({
        try: (signal) => analyzeStoragePath(selected, input.path, config, signal),
        catch: failed("Could not scan the selected folder. Check access and try again."),
      });
      if (engine.version() === version) return result;
    }
    return yield* new HostStorageError({ message: "Folder changed during scan. Try again." });
  }, scans.withPermits(1));

  // A standalone CLI embeds JavaScript only. Use OS trash APIs on platforms where
  // the trash package would need a separate native helper beside its module.
  const recycle = (file: string, directory: boolean) => {
    if (platform !== "darwin" && platform !== "win32") {
      return Effect.tryPromise({
        try: async () => (await import("trash")).default(file, { glob: false }),
        catch: failed("Could not move the item to Trash on this host."),
      });
    }
    const command =
      platform === "darwin"
        ? {
            command: "/usr/bin/osascript",
            args: [
              "-l",
              "JavaScript",
              "-e",
              "ObjC.import('Foundation'); function run(argv) { if (!$.NSFileManager.defaultManager.trashItemAtURLResultingItemURLError($.NSURL.fileURLWithPath(argv[0]), null, null)) throw Error('Trash unavailable'); }",
              file,
            ],
          }
        : {
            command: windowsPowerShellPath(environment),
            args: [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              `$ErrorActionPreference='Stop'; Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::${directory ? "DeleteDirectory" : "DeleteFile"}($env:T3_STORAGE_ITEM,'OnlyErrorDialogs','SendToRecycleBin','ThrowException')`,
            ],
            env: { ...environment, T3_STORAGE_ITEM: file },
          };
    return runner.run({ ...command, timeout: "30 seconds" }).pipe(
      Effect.mapError(failed("Could not open the host's Trash.")),
      Effect.flatMap((result) =>
        result.code === 0
          ? Effect.void
          : Effect.fail(
              new HostStorageError({ message: "Could not move the item to Trash on this host." }),
            ),
      ),
    );
  };

  const manage: HostStorage["Service"]["manage"] = Effect.fn("HostStorage.manage")(
    function* (input, beforeChange) {
      const selected = (yield* storage(input.mount)).volumes[0]!;
      if (beforeChange) yield* beforeChange;
      const plan = yield* Effect.tryPromise({
        try: () => planStorageChange(selected, input),
        catch: failed("Could not change the item. Check access and scan the folder again."),
      });
      if (plan.target === null) {
        yield* recycle(plan.file, plan.directory);
      } else {
        yield* fs
          .rename(plan.file, plan.target)
          .pipe(
            Effect.mapError(
              failed("Could not move the item. Check the destination and its permissions."),
            ),
          );
      }
    },
    Effect.uninterruptible,
    edit,
  );
  const scanBuildArtifacts: HostStorage["Service"]["scanBuildArtifacts"] = Effect.fn(
    "HostStorage.scanBuildArtifacts",
  )(function* (input) {
    const { volumes, projectRoots } = yield* storage();
    return yield* Effect.tryPromise({
      try: (signal) =>
        Artifacts.scanBuildArtifacts(
          volumes,
          { ...input, roots: input.roots ?? projectRoots },
          signal,
        ),
      catch: failed("Could not scan build artifacts."),
    });
  }, scans.withPermits(1));
  const cleanBuildArtifacts: HostStorage["Service"]["cleanBuildArtifacts"] = Effect.fn(
    "HostStorage.cleanBuildArtifacts",
  )(function* (input, beforeChange) {
    const { volumes } = yield* storage();
    return yield* Artifacts.cleanBuildArtifacts(volumes, input, recycle, beforeChange);
  }, edit);
  const run = (command: string, args: readonly string[], write = false) =>
    runner
      .run({
        command,
        args,
        timeout: write ? "120 seconds" : "15 seconds",
      })
      .pipe(
        Effect.mapError(failed("Could not run the host tool.")),
        Effect.flatMap((result) =>
          result.code === 0 && !result.stdoutTruncated && !result.stdoutInvalidUtf8
            ? Effect.succeed(result.stdout)
            : Effect.fail(
                new HostStorageError({
                  message: "Host command failed. Check the tool and scan again.",
                }),
              ),
        ),
      );
  const cacheHost = Effect.gen(function* () {
    const { volumes } = yield* storage();
    const dockerEndpoint = run("docker", [
      "context",
      "inspect",
      "--format",
      "{{.Endpoints.docker.Host}}",
    ]).pipe(
      Effect.map((output) => output.trim()),
      Effect.filterOrFail(
        (endpoint) => /^(unix|npipe):\/\//.test(endpoint),
        () => new HostStorageError({ message: "Docker is not using a local socket." }),
      ),
    );
    const runningExecutables = (
      platform === "win32"
        ? run(windowsPowerShellPath(environment), [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "(Get-Process).Path",
          ])
        : run("/bin/ps", ["-axww", "-o", platform === "darwin" ? "comm=" : "exe="])
    ).pipe(Effect.map((text) => text.split(/\r?\n/).map((line) => line.trim())));
    return {
      volumes,
      platform,
      environment,
      home: volumes[0]?.home ?? home,
      runningExecutables,
      execSimctl: (args) => run("/usr/bin/xcrun", ["simctl", ...args], args.includes("delete")),
      dockerEndpoint,
      execDocker: (args) => run("docker", args, args.includes("prune")),
    } satisfies DevCaches.CacheHost;
  });
  const scanHostDevCaches: HostStorage["Service"]["scanHostDevCaches"] = Effect.fn(
    "HostStorage.scanHostDevCaches",
  )(function* (input) {
    return yield* DevCaches.scanHostDevCaches(yield* cacheHost, input);
  }, scans.withPermits(1));
  const cleanHostDevCaches: HostStorage["Service"]["cleanHostDevCaches"] = Effect.fn(
    "HostStorage.cleanHostDevCaches",
  )(function* (input, beforeChange) {
    return yield* DevCaches.cleanHostDevCaches(yield* cacheHost, input, recycle, beforeChange);
  }, edit);
  const { start, ...analysis } = yield* makeStorageAnalysis();
  const footprint = Effect.fn("HostStorage.footprint")(function* ({
    volumes,
    shells,
  }: Effect.Success<ReturnType<typeof storage>>) {
    const vcs = yield* WorktreeManagement.WorktreeManagement;
    const volumeFor = (file: string) => volumes.find((volume) => within(volume.mount, file));
    const appVolume = volumeFor(config.baseDir);
    const appData = appVolume
      ? yield* analyze({ mount: appVolume.mount, path: APP_STORAGE_PATH }).pipe(
          Effect.orElseSucceed(() => null),
        )
      : null;
    const worktrees: HostStorageReport["worktrees"][number][] = [];
    const seen = new Set<string>();
    let incomplete = !appData;
    const repositories = shells.flatMap((project) =>
      [project.workspaceRoot, ...(project.trackedFolders ?? []).map((folder) => folder.path)].map(
        (cwd) => ({ project, cwd }),
      ),
    );
    for (const { project, cwd } of repositories.slice(0, 500)) {
      const volume = volumeFor(cwd);
      if (
        !volume ||
        !(yield* Effect.tryPromise({
          try: () => directory(volume, cwd),
          catch: failed("Cannot access project folder."),
        }).pipe(Effect.isSuccess))
      ) {
        incomplete = true;
        continue;
      }
      const repo = { projectId: project.id, cwd };
      const listing = yield* vcs.listWorktrees(repo).pipe(Effect.orElseSucceed(() => null));
      if (!listing) incomplete = true;
      const input = listing?.baseBranch ? { ...repo, baseBranch: listing.baseBranch } : repo;
      const entries = listing?.worktrees.length
        ? listing.worktrees
        : [
            {
              path: cwd,
              main: true,
              head: null,
              branch: null,
              upstream: null,
              dirty: null,
              merged: null,
              locked: false,
              prunable: false,
              threadCount: 0,
              blockedReason: "project" as const,
            },
          ];
      for (const entry of entries) {
        const key =
          platform === "win32" ? entry.path.toLowerCase().replaceAll("\\", "/") : entry.path;
        if (seen.has(key)) continue;
        if (worktrees.length === 500) return { worktrees, appData, incomplete: true };
        seen.add(key);
        const mount = volumeFor(entry.path)?.mount ?? null;
        const measured =
          mount && mount !== entry.path && !entry.prunable
            ? yield* analyze({ mount, path: entry.path }).pipe(Effect.orElseSucceed(() => null))
            : null;
        if (!measured || measured.partial) incomplete = true;
        worktrees.push({
          project: project.title,
          input,
          entry,
          mount,
          bytes: measured && !measured.partial ? measured.totalBytes : null,
          privateCheckout: measured?.parent === null,
        });
      }
    }
    return { worktrees, appData, incomplete: incomplete || repositories.length > 500 };
  });

  const collect = Effect.fn("HostStorage.collectAnalysis")(function* ({
    mount,
    profiles,
    disk,
  }: HostStorageStartInput) {
    const targets = yield* storage();
    if (!targets.volumes.some((volume) => volume.mount === mount))
      return yield* new HostStorageError({ message: "This disk is no longer available." });
    const { folder, builds, dev, trees } = yield* Effect.all(
      {
        folder: analyze({ mount }),
        builds: profiles.length
          ? scanBuildArtifacts({ profiles, ...(disk ? { roots: [mount] } : {}) }).pipe(
              Effect.orElseSucceed(() => null),
            )
          : Effect.succeed(null),
        dev: scanHostDevCaches({}).pipe(Effect.orElseSucceed(() => null)),
        trees: footprint(targets),
      },
      { concurrency: 4 },
    );
    return {
      folder,
      builds,
      dev,
      profiles,
      disk,
      ...trees,
      incomplete: trees.incomplete || !dev || (!!profiles.length && !builds),
    };
  });
  return HostStorage.of({
    ...analysis,
    startAnalysis: Effect.fn("HostStorage.startAnalysis")((input: HostStorageStartInput) =>
      start(input.mount, collect(input)),
    ),
    analyze,
    manage,
    scanBuildArtifacts,
    cleanBuildArtifacts,
    scanHostDevCaches,
    cleanHostDevCaches,
  });
});

export const layer = Layer.effect(HostStorage, make).pipe(
  Layer.provide(ResourceMonitorBinary.layer),
);
