import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type Project, ProjectId, type TaskFolder, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorktreeRestore from "./restoreMissingWorktree.ts";
import * as TaskFolders from "./TaskFolders.ts";
import { layerTaskFoldersWithGit, taskFoldersTestProjectId } from "./TaskFolders.testkit.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";

const projectId = ProjectId.make("project:restore");

const layerWithTaskFolder = (find: TaskFolders.TaskFolders["Service"]["find"]) =>
  WorktreeRestore.layerThreadWorktreeRestore.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(GitWorkflowService.GitWorkflowService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(TaskFolders.TaskFolders)({ find, restore: () => Effect.void }),
      ),
    ),
    Layer.provideMerge(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(ServerConfig.layerTest("/repo", { prefix: "t3-restore-worktree-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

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
  const restore = yield* WorktreeRestore.ThreadWorktreeRestore;
  const thread = {
    id: ThreadId.make("restore"),
    projectId,
    worktreePath,
    branch: "feature/restore",
  };
  return { fs, path, driver, workspaceRoot, worktreePath, git, restore, thread };
});

it.live("gives the next turn a whole checkout after a worktree removal is stopped", () =>
  Effect.gen(function* () {
    const { fs, path, driver, workspaceRoot, worktreePath, git, restore, thread } = yield* fixture;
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
  }).pipe(Effect.scoped, Effect.provide(layerWithTaskFolder(() => Effect.succeed(null)))),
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
  }).pipe(Effect.provide(layerWithTaskFolder(() => Effect.succeed(null)))),
);

it.effect("puts back what a stopped removal took from a task folder's checkout", () => {
  let taskFolder: TaskFolder | null = null;
  return Effect.gen(function* () {
    const { fs, path, workspaceRoot, worktreePath, git, restore, thread } = yield* fixture;
    const checkout = path.join(worktreePath, "api");
    yield* fs.writeFileString(path.join(workspaceRoot, "tracked.txt"), "tracked\n");
    yield* git(workspaceRoot, ["add", "."]);
    yield* git(workspaceRoot, ["commit", "-m", "file"]);
    yield* git(workspaceRoot, ["worktree", "add", "-b", thread.branch, checkout]);
    const aside = `${checkout}.removing-abc123`;
    yield* fs.makeDirectory(aside);
    yield* fs.rename(path.join(checkout, "tracked.txt"), path.join(aside, "tracked.txt"));
    const adminDir = yield* git(checkout, ["rev-parse", "--absolute-git-dir"]);
    yield* fs.writeFileString(path.join(adminDir, "t3-removing"), aside);
    taskFolder = {
      root: worktreePath,
      projectId,
      anchor: path.dirname(workspaceRoot),
      projectRoot: path.dirname(workspaceRoot),
      projectPath: worktreePath,
      projectIsWorktree: false,
      repositories: [{ name: "api", repositoryPath: workspaceRoot, worktreePath: checkout }],
    };

    yield* restore.restore(thread);
    assert.equal(yield* git(checkout, ["status", "--porcelain"]), "");
    assert.isFalse(yield* fs.exists(aside));
  }).pipe(Effect.provide(layerWithTaskFolder(() => Effect.sync(() => taskFolder))));
});

const layerGitAndProject = Layer.mergeAll(
  Layer.effect(
    GitWorkflowService.GitWorkflowService,
    Effect.map(GitVcsDriver.GitVcsDriver, (git) =>
      GitWorkflowService.GitWorkflowService.of({
        createWorktree: git.createWorktree,
        listLocalBranchNames: git.listLocalBranchNames,
        pruneWorktrees: git.pruneWorktrees,
      } as GitWorkflowService.GitWorkflowService["Service"]),
    ),
  ),
  Layer.effect(
    ProjectService.ProjectService,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const project = {
        id: taskFoldersTestProjectId,
        workspaceRoot: path.join(baseDir, "project"),
      } as Project;
      return ProjectService.ProjectService.of({
        getById: () => Effect.succeedSome(project),
      } as unknown as ProjectService.ProjectService["Service"]);
    }),
  ),
);
const layerRestoreWithGit = WorktreeRestore.layerThreadWorktreeRestore.pipe(
  Layer.provide(layerGitAndProject),
);
const layerWithRealTaskFolders = layerRestoreWithGit.pipe(
  Layer.provideMerge(
    layerTaskFoldersWithGit({ workspaceRoot: "", trackedFolders: [], thread: null }),
  ),
  Layer.provideMerge(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest("/repo", { prefix: "t3-restore-worktree-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("runs setup again when a task folder's own folder is recreated", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, worktreePath, git, restore, thread } = yield* fixture;
    const store = yield* TaskFolderStore.TaskFolderStore;
    yield* git(workspaceRoot, ["branch", thread.branch]);
    yield* store.put({
      root: worktreePath,
      projectId: taskFoldersTestProjectId,
      projectRoot: workspaceRoot,
      anchor: workspaceRoot,
      projectPath: worktreePath,
      projectIsWorktree: true,
      repositories: [],
    });
    yield* restore.restore(thread);
    assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
    assert.equal((yield* restore.pendingSetup(thread))?.worktreePath, worktreePath);

    yield* restore.setupDone(worktreePath);
    yield* restore.restore(thread);
    assert.isUndefined(yield* restore.pendingSetup(thread));
  }).pipe(Effect.provide(layerWithRealTaskFolders)),
);

it.effect("leaves setup alone when only a plain task folder's repository is recreated", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, worktreePath, git, restore, thread } = yield* fixture;
    const store = yield* TaskFolderStore.TaskFolderStore;
    const api = path.join(worktreePath, "api");
    yield* git(workspaceRoot, ["branch", thread.branch]);
    yield* fs.makeDirectory(worktreePath, { recursive: true });
    yield* store.put({
      root: worktreePath,
      projectId: taskFoldersTestProjectId,
      projectRoot: path.dirname(workspaceRoot),
      anchor: path.dirname(workspaceRoot),
      projectPath: worktreePath,
      projectIsWorktree: false,
      repositories: [{ repositoryPath: workspaceRoot, worktreePath: api, name: "api" }],
    });
    yield* restore.restore(thread);
    assert.isTrue(yield* fs.exists(path.join(api, ".git")));
    assert.isUndefined(yield* restore.pendingSetup(thread));
  }).pipe(Effect.provide(layerWithRealTaskFolders)),
);

it.effect.each([
  "restart",
  "restart in a task folder",
  "setup marker write failure",
  "cancel during setup marker write",
] as const)("runs setup once in the checkout a failed post-checkout hook left (%s)", (scenario) =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, worktreePath, git, restore, thread } = yield* fixture;
    yield* git(workspaceRoot, ["branch", thread.branch]);
    const hooks = path.join(workspaceRoot, ".git", "hooks");
    const hook = path.join(hooks, "post-checkout");
    yield* fs.makeDirectory(hooks, { recursive: true });
    yield* fs.writeFileString(hook, "#!/bin/sh\nexit 1\n");
    yield* fs.chmod(hook, 0o755);
    if (scenario === "restart in a task folder") {
      yield* (yield* TaskFolderStore.TaskFolderStore).put({
        root: worktreePath,
        projectId: taskFoldersTestProjectId,
        projectRoot: workspaceRoot,
        anchor: workspaceRoot,
        projectPath: worktreePath,
        projectIsWorktree: true,
        repositories: [],
      });
    }
    if (scenario === "setup marker write failure") {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(path.join(stateDir, "pending-worktree-setup"), "not a folder");
    }
    if (scenario === "cancel during setup marker write") {
      const writing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const recreate = yield* WorktreeRestore.makeRestoreMissingWorktree((checkout) =>
        Deferred.succeed(writing, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(restore.markSetupPending(checkout)),
        ),
      ).pipe(Effect.provide(layerGitAndProject));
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

    const retry = Effect.gen(function* () {
      const service = yield* WorktreeRestore.ThreadWorktreeRestore;
      yield* service.restore(thread);
      assert.equal((yield* service.pendingSetup(thread))?.worktreePath, worktreePath);
      let setups = 0;
      const setup = service
        .setupDone(worktreePath)
        .pipe(Effect.andThen(Effect.sync(() => setups++)));
      yield* service.runSetupOnce(worktreePath, setup, { recreated: false });
      yield* service.restore(thread);
      assert.isUndefined(yield* service.pendingSetup(thread));
      yield* service.runSetupOnce(worktreePath, setup, { recreated: false });
      assert.equal(setups, 1);
    });
    // A marker that could not be written is only remembered until the server stops.
    yield* scenario === "setup marker write failure"
      ? retry
      : retry.pipe(Effect.provide(Layer.fresh(layerRestoreWithGit)));
  }).pipe(Effect.provide(layerWithRealTaskFolders)),
);

it.effect.each(["worktree", "task folder"] as const)(
  "a restore stopped after Git made the checkout leaves its setup pending (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { workspaceRoot, worktreePath, git, restore, thread } = yield* fixture;
      yield* git(workspaceRoot, ["branch", thread.branch]);
      if (scenario === "task folder") {
        yield* (yield* TaskFolderStore.TaskFolderStore).put({
          root: worktreePath,
          projectId: taskFoldersTestProjectId,
          projectRoot: workspaceRoot,
          anchor: workspaceRoot,
          projectPath: worktreePath,
          projectIsWorktree: true,
          repositories: [],
        });
      }
      const checkedOut = yield* Deferred.make<void>();
      const layerStuckGit = Layer.effect(
        GitWorkflowService.GitWorkflowService,
        Effect.map(GitWorkflowService.GitWorkflowService, (workflow) =>
          GitWorkflowService.GitWorkflowService.of({
            ...workflow,
            createWorktree: (input) =>
              workflow
                .createWorktree(input)
                .pipe(
                  Effect.andThen(Deferred.succeed(checkedOut, undefined)),
                  Effect.andThen(Effect.never),
                ),
          }),
        ),
      ).pipe(Layer.provideMerge(layerGitAndProject));
      const recreate = yield* WorktreeRestore.makeRestoreMissingWorktree(
        restore.markSetupPending,
      ).pipe(Effect.provide(layerStuckGit));
      const restoring = yield* recreate(thread).pipe(Effect.forkChild());
      yield* Deferred.await(checkedOut);
      yield* Fiber.interrupt(restoring);
      assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), thread.branch);
      assert.equal((yield* restore.pendingSetup(thread))?.worktreePath, worktreePath);
    }).pipe(Effect.provide(layerWithRealTaskFolders)),
);
