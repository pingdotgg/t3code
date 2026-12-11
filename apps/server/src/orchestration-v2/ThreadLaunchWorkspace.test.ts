import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, ProjectId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
  taskFoldersTestProjectId,
} from "../workspace/TaskFolders.testkit.ts";
import { Provider, Story, Thread } from "./story/Story.ts";
import * as ThreadEntry from "./story/ThreadEntryFixture.ts";

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-launch-workspace-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const gitWith =
  (driver: GitVcsDriver.GitVcsDriver["Service"]) =>
  (cwd: string, ...args: ReadonlyArray<string>) =>
    driver
      .execute({ operation: "launch-workspace-test", cwd, args })
      .pipe(Effect.map((result) => result.stdout.trim()));

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  GitVcsDriver.GitVcsDriver.use((driver) => gitWith(driver)(cwd, ...args));

const initRepository = Effect.fn("initRepository")(function* (cwd: string, branch = "main") {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.makeDirectory(cwd, { recursive: true });
  yield* git(cwd, "init", "-b", branch);
  yield* git(cwd, "config", "user.name", "Launch");
  yield* git(cwd, "config", "user.email", "launch@example.test");
  yield* git(cwd, "commit", "--allow-empty", "-m", "initial");
});

const preparationSettled = (entry: ReturnType<typeof ThreadEntry.make>, threadId: ThreadId) =>
  entry.awaitEvent(threadId, "preparation releases or fails the run", ThreadEntry.preparationEnded);

describe("launch workspaces in real repositories", () => {
  it.effect("checks out a fetched remote base and compares the new branch against it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const run = gitWith(driver);
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "launch-remote-" });
      const cwd = `${directory}/repo`;
      const remote = `${directory}/remote.git`;
      const worktreePath = `${directory}/worktree`;
      yield* initRepository(cwd, "stable");
      const localHead = yield* git(cwd, "rev-parse", "HEAD");
      yield* git(cwd, "init", "--bare", remote);
      yield* git(cwd, "remote", "add", "upstream", remote);
      yield* git(cwd, "push", "-u", "upstream", "stable:release");
      yield* git(cwd, "commit", "--allow-empty", "-m", "remote advance");
      yield* git(cwd, "push", "upstream", "stable:release");
      const remoteHead = yield* git(cwd, "rev-parse", "HEAD");
      // The checkout lags its remote and has not fetched it.
      yield* git(cwd, "reset", "--hard", localHead);
      yield* git(cwd, "update-ref", "-d", "refs/remotes/upstream/release");

      const projectId = ProjectId.make("project:launch-remote");
      const entry = ThreadEntry.make({
        projects: [{ id: projectId, workspaceRoot: cwd }],
        git: () => ({
          hasCommit: ({ refName }) =>
            driver
              .execute({
                operation: "launch-workspace-test",
                cwd,
                args: ["rev-parse", "--verify", `${refName}^{commit}`],
              })
              .pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              ),
          resolveWorktreeBaseRemote: (input) => driver.resolveWorktreeBaseRemote({ ...input, cwd }),
          hasRefNamed: () => Effect.succeed(false),
          listLocalBranchNames: () => driver.listLocalBranchNames(cwd),
          fetchWorktreeBaseCommit: (input) => driver.fetchWorktreeBaseCommit({ ...input, cwd }),
          createWorktree: (input, options) =>
            driver.createWorktree({ ...input, cwd, path: worktreePath }, options),
        }),
        setup: (gates) => () => gates.reach("setup").pipe(Effect.as({ status: "no-script" })),
      });
      const story = Story.make({ name: "launch-remote" });
      const thread = Thread.ref("launch-remote");
      yield* Effect.forEach(["stable", "upstream/release"], (baseRef) => {
        const workspace = {
          type: "worktree",
          baseRef,
          branch: "feature",
          startFromOrigin: true,
        } as const;
        return story(
          entry.step(`launch from ${baseRef}`, (world) =>
            world.launches.checkWorktreeBase({ projectId, workspaceStrategy: workspace }).pipe(
              Effect.andThen(
                world.launches.launch(
                  ThreadEntry.launchInput({
                    command: "launch-remote",
                    thread,
                    projectId,
                    workspace,
                  }),
                ),
              ),
            ),
          ),
          entry.reached("setup"),
          entry.step("the worktree starts at the fetched commit", (world) =>
            Effect.gen(function* () {
              const { thread: shell } = yield* world.threads.getThreadProjection(thread);
              assert.equal(shell.worktreePath, worktreePath);
              assert.equal(yield* run(worktreePath, "rev-parse", "HEAD"), remoteHead);
              const preview = yield* driver.getReviewDiffPreview({ cwd: worktreePath });
              const comparison = preview.sources.find((source) => source.kind === "branch-range");
              assert.isDefined(comparison);
              assert.equal(
                yield* run(worktreePath, "rev-parse", `${comparison.baseRef}^{commit}`),
                remoteHead,
              );
            }),
          ),
          entry.step("clean up the worktree", () =>
            run(cwd, "worktree", "remove", "--force", worktreePath).pipe(
              Effect.andThen(run(cwd, "branch", "-D", "feature")),
            ),
          ),
        );
      });
    }).pipe(Effect.provide(layerGit), Effect.scoped),
  );

  it.effect("refuses branches that exist or collide, unless the launch was accepted", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "launch-branches-" });
      const cwd = `${directory}/repo`;
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      yield* initRepository(cwd);
      yield* git(cwd, "branch", "feature/idle");
      yield* git(cwd, "branch", temporaryBranch);
      yield* git(cwd, "branch", "werkstatt");
      // Resolves as `refs/heads/feature/tagged` although no such branch exists.
      yield* git(cwd, "tag", "refs/heads/feature/tagged");
      yield* git(cwd, "worktree", "add", "-b", "feature/taken", `${directory}/taken`);

      const projectId = ProjectId.make("project:launch-branches");
      const entry = ThreadEntry.make({
        projects: [{ id: projectId, workspaceRoot: cwd }],
        git: () => ({
          hasCommit: ({ refName }) =>
            driver
              .execute({
                operation: "launch-workspace-test",
                cwd,
                args: ["rev-parse", "--verify", `${refName}^{commit}`],
              })
              .pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              ),
          listLocalBranchNames: () => driver.listLocalBranchNames(cwd),
        }),
      });
      const commandId = CommandId.make("launch-branches:accepted");
      const check = (world: ThreadEntry.EntryWorld, branch: string, baseRef = "main") =>
        world.launches
          .checkWorktreeBase({
            commandId,
            projectId,
            workspaceStrategy: { type: "worktree", baseRef, branch },
          })
          .pipe(
            Effect.match({
              onSuccess: () => [branch, "accepted"],
              onFailure: (error) => [branch, error._tag],
            }),
          );
      yield* Story.make({ name: "launch-branches" })(
        entry.step("check requested branches", (world) =>
          Effect.gen(function* () {
            assert.deepEqual(
              yield* Effect.forEach(
                [
                  "feature/idle",
                  "feature/taken",
                  temporaryBranch,
                  "feature/fresh",
                  "feature/tagged",
                  "werkstatt/baseline",
                  "werkstatt-baseline",
                ],
                (branch) => check(world, branch),
              ),
              [
                ["feature/idle", "ThreadLaunchBranchExistsError"],
                ["feature/taken", "ThreadLaunchBranchExistsError"],
                [temporaryBranch, "ThreadLaunchBranchExistsError"],
                ["feature/fresh", "accepted"],
                ["feature/tagged", "accepted"],
                ["werkstatt/baseline", "ThreadLaunchBranchConflictError"],
                ["werkstatt-baseline", "accepted"],
              ],
            );
            // A `:/text` base skips the base check but not the branch check.
            assert.deepEqual(yield* check(world, "feature/taken", ":/initial"), [
              "feature/taken",
              "ThreadLaunchBranchExistsError",
            ]);
            assert.deepEqual(yield* check(world, "feature/missing", "t3/renamed"), [
              "feature/missing",
              "ThreadLaunchBaseRefError",
            ]);
          }),
        ),
        // Once the launch is accepted, its retry replays instead of failing the check.
        entry.step("an accepted launch replays its check", (world) =>
          world.launches
            .launch(
              ThreadEntry.launchInput({
                command: commandId,
                thread: Thread.ref("launch-branches"),
                projectId,
                workspace: { type: "worktree", baseRef: "main", branch: "werkstatt/baseline" },
              }),
            )
            .pipe(
              Effect.andThen(check(world, "werkstatt/baseline")),
              Effect.map((result) => assert.deepEqual(result, ["werkstatt/baseline", "accepted"])),
            ),
        ),
        entry.step("the accepted launch finishes its worktree", (world) =>
          world.tracker.stream(Thread.ref("launch-branches")).pipe(
            Stream.filter((setup) => setup?.phase === "done"),
            Stream.runHead,
          ),
        ),
      );
    }).pipe(Effect.provide(layerGit), Effect.scoped),
  );
});

/** A project folder that is not a repository, holding two that are, as one task folder. */
const withTaskFolders = <A, E>(
  test: (context: {
    readonly taskFolders: TaskFolders.TaskFolders["Service"];
    readonly layerTaskFolders: Layer.Layer<TaskFolders.TaskFolders>;
    readonly repositories: ReadonlyArray<string>;
    readonly shop: string;
    readonly ran: string;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | GitVcsDriver.GitVcsDriver>,
  layout?: (paths: { readonly shop: string; readonly ran: string }) => string,
) => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-folders-" }),
    );
    const shop = path.join(directory, "shop");
    const ran = path.join(directory, "ran");
    yield* fileSystem.makeDirectory(shop);
    state.workspaceRoot = shop;
    if (layout === undefined) {
      const repositories = [path.join(shop, "api"), path.join(shop, "web")];
      for (const folder of repositories) {
        yield* initRepository(folder);
      }
      state.trackedFolders = repositories.map((folder) => ({
        path: folder,
        name: path.basename(folder),
      }));
    } else {
      yield* initRepository(shop);
      yield* fileSystem.writeFileString(
        path.join(shop, "t3.json"),
        JSON.stringify({
          worktreeLayout: { create: layout({ shop, ran }) },
        }),
      );
    }
    return yield* Effect.gen(function* () {
      if (layout !== undefined) yield* approveLayoutCommands;
      // The one service the approval was recorded with, not a second one with its own records.
      const taskFolders = yield* TaskFolders.TaskFolders;
      return yield* test({
        taskFolders,
        layerTaskFolders: Layer.succeed(TaskFolders.TaskFolders, taskFolders),
        repositories: state.trackedFolders.map((folder) => folder.path),
        shop,
        ran,
      });
    }).pipe(
      Effect.provide(layerTaskFoldersWithGit(state).pipe(Layer.provide(layerGit), Layer.orDie)),
    );
  }).pipe(Effect.provide(layerGit), Effect.scoped);
};

const forkSideChat = (world: ThreadEntry.EntryWorld, source: ThreadId, target: ThreadId) =>
  world.threads.dispatch({
    type: "thread.fork",
    commandId: CommandId.make(`fork:${target}`),
    sourceThreadId: source,
    targetThreadId: target,
    sourcePoint: { type: "latest_stable" },
    sideChat: true,
    createdBy: "user",
    creationSource: "web",
  });

describe("task folders", () => {
  const projectId = taskFoldersTestProjectId;
  const story = Story.make({ name: "launch-task-folders" });
  const parent = Thread.ref("task-folder");
  const blockParentSetup: ThreadEntry.EntryBoundary["setup"] = (gates) => (input) =>
    input.threadId === parent
      ? gates.reach("setup").pipe(Effect.andThen(Effect.never))
      : Effect.succeed({ status: "no-script" });
  const launchParent = (entry: ReturnType<typeof ThreadEntry.make>) =>
    entry.step("launch into a task folder", (world) =>
      world.launches.launch(
        ThreadEntry.launchInput({
          command: "launch:task-folder",
          thread: parent,
          projectId,
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/launch" },
        }),
      ),
    );

  it.effect("cancelling setup removes the task folder and refuses side chats meanwhile", () =>
    withTaskFolders(({ taskFolders, layerTaskFolders, repositories, shop }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const run = gitWith(yield* GitVcsDriver.GitVcsDriver);
        const entry = ThreadEntry.make({
          projects: [{ id: projectId, workspaceRoot: shop }],
          taskFolders: layerTaskFolders,
          setup: blockParentSetup,
        });
        yield* story(
          launchParent(entry),
          entry.reached("setup"),
          entry.step("each repository is checked out on the new branch", (world) =>
            Effect.gen(function* () {
              const { thread, runs } = yield* world.threads.getThreadProjection(parent);
              assert.equal(runs[0]?.status, "preparing");
              assert.equal(thread.branch, "feature/launch");
              const folder = yield* taskFolders.find(thread.worktreePath ?? "");
              assert.isNotNull(folder);
              assert.equal(thread.worktreePath, folder?.projectPath);
              assert.sameMembers(
                (folder?.repositories ?? []).map((repository) => repository.repositoryPath),
                [...repositories],
              );
              for (const repository of folder?.repositories ?? []) {
                assert.equal(
                  yield* run(repository.worktreePath, "symbolic-ref", "--short", "HEAD"),
                  "feature/launch",
                );
              }
              const setup = yield* world.tracker.get(parent);
              assert.deepEqual(
                setup?.stages.map((stage) => [stage.id, stage.status]),
                [
                  ["fetch", "skipped"],
                  ["checkout", "done"],
                  ["submodules", "skipped"],
                  ["setup-script", "running"],
                  ["agent", "pending"],
                ],
              );
            }),
          ),
          entry.step("a side chat cannot share the folder during setup", (world) =>
            forkSideChat(world, parent, Thread.ref("task-folder-side")).pipe(
              ThreadEntry.failureOf,
              Effect.map((error) => assert.equal(error._tag, "OrchestratorDispatchError")),
            ),
          ),
          entry.step("cancelling setup removes the folder and its branches", (world) =>
            Effect.gen(function* () {
              const before = yield* world.threads.getThreadProjection(parent);
              const root = (yield* taskFolders.find(before.thread.worktreePath ?? ""))?.root ?? "";
              assert.isTrue(yield* world.tracker.cancel(parent));
              const after = yield* world.threads.getThreadProjection(parent);
              assert.isNull(after.thread.worktreePath);
              assert.isNull(yield* taskFolders.find(root));
              assert.isFalse(yield* fileSystem.exists(root));
              for (const folder of repositories) {
                assert.equal(yield* run(folder, "branch", "--list", "feature/launch"), "");
                assert.notInclude(yield* run(folder, "worktree", "list", "--porcelain"), root);
              }
            }),
          ),
          Story.runs(parent, ["failed"]),
        );
      }),
    ),
  );

  it.effect("cancelling setup keeps a checkout another thread works in", () =>
    withTaskFolders(({ taskFolders, layerTaskFolders, shop }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const shared = Thread.ref("task-folder-shared");
        const entry = ThreadEntry.make({
          projects: [{ id: projectId, workspaceRoot: shop }],
          taskFolders: layerTaskFolders,
          setup: blockParentSetup,
        });
        yield* story(
          launchParent(entry),
          entry.reached("setup"),
          entry.step(
            "another thread adopts a checkout, edits it, then setup is cancelled",
            (world) =>
              Effect.gen(function* () {
                const { thread } = yield* world.threads.getThreadProjection(parent);
                const folder = yield* taskFolders.find(thread.worktreePath ?? "");
                const checkout = folder?.repositories[0]?.worktreePath ?? "";
                yield* world.launches.launch(
                  ThreadEntry.launchInput({
                    command: "launch:shared-checkout",
                    thread: shared,
                    projectId,
                    workspace: { type: "existing_worktree", worktreePath: checkout },
                  }),
                );
                const sentinel = `${checkout}/sentinel.txt`;
                yield* fileSystem.writeFileString(sentinel, "edit");
                assert.isTrue(yield* world.tracker.cancel(parent));
                assert.equal(yield* fileSystem.readFileString(sentinel), "edit");
                assert.equal((yield* taskFolders.find(folder?.root ?? ""))?.root, folder?.root);
                const after = yield* world.threads.getThreadProjection(parent);
                assert.equal(after.thread.worktreePath, folder?.projectPath);
              }),
          ),
          entry.step("a side chat can still use the kept folder", (world) =>
            Effect.gen(function* () {
              const side = Thread.ref("task-folder-kept-side");
              yield* forkSideChat(world, parent, side);
              const before = yield* world.threads.getThreadProjection(parent);
              const after = yield* world.threads.getThreadProjection(side);
              assert.equal(after.thread.worktreePath, before.thread.worktreePath);
            }),
          ),
        );
      }),
    ),
  );

  it.effect(
    "runs a project's layout command only for a launch with full access, also on retry",
    () =>
      withTaskFolders(
        ({ layerTaskFolders, shop, ran: ranPath }) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            const ran = fileSystem.readFileString(ranPath).pipe(Effect.orElseSucceed(() => ""));
            const entry = ThreadEntry.make({
              projects: [{ id: projectId, workspaceRoot: shop }],
              taskFolders: layerTaskFolders,
            });
            const launch = (name: string, access: "full-access" | "auto-accept-edits") =>
              entry.step(`a ${access} link launches`, (world) =>
                world.launches.launch({
                  ...ThreadEntry.launchInput({
                    command: `launch:${name}`,
                    thread: Thread.ref(name),
                    projectId,
                    message: "Start",
                    workspace: { type: "worktree", baseRef: "main", branch: `feature/${name}` },
                  }),
                  createdBy: "agent",
                  creationSource: "mcp",
                  linkOrigin: { sessionId: "mcp-session:linked", label: "Linked laptop", access },
                }),
              );
            const limited = Thread.ref("layout-limited");
            const full = Thread.ref("layout-full");
            yield* story(
              launch("layout-limited", "auto-accept-edits"),
              preparationSettled(entry, limited),
              Story.runs(limited, ["failed"]),
              entry.step("the layout command did not run", () =>
                ran.pipe(Effect.map((output) => assert.equal(output, ""))),
              ),
              // Preparing the same run again reads the link from the thread, not from a request.
              entry.step("retry the limited launch", (world) =>
                ThreadEntry.runOf(world, limited, 0).pipe(
                  Effect.flatMap((run) =>
                    world.launches.retryPreparation({
                      commandId: CommandId.make("layout-limited:retry"),
                      threadId: limited,
                      runId: run.id,
                    }),
                  ),
                ),
              ),
              entry.awaitEvent(
                limited,
                "the retry fails again",
                (stored) =>
                  stored.commandId !== null &&
                  stored.commandId.startsWith("layout-limited:retry") &&
                  ThreadEntry.preparationEnded(stored),
              ),
              entry.step("the layout command still did not run", () =>
                ran.pipe(Effect.map((output) => assert.equal(output, ""))),
              ),
              launch("layout-full", "full-access"),
              preparationSettled(entry, full),
              entry.step("the layout command ran once", () =>
                ran.pipe(Effect.map((output) => assert.equal(output, "create\n"))),
              ),
              Story.turnStarts(full, /Start/),
              Story.emit(Provider.turnCompleted(full)),
            );
          }),
        ({ ran }) =>
          `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
      ),
  );
});
