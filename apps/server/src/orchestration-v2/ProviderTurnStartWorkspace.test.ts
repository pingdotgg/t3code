// oxlint-disable effecttsgo/node-builtin-import -- spawns jj in colocated restore test.
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as WorktreeRestore from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { withTurnStartLease } from "../workspace/workspaceLease.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { layerRealGit } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";

const layerProjectMetadata = ProjectEnrichmentService.layer.pipe(
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
);
const layerRestore = WorktreeRestore.layerThreadWorktreeRestore.pipe(
  Layer.provideMerge(RuntimeLayer.layerProjectService.pipe(Layer.provide(layerProjectMetadata))),
  Layer.provideMerge(
    TaskFolders.layer.pipe(
      Layer.provide(
        Layer.mergeAll(TaskFolderStore.layer, ProjectionStore.layer, LayoutCommandApprovals.layer),
      ),
      Layer.provide(ManagedPolicy.layerTest()),
    ),
  ),
);

const layerTest = layerRestore.pipe(
  Layer.provideMerge(TaskFolderStore.layer),
  Layer.provideMerge(ProjectStore.layer),
  Layer.provideMerge(layerRealGit),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(NodeServices.layer),
);

const registerProject = Effect.fn("WorktreeRecovery.registerProject")(function* (
  workspaceRoot: string,
) {
  const projectId = ProjectId.make(workspaceRoot);
  const projects = yield* ProjectStore.ProjectStoreV2;
  const at = "2026-03-24T00:00:00.000Z";
  yield* projects.apply({
    aggregateKind: "project",
    aggregateId: projectId,
    sequence: 1,
    occurredAt: at,
    eventId: EventId.make(`project:${projectId}`),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Workspace",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  return projectId;
});

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir, worktreesDir } = yield* ServerConfig.ServerConfig;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const workspaceRoot = path.join(baseDir, "project");
  const worktreePath = path.join(worktreesDir, "project", "restore");
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    driver
      .execute({ operation: "test.worktreeRecovery", cwd, args })
      .pipe(Effect.map((result) => result.stdout.trim()));
  yield* fs.makeDirectory(workspaceRoot);
  yield* git(workspaceRoot, ["init", "-b", "main"]);
  yield* git(workspaceRoot, ["config", "user.name", "Test"]);
  yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
  yield* git(workspaceRoot, ["commit", "--allow-empty", "-m", "base"]);
  const projectId = yield* registerProject(workspaceRoot);
  const restore = yield* WorktreeRestore.ThreadWorktreeRestore;
  const thread = {
    id: ThreadId.make("restore"),
    projectId,
    worktreePath,
    branch: "feature/restore",
  };
  return { fs, path, baseDir, worktreesDir, workspaceRoot, worktreePath, git, restore, thread };
});

it.effect(
  "recovers the local or newest pushed thread tip, else the current branch, remote default, or detached HEAD",
  () =>
    Effect.gen(function* () {
      const {
        fs: fileSystem,
        path,
        baseDir: root,
        workspaceRoot,
        worktreePath,
        git,
        restore,
        thread,
      } = yield* fixture;
      const originRoot = path.join(root, "origin.git");
      const publishRoot = path.join(root, "publish.git");
      const branchConfig = (key: string) =>
        git(workspaceRoot, ["config", "--get", `branch.feature/restore.${key}`]).pipe(
          Effect.orElseSucceed(() => ""),
        );
      yield* git(root, ["init", "--bare", "-b", "main", originRoot]);
      const baseTip = yield* git(workspaceRoot, ["rev-parse", "HEAD"]);
      yield* git(workspaceRoot, ["remote", "add", "origin", originRoot]);
      yield* git(workspaceRoot, ["push", "origin", "main"]);
      yield* git(workspaceRoot, ["remote", "set-head", "origin", "main"]);
      yield* git(workspaceRoot, ["worktree", "add", "-b", "feature/restore", worktreePath]);
      yield* fileSystem.writeFileString(path.join(worktreePath, "thread.txt"), "thread work");
      yield* git(worktreePath, ["add", "."]);
      yield* git(worktreePath, ["commit", "-m", "thread tip"]);
      const threadTip = yield* git(worktreePath, ["rev-parse", "HEAD"]);
      const newerTip = yield* git(workspaceRoot, [
        "commit-tree",
        `${threadTip}^{tree}`,
        "-p",
        threadTip,
        "-m",
        "newer thread tip",
      ]);
      yield* git(workspaceRoot, ["switch", "-c", "project-current"]);
      yield* fileSystem.writeFileString(
        path.join(workspaceRoot, "project.txt"),
        "new project code",
      );
      yield* git(workspaceRoot, ["add", "."]);
      yield* git(workspaceRoot, ["commit", "-m", "project tip"]);
      const projectTip = yield* git(workspaceRoot, ["rev-parse", "HEAD"]);
      assert.notEqual(projectTip, threadTip);
      // Tags must neither hide the thread branch nor select a different recovery tip.
      yield* git(workspaceRoot, ["tag", "feature/restore", projectTip]);
      yield* git(workspaceRoot, ["tag", "project-current", threadTip]);
      yield* git(workspaceRoot, ["tag", "origin/feature/restore", threadTip]);

      const expectedTips = {
        retained: { tip: threadTip, file: "thread.txt", upstream: null, base: "" },
        // A failed removal can leave the folder behind with only dependencies inside.
        leftover: { tip: threadTip, file: "thread.txt", upstream: null, base: "" },
        deleted: { tip: projectTip, file: "project.txt", upstream: null, base: "project-current" },
        "pushed-push-remote": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/publish/feature/restore",
          base: "",
        },
        // Deleting the branch also deletes its pushRemote override.
        "pushed-branch-push-remote": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/publish/feature/restore",
          base: "",
        },
        "pushed-newer-primary": {
          tip: newerTip,
          file: "thread.txt",
          upstream: "refs/remotes/origin/feature/restore",
          base: "",
        },
        pushed: {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/origin/feature/restore",
          base: "",
        },
        "pushed-detached": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/origin/feature/restore",
          base: "",
        },
        "pushed-sole-remote": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/upstream/feature/restore",
          base: "",
        },
        detached: { tip: baseTip, file: null, upstream: null, base: "main" },
        // An orphan branch has no commit to start from, so the remote default wins.
        unborn: { tip: baseTip, file: null, upstream: null, base: "main" },
        "detached-no-remote": { tip: projectTip, file: "project.txt", upstream: null, base: "" },
      };
      // Reuse the workflow across turns so recovery cannot select a cached project branch.
      for (const [scenario, expected] of Object.entries(expectedTips)) {
        if (scenario === "pushed-push-remote") {
          yield* git(root, ["init", "--bare", "-b", "main", publishRoot]);
          yield* git(workspaceRoot, ["remote", "add", "publish", publishRoot]);
          yield* git(workspaceRoot, ["config", "remote.pushDefault", "publish"]);
          yield* git(workspaceRoot, ["push", "publish", `${threadTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["push", "origin", `${baseTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "--all"]);
        }
        if (scenario === "pushed-branch-push-remote") {
          yield* git(workspaceRoot, ["config", "--unset", "remote.pushDefault"]);
          yield* git(workspaceRoot, ["config", "branch.feature/restore.pushRemote", "publish"]);
        }
        if (scenario === "pushed-newer-primary") {
          yield* git(workspaceRoot, ["config", "remote.pushDefault", "publish"]);
          yield* git(workspaceRoot, ["push", "origin", `${newerTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "origin"]);
        }
        if (scenario === "pushed") {
          yield* git(workspaceRoot, ["config", "--unset", "remote.pushDefault"]);
          yield* git(workspaceRoot, ["remote", "remove", "publish"]);
          yield* git(workspaceRoot, ["push", "origin", `+${threadTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "origin"]);
        }
        if (scenario === "pushed-detached") {
          yield* git(workspaceRoot, ["switch", "--detach"]);
          assert.equal(yield* git(workspaceRoot, ["branch", "--show-current"]), "");
        }
        if (scenario === "pushed-sole-remote") {
          yield* git(workspaceRoot, ["remote", "rename", "origin", "upstream"]);
        }
        if (scenario === "detached") {
          yield* git(workspaceRoot, ["remote", "rename", "upstream", "origin"]);
          yield* git(workspaceRoot, ["push", "origin", "--delete", "feature/restore"]);
        }
        if (scenario === "unborn") {
          yield* git(workspaceRoot, ["switch", "--orphan", "gh-pages"]);
        }
        if (scenario === "detached-no-remote") {
          yield* git(workspaceRoot, ["switch", "--detach", "project-current"]);
          yield* git(workspaceRoot, ["remote", "remove", "origin"]);
        }
        yield* fileSystem.remove(worktreePath, { recursive: true });
        if (scenario === "leftover") {
          yield* fileSystem.makeDirectory(path.join(worktreePath, "node_modules"), {
            recursive: true,
          });
        }
        if (scenario !== "retained" && scenario !== "leftover") {
          yield* git(workspaceRoot, ["worktree", "prune"]);
          yield* git(workspaceRoot, ["branch", "-D", "feature/restore"]);
        }
        yield* restore.restore(thread);
        assert.equal(
          yield* git(worktreePath, ["branch", "--show-current"]),
          "feature/restore",
          scenario,
        );
        assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), expected.tip, scenario);
        for (const file of ["thread.txt", "project.txt"]) {
          assert.equal(
            yield* fileSystem.exists(path.join(worktreePath, file)),
            file === expected.file,
            scenario,
          );
        }
        assert.equal(
          yield* branchConfig("merge"),
          expected.upstream === null ? "" : "refs/heads/feature/restore",
          scenario,
        );
        if (expected.upstream !== null) {
          assert.equal(
            yield* git(worktreePath, ["rev-parse", "--symbolic-full-name", "@{upstream}"]),
            expected.upstream,
            scenario,
          );
        }
        assert.equal(yield* branchConfig("t3-merge-base"), expected.base, scenario);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves a managed non-Git directory with user files intact", () =>
  Effect.gen(function* () {
    const { fs, path, worktreePath, restore, thread } = yield* fixture;
    const findRemovedWorktree = yield* WorktreeRestore.makeFindRemovedWorktree();
    yield* fs.makeDirectory(path.join(worktreePath, "node_modules"), { recursive: true });
    assert.deepStrictEqual(yield* findRemovedWorktree(thread), Option.some(worktreePath));
    const notes = path.join(worktreePath, "notes.md");
    yield* fs.writeFileString(notes, "keep me");
    assert.isTrue(Option.isNone(yield* findRemovedWorktree(thread)));
    yield* restore.restore(thread);
    assert.equal(yield* fs.readFileString(notes), "keep me");
    assert.isFalse(yield* fs.exists(path.join(worktreePath, ".git")));
    assert.isUndefined(yield* restore.pendingSetup(thread));
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "only recreates missing worktrees one repository and branch deep inside the managed root",
  () =>
    Effect.gen(function* () {
      const { fs, path, baseDir, worktreesDir, workspaceRoot, restore, thread } = yield* fixture;
      const outside = path.join(baseDir, "outside");
      yield* fs.makeDirectory(outside);
      yield* fs.makeDirectory(worktreesDir, { recursive: true });
      yield* fs.symlink(outside, path.join(worktreesDir, "escape"));
      for (const worktreePath of [
        path.join(workspaceRoot, ".git", "missing"),
        path.join(worktreesDir, "escape", "missing"),
        path.join(outside, "missing"),
        path.join(worktreesDir, "project", "restore", "nested"),
        path.join("project", "restore"),
        `${worktreesDir}/project/../../unmanaged`,
      ]) {
        yield* restore.restore({ ...thread, worktreePath });
        assert.isFalse(yield* fs.exists(worktreePath), worktreePath);
      }
      const realManaged = path.join(baseDir, "real-worktrees");
      yield* fs.remove(path.join(worktreesDir, "escape"));
      yield* fs.remove(worktreesDir);
      yield* fs.makeDirectory(realManaged);
      yield* fs.symlink(realManaged, worktreesDir);
      const worktreePath = path.join(realManaged, "project", "restore");
      yield* restore.restore({ ...thread, worktreePath });
      assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
    }).pipe(Effect.provide(layerTest)),
);

it.effect("recreates missing Scratch folders only in the Scratch root", () =>
  Effect.gen(function* () {
    const { fs, path, baseDir, workspaceRoot, restore, thread } = yield* fixture;
    const scratch = path.join(baseDir, "scratch");
    yield* fs.makeDirectory(scratch);
    const projectId = yield* registerProject(scratch);
    const worktreePath = path.join(scratch, "notes");
    yield* restore.restore({ ...thread, projectId, worktreePath, branch: null });
    assert.deepEqual(yield* fs.readDirectory(worktreePath), []);
    // Initialize Git in the Scratch root gives its threads a branch.
    const findRemovedWorktree = yield* WorktreeRestore.makeFindRemovedWorktree();
    assert.isTrue(
      Option.isNone(yield* findRemovedWorktree({ ...thread, worktreePath, branch: "main" })),
    );
    const outside = path.join(workspaceRoot, "notes");
    yield* restore.restore({ ...thread, worktreePath: outside, branch: null });
    assert.isFalse(yield* fs.exists(outside));
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "serializes recreation under the workspace lease and leaves setup pending across rebuilds",
  () =>
    Effect.gen(function* () {
      const { fs, path, worktreePath, restore, thread } = yield* fixture;
      const entered = yield* Deferred.make<void>();
      const started = yield* withTurnStartLease(
        worktreePath,
        Effect.gen(function* () {
          const starting = yield* restore
            .restore(thread)
            .pipe(
              Effect.ensuring(Deferred.succeed(entered, undefined)),
              Effect.forkChild({ startImmediately: true }),
            );
          assert.isFalse(yield* Deferred.isDone(entered));
          assert.isFalse(yield* fs.exists(worktreePath));
          return starting;
        }),
      );
      yield* Fiber.join(started);
      assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
      yield* Effect.gen(function* () {
        const restarted = yield* WorktreeRestore.ThreadWorktreeRestore;
        assert.equal((yield* restarted.pendingSetup(thread))?.worktreePath, worktreePath);
        yield* restarted.setupDone(worktreePath);
        assert.isUndefined(yield* restore.pendingSetup(thread));
      }).pipe(Effect.provide(Layer.fresh(layerRestore)));
    }).pipe(Effect.provide(layerTest)),
);

it.live("gives the next turn a whole checkout after a worktree removal is stopped", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, worktreePath, git, restore, thread } = yield* fixture;
    // Enough files that the removal is still moving them when it is stopped.
    yield* Effect.forEach(
      Array.from({ length: 200 }, (_, index) => path.join(workspaceRoot, "src", `${index}`)),
      (directory) =>
        fs.makeDirectory(directory, { recursive: true }).pipe(
          Effect.andThen(
            Effect.forEach(
              Array.from({ length: 50 }, (_, index) => path.join(directory, `${index}.txt`)),
              (file) => fs.writeFileString(file, "tracked\n"),
              { discard: true },
            ),
          ),
        ),
      { concurrency: 8, discard: true },
    );
    yield* git(workspaceRoot, ["add", "."]);
    yield* git(workspaceRoot, ["commit", "-m", "files"]);
    yield* git(workspaceRoot, ["worktree", "add", "-b", thread.branch, worktreePath]);

    const driver = yield* GitVcsDriver.GitVcsDriver;
    const watching = yield* Deferred.make<void>();
    const moving = yield* fs
      .watch(path.join(worktreePath, "src"), {
        onReady: () => Deferred.doneUnsafe(watching, Effect.void),
      })
      .pipe(Stream.runHead, Effect.forkScoped);
    yield* Deferred.await(watching);
    const removal = yield* driver
      .removeWorktree({ cwd: workspaceRoot, path: worktreePath, force: true })
      .pipe(Effect.forkScoped);
    yield* Fiber.join(moving);
    // Closing the client or quitting the server interrupts the removal like this.
    yield* Fiber.interrupt(removal);

    yield* restore.restore(thread);
    const missing = yield* git(worktreePath, ["ls-files", "--deleted"]);
    assert.equal(missing.split("\n").filter(Boolean).length, 0);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("keeps files written since a worktree removal was stopped", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, worktreePath, git, restore, thread } = yield* fixture;
    yield* git(workspaceRoot, ["worktree", "add", "-b", thread.branch, worktreePath]);
    const aside = `${worktreePath}.removing-abc123`;
    yield* fs.makeDirectory(path.join(worktreePath, "src"));
    yield* fs.makeDirectory(path.join(aside, "src"), { recursive: true });
    yield* fs.writeFileString(path.join(worktreePath, "src", "both.txt"), "new\n");
    yield* fs.writeFileString(path.join(aside, "src", "both.txt"), "old\n");
    yield* fs.writeFileString(path.join(aside, "src", "moved.txt"), "moved\n");
    yield* fs.writeFileString(path.join(aside, ".env"), "SECRET=1\n");
    const adminDir = yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"]);
    yield* fs.writeFileString(path.join(adminDir, "t3-removing"), aside);

    yield* restore.restore(thread);
    const read = (...file: string[]) => fs.readFileString(path.join(...file));
    assert.equal(yield* read(worktreePath, "src", "both.txt"), "new\n");
    assert.equal(yield* read(worktreePath, "src", "moved.txt"), "moved\n");
    assert.equal(yield* read(worktreePath, ".env"), "SECRET=1\n");
    assert.equal(yield* read(aside, "src", "both.txt"), "old\n");
    assert.isFalse(yield* fs.exists(path.join(adminDir, "t3-removing")));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves setup pending when a task folder's own folder is recreated", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, worktreePath, restore, thread } = yield* fixture;
    const store = yield* TaskFolderStore.TaskFolderStore;
    yield* store.put({
      root: worktreePath,
      projectId: thread.projectId,
      projectRoot: workspaceRoot,
      anchor: workspaceRoot,
      projectPath: worktreePath,
      projectIsWorktree: true,
      repositories: [],
    });
    yield* restore.restore(thread);
    assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
    assert.equal((yield* restore.pendingSetup(thread))?.worktreePath, worktreePath);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves setup alone when only a plain task folder's repository is recreated", () =>
  Effect.gen(function* () {
    const { fs, path, baseDir, workspaceRoot, worktreePath, restore, thread } = yield* fixture;
    const store = yield* TaskFolderStore.TaskFolderStore;
    const api = path.join(worktreePath, "api");
    yield* fs.makeDirectory(worktreePath, { recursive: true });
    yield* store.put({
      root: worktreePath,
      projectId: thread.projectId,
      projectRoot: baseDir,
      anchor: baseDir,
      projectPath: worktreePath,
      projectIsWorktree: false,
      repositories: [{ repositoryPath: workspaceRoot, worktreePath: api, name: "api" }],
    });
    yield* restore.restore(thread);
    assert.isTrue(yield* fs.exists(path.join(api, ".git")));
    assert.isUndefined(yield* restore.pendingSetup(thread));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("brings removed checkouts back on what they held, not on the thread's branch", () =>
  Effect.gen(function* () {
    const { fs, path, baseDir, workspaceRoot, worktreePath, git, restore, thread } = yield* fixture;
    const taskFolders = yield* TaskFolders.TaskFolders;
    const store = yield* TaskFolderStore.TaskFolderStore;
    const apiRepository = path.join(baseDir, "api");
    const api = path.join(worktreePath, "api");
    yield* git(baseDir, ["clone", "--quiet", workspaceRoot, apiRepository]);
    yield* git(workspaceRoot, ["worktree", "add", "-b", thread.branch, worktreePath]);
    yield* git(apiRepository, ["worktree", "add", "-b", thread.branch, api]);
    yield* fs.writeFileString(path.join(workspaceRoot, ".git", "info", "exclude"), "/api/\n");
    yield* store.put({
      root: worktreePath,
      projectId: thread.projectId,
      projectRoot: workspaceRoot,
      anchor: workspaceRoot,
      projectPath: worktreePath,
      projectIsWorktree: true,
      repositories: [{ repositoryPath: apiRepository, worktreePath: api, name: "api" }],
    });
    const commit = (cwd: string, message: string) =>
      git(cwd, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        message,
      ]).pipe(Effect.andThen(git(cwd, ["rev-parse", "HEAD"])));
    const remove = taskFolders.remove({
      root: worktreePath,
      force: false,
      forget: false,
      resumeBranch: thread.branch,
      projectCommands: "permitted",
    });
    const removeAndRestore = Effect.gen(function* () {
      assert.deepEqual((yield* remove).kept, []);
      return restore.restore(thread);
    });
    const savedIn = (repository: string) => git(repository, ["for-each-ref", "refs/t3/"]);
    const held = (cwd: string) =>
      Effect.all([git(cwd, ["branch", "--show-current"]), git(cwd, ["rev-parse", "HEAD"])]);

    yield* git(worktreePath, ["switch", "--detach"]);
    const detached = yield* commit(worktreePath, "on no branch");
    yield* git(api, ["switch", "-c", "feature/api"]);
    const switched = yield* commit(api, "on another branch");
    // A checkout that stays can move on, so what it held is not kept.
    yield* git(apiRepository, ["worktree", "lock", api]);
    assert.include(
      (yield* remove).kept.map((entry) => entry.path),
      api,
    );
    assert.equal(yield* savedIn(apiRepository), "");
    yield* git(apiRepository, ["worktree", "unlock", api]);
    yield* yield* removeAndRestore;
    assert.deepEqual(yield* held(worktreePath), ["", detached]);
    assert.deepEqual(yield* held(api), ["feature/api", switched]);

    // The commit outlives its branch.
    const restoring = yield* removeAndRestore;
    yield* git(apiRepository, ["branch", "-D", "feature/api"]);
    yield* restoring;
    assert.deepEqual(yield* held(api), ["", switched]);

    // Back on the thread's branch there is nothing to record, and nothing is left behind.
    yield* git(worktreePath, ["switch", thread.branch]);
    yield* git(api, ["switch", thread.branch]);
    yield* yield* removeAndRestore;
    assert.equal((yield* held(worktreePath))[0], thread.branch);
    assert.equal((yield* held(api))[0], thread.branch);
    assert.deepEqual(yield* Effect.all([savedIn(workspaceRoot), savedIn(apiRepository)]), ["", ""]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "gives a new worktree another folder while a removed one is to come back to its own",
  () =>
    Effect.gen(function* () {
      const { fs, path, workspaceRoot: cwd, git, restore, thread } = yield* fixture;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { branch } = thread;
      const create = (input: { refName: string; newRefName?: string }) =>
        driver.createWorktree({ cwd, path: null, ...input });
      const first = (yield* create({ refName: "main", newRefName: branch })).worktree.path;
      yield* git(first, ["switch", "--detach"]);
      yield* fs.writeFileString(path.join(first, "notes.md"), "first");
      yield* git(first, ["add", "."]);
      yield* git(first, ["commit", "-m", "on no branch"]);
      yield* driver.removeKeepingHead({ path: first, branch }, (headState) =>
        driver.removeWorktree({ cwd, path: first, headState }),
      );

      const second = (yield* create({ refName: branch })).worktree.path;
      assert.equal(second, `${first}-2`);
      yield* restore.restore({ ...thread, worktreePath: first });
      assert.equal(yield* fs.readFileString(path.join(first, "notes.md")), "first");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("brings a branchless worktree deleted by hand back on the commit Git holds", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, worktreePath, git, restore, thread } = yield* fixture;
    const moved = { ...thread, branch: null };
    yield* git(workspaceRoot, ["worktree", "add", "--detach", worktreePath]);
    const notes = path.join(worktreePath, "notes.md");
    yield* fs.writeFileString(path.join(worktreePath, ".gitattributes"), "a.md filter=late");
    yield* fs.writeFileString(path.join(worktreePath, "a.md"), "a");
    yield* fs.writeFileString(notes, "committed");
    yield* git(worktreePath, ["add", "."]);
    yield* git(worktreePath, ["commit", "-m", "on no branch"]);
    const tip = yield* git(worktreePath, ["rev-parse", "HEAD"]);
    const deleteFolder = fs.remove(worktreePath, { recursive: true });

    // A file of the user's that appears while Git is still checking out stays.
    const late = `cat; mkdir -p "${worktreePath}"; echo mine > "${notes}"`;
    yield* git(workspaceRoot, ["config", "filter.late.smudge", late]);
    yield* deleteFolder;
    const findRemovedWorktree = yield* WorktreeRestore.makeFindRemovedWorktree();
    assert.deepStrictEqual(yield* findRemovedWorktree(moved), Option.some(worktreePath));
    for (const sender of [moved, moved, thread])
      assert.equal((yield* Effect.flip(restore.restore(sender)))._tag, "WorktreeRecreateError");
    assert.deepEqual(yield* fs.readDirectory(worktreePath), ["notes.md"]);
    assert.equal((yield* fs.readFileString(notes)).trim(), "mine");
    yield* git(workspaceRoot, ["config", "filter.late.smudge", "cat"]);
    yield* deleteFolder;

    // The unfinished copy stays, and nothing is tried again until a person removes it.
    const parent = path.dirname(worktreePath);
    const [left, ...others] = yield* fs.readDirectory(parent);
    assert.deepEqual(others, []);
    const keptFolder = path.join(parent, left ?? "");
    const refused = yield* Effect.flip(restore.restore(moved));
    assert.include(refused.message, `Move ${keptFolder} somewhere else`);
    assert.deepEqual(yield* fs.readDirectory(parent), [left]);
    yield* fs.remove(keptFolder, { recursive: true });

    // Someone else's worktree next to it stays.
    const beside = `${worktreePath}.t3-restore-notes`;
    yield* git(workspaceRoot, ["worktree", "add", "--detach", beside]);
    yield* restore.restore(moved);
    assert.lengthOf(yield* fs.readDirectory(parent), 2);
    assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), tip);
    assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "");
    assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");
    assert.equal(yield* git(workspaceRoot, ["for-each-ref", "refs/t3/"]), "");

    // Someone's lock keeps the worktree as it is.
    yield* git(workspaceRoot, ["worktree", "lock", worktreePath]);
    yield* deleteFolder;
    assert.equal((yield* Effect.flip(restore.restore(moved)))._tag, "WorktreeRecreateError");
    assert.isFalse(yield* fs.exists(worktreePath));
    yield* git(workspaceRoot, ["worktree", "unlock", worktreePath]);

    // Someone's link in its place is neither followed nor replaced.
    const linked = path.join(parent, "linked");
    yield* fs.symlink(linked, worktreePath);
    for (const prepare of [Effect.void, fs.makeDirectory(linked)]) {
      yield* prepare;
      const blocked = yield* Effect.flip(restore.restore(moved));
      assert.include(blocked.message, `Move ${worktreePath} somewhere else`);
    }
    assert.deepEqual(yield* fs.readDirectory(linked), []);
    yield* fs.remove(worktreePath);
    assert.lengthOf(yield* fs.readDirectory(parent), 2);

    yield* fs.makeDirectory(path.join(worktreePath, "node_modules"), { recursive: true });
    yield* restore.restore(moved);
    assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "");
    assert.isTrue(yield* fs.exists(path.join(worktreePath, "node_modules")));
    yield* deleteFolder;
    yield* git(workspaceRoot, ["worktree", "prune"]);
    assert.isTrue(Option.isNone(yield* findRemovedWorktree(moved)));
    yield* restore.restore(moved);
    assert.isFalse(yield* fs.exists(worktreePath));
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  "restart",
  "restart without submodule marker",
  "setup marker write failure",
  "cancel during setup marker write",
] as const)(
  "runs setup once in the retained checkout after a failed post-checkout hook (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { fs, path, git, workspaceRoot, worktreePath, restore, thread } = yield* fixture;
      const hooks = path.join(workspaceRoot, ".git", "hooks");
      const hook = path.join(hooks, "post-checkout");
      if (scenario !== "restart") yield* git(workspaceRoot, ["branch", thread.branch]);
      yield* fs.makeDirectory(hooks, { recursive: true });
      yield* fs.writeFileString(hook, "#!/bin/sh\nexit 1\n");
      yield* fs.chmod(hook, 0o755);
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const setupDir = path.join(stateDir, "pending-worktree-setup");
      if (scenario === "setup marker write failure") {
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(setupDir, "block marker creation");
      }
      if (scenario === "cancel during setup marker write") {
        const writing = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const recreate = yield* WorktreeRestore.makeRestoreMissingWorktree((checkout) =>
          Deferred.succeed(writing, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(restore.markSetupPending(checkout)),
          ),
        );
        const restoring = yield* recreate(thread).pipe(Effect.forkChild());
        yield* Deferred.await(writing);
        const cancelling = yield* Fiber.interrupt(restoring).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(cancelling);
        const stopped = yield* Fiber.await(restoring);
        assert.isTrue(stopped._tag === "Failure" && Cause.hasInterrupts(stopped.cause));
      } else {
        const failed = yield* Effect.flip(restore.restore(thread));
        assert.equal(failed._tag, "WorktreeRecreateError");
      }
      assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), thread.branch);
      if (scenario !== "restart") {
        // Simulate a failed Git admin directory write without relying on Unix permissions.
        const admin = yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"]);
        yield* fs.remove(path.join(admin, "t3-submodules-pending"));
      }

      const notes = path.join(worktreePath, "notes.md");
      yield* fs.writeFileString(notes, "kept in the original checkout");
      const retry = Effect.gen(function* () {
        const service = yield* WorktreeRestore.ThreadWorktreeRestore;
        yield* service.restore(thread);
        assert.equal(yield* fs.readFileString(notes), "kept in the original checkout");
        assert.equal((yield* service.pendingSetup(thread))?.worktreePath, worktreePath);
        const setupFile = path.join(worktreePath, "setup-ready");
        const setup = fs.writeFileString(setupFile, "ready");
        yield* service.runSetupOnce(
          worktreePath,
          setup.pipe(Effect.andThen(service.setupDone(worktreePath))),
          { recreated: false },
        );
        assert.equal(yield* fs.readFileString(setupFile), "ready");
        yield* service.restore(thread);
        assert.isUndefined(yield* service.pendingSetup(thread));
      });
      yield* scenario === "setup marker write failure"
        ? retry
        : retry.pipe(Effect.provide(Layer.fresh(layerRestore)));
    }).pipe(Effect.provide(layerTest)),
);

const jjAvailable =
  NodeChildProcess.spawnSync("jj", ["workspace", "add", "--help"], {
    encoding: "utf8",
  }).stdout?.includes("--colocate") === true;

it.live.skipIf(!jjAvailable)(
  "restores a missing worktree through the colocated jj workspace path",
  () =>
    Effect.gen(function* () {
      const { fs, path, workspaceRoot, worktreePath, git, restore, thread } = yield* fixture;
      const devNull = (yield* HostProcess.isWindows) ? "NUL" : "/dev/null";
      const jj = (cwd: string, ...args: string[]) => {
        const r = NodeChildProcess.spawnSync("jj", ["--no-pager", "--color=never", ...args], {
          cwd,
          env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, JJ_CONFIG: devNull },
          encoding: "utf8",
        });
        assert.equal(r.status, 0, r.stderr);
        return r.stdout;
      };
      jj(workspaceRoot, "git", "init", "--colocate");
      jj(workspaceRoot, "new", "-m", "main wip");
      for (let i = 0; i < 2; i++) {
        if (i === 1) yield* fs.remove(worktreePath, { recursive: true });
        yield* restore.restore(thread);
        assert.equal((yield* fs.stat(path.join(worktreePath, ".jj", "repo"))).type, "File");
        assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), thread.branch);
        assert.include(jj(worktreePath, "status"), "Working copy");
      }
    }).pipe(Effect.provide(layerTest)),
);
