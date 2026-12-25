// oxlint-disable-next-line effecttsgo/node-builtin-import -- stands in for the Promise-based Realpath service.
import * as NodeFSP from "node:fs/promises";

import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { VcsProcessSpawnError, VcsProcessTimeoutError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";

const layerGitWorkflow = (vcsProcess?: Layer.Layer<VcsProcess.VcsProcess>) =>
  GitWorkflow.layerGitOnly.pipe(
    Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(vcsProcess ?? VcsProcess.layer))),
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
  readonly projects?: (
    real: ProjectService.ProjectService["Service"],
  ) => ProjectService.ProjectService["Service"];
  readonly fileSystem?: (real: FileSystem.FileSystem) => FileSystem.FileSystem;
  readonly realPath?: (target: string) => Promise<string>;
  readonly databasePath?: string;
}

const layer = (baseDir: string, options?: HarnessOptions) =>
  ManagedProjectFolders.layer.pipe(
    Layer.provide(
      options?.projects === undefined
        ? Layer.empty
        : Layer.effect(
            ProjectService.ProjectService,
            ProjectService.ProjectService.pipe(Effect.map(options.projects)),
          ),
    ),
    Layer.provide(
      options?.fileSystem === undefined
        ? Layer.empty
        : Layer.effect(
            FileSystem.FileSystem,
            FileSystem.FileSystem.pipe(Effect.map(options.fileSystem)),
          ),
    ),
    Layer.provide(
      options?.realPath === undefined
        ? Layer.empty
        : Layer.succeed(WorkspaceFileSystem.Realpath, options.realPath),
    ),
    Layer.provideMerge(RuntimeLayer.layerProjectService),
    Layer.provideMerge(layerEnrichment),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(layerGitWorkflow(options?.vcsProcess)),
    Layer.provideMerge(layerRealGit),
    Layer.provideMerge(
      options?.databasePath === undefined
        ? SqlitePersistence.layerMemory
        : SqlitePersistence.layerFromPath(options.databasePath),
    ),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const layerFirstGitCheckTimesOut = Layer.effect(
  VcsProcess.VcsProcess,
  Effect.gen(function* () {
    const real = yield* VcsProcess.VcsProcess;
    let calls = 0;
    return {
      run: (input) =>
        ++calls > 1
          ? real.run(input)
          : Effect.fail(
              new VcsProcessTimeoutError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                timeoutMs: 5_000,
              }),
            ),
    } satisfies VcsProcess.VcsProcess["Service"];
  }),
).pipe(Layer.provide(VcsProcess.layer), Layer.provide(NodeServices.layer));

const withScratch = <A, E>(
  body: (input: {
    readonly baseDir: string;
  }) => Effect.Effect<
    A,
    E,
    | ManagedProjectFolders.ManagedProjectFolders
    | ProjectService.ProjectService
    | GitWorkflow.GitWorkflowService
    | NodeServices.NodeServices
    | Scope.Scope
  >,
  options?: HarnessOptions,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-managed-folders-" });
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

it.effect("waits out timed-out Git checks until Git answers", () =>
  Effect.gen(function* () {
    const secondCheckFailed = yield* Deferred.make<void>();
    let calls = 0;
    const slowAtStartup = Layer.effect(
      VcsProcess.VcsProcess,
      Effect.gen(function* () {
        const real = yield* VcsProcess.VcsProcess;
        return {
          run: (input) =>
            ++calls > 2
              ? real.run(input)
              : Effect.fail(
                  new VcsProcessTimeoutError({
                    operation: input.operation,
                    command: input.command,
                    cwd: input.cwd,
                    timeoutMs: 5_000,
                  }),
                ).pipe(
                  Effect.ensuring(
                    calls === 2 ? Deferred.succeed(secondCheckFailed, undefined) : Effect.void,
                  ),
                ),
        } satisfies VcsProcess.VcsProcess["Service"];
      }),
    ).pipe(Layer.provide(VcsProcess.layer), Layer.provide(NodeServices.layer));
    yield* withScratch(
      ({ baseDir }) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
          assert.isTrue(Option.isNone(yield* scratch.scratchRoot));
          const settled = yield* Effect.forkChild(scratch.settledScratchRoot);
          yield* Deferred.await(secondCheckFailed);
          yield* TestClock.adjust("1 second");
          assert.deepEqual(
            yield* Fiber.join(settled),
            Option.some(path.resolve(baseDir, "scratch")),
          );
        }),
      { vcsProcess: slowAtStartup },
    );
  }),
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

it.effect("keeps the same Scratch project and thread folders after the data folder moves", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-moved-home-" });
    const oldBaseDir = path.join(home, "old");
    const newBaseDir = path.join(home, "new");
    yield* fileSystem.makeDirectory(oldBaseDir);
    const ensure = ManagedProjectFolders.ManagedProjectFolders.pipe(
      Effect.flatMap((scratch) => scratch.ensureScratchProject),
    );
    const threadId = ThreadId.make("thread-before-move");
    let updates = 0;
    const before = yield* Effect.gen(function* () {
      const project = yield* ensure;
      const now = yield* DateTime.now;
      const events = yield* EventSink.EventSinkV2;
      yield* events.write({
        events: [
          {
            id: EventId.make("thread-before-move-created"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: makeThread(threadId, now, {
              projectId: project.projectId,
              worktreePath: path.join(oldBaseDir, "scratch", "notes"),
            }),
          },
        ],
      });
      return project;
    }).pipe(
      Effect.provide(
        RuntimeLayer.layerEventSink.pipe(
          Layer.provideMerge(
            layer(oldBaseDir, { databasePath: path.join(oldBaseDir, "state.sqlite") }),
          ),
        ),
      ),
    );

    yield* fileSystem.rename(oldBaseDir, newBaseDir);

    yield* Effect.gen(function* () {
      const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
      // The first Git check fails, so the move waits for the next caller.
      yield* scratch.relocateScratchProject;
      // A failed move must not create a second project, and is tried again.
      assert.isTrue(Exit.isFailure(yield* Effect.exit(ensure)));
      assert.equal((yield* ensure).projectId, before.projectId);
      const threads = yield* ProjectionStore.ProjectionStoreV2;
      assert.equal(
        (yield* threads.getThread(threadId)).worktreePath,
        path.join(newBaseDir, "scratch", "notes"),
      );
      const folder = yield* scratch.folderForThread({
        projectId: before.projectId,
        threadId: ThreadId.make("thread-after-move"),
        text: "Hello",
      });
      assert.equal(path.dirname(Option.getOrThrow(folder)), path.join(newBaseDir, "scratch"));
    }).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provideMerge(
            layer(newBaseDir, {
              databasePath: path.join(newBaseDir, "state.sqlite"),
              vcsProcess: layerFirstGitCheckTimesOut,
              projects: (real) => ({
                ...real,
                update: (input) =>
                  ++updates > 1
                    ? real.update(input)
                    : Effect.fail(
                        new ProjectService.ProjectOperationError({
                          operation: "dispatch-project-command",
                          projectId: input.projectId,
                          cause: "database is locked",
                        }),
                      ),
              }),
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("leaves the Scratch project alone when the data folder moves into a Git checkout", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-moved-checkout-" });
    const oldBaseDir = path.join(home, "old");
    const checkout = path.join(home, "checkout");
    const newBaseDir = path.join(checkout, "data");
    yield* fileSystem.makeDirectory(oldBaseDir);
    yield* fileSystem.makeDirectory(checkout);
    const { projectId } = yield* ManagedProjectFolders.ManagedProjectFolders.pipe(
      Effect.flatMap((scratch) => scratch.ensureScratchProject),
      Effect.provide(layer(oldBaseDir, { databasePath: path.join(oldBaseDir, "state.sqlite") })),
    );
    yield* git(checkout, ["init"]);
    yield* fileSystem.rename(oldBaseDir, newBaseDir);

    yield* Effect.gen(function* () {
      const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
      const projects = yield* ProjectService.ProjectService;
      yield* scratch.relocateScratchProject;
      const project = Option.getOrThrow(yield* projects.getById(projectId));
      assert.equal(project.workspaceRoot, path.join(oldBaseDir, "scratch"));
    }).pipe(
      Effect.provide(layer(newBaseDir, { databasePath: path.join(newBaseDir, "state.sqlite") })),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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

it.effect(
  "does not give a Scratch thread a folder inside a repository that contains the data folder",
  () =>
    withScratch(({ baseDir }) =>
      Effect.gen(function* () {
        const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
        const gitWorkflow = yield* GitWorkflow.GitWorkflowService;
        const { projectId } = yield* scratch.ensureScratchProject;
        // Someone runs `git init` in a folder above the data folder, such as the home folder.
        yield* git(baseDir, ["init", "--quiet"]);

        const folder = yield* scratch.folderForThread({
          projectId,
          threadId: ThreadId.make("thread-after-home-git-init"),
          text: "Summarize this",
        });

        if (Option.isSome(folder)) {
          assert.notEqual(yield* gitWorkflow.repositoryRoot(folder.value), baseDir);
        }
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

        // The first project still owns its path after its folder is deleted from disk.
        yield* fileSystem.remove(first.workspaceRoot, { recursive: true });
        const third = yield* folders.createNamedProject({ name: "Pinball Stats" });
        assert.equal(third.workspaceRoot, path.join(root, "pinball-stats-3"));
        assert.isFalse(yield* fileSystem.exists(first.workspaceRoot));
      }),
    ),
  ),
);

it.effect("starts a named project in a chosen folder without touching what is already there", () =>
  withScratch(
    ({ baseDir }) =>
      withGitEnv(
        TEST_IDENTITY,
        Effect.gen(function* () {
          const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parentDirectory = path.join(yield* fileSystem.realPath(baseDir), "code");
          const owned = path.join(parentDirectory, "pinball-stats", "notes.txt");
          yield* fileSystem.makeDirectory(path.dirname(owned), { recursive: true });
          yield* fileSystem.writeFileString(owned, "mine");

          const created = yield* folders
            .createNamedProject({ name: "Pinball Stats", parentDirectory: "~/code" })
            .pipe(Effect.provideService(HostProcess.HomeDirectory, baseDir));
          assert.equal(created.workspaceRoot, path.join(parentDirectory, "pinball-stats-2"));
          assert.equal(
            yield* gitOutput(created.workspaceRoot, ["log", "--format=%s"]),
            "Initial commit",
          );

          const failed = yield* folders
            .createNamedProject({ name: "Broken", parentDirectory })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(failed));

          for (const invalid of [path.join(baseDir, "missing"), owned, "code"]) {
            const error = yield* folders
              .createNamedProject({ name: "Nowhere", parentDirectory: invalid })
              .pipe(Effect.flip);
            assert.equal(error._tag, "NamedProjectParentError", invalid);
          }
          // Windows refuses a WSL share before looking at it; elsewhere this is just a missing folder.
          for (const platform of ["win32", "linux"] as const) {
            const error = yield* folders
              .createNamedProject({
                name: "Nowhere",
                parentDirectory: "//wsl.localhost/Ubuntu/code",
              })
              .pipe(Effect.provideService(HostProcess.Platform, platform), Effect.flip);
            assert.equal(error._tag, "NamedProjectParentError");
            assert.equal("cause" in error && error.cause !== undefined, platform === "linux");
          }
          assert.isFalse(yield* fileSystem.exists(path.join(baseDir, "missing")));
          assert.isFalse(yield* fileSystem.exists(folders.namedProjectsRoot));
          assert.sameMembers(yield* fileSystem.readDirectory(parentDirectory), [
            "pinball-stats",
            "pinball-stats-2",
          ]);
          assert.equal(yield* fileSystem.readFileString(owned), "mine");
        }),
      ),
    {
      projects: (real) => ({
        ...real,
        create: (input) =>
          input.title === "Broken" ? Effect.die("create failed") : real.create(input),
      }),
    },
  ),
);

it.effect("keeps the folders T3 Code makes for itself free of named projects", () =>
  withScratch(({ baseDir }) =>
    withGitEnv(
      TEST_IDENTITY,
      Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const path = yield* Path.Path;
        const create = (name: string) =>
          folders.createNamedProject({ name, parentDirectory: baseDir });

        const named = yield* create("Scratch");
        assert.equal(path.basename(named.workspaceRoot), "scratch-2");
        for (const [name, folder] of [
          ["Projects", "projects-2"],
          ["Workflows", "workflows-2"],
        ] as const) {
          assert.equal(path.basename((yield* create(name)).workspaceRoot), folder);
        }

        const { projectId } = yield* folders.ensureScratchProject;
        assert.notEqual(projectId, named.projectId);
        assert.isFalse(yield* folders.isScratchProject(named.projectId));
      }),
    ),
  ),
);

it.effect("keeps its own folder names reserved behind another drive letter", () =>
  Effect.gen(function* () {
    let share = "";
    let failingLookup = "";
    yield* withScratch(
      ({ baseDir }) =>
        withGitEnv(
          TEST_IDENTITY,
          Effect.gen(function* () {
            const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            share = yield* fileSystem.realPath(baseDir);
            const otherLetter = path.join(baseDir, "mapped");
            yield* fileSystem.symlink(share, otherLetter);
            for (const [name, failing] of [
              ["workflows", ""],
              ["tools", baseDir],
            ] as const) {
              failingLookup = failing;
              const created = yield* folders.createNamedProject({
                name,
                parentDirectory: otherLetter,
              });
              assert.equal(created.workspaceRoot, path.join(otherLetter, `${name}-2`));
            }
          }),
        ),
      {
        realPath: async (target) => {
          if (target === failingLookup) {
            failingLookup = "";
            throw Object.assign(new Error("I/O error"), { code: "EIO" });
          }
          return (await NodeFSP.realpath(target)).replace(share, "\\\\server\\share\\t3");
        },
      },
    );
  }),
);

it.effect("finds a folder's owner however the owner's path reaches it", () =>
  withScratch(({ baseDir }) =>
    withGitEnv(
      TEST_IDENTITY,
      Effect.gen(function* () {
        const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const projects = yield* ProjectService.ProjectService;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const code = path.join(yield* fileSystem.realPath(baseDir), "code");
        // On macOS this is already the same folder in other letter case.
        const alias = path.join(baseDir, "CODE");
        yield* fileSystem.makeDirectory(code);
        yield* fileSystem.symlink(code, folders.namedProjectsRoot);
        if (!(yield* fileSystem.exists(alias))) yield* fileSystem.symlink(code, alias);

        const createIn = {
          default: (name: string) => folders.createNamedProject({ name }),
          picked: (name: string) =>
            folders.createNamedProject({ name, parentDirectory: folders.namedProjectsRoot }),
          byHand: (name: string) =>
            projects.create({
              commandId: CommandId.make(`command:${name}`),
              projectId: ProjectId.make(`project:${name}`),
              title: name,
              workspaceRoot: path.join(alias, name),
              createWorkspaceRootIfMissing: true,
            }),
        };
        for (const [first, second] of [
          ["default", "picked"],
          ["picked", "default"],
          ["byHand", "picked"],
          ["byHand", "default"],
        ] as const) {
          const name = `${first}-${second}`.toLowerCase();
          // Its project keeps the path after the folder is gone.
          const owner = yield* createIn[first](name);
          yield* fileSystem.remove(owner.workspaceRoot, { recursive: true });
          const created = yield* createIn[second](name);
          assert.equal(path.basename(created.workspaceRoot), `${name}-2`);
        }
      }),
    ),
  ),
);

it.effect("leaves whatever takes a new project's place alone", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    let swapAfter: "claim" | "owner lookup" = "claim";
    let swap: Effect.Effect<void, PlatformError.PlatformError> = Effect.void;
    const swapOnce = (step: typeof swapAfter) =>
      Effect.suspend(() => {
        if (step !== swapAfter) return Effect.void;
        const pending = swap;
        swap = Effect.void;
        return pending;
      });
    yield* withScratch(
      ({ baseDir }) =>
        withGitEnv(
          TEST_IDENTITY,
          Effect.gen(function* () {
            const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
            const projects = yield* ProjectService.ProjectService;
            const fileSystem = yield* FileSystem.FileSystem;
            const realBaseDir = yield* fileSystem.realPath(baseDir);
            for (const [index, [replacement, step, owned]] of (
              [
                ["file", "claim", false],
                ["link", "claim", false],
                ["parent", "claim", false],
                ["file", "owner lookup", false],
                ["parent", "owner lookup", false],
                ["file", "owner lookup", true],
                ["parent", "owner lookup", true],
              ] as const
            ).entries()) {
              const label = `${replacement} after ${step}, owned: ${owned}`;
              const parentDirectory = path.join(realBaseDir, `parent-${index}`);
              const app = path.join(parentDirectory, "app");
              const other = path.join(realBaseDir, `other-${index}`);
              yield* fileSystem.makeDirectory(parentDirectory);
              yield* fileSystem.makeDirectory(other);
              yield* fileSystem.writeFileString(path.join(other, "app"), "mine");
              if (owned) {
                yield* projects.create({
                  commandId: CommandId.make(`command:${index}`),
                  projectId: ProjectId.make(`project:${index}`),
                  title: "Owner",
                  workspaceRoot: app,
                  createWorkspaceRootIfMissing: true,
                });
                yield* fileSystem.remove(app, { recursive: true });
              }
              swapAfter = step;
              swap =
                replacement === "parent"
                  ? fileSystem
                      .rename(parentDirectory, `${parentDirectory}-moved`)
                      .pipe(Effect.andThen(fileSystem.symlink(other, parentDirectory)))
                  : fileSystem
                      .rename(app, `${app}-moved`)
                      .pipe(
                        Effect.andThen(
                          replacement === "file"
                            ? fileSystem.writeFileString(app, "mine")
                            : fileSystem.symlink(other, app),
                        ),
                      );
              const exit = yield* folders
                .createNamedProject({ name: "App", parentDirectory })
                .pipe(Effect.exit);
              assert.equal(
                yield* fileSystem.readFileString(
                  replacement === "link" ? path.join(app, "app") : app,
                ),
                "mine",
                label,
              );
              assert.isTrue(Exit.isFailure(exit), label);
              assert.deepEqual(yield* fileSystem.readDirectory(other), ["app"], label);
            }
          }),
        ),
      {
        fileSystem: (real) => ({
          ...real,
          makeDirectory: (target, options) =>
            real
              .makeDirectory(target, options)
              .pipe(
                Effect.tap(() =>
                  path.basename(target) === "app" ? swapOnce("claim") : Effect.void,
                ),
              ),
        }),
        projects: (real) => ({
          ...real,
          listShells: (options) =>
            real
              .listShells(options)
              .pipe(Effect.tap(() => swapOnce("owner lookup").pipe(Effect.orDie))),
        }),
      },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("removes only the folder it made when a creation is cancelled", () =>
  Effect.gen(function* () {
    let entered = yield* Deferred.make<void>();
    yield* withScratch(
      ({ baseDir }) =>
        withGitEnv(
          TEST_IDENTITY,
          Effect.gen(function* () {
            const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const code = path.join(baseDir, "code");
            const other = path.join(baseDir, "other");
            const link = path.join(baseDir, "link");
            for (const parent of [code, other]) yield* fileSystem.makeDirectory(parent);
            yield* fileSystem.symlink(code, link);
            const cancelAfter = <A, E, R>(change: Effect.Effect<A, E, R>) =>
              Effect.gen(function* () {
                entered = yield* Deferred.make<void>();
                const fiber = yield* folders
                  .createNamedProject({ name: "App", parentDirectory: link })
                  .pipe(Effect.forkChild);
                yield* Deferred.await(entered);
                yield* change;
                yield* Fiber.interrupt(fiber);
              });
            const writeOther = (parent: string) =>
              fileSystem
                .makeDirectory(path.join(parent, "app"))
                .pipe(
                  Effect.andThen(
                    fileSystem.writeFileString(path.join(parent, "app", "notes.txt"), "mine"),
                  ),
                );

            const pointLinkAt = (folder: string) =>
              fileSystem.remove(link).pipe(Effect.andThen(fileSystem.symlink(folder, link)));

            // The link the user picked now leads somewhere else: first an empty folder, then one
            // with its own folder of that name.
            yield* cancelAfter(pointLinkAt(other));
            assert.deepEqual(yield* fileSystem.readDirectory(code), []);
            yield* pointLinkAt(code);
            yield* writeOther(other);
            yield* cancelAfter(pointLinkAt(other));
            assert.deepEqual(yield* fileSystem.readDirectory(code), []);
            assert.isTrue(yield* fileSystem.exists(path.join(other, "app", "notes.txt")));

            // Another folder now has the new project's path.
            yield* pointLinkAt(code);
            yield* cancelAfter(
              fileSystem
                .rename(path.join(code, "app"), path.join(code, "moved"))
                .pipe(Effect.andThen(writeOther(code))),
            );
            assert.isTrue(yield* fileSystem.exists(path.join(code, "app", "notes.txt")));
          }),
        ),
      {
        projects: (real) => ({
          ...real,
          create: () =>
            Effect.suspend(() => Deferred.succeed(entered, undefined)).pipe(
              Effect.andThen(Effect.never),
            ),
        }),
      },
    );
  }),
);

it.effect("keeps a folder whose owner cannot be looked up", () =>
  Effect.gen(function* () {
    let entered = yield* Deferred.make<void>();
    const failOnce = new Set<string>();
    let unreachable = "";
    let stalledLinks: ReadonlyArray<string> = [];
    let stalled = yield* Deferred.make<void>();
    yield* withScratch(
      ({ baseDir }) =>
        withGitEnv(
          TEST_IDENTITY,
          Effect.gen(function* () {
            const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
            const projects = yield* ProjectService.ProjectService;
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const code = path.join(yield* fileSystem.realPath(baseDir), "code");
            const link = path.join(baseDir, "link");
            yield* fileSystem.makeDirectory(code);
            yield* fileSystem.symlink(code, link);
            for (const [name, ownerRoot, aliasOf, staysUnreachable] of [
              ["same-path", path.join(code, "same-path"), null, false],
              ["linked-parent", path.join(link, "linked-parent"), null, false],
              ["linked", path.join(baseDir, "alias-1"), code, false],
              ["unreachable", path.join(baseDir, "alias-2"), code, true],
              // Its second link never answers.
              ["unreachable-parent", path.join(baseDir, "alias-3"), link, true],
            ] as const) {
              const create = folders.createNamedProject({ name, parentDirectory: code });
              const folder = path.join(code, name);
              if (aliasOf !== null) {
                yield* fileSystem.symlink(path.join(aliasOf, name), ownerRoot);
              }
              entered = yield* Deferred.make<void>();
              const cancelled = yield* create.pipe(Effect.forkChild);
              yield* Deferred.await(entered);
              yield* projects.create({
                commandId: CommandId.make(`command:${name}`),
                projectId: ProjectId.make(`project:${name}`),
                title: name,
                workspaceRoot: ownerRoot,
              });
              failOnce.add(ownerRoot);
              yield* Fiber.interrupt(cancelled);
              assert.isTrue(yield* fileSystem.exists(path.join(folder, "README.md")), name);

              // A new project does not take the place of the owner's missing folder either.
              yield* fileSystem.remove(folder, { recursive: true });
              failOnce.clear();
              if (ownerRoot !== folder) failOnce.add(ownerRoot);
              unreachable = staysUnreachable ? ownerRoot : "";
              stalledLinks = [folder, path.join(link, name)];
              stalled = yield* Deferred.make<void>();
              entered = yield* Deferred.make<void>();
              const next = yield* create.pipe(Effect.forkChild);
              const timeout = yield* Deferred.await(stalled).pipe(
                Effect.andThen(TestClock.adjust("2 seconds")),
                Effect.forkChild,
              );
              yield* Deferred.await(entered);
              assert.isTrue(yield* fileSystem.exists(`${folder}-2`), name);
              assert.isFalse(yield* fileSystem.exists(folder), name);
              yield* Fiber.interrupt(next);
              yield* Fiber.interrupt(timeout);
            }
          }),
        ),
      {
        realPath: (target) =>
          failOnce.delete(target)
            ? Promise.reject(Object.assign(new Error("I/O error"), { code: "EIO" }))
            : NodeFSP.realpath(target),
        fileSystem: (real) => ({
          ...real,
          stat: (target) => real.stat(target === unreachable ? `${target}-unreachable` : target),
          readLink: (target) =>
            stalledLinks.includes(target)
              ? Effect.suspend(() => Deferred.succeed(stalled, undefined)).pipe(
                  Effect.andThen(Effect.never),
                )
              : real.readLink(target),
        }),
        projects: (real) => ({
          ...real,
          create: () =>
            Effect.suspend(() => Deferred.succeed(entered, undefined)).pipe(
              Effect.andThen(Effect.never),
            ),
        }),
      },
    );
  }),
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

it.effect(
  "removes an unowned named project folder on interrupt before commit so retry reuses the slug",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      let attempts = 0;
      yield* withScratch(
        ({ baseDir }) =>
          withGitEnv(
            TEST_IDENTITY,
            Effect.gen(function* () {
              const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
              const fileSystem = yield* FileSystem.FileSystem;
              const path = yield* Path.Path;
              const expectedFolder = path.resolve(baseDir, "projects", "pinball-stats");

              const fiber = yield* folders
                .createNamedProject({ name: "Pinball Stats" })
                .pipe(Effect.forkChild);
              yield* Deferred.await(entered);
              yield* Fiber.interrupt(fiber);

              const exit = yield* Fiber.await(fiber);
              assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
              assert.isFalse(yield* fileSystem.exists(expectedFolder));

              const retried = yield* folders.createNamedProject({ name: "Pinball Stats" });
              assert.equal(retried.workspaceRoot, expectedFolder);
              assert.isTrue(yield* fileSystem.exists(expectedFolder));
            }),
          ),
        {
          projects: (real) => ({
            ...real,
            create: (input) => {
              attempts += 1;
              return attempts === 1
                ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
                : real.create(input);
            },
          }),
        },
      );
    }),
);

it.effect("preserves an owned named project folder when interrupted after commit", () =>
  Effect.gen(function* () {
    const committed = yield* Deferred.make<void>();
    yield* withScratch(
      ({ baseDir }) =>
        withGitEnv(
          TEST_IDENTITY,
          Effect.gen(function* () {
            const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
            const projects = yield* ProjectService.ProjectService;
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const expectedFolder = path.resolve(baseDir, "projects", "pinball-stats");

            const fiber = yield* folders
              .createNamedProject({ name: "Pinball Stats" })
              .pipe(Effect.forkChild);
            yield* Deferred.await(committed);
            yield* Fiber.interrupt(fiber);

            const exit = yield* Fiber.await(fiber);
            assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
            assert.isTrue(yield* fileSystem.exists(expectedFolder));
            assert.isTrue(Option.isSome(yield* projects.getByWorkspaceRoot(expectedFolder)));
          }),
        ),
      {
        projects: (real) => ({
          ...real,
          create: (input) =>
            real.create(input).pipe(
              Effect.tap(() => Deferred.succeed(committed, undefined)),
              Effect.andThen(Effect.never),
            ),
        }),
      },
    );
  }),
);
