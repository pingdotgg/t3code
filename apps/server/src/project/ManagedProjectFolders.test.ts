import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  ProjectId,
  ThreadId,
  VcsProcessSpawnError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";

const layerGitWorkflow = (vcsProcess?: Layer.Layer<VcsProcess.VcsProcess>) =>
  GitWorkflow.layer.pipe(
    Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(vcsProcess ?? VcsProcess.layer))),
    Layer.provide(Layer.mock(GitManager.GitManager)({})),
  );

const layerEnrichment = ProjectEnrichmentService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
    ),
  ),
);

const layerRealGit = GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer));

interface HarnessOptions {
  readonly vcsProcess?: Layer.Layer<VcsProcess.VcsProcess>;
  readonly git?: typeof layerRealGit;
  readonly home?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly uid?: number;
  readonly darwinUserDir?: string;
  readonly processRunner?: ProcessRunner.ProcessRunner["Service"];
  readonly projects?: (
    real: ProjectService.ProjectService["Service"],
  ) => ProjectService.ProjectService["Service"];
}

const layer = (baseDir: string, options?: HarnessOptions) =>
  ManagedProjectFolders.layer.pipe(
    Layer.provide(
      Layer.succeed(
        ProcessRunner.ProcessRunner,
        options?.processRunner ?? {
          run: (input) =>
            input.command === "getconf" &&
            input.args.join(" ") === "DARWIN_USER_DIR" &&
            options?.darwinUserDir
              ? Effect.succeed({
                  stdout: `${options.darwinUserDir}/\n`,
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                })
              : Effect.fail(
                  new ProcessRunner.ProcessSpawnError({
                    command: input.command,
                    argumentCount: input.args.length,
                    cause: "unexpected command",
                  }),
                ),
        },
      ),
    ),
    Layer.provide(
      options?.projects === undefined
        ? Layer.empty
        : Layer.effect(
            ProjectService.ProjectService,
            ProjectService.ProjectService.pipe(Effect.map(options.projects)),
          ),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.HomeDirectory, options?.home ?? baseDir),
        Layer.succeed(HostProcess.Platform, options?.platform ?? "linux"),
        Layer.succeed(HostProcess.Environment, options?.env ?? {}),
      ),
    ),
    Layer.provide(
      options?.uid === undefined ? Layer.empty : Layer.succeed(HostProcess.UserId, options.uid),
    ),
    Layer.provideMerge(RuntimeLayer.layerProjectService),
    Layer.provideMerge(layerEnrichment),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(layerGitWorkflow(options?.vcsProcess)),
    Layer.provideMerge(
      options?.git ??
        GitVcsDriver.layer.pipe(Layer.provide(options?.vcsProcess ?? VcsProcess.layer)),
    ),
    Layer.provideMerge(options?.vcsProcess ?? VcsProcess.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const withScratch = <A, E>(
  body: (input: {
    readonly baseDir: string;
  }) => Effect.Effect<
    A,
    E,
    | ManagedProjectFolders.ManagedProjectFolders
    | ProjectService.ProjectService
    | NodeServices.NodeServices
    | Scope.Scope
  >,
  options?: HarnessOptions,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-managed-folders-" }),
    );
    return yield* body({ baseDir }).pipe(Effect.provide(layer(baseDir, options)));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const git = (cwd: string, args: ReadonlyArray<string>) =>
  ProcessRunner.ProcessRunner.pipe(
    Effect.flatMap((runner) => runner.run({ command: "git", args: ["-C", cwd, ...args] })),
    Effect.provide(ProcessRunner.layer),
  );

const requireRoot = Effect.gen(function* () {
  const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
  return Option.getOrThrow(yield* scratch.scratchRoot);
});

it.effect("uses only absolute XDG data paths and partitions fallback roots by mTalk home", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const input = {
      baseDir: "/home/user/state",
      home: "/home/user",
      platform: "linux" as const,
      env: {},
    };
    const candidates = ManagedProjectFolders.scratchRootCandidates(input, path);
    assert.equal(candidates[0], "/home/user/state/scratch");
    assert.isTrue(candidates[1]!.startsWith("/home/user/.local/share/mtalk/scratch-"));
    assert.deepEqual(
      ManagedProjectFolders.scratchRootCandidates(
        { ...input, env: { XDG_DATA_HOME: "relative" } },
        path,
      ),
      candidates,
    );
    const xdg = ManagedProjectFolders.scratchRootCandidates(
      { ...input, env: { XDG_DATA_HOME: "/data" } },
      path,
    );
    assert.match(xdg[1]!, /^\/data\/mtalk\/scratch-[a-f0-9]{8}$/);
    const another = ManagedProjectFolders.scratchRootCandidates(
      { ...input, baseDir: "/home/user/dev", env: { XDG_DATA_HOME: "/data" } },
      path,
    );
    assert.notEqual(another[1], xdg[1]);
    const mac = { ...input, platform: "darwin" as const };
    assert.deepEqual(
      ManagedProjectFolders.scratchRootCandidates(
        { ...mac, env: { XDG_DATA_HOME: "/data" } },
        path,
      ),
      ManagedProjectFolders.scratchRootCandidates(mac, path),
    );
    assert.lengthOf(ManagedProjectFolders.scratchRootCandidates(mac, path), 2);
    assert.lengthOf(
      ManagedProjectFolders.scratchRootCandidates({ ...mac, env: { TMPDIR: "/ab/cd/T/" } }, path),
      2,
    );
    assert.match(
      ManagedProjectFolders.scratchRootCandidates({ ...mac, darwinUserDir: "/ab/cd/0" }, path)[2]!,
      /^\/ab\/cd\/0\/mTalk\/scratch-/,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("falls back to the per-user data folder when the mTalk home is a repository", () =>
  withScratch(({ baseDir }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const state = path.join(baseDir, "state");
      yield* fs.makeDirectory(state);
      yield* git(state, ["init", "--quiet"]);
      yield* Effect.gen(function* () {
        const root = yield* requireRoot;
        assert.equal(
          root,
          ManagedProjectFolders.scratchRootCandidates(
            { baseDir: state, home: baseDir, platform: "linux", env: {} },
            path,
          )[1],
        );
        assert.equal((yield* fs.stat(root)).mode & 0o777, 0o700);
        const service = yield* ManagedProjectFolders.ManagedProjectFolders;
        const { projectId } = yield* service.ensureScratchProject;
        assert.isTrue(yield* service.isScratchProject(projectId));
      }).pipe(Effect.provide(Layer.fresh(layer(state, { home: baseDir }))));
    }),
  ),
);

it.effect("asks again, instead of picking a root, when the project list cannot be read", () => {
  let failSnapshot = true;
  return withScratch(
    ({ baseDir }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
        const failure = yield* Effect.flip(scratch.ensureScratchProject);
        assert.equal(failure._tag, "ScratchUnavailableError");
        failSnapshot = false;
        yield* scratch.ensureScratchProject;
        assert.equal(yield* requireRoot, path.resolve(baseDir, "scratch"));
      }),
    {
      projects: (real) =>
        ProjectService.ProjectService.of({
          ...real,
          snapshot: Effect.suspend(() =>
            failSnapshot
              ? Effect.fail(
                  new ProjectService.ProjectOperationError({
                    operation: "list-projects",
                    cause: "store unavailable",
                  }),
                )
              : real.snapshot,
          ),
        }),
    },
  );
});

it.effect("offers nothing with every candidate's reason, logs once, and retries on demand", () => {
  const warnings: string[] = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(String(message));
  });
  return withScratch(({ baseDir }) =>
    Effect.gen(function* () {
      yield* git(baseDir, ["init", "--quiet"]);
      const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
      assert.isTrue(Option.isNone(yield* scratch.scratchRoot));
      const failure = yield* Effect.flip(scratch.ensureScratchProject);
      assert.equal(failure._tag, "ScratchUnavailableError");
      if (failure._tag === "ScratchUnavailableError") assert.equal(failure.repositoryRoot, baseDir);
      assert.include(failure.message, `${baseDir}/scratch`);
      assert.include(failure.message, `${baseDir}/.local/share/mtalk/scratch-`);
      assert.include(failure.message, "inside the Git repository");
      assert.include(failure.message, "MTALK_HOME");
      yield* Effect.flip(scratch.ensureScratchProject);
      assert.equal(warnings.length, 1);
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(`${baseDir}/.git`, { recursive: true });
      // The config read still sees the short-lived cached failure.
      assert.isTrue(Option.isNone(yield* scratch.scratchRoot));
      yield* scratch.ensureScratchProject;
      assert.equal(yield* requireRoot, `${baseDir}/scratch`);
    }),
  ).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
});

it.effect("uses a private per-user system folder when the entire macOS home is a repository", () =>
  withScratch(({ baseDir }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = path.join(baseDir, "home");
      const systemDir = path.join(baseDir, "ab", "cd", "0");
      const darwinUserDir = systemDir;
      yield* fs.makeDirectory(home);
      yield* git(home, ["init", "--quiet"]);
      const state = path.join(home, "state");
      yield* fs.makeDirectory(state);
      yield* fs.makeDirectory(systemDir, { recursive: true, mode: 0o700 });
      yield* fs.makeDirectory(`${systemDir}/mTalk`, { mode: 0o755 });
      const testLayer = layer(state, { home, platform: "darwin", darwinUserDir });
      yield* Effect.gen(function* () {
        const root = yield* requireRoot;
        assert.isTrue(root.startsWith(`${systemDir}/mTalk/scratch-`));
        const info = yield* fs.lstat(`${systemDir}/mTalk`);
        assert.equal(info.mode & 0o7777, 0o700);
      }).pipe(Effect.provide(Layer.fresh(testLayer)));
    }),
  ),
);

it.effect.each(["empty", "failed", "nonzero"] as const)(
  "resolves getconf lazily, omits its candidate on %s output, and asks again next time",
  (result) =>
    withScratch(({ baseDir }) =>
      Effect.gen(function* () {
        yield* git(baseDir, ["init", "--quiet"]);
        let calls = 0;
        const processRunner: ProcessRunner.ProcessRunner["Service"] = {
          run: (input) =>
            Effect.suspend(() => {
              calls++;
              assert.equal(input.command, "getconf");
              assert.deepEqual(input.args, ["DARWIN_USER_DIR"]);
              return result === "failed"
                ? Effect.fail(
                    new ProcessRunner.ProcessSpawnError({
                      command: input.command,
                      argumentCount: input.args.length,
                      cause: "getconf failed",
                    }),
                  )
                : Effect.succeed({
                    stdout: result === "nonzero" ? "/var/folders/xx/yy/0/\n" : " \n",
                    stderr: "",
                    code: ChildProcessSpawner.ExitCode(result === "nonzero" ? 1 : 0),
                    timedOut: false,
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  });
            }),
        };
        yield* Effect.gen(function* () {
          const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
          assert.equal(calls, 0);
          for (let attempt = 0; attempt < 2; attempt++) {
            const failure = yield* Effect.flip(scratch.ensureScratchProject);
            assert.equal(failure._tag, "ScratchUnavailableError");
            if (failure._tag === "ScratchUnavailableError") assert.lengthOf(failure.tried, 2);
          }
          assert.equal(calls, 2);
        }).pipe(Effect.provide(Layer.fresh(layer(baseDir, { platform: "darwin", processRunner }))));
      }),
    ),
);

it.effect("uses the per-user system folder once a failed getconf answers", () =>
  withScratch(({ baseDir }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = path.join(baseDir, "home");
      const systemDir = path.join(baseDir, "ab", "cd", "0");
      yield* fs.makeDirectory(home);
      yield* git(home, ["init", "--quiet"]);
      const state = path.join(home, "state");
      yield* fs.makeDirectory(state);
      yield* fs.makeDirectory(systemDir, { recursive: true, mode: 0o700 });
      let calls = 0;
      const processRunner: ProcessRunner.ProcessRunner["Service"] = {
        run: (input) =>
          Effect.suspend(() =>
            ++calls === 1
              ? Effect.fail(
                  new ProcessRunner.ProcessSpawnError({
                    command: input.command,
                    argumentCount: input.args.length,
                    cause: "getconf failed",
                  }),
                )
              : Effect.succeed({
                  stdout: `${systemDir}/\n`,
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                }),
          ),
      };
      yield* Effect.gen(function* () {
        const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
        yield* Effect.flip(scratch.ensureScratchProject);
        yield* scratch.ensureScratchProject;
        assert.isTrue((yield* requireRoot).startsWith(`${systemDir}/mTalk/scratch-`));
        assert.equal(calls, 2);
      }).pipe(
        Effect.provide(Layer.fresh(layer(state, { home, platform: "darwin", processRunner }))),
      );
    }),
  ),
);

it.effect("rejects a per-user system folder that is a symbolic link", () =>
  withScratch(({ baseDir }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = `${baseDir}/home`;
      const systemDir = `${baseDir}/ab/cd/0`;
      const darwinUserDir = systemDir;
      yield* fs.makeDirectory(home);
      yield* fs.makeDirectory(systemDir, { recursive: true, mode: 0o700 });
      yield* fs.symlink(home, `${systemDir}/mTalk`);
      yield* git(home, ["init", "--quiet"]);
      yield* Effect.gen(function* () {
        const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
        const failure = yield* Effect.flip(scratch.ensureScratchProject);
        assert.include(failure.message, "not a private folder owned by you");
        assert.isTrue(Option.isNone(yield* scratch.scratchRoot));
      }).pipe(
        Effect.provide(Layer.fresh(layer(home, { home, platform: "darwin", darwinUserDir }))),
      );
    }),
  ),
);

it.effect("rejects a per-user system folder owned by a different user", () =>
  withScratch(({ baseDir }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const uid = (yield* HostProcess.UserId)! + 1;
      const home = `${baseDir}/home`;
      const systemDir = `${baseDir}/ab/cd/0`;
      const darwinUserDir = systemDir;
      yield* fs.makeDirectory(home);
      yield* fs.makeDirectory(systemDir, { recursive: true, mode: 0o700 });
      yield* git(home, ["init", "--quiet"]);
      yield* Effect.gen(function* () {
        const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
        const failure = yield* Effect.flip(scratch.ensureScratchProject);
        assert.include(failure.message, "not a private folder owned by you");
        assert.isTrue(Option.isNone(yield* scratch.scratchRoot));
      }).pipe(
        Effect.provide(Layer.fresh(layer(home, { home, platform: "darwin", darwinUserDir, uid }))),
      );
    }),
  ),
);

it.effect("skips a candidate that cannot be created", () =>
  withScratch(({ baseDir }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(`${baseDir}/scratch`, "blocked");
      const root = yield* requireRoot;
      assert.isTrue(root.startsWith(`${baseDir}/.local/share/mtalk/scratch-`));
    }),
  ),
);

it.effect(
  "keeps the newest scratch project after its folder and the home repository are removed",
  () =>
    withScratch(({ baseDir }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const projects = yield* ProjectService.ProjectService;
        const state = `${baseDir}/state`;
        yield* fs.makeDirectory(state);
        const serviceLayer = () =>
          Layer.fresh(layer(state, { home: baseDir, projects: () => projects }));
        yield* Effect.gen(function* () {
          const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
          yield* scratch.ensureScratchProject;
        }).pipe(Effect.provide(serviceLayer()));
        yield* git(state, ["init", "--quiet"]);
        yield* TestClock.adjust("1 second");
        let fallbackProjectId: ProjectId;
        const first = yield* Effect.gen(function* () {
          const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
          fallbackProjectId = (yield* scratch.ensureScratchProject).projectId;
          return yield* requireRoot;
        }).pipe(Effect.provide(serviceLayer()));
        yield* fs.remove(`${state}/.git`, { recursive: true });
        yield* fs.remove(first, { recursive: true });
        const next = yield* Effect.gen(function* () {
          const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
          assert.isTrue(yield* scratch.isScratchProject(fallbackProjectId));
          assert.equal((yield* scratch.ensureScratchProject).projectId, fallbackProjectId);
          assert.isTrue(yield* fs.exists(first));
          return yield* requireRoot;
        }).pipe(Effect.provide(serviceLayer()));
        assert.equal(next, first);
        assert.notEqual(next, `${state}/scratch`);
        yield* git(first, ["init", "--quiet"]);
        assert.equal(yield* requireRoot.pipe(Effect.provide(serviceLayer())), `${state}/scratch`);
      }),
    ),
);

it.effect("keeps a No project in the macOS system folder when getconf fails after a restart", () =>
  withScratch(({ baseDir }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const projects = yield* ProjectService.ProjectService;
      const home = `${baseDir}/home`;
      const state = `${home}/state`;
      const systemDir = `${baseDir}/ab/cd/0`;
      yield* fs.makeDirectory(state, { recursive: true });
      yield* fs.makeDirectory(systemDir, { recursive: true, mode: 0o700 });
      yield* git(home, ["init", "--quiet"]);
      const failingGetconf: ProcessRunner.ProcessRunner["Service"] = {
        run: (input) =>
          Effect.fail(
            new ProcessRunner.ProcessSpawnError({
              command: input.command,
              argumentCount: input.args.length,
              cause: "getconf failed",
            }),
          ),
      };
      const { projectId, root } = yield* Effect.gen(function* () {
        const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
        const opened = yield* scratch.ensureScratchProject;
        return { projectId: opened.projectId, root: yield* requireRoot };
      }).pipe(
        Effect.provide(
          Layer.fresh(
            layer(state, {
              home,
              platform: "darwin",
              darwinUserDir: systemDir,
              projects: () => projects,
            }),
          ),
        ),
      );
      assert.isTrue(root.startsWith(`${systemDir}/mTalk/scratch-`));
      yield* fs.remove(`${home}/.git`, { recursive: true });
      yield* Effect.gen(function* () {
        const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
        assert.equal(yield* requireRoot, root);
        assert.isTrue(yield* scratch.isScratchProject(projectId));
      }).pipe(
        Effect.provide(
          Layer.fresh(
            layer(state, {
              home,
              platform: "darwin",
              processRunner: failingGetconf,
              projects: () => projects,
            }),
          ),
        ),
      );
    }),
  ),
);

it.effect(
  "subscribes immediately before a scratch project opens, even if the stream is read later",
  () =>
    withScratch(() =>
      Effect.gen(function* () {
        const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
        const changes = yield* scratch.subscribeScratchRootChanges;
        yield* scratch.ensureScratchProject;
        assert.deepEqual(yield* Stream.runHead(changes), Option.some(yield* requireRoot));
      }),
    ),
);

it.effect("offers a Scratch folder when Git is not installed", () =>
  withScratch(
    ({ baseDir }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        assert.equal(yield* requireRoot, path.resolve(baseDir, "scratch"));
      }),
    {
      vcsProcess: Layer.succeed(VcsProcess.VcsProcess, {
        run: (input) =>
          Effect.fail(
            new VcsProcessSpawnError({
              operation: input.operation,
              command: input.command,
              cwd: input.cwd,
              cause: PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
                syscall: `spawn ${input.command}`,
              }),
            }),
          ),
      }),
    },
  ),
);

it.effect("offers the Scratch folder once a Git check that timed out is asked again", () =>
  withScratch(
    ({ baseDir }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
        assert.isTrue(Option.isNone(yield* scratch.scratchRoot));
        assert.equal(yield* requireRoot, path.resolve(baseDir, "scratch"));
      }),
    {
      vcsProcess: Layer.effect(
        VcsProcess.VcsProcess,
        Effect.map(VcsProcess.make, (real) => {
          let timedOut = false;
          return VcsProcess.VcsProcess.of({
            run: (input) =>
              Effect.suspend(() => {
                if (timedOut) return real.run(input);
                timedOut = true;
                return Effect.fail(
                  new VcsProcessTimeoutError({
                    operation: input.operation,
                    command: input.command,
                    cwd: input.cwd,
                    timeoutMs: 5_000,
                  }),
                );
              }),
          });
        }),
      ).pipe(
        Layer.provide(ProcessRunner.layer),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    },
  ),
);

it.effect("creates one Scratch project, even for concurrent first requests", () =>
  withScratch(() =>
    Effect.gen(function* () {
      const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
      const projects = yield* ProjectService.ProjectService;
      const racers = yield* Effect.all(
        Array.from({ length: 8 }, () => scratch.ensureScratchProject),
        { concurrency: "unbounded" },
      );
      const again = yield* scratch.ensureScratchProject;
      assert.deepEqual(
        new Set(racers.map((result) => result.projectId)),
        new Set([again.projectId]),
      );

      const snapshot = yield* projects.snapshot;
      const root = yield* requireRoot;
      const scratchProjects = snapshot.projects.filter((project) => project.workspaceRoot === root);
      assert.lengthOf(scratchProjects, 1);
      assert.equal(scratchProjects[0]?.title, "No project");
      assert.deepEqual(scratchProjects[0]?.projectIcon, {
        kind: "lucide",
        name: "message-square-dashed",
        color: "gray",
      });
    }),
  ),
);

it.effect("recreates the Scratch folder after it is deleted", () =>
  withScratch(() =>
    Effect.gen(function* () {
      const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
      const fileSystem = yield* FileSystem.FileSystem;
      const { projectId } = yield* scratch.ensureScratchProject;
      const root = yield* requireRoot;
      yield* fileSystem.remove(root, { recursive: true });

      assert.equal((yield* scratch.ensureScratchProject).projectId, projectId);
      assert.isTrue(yield* fileSystem.exists(root));

      yield* fileSystem.remove(root, { recursive: true });
      const folder = yield* scratch.folderForThread({
        projectId,
        threadId: ThreadId.make("thread-after-delete"),
        text: "Still works",
      });
      assert.isTrue(yield* fileSystem.exists(Option.getOrThrow(folder)));
    }),
  ),
);

it.effect("gives each Scratch thread its own folder, named from its message", () =>
  withScratch(() =>
    Effect.gen(function* () {
      const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { projectId } = yield* scratch.ensureScratchProject;
      const root = yield* requireRoot;
      const text = "Convert these PNGs to WebP, please!";
      const first = Option.getOrThrow(
        yield* scratch.folderForThread({
          projectId,
          threadId: ThreadId.make("thread:a:0123456789abcdef"),
          text,
        }),
      );
      const second = Option.getOrThrow(
        yield* scratch.folderForThread({
          projectId,
          threadId: ThreadId.make("thread:b:0123456789abcdef"),
          text,
        }),
      );

      const third = Option.getOrThrow(
        yield* scratch.folderForThread({
          projectId,
          threadId: ThreadId.make("thread:b0123456789abcdef"),
          text,
        }),
      );

      assert.equal(new Set([first, second, third]).size, 3);
      for (const folder of [first, second, third]) {
        assert.equal(path.dirname(folder), root);
        assert.match(path.basename(folder), /^\d{4}-\d{2}-\d{2}-convert-these-pngs-to-webp-/);
        assert.isTrue(yield* fileSystem.exists(folder));
      }

      const pasted = Option.getOrThrow(
        yield* scratch.folderForThread({
          projectId,
          threadId: ThreadId.make("thread-pasted"),
          text: `${"word ".repeat(10_000)}../../etc`,
        }),
      );
      assert.equal(path.dirname(pasted), root);
      assert.isAtMost(path.basename(pasted).length, 80);

      const accented = Option.getOrThrow(
        yield* scratch.folderForThread({
          projectId,
          threadId: ThreadId.make("thread-diacritics"),
          text: "tìm kiếm skill",
        }),
      );
      assert.match(path.basename(accented), /^\d{4}-\d{2}-\d{2}-tim-kiem-skill-/);
    }),
  ),
);

it.effect("leaves threads in other projects alone", () =>
  withScratch(({ baseDir }) =>
    Effect.gen(function* () {
      const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
      const projects = yield* ProjectService.ProjectService;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { projectId: scratchId } = yield* scratch.ensureScratchProject;
      const other = yield* projects.create({
        commandId: CommandId.make("command:other"),
        projectId: ProjectId.make("project:other"),
        title: "Other",
        workspaceRoot: path.join(baseDir, "other"),
        createWorkspaceRootIfMissing: true,
      });

      const folder = yield* scratch.folderForThread({
        projectId: other.id,
        threadId: ThreadId.make("thread-other"),
        text: "Hello",
      });
      assert.isTrue(Option.isNone(folder));
      assert.deepEqual(yield* fileSystem.readDirectory(yield* requireRoot), []);
      assert.isTrue(yield* scratch.isScratchProject(scratchId));
      assert.isFalse(yield* scratch.isScratchProject(other.id));
    }),
  ),
);

it.effect("still knows No project when its folder is the target of a symlinked Scratch", () =>
  withScratch(({ baseDir }) =>
    Effect.gen(function* () {
      const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
      const projects = yield* ProjectService.ProjectService;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* requireRoot;
      const target = path.join(baseDir, "visible-chats");
      yield* fileSystem.makeDirectory(target);
      yield* fileSystem.remove(root, { recursive: true });
      yield* fileSystem.symlink(target, root);
      const { projectId } = yield* scratch.ensureScratchProject;
      yield* projects.update({
        commandId: CommandId.make("command:point-at-target"),
        projectId,
        workspaceRoot: target,
      });

      assert.isTrue(yield* scratch.isScratchProject(projectId));
      assert.equal((yield* scratch.ensureScratchProject).projectId, projectId);
      assert.deepStrictEqual(yield* scratch.scratchRoot, Option.some(target));
    }),
  ),
);

const GIT_IDENTITY_KEYS = [
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "EMAIL",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
] as const;

const withGitEnv = <A, E, R>(
  env: Partial<Record<(typeof GIT_IDENTITY_KEYS)[number], string>>,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const emptyConfig = yield* fileSystem.makeTempFileScoped({ prefix: "t3-gitconfig-" });
    const hostEnv: NodeJS.ProcessEnv = { ...(yield* HostProcess.Environment) };
    for (const key of GIT_IDENTITY_KEYS) delete hostEnv[key];
    return yield* effect.pipe(
      Effect.provideService(HostProcess.Environment, {
        ...hostEnv,
        GIT_CONFIG_GLOBAL: emptyConfig,
        GIT_CONFIG_NOSYSTEM: "1",
        ...env,
      }),
    );
  });

const TEST_IDENTITY = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@test.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@test.com",
};

const gitOutput = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args).pipe(Effect.map((result) => result.stdout.trim()));

it.effect("starts a named project as a committed repository, and suffixes a taken name", () =>
  withScratch(({ baseDir }) =>
    withGitEnv(
      TEST_IDENTITY,
      Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const projects = yield* ProjectService.ProjectService;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.resolve(baseDir, "projects");
        assert.equal(folders.namedProjectsRoot, root);
        const attributes = path.join(baseDir, "crlf.gitattributes");
        const crlfConfig = path.join(baseDir, "crlf.gitconfig");
        yield* fileSystem.writeFileString(attributes, "* text=auto eol=crlf\n");
        yield* git(baseDir, ["config", "--file", crlfConfig, "core.safecrlf", "true"]);
        yield* git(baseDir, ["config", "--file", crlfConfig, "core.attributesFile", attributes]);
        (yield* HostProcess.Environment).GIT_CONFIG_GLOBAL = crlfConfig;

        const first = yield* folders.createNamedProject({ name: "Pinball Stats" });
        const second = yield* folders.createNamedProject({ name: "pinball stats" });

        assert.equal(first.workspaceRoot, path.join(root, "pinball-stats"));
        assert.equal(second.workspaceRoot, path.join(root, "pinball-stats-2"));
        assert.isUndefined(first.commitError);
        const project = Option.getOrThrow(yield* projects.getById(first.projectId));
        assert.equal(project.title, "Pinball Stats");
        assert.equal(project.workspaceRoot, first.workspaceRoot);

        const readme = yield* fileSystem.readFileString(
          path.join(first.workspaceRoot, "README.md"),
        );
        assert.include(readme, "# Pinball Stats");
        assert.include(readme, `src="assets/icon.svg"`);
        const icon = yield* fileSystem.readFileString(
          path.join(first.workspaceRoot, "assets", "icon.svg"),
        );
        assert.include(icon, ">PS</text>");
        assert.equal(
          yield* gitOutput(first.workspaceRoot, ["log", "--format=%s"]),
          "Initial commit",
        );
        assert.equal(
          yield* gitOutput(first.workspaceRoot, ["rev-parse", "--abbrev-ref", "HEAD"]),
          "main",
        );
        assert.equal(yield* gitOutput(first.workspaceRoot, ["status", "--porcelain"]), "");
      }),
    ),
  ),
);

it.effect("gives concurrent named projects with the same name distinct folders", () =>
  withScratch(() =>
    withGitEnv(
      TEST_IDENTITY,
      Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const projects = yield* ProjectService.ProjectService;
        const created = yield* Effect.all(
          Array.from({ length: 4 }, () => folders.createNamedProject({ name: "Race" })),
          { concurrency: "unbounded" },
        );

        assert.equal(new Set(created.map((result) => result.workspaceRoot)).size, 4);
        assert.equal(new Set(created.map((result) => result.projectId)).size, 4);
        const snapshot = yield* projects.snapshot;
        for (const result of created) {
          assert.isTrue(
            snapshot.projects.some((project) => project.workspaceRoot === result.workspaceRoot),
          );
        }
      }),
    ),
  ),
);

it.effect("keeps a named project and reports why when Git cannot commit", () =>
  withScratch(({ baseDir }) =>
    withGitEnv(
      {},
      Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const projects = yield* ProjectService.ProjectService;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.writeFileString(
          path.join(baseDir, "no-identity.gitconfig"),
          "[user]\n\tuseConfigOnly = true\n",
        );
        (yield* HostProcess.Environment).GIT_CONFIG_GLOBAL = path.join(
          baseDir,
          "no-identity.gitconfig",
        );

        const result = yield* folders.createNamedProject({ name: "No Identity" });

        assert.include(result.commitError ?? "", "no name or email");
        assert.isTrue(Option.isSome(yield* projects.getById(result.projectId)));
        assert.isTrue(yield* fileSystem.exists(path.join(result.workspaceRoot, "README.md")));
        assert.isTrue(yield* fileSystem.exists(path.join(result.workspaceRoot, ".git")));
      }),
    ),
  ),
);

it.effect("says Git is not installed when a named project cannot start Git", () =>
  withScratch(
    () =>
      Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;

        const failure = yield* Effect.flip(folders.createNamedProject({ name: "T3Code Test" }));

        assert.strictEqual(
          failure.message,
          "Git isn't installed on this machine. Install Git to create a project.",
        );
      }),
    {
      git: GitVcsDriver.layer.pipe(
        Layer.provide(
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "ChildProcess",
                  method: "spawn",
                  syscall: "spawn git",
                }),
              ),
            ),
          ),
        ),
      ),
    },
  ),
);

it.effect("keeps a folder that another project owns when the create conflicts", () =>
  withScratch(({ baseDir }) =>
    withGitEnv(
      TEST_IDENTITY,
      Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const projects = yield* ProjectService.ProjectService;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const taken = path.join(folders.namedProjectsRoot, "taken");
        yield* projects.create({
          commandId: CommandId.make("command:owner"),
          projectId: ProjectId.make("project:owner"),
          title: "Owner",
          workspaceRoot: taken,
          createWorkspaceRootIfMissing: true,
        });
        yield* fileSystem.remove(taken, { recursive: true });

        const failure = yield* Effect.flip(folders.createNamedProject({ name: "Taken" }));

        assert.equal(failure._tag, "NamedProjectCreateError");
        assert.equal(failure.message, "Failed to create the project.");
        assert.isTrue(yield* fileSystem.exists(path.join(taken, "README.md")));
        const owner = yield* projects.getByWorkspaceRoot(taken);
        assert.equal(Option.getOrThrow(owner).id, ProjectId.make("project:owner"));
        assert.deepEqual(yield* fileSystem.readDirectory(path.resolve(baseDir, "projects")), [
          "taken",
        ]);
      }),
    ),
  ),
);

it.effect("removes the folder when the project create is rejected for another reason", () =>
  withScratch(
    ({ baseDir }) =>
      withGitEnv(
        TEST_IDENTITY,
        Effect.gen(function* () {
          const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const failure = yield* Effect.flip(folders.createNamedProject({ name: "Rejected" }));

          assert.equal(failure._tag, "NamedProjectCreateError");
          assert.deepEqual(yield* fileSystem.readDirectory(path.resolve(baseDir, "projects")), []);
        }),
      ),
    {
      projects: (real) =>
        ProjectService.ProjectService.of({
          ...real,
          create: (input) =>
            Effect.fail(
              new ProjectService.ProjectOperationError({
                operation: "dispatch-project-command",
                projectId: input.projectId,
                cause: "store unavailable",
              }),
            ),
        }),
    },
  ),
);

it.effect("removes the folder when the create is cancelled before the project exists", () =>
  Effect.gen(function* () {
    const scaffolding = yield* Deferred.make<void>();
    yield* withScratch(
      ({ baseDir }) =>
        Effect.gen(function* () {
          const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
          const projects = yield* ProjectService.ProjectService;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const fiber = yield* folders
            .createNamedProject({ name: "Cancelled" })
            .pipe(Effect.forkChild);
          yield* Deferred.await(scaffolding);
          assert.deepEqual(yield* fileSystem.readDirectory(path.resolve(baseDir, "projects")), [
            "cancelled",
          ]);
          yield* Fiber.interrupt(fiber);

          assert.deepEqual(yield* fileSystem.readDirectory(path.resolve(baseDir, "projects")), []);
          assert.deepEqual((yield* projects.snapshot).projects, []);
        }),
      {
        git: Layer.mock(GitVcsDriver.GitVcsDriver)({
          readConfigValue: () => Effect.succeed(null),
          execute: () =>
            Deferred.succeed(scaffolding, undefined).pipe(Effect.andThen(Effect.never)),
        }),
      },
    );
  }),
);

it.effect("rejects group or other writable per-user system directories", () =>
  withScratch(({ baseDir }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = `${baseDir}/home`;
      const systemDir = `${baseDir}/ab/cd/0`;
      yield* fs.makeDirectory(home);
      yield* git(home, ["init", "--quiet"]);
      yield* fs.makeDirectory(systemDir, { recursive: true });
      for (const mode of [0o770, 0o707]) {
        yield* fs.chmod(systemDir, mode);
        yield* Effect.gen(function* () {
          const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
          const failure = yield* Effect.flip(scratch.ensureScratchProject);
          assert.include(failure.message, "not a private folder owned by you");
          assert.isFalse(yield* fs.exists(`${systemDir}/mTalk`));
        }).pipe(
          Effect.provide(
            Layer.fresh(layer(home, { home, platform: "darwin", darwinUserDir: systemDir })),
          ),
        );
      }
    }),
  ),
);

it.effect("keeps an inconclusive dubious ownership check transient", () =>
  withScratch(
    ({ baseDir }) =>
      Effect.gen(function* () {
        const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
        assert.isTrue(Option.isNone(yield* scratch.scratchRoot));
        const error = yield* Effect.flip(scratch.ensureScratchProject);
        assert.equal(error._tag, "ScratchUnavailableError");
        if (error._tag === "ScratchUnavailableError") {
          assert.equal(error.transientPath, `${baseDir}/scratch`);
          assert.include(error.message, "fatal: detected dubious ownership in repository");
          assert.notInclude(error.message, "Try again");
        }
      }),
    {
      vcsProcess: Layer.succeed(VcsProcess.VcsProcess, {
        run: () =>
          Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(128),
            stdout: "",
            stderr: "fatal: detected dubious ownership in repository",
            stdoutTruncated: false,
            stderrTruncated: false,
          }),
      }),
    },
  ),
);
