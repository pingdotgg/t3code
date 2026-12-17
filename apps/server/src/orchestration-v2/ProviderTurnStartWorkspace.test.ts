import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, GitCommandError, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { TestClock } from "effect/testing";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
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
import { makeLayerRealGit } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";

const layerProjectMetadata = ProjectEnrichmentService.layer.pipe(
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
);
const layerTaskFolders = TaskFolders.layer.pipe(
  Layer.provide(Layer.mergeAll(TaskFolderStore.layer, LayoutCommandApprovals.layer)),
  Layer.provide(ManagedPolicy.layerTest()),
);
const layerRestore = WorktreeRestore.layerThreadWorktreeRestore.pipe(
  Layer.provide(RuntimeLayer.layerProjectService.pipe(Layer.provide(layerProjectMetadata))),
  Layer.provide(layerTaskFolders),
  Layer.provideMerge(ProjectionStore.layer),
);

const makeLayerTest = (newWorktreesMainBranchOnly = false) =>
  layerRestore.pipe(
    Layer.provideMerge(ProjectStore.layer),
    Layer.provideMerge(makeLayerRealGit(newWorktreesMainBranchOnly)),
    Layer.provideMerge(ServerSettings.layerTest({ newWorktreesMainBranchOnly })),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(NodeServices.layer),
  );
const layerTest = makeLayerTest(false);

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
        "pushed-ambiguous": {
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
        "detached-no-remote": { tip: projectTip, file: "project.txt", upstream: null, base: "" },
      };
      // Reuse the workflow across turns so recovery cannot select a cached project branch.
      for (const [scenario, expected] of Object.entries(expectedTips)) {
        if (scenario === "pushed-push-remote") {
          yield* git(root, ["init", "--bare", "-b", "main", publishRoot]);
          yield* git(workspaceRoot, ["remote", "add", "publish", publishRoot]);
          yield* git(workspaceRoot, ["config", "remote.pushDefault", "publish"]);
          yield* git(workspaceRoot, ["push", "publish", `${threadTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["push", "origin", `${threadTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "--all"]);
        }
        if (scenario === "pushed-branch-push-remote") {
          yield* git(workspaceRoot, ["config", "--unset", "remote.pushDefault"]);
          yield* git(workspaceRoot, ["config", "branch.feature/restore.pushRemote", "publish"]);
          yield* git(workspaceRoot, ["push", "origin", "--delete", "feature/restore"]);
        }
        if (scenario === "pushed-ambiguous") {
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
        if (scenario === "detached-no-remote") {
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
        if (scenario === "pushed-ambiguous") {
          const ambiguous = yield* Effect.flip(restore.restore(thread));
          assert.equal(ambiguous._tag, "WorktreeRecreateError");
          assert.include(ambiguous.message, "different commits");
          assert.isFalse(yield* fileSystem.exists(worktreePath));
          yield* git(workspaceRoot, [
            "branch",
            "--track",
            "feature/restore",
            expected.upstream ?? "",
          ]);
          // Failed recreation attempts pause silent retries for a short cooldown.
          yield* TestClock.adjust("5 minutes");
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
    yield* fs.makeDirectory(path.join(worktreePath, "node_modules"), { recursive: true });
    const notes = path.join(worktreePath, "notes.md");
    yield* fs.writeFileString(notes, "keep me");
    const failed = yield* Effect.flip(restore.restore(thread));
    assert.equal(failed._tag, "WorktreeMetadataMissingError");
    assert.equal(yield* fs.readFileString(notes), "keep me");
    assert.isFalse(yield* fs.exists(path.join(worktreePath, ".git")));
    assert.isUndefined(yield* restore.takeRecreated(thread.id, { action: "peek" }));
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
        assert.equal(
          (yield* restarted.takeRecreated(thread.id, { action: "peek" }))?.worktreePath,
          worktreePath,
        );
        yield* restarted.takeRecreated(thread.id, {
          action: "clear",
          worktreePath,
          setupCompleted: true,
        });
        assert.isUndefined(yield* restarted.takeRecreated(thread.id, { action: "peek" }));
      }).pipe(Effect.provide(Layer.fresh(layerRestore)));
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "hands the checkout left by a failed post-checkout hook to the next restore for setup",
  () =>
    Effect.gen(function* () {
      const { fs, path, git, workspaceRoot, worktreePath, restore, thread } = yield* fixture;
      const hooks = path.join(workspaceRoot, ".git", "hooks");
      const hook = path.join(hooks, "post-checkout");
      yield* fs.makeDirectory(hooks, { recursive: true });
      yield* fs.writeFileString(hook, "#!/bin/sh\nexit 1\n");
      yield* fs.chmod(hook, 0o755);
      const failed = yield* Effect.flip(restore.restore(thread));
      assert.equal(failed._tag, "WorktreeRecreateError");
      assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), thread.branch);
      assert.equal(
        (yield* restore.takeRecreated(thread.id, { action: "peek" }))?.worktreePath,
        worktreePath,
      );

      const notes = path.join(worktreePath, "notes.md");
      yield* fs.writeFileString(notes, "kept in the original checkout");
      yield* Effect.gen(function* () {
        const restarted = yield* WorktreeRestore.ThreadWorktreeRestore;
        yield* restarted.restore(thread);
        assert.equal(yield* fs.readFileString(notes), "kept in the original checkout");
        assert.equal(
          (yield* restarted.takeRecreated(thread.id, { action: "peek" }))?.worktreePath,
          worktreePath,
        );
        yield* restarted.takeRecreated(thread.id, {
          action: "clear",
          worktreePath,
          setupCompleted: true,
        });
        yield* restarted.restore(thread);
        assert.isUndefined(yield* restarted.takeRecreated(thread.id, { action: "peek" }));
      }).pipe(Effect.provide(Layer.fresh(layerRestore)));
    }).pipe(Effect.provide(layerTest)),
);

it.effect("claims shared checkout setup for the thread that restored it", () =>
  Effect.gen(function* () {
    const { worktreePath, restore, thread } = yield* fixture;
    const owner = thread.id;
    const other = ThreadId.make("thread_sharing_checkout");
    yield* restore.restoreLeased(thread);
    assert.isUndefined(yield* restore.takeRecreated(other, { action: "peek" }));
    yield* restore.takeRecreated(owner, { action: "start-setup", worktreePath });
    const repeated = yield* restore
      .takeRecreated(owner, { action: "start-setup", worktreePath })
      .pipe(Effect.flip);
    assert.equal(repeated._tag, "WorktreeRecreateError");
    yield* restore.takeRecreated(owner, {
      action: "clear",
      worktreePath,
      setupCompleted: true,
    });
    assert.isUndefined(yield* restore.takeRecreated(owner, { action: "peek" }));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("retries pending submodules with the owning project's policy", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const root = path.join(baseDir, "pending-submodules");
    const worktreePath = path.join(root, "checkout");
    const cwd = path.join(root, "secondary");
    const gitDir = path.join(root, "git-admin");
    yield* fs.makeDirectory(worktreePath, { recursive: true });
    yield* fs.makeDirectory(gitDir, { recursive: true });
    yield* fs.writeFileString(path.join(worktreePath, ".git"), `gitdir: ${gitDir}\n`);
    const mark = path.join(gitDir, "t3-submodules-pending");
    yield* fs.writeFileString(mark, "");
    const projectId = yield* registerProject(root);
    const failure = new GitCommandError({
      operation: "test.submodule",
      command: "git submodule update",
      cwd,
      detail: "The submodule is temporarily unavailable.",
    });
    const updateCalls: Array<{
      readonly cwd: string;
      readonly worktreePath: string;
      readonly projectId?: ProjectId;
    }> = [];
    const layerSubmoduleRetry = WorktreeRestore.layerThreadWorktreeRestore.pipe(
      Layer.provide(RuntimeLayer.layerProjectService.pipe(Layer.provide(layerProjectMetadata))),
      Layer.provide(
        Layer.effect(
          TaskFolders.TaskFolders,
          Effect.map(TaskFolders.TaskFolders, (base) => ({
            ...base,
            find: () =>
              Effect.succeed({
                root,
                projectId,
                projectRoot: root,
                anchor: root,
                projectPath: root,
                projectIsWorktree: false,
                repositories: [{ repositoryPath: cwd, worktreePath, name: "secondary" }],
              }),
            restore: () => Effect.succeed(false),
          })),
        ).pipe(Layer.provide(layerTaskFolders)),
      ),
      Layer.provide(
        Layer.effect(
          GitWorkflow.GitWorkflowService,
          Effect.map(GitWorkflow.GitWorkflowService, (base) => ({
            ...base,
            updateWorktreeSubmodules: (args) => {
              updateCalls.push(args);
              return updateCalls.length === 1 ? Effect.fail(failure) : Effect.void;
            },
          })),
        ),
      ),
      Layer.provide(ProjectionStore.layer),
    );
    yield* Effect.gen(function* () {
      const { restore } = yield* WorktreeRestore.ThreadWorktreeRestore;
      const thread = {
        id: ThreadId.make("thread_pending_submodules"),
        projectId,
        worktreePath,
        branch: "topic",
      };
      assert.equal((yield* Effect.flip(restore(thread)))._tag, "WorktreeRecreateError");
      assert.isTrue(yield* fs.exists(mark));
      yield* restore(thread);
      assert.isFalse(yield* fs.exists(mark));
      assert.deepEqual(updateCalls, [
        { cwd, worktreePath, projectId },
        { cwd, worktreePath, projectId },
      ]);
    }).pipe(Effect.provide(Layer.fresh(layerSubmoduleRetry)));
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "cools down repeated missing worktree recreation failures until the cooldown expires",
  () =>
    Effect.gen(function* () {
      const { fs, path, workspaceRoot, worktreePath, thread } = yield* fixture;
      let createCalls = 0;
      let failRecreation = true;
      const layerRecreateFailure = WorktreeRestore.layerThreadWorktreeRestore.pipe(
        Layer.provide(RuntimeLayer.layerProjectService.pipe(Layer.provide(layerProjectMetadata))),
        Layer.provide(layerTaskFolders),
        Layer.provide(
          Layer.effect(
            GitWorkflow.GitWorkflowService,
            Effect.map(GitWorkflow.GitWorkflowService, (base) => ({
              ...base,
              createWorktree: (input, options) => {
                createCalls += 1;
                return failRecreation
                  ? Effect.fail(
                      new GitCommandError({
                        operation: "test.recreate",
                        command: "git worktree add",
                        cwd: input.cwd,
                        detail: "The worktree could not be recreated.",
                      }),
                    )
                  : base.createWorktree(input, options);
              },
            })),
          ),
        ),
        Layer.provideMerge(ProjectionStore.layer),
      );
      yield* Effect.gen(function* () {
        const { restore } = yield* WorktreeRestore.ThreadWorktreeRestore;
        const failed = yield* Effect.flip(restore(thread));
        assert.equal(failed._tag, "WorktreeRecreateError");
        assert.equal(createCalls, 1);
        assert.isFalse(yield* fs.exists(worktreePath));

        // A repeated restore inside the cooldown is a silent no-op instead of another failed attempt.
        yield* restore(thread);
        assert.equal(createCalls, 1);

        // A directory appearing at the checkout path clears the cooldown.
        yield* fs.makeDirectory(worktreePath, { recursive: true });
        yield* fs.writeFileString(path.join(worktreePath, "notes.md"), "keep");
        const metadataMissing = yield* Effect.flip(restore(thread));
        assert.equal(metadataMissing._tag, "WorktreeMetadataMissingError");
        yield* fs.remove(worktreePath, { recursive: true });
        const retried = yield* Effect.flip(restore(thread));
        assert.equal(retried._tag, "WorktreeRecreateError");
        assert.equal(createCalls, 2);

        // The cooldown expires after five minutes, and the next attempt runs again.
        yield* TestClock.adjust("5 minutes");
        failRecreation = false;
        yield* restore(thread);
        assert.equal(createCalls, 3);
        assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
      }).pipe(Effect.provide(Layer.fresh(layerRecreateFailure)));
      assert.isTrue(yield* fs.exists(path.join(workspaceRoot, ".git")));
    }).pipe(Effect.provide(layerTest)),
);

it.effect("records task-folder recreation only when a checkout was missing", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir, stateDir, worktreesDir } = yield* ServerConfig.ServerConfig;
    const workspaceRoot = path.join(baseDir, "task-folder-project");
    yield* fileSystem.makeDirectory(workspaceRoot, { recursive: true });
    const projectId = yield* registerProject(workspaceRoot);
    const worktreeA = path.join(worktreesDir, "project", "feature-restore-a");
    const worktreeB = path.join(worktreesDir, "project", "feature-restore-b");
    const missingPaths = new Set([worktreeA, worktreeB]);
    let failProjectReads = 0;

    const buildRestoreLayer = (customFs?: FileSystem.FileSystem) => {
      const baseProjectService = RuntimeLayer.layerProjectService.pipe(
        Layer.provide(layerProjectMetadata),
      );
      const customProjectService = Layer.effect(
        ProjectService.ProjectService,
        Effect.map(ProjectService.ProjectService, (base) => ({
          ...base,
          getById: (id, options) =>
            Effect.suspend(() => {
              if (failProjectReads > 0) {
                failProjectReads -= 1;
                return Effect.fail(
                  new ProjectService.ProjectOperationError({
                    operation: "read-project",
                    projectId: id,
                    cause: new Error("transient project read error"),
                  }),
                );
              }
              return base.getById(id, options);
            }),
        })),
      ).pipe(Layer.provide(baseProjectService));
      const customTaskFolders = Layer.effect(
        TaskFolders.TaskFolders,
        Effect.map(TaskFolders.TaskFolders, (base) => ({
          ...base,
          find: (target) =>
            Effect.succeed({
              root: path.join(worktreesDir, "project"),
              projectId,
              projectRoot: workspaceRoot,
              anchor: baseDir,
              projectPath: target,
              projectIsWorktree: true,
              repositories: [],
            }),
          restore: ({ taskFolder, beforeRecreate }) =>
            Effect.gen(function* () {
              if (!missingPaths.has(taskFolder.projectPath)) return false;
              if (beforeRecreate !== undefined) yield* beforeRecreate();
              missingPaths.delete(taskFolder.projectPath);
              return true;
            }),
        })),
      ).pipe(Layer.provide(layerTaskFolders));
      const baseRestore = WorktreeRestore.layerThreadWorktreeRestore.pipe(
        Layer.provide(customProjectService),
        Layer.provide(customTaskFolders),
        Layer.provide(ProjectionStore.layer),
      );
      return customFs === undefined
        ? baseRestore
        : baseRestore.pipe(Layer.provide(Layer.succeed(FileSystem.FileSystem, customFs)));
    };

    const threadA = {
      id: ThreadId.make("thread_task_folder_restore_a"),
      projectId,
      worktreePath: worktreeA,
      branch: "feature/restore-a",
    };
    const threadB = {
      id: ThreadId.make("thread_task_folder_restore_b"),
      projectId,
      worktreePath: worktreeB,
      branch: "feature/restore-b",
    };

    // Project lookup and pending-setup persistence run BEFORE taskFolders.restore mutates disk.
    failProjectReads = 1;
    const failed = yield* Effect.gen(function* () {
      const { restore } = yield* WorktreeRestore.ThreadWorktreeRestore;
      return yield* Effect.flip(restore(threadA));
    }).pipe(Effect.provide(Layer.fresh(buildRestoreLayer())));
    assert.equal(failed._tag, "WorktreeRecreateError");
    assert.isTrue(missingPaths.has(worktreeA));

    const failingWriteFs = FileSystem.FileSystem.of({
      ...fileSystem,
      makeTempDirectory: () =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "makeTempDirectory",
            pathOrDescriptor: stateDir,
          }),
        ),
    });
    const writeFailed = yield* Effect.gen(function* () {
      const { restore } = yield* WorktreeRestore.ThreadWorktreeRestore;
      return yield* Effect.flip(restore(threadA));
    }).pipe(Effect.provide(Layer.fresh(buildRestoreLayer(failingWriteFs))));
    assert.equal(writeFailed._tag, "WorktreeRecreateError");
    assert.isTrue(missingPaths.has(worktreeA));

    // Concurrent restores serialize updates to recreated-worktree-setup.json.
    yield* Effect.gen(function* () {
      const { restore } = yield* WorktreeRestore.ThreadWorktreeRestore;
      yield* Effect.all([restore(threadA), restore(threadB)], { concurrency: "unbounded" });
    }).pipe(Effect.provide(Layer.fresh(buildRestoreLayer())));

    // Across restart: peek keeps the persisted record until clear; project read failures surface.
    failProjectReads = 1;
    yield* Effect.gen(function* () {
      const { takeRecreated } = yield* WorktreeRestore.ThreadWorktreeRestore;
      const readFailed = yield* Effect.flip(takeRecreated(threadA.id, { action: "peek" }));
      assert.equal(readFailed._tag, "WorktreeRecreateError");
      assert.equal((yield* takeRecreated(threadA.id, { action: "peek" }))?.worktreePath, worktreeA);
      assert.equal((yield* takeRecreated(threadB.id, { action: "peek" }))?.worktreePath, worktreeB);
    }).pipe(Effect.provide(Layer.fresh(buildRestoreLayer())));

    const pendingFile = path.join(stateDir, "recreated-worktree-setup.json");
    const failingRemoveFs = FileSystem.FileSystem.of({
      ...fileSystem,
      remove: () =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "remove",
            pathOrDescriptor: pendingFile,
          }),
        ),
    });
    yield* Effect.gen(function* () {
      const { takeRecreated, restore } = yield* WorktreeRestore.ThreadWorktreeRestore;
      assert.equal((yield* takeRecreated(threadA.id, { action: "peek" }))?.worktreePath, worktreeA);
      yield* takeRecreated(threadA.id, { action: "clear", worktreePath: worktreeA });
      assert.isUndefined(yield* takeRecreated(threadA.id, { action: "peek" }));
      assert.equal((yield* takeRecreated(threadB.id, { action: "peek" }))?.worktreePath, worktreeB);
      yield* restore(threadA);
      assert.isUndefined(yield* takeRecreated(threadA.id, { action: "peek" }));
    }).pipe(Effect.provide(Layer.fresh(buildRestoreLayer())));

    yield* Effect.gen(function* () {
      const { takeRecreated } = yield* WorktreeRestore.ThreadWorktreeRestore;
      yield* takeRecreated(threadB.id, { action: "start-setup", worktreePath: worktreeB });
    }).pipe(Effect.provide(Layer.fresh(buildRestoreLayer())));

    const completionWriteFailed = yield* Effect.gen(function* () {
      const { takeRecreated } = yield* WorktreeRestore.ThreadWorktreeRestore;
      return yield* Effect.flip(
        takeRecreated(threadB.id, {
          action: "clear",
          worktreePath: worktreeB,
          setupCompleted: true,
        }),
      );
    }).pipe(
      Effect.provide(
        Layer.fresh(
          buildRestoreLayer(
            FileSystem.FileSystem.of({
              ...fileSystem,
              rename: (source, target) =>
                target === pendingFile
                  ? Effect.fail(
                      PlatformError.systemError({
                        _tag: "PermissionDenied",
                        module: "FileSystem",
                        method: "rename",
                        pathOrDescriptor: target,
                      }),
                    )
                  : fileSystem.rename(source, target),
            }),
          ),
        ),
      ),
    );
    assert.equal(completionWriteFailed._tag, "WorktreeRecreateError");

    yield* Effect.gen(function* () {
      const { takeRecreated } = yield* WorktreeRestore.ThreadWorktreeRestore;
      const retry = yield* Effect.flip(
        takeRecreated(threadB.id, { action: "start-setup", worktreePath: worktreeB }),
      );
      assert.include(retry.message, "Verify or finish setup manually");
      assert.include(retry.message, threadB.id);
      assert.include(retry.message, pendingFile);
    }).pipe(Effect.provide(Layer.fresh(buildRestoreLayer())));

    const clearFailed = yield* Effect.gen(function* () {
      const { takeRecreated } = yield* WorktreeRestore.ThreadWorktreeRestore;
      return yield* Effect.flip(
        takeRecreated(threadB.id, {
          action: "clear",
          worktreePath: worktreeB,
          setupCompleted: true,
        }),
      );
    }).pipe(Effect.provide(Layer.fresh(buildRestoreLayer(failingRemoveFs))));
    assert.equal(clearFailed._tag, "WorktreeRecreateError");

    yield* Effect.gen(function* () {
      const { takeRecreated } = yield* WorktreeRestore.ThreadWorktreeRestore;
      const completed = yield* takeRecreated(threadB.id);
      assert.equal(completed?.worktreePath, worktreeB);
      assert.isTrue(completed?.setupCompleted);
      assert.isUndefined(yield* takeRecreated(threadB.id));
    }).pipe(Effect.provide(Layer.fresh(buildRestoreLayer())));
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "recovers the thread branch tip, recreates deleted branches from main, and requires an available base",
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
      const mainTip = yield* git(workspaceRoot, ["rev-parse", "HEAD"]);
      yield* git(workspaceRoot, ["worktree", "add", "-b", "feature/restore", worktreePath]);
      yield* fileSystem.writeFileString(path.join(worktreePath, "thread.txt"), "thread work");
      yield* git(worktreePath, ["add", "."]);
      yield* git(worktreePath, ["commit", "-m", "thread tip"]);
      const threadTip = yield* git(worktreePath, ["rev-parse", "HEAD"]);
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

      let expectedBase = mainTip;
      for (const scenario of [
        "retained",
        "leftover",
        "deleted",
        "remote-merged",
        "detached",
        "remote-missing",
        "remote-unreachable",
        "detached-without-main",
      ] as const) {
        if (scenario !== "detached-without-main") {
          yield* fileSystem.remove(worktreePath, { recursive: true });
          if (scenario !== "retained" && scenario !== "leftover") {
            yield* git(workspaceRoot, ["worktree", "prune"]);
            yield* git(workspaceRoot, ["branch", "-D", "feature/restore"]);
          }
        }
        if (scenario === "detached" || scenario === "detached-without-main") {
          yield* git(workspaceRoot, ["switch", "--detach"]);
          assert.equal(yield* git(workspaceRoot, ["branch", "--show-current"]), "");
        }
        if (scenario === "remote-merged") {
          const remote = path.join(root, "remote.git");
          yield* git(workspaceRoot, ["init", "--bare", remote]);
          yield* git(workspaceRoot, ["remote", "add", "origin", remote]);
          yield* git(workspaceRoot, [
            "push",
            "origin",
            "refs/heads/project-current:refs/heads/main",
          ]);
          expectedBase = projectTip;
        }
        if (scenario === "remote-missing") {
          yield* git(path.join(root, "remote.git"), [
            "--git-dir=.",
            "update-ref",
            "-d",
            "refs/heads/main",
          ]);
          expectedBase = mainTip;
        }
        if (scenario === "remote-unreachable") {
          yield* git(workspaceRoot, [
            "remote",
            "set-url",
            "origin",
            path.join(root, "missing-remote.git"),
          ]);
        }
        if (scenario === "detached-without-main") {
          yield* git(workspaceRoot, ["branch", "-D", "main"]);
          yield* git(workspaceRoot, ["remote", "remove", "origin"]);
        }
        if (scenario === "leftover") {
          yield* fileSystem.makeDirectory(worktreePath, { recursive: true });
          yield* fileSystem.writeFileString(path.join(worktreePath, "notes.txt"), "keep");
        }

        if (scenario === "leftover") {
          const failed = yield* Effect.flip(restore.restore(thread));
          assert.equal(failed._tag, "WorktreeMetadataMissingError");
          assert.equal(
            yield* fileSystem.readFileString(path.join(worktreePath, "notes.txt")),
            "keep",
          );
        } else if (scenario === "detached-without-main" || scenario === "remote-unreachable") {
          const failed = yield* Effect.flip(restore.restore(thread));
          assert.equal(
            failed._tag,
            scenario === "detached-without-main"
              ? "WorktreeRecreateNoBaseError"
              : "WorktreeRecreateError",
          );
          assert.isFalse(yield* fileSystem.exists(worktreePath));
          assert.equal(yield* git(workspaceRoot, ["branch", "--list", "feature/restore"]), "");
          // Let the failed-recreation cooldown expire before the next scenario retries.
          yield* TestClock.adjust("5 minutes");
        } else {
          yield* restore.restore(thread);
          assert.equal(
            yield* git(worktreePath, ["branch", "--show-current"]),
            "feature/restore",
            scenario,
          );
          assert.equal(
            yield* git(worktreePath, ["rev-parse", "HEAD"]),
            scenario === "retained" ? threadTip : expectedBase,
            scenario,
          );
          assert.equal(
            yield* fileSystem.exists(path.join(worktreePath, "thread.txt")),
            scenario === "retained",
            scenario,
          );
        }
      }
    }).pipe(Effect.provide(makeLayerTest(true))),
);
