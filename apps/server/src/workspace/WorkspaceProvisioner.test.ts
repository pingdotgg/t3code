import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as WorkspaceCleanup from "./WorkspaceCleanup.ts";
import { assert, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  GitCommandError,
  ProjectId,
  ThreadId,
  WorkspaceRootId,
  type ProjectWorkspaceRoot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceRepositoryResolver from "./WorkspaceRepositoryResolver.ts";
import * as WorkspaceProvisioner from "./WorkspaceProvisioner.ts";

const infrastructure = Layer.mergeAll(
  WorktreeSetupTracker.layer,
  Layer.mock(TerminalManager.TerminalManager)({ close: () => Effect.void }),
  Sqlite.layerMemory,
  GitVcsDriver.layer,
  WorkspaceRepositoryResolver.layer.pipe(Layer.provide(GitVcsDriver.layer)),
).pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "workspace-preparation-" })),
  Layer.provide(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.live.each([
  { async: true, exitCode: 0, cancel: false },
  { async: true, exitCode: 1, cancel: false },
  { async: true, exitCode: null, cancel: false },
  { async: false, exitCode: 0, cancel: false },
  { async: false, exitCode: null, cancel: true },
])(
  "honors async=$async with exit $exitCode without racing the workspace baseline",
  ({ async, exitCode, cancel }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "workspace-async-" });
      const started = yield* Deferred.make<void>();
      const completion =
        yield* Deferred.make<ProjectSetupScriptRunner.ProjectSetupScriptCompletion>();
      const baselines = yield* Ref.make<boolean[]>([]);
      const closedTerminals = yield* Ref.make<Array<string | undefined>>([]);
      const cwd = path.join(temp, "source");
      yield* fs.makeDirectory(cwd);
      yield* git.execute({ operation: "test", cwd, args: ["init", "-b", "main"] });
      yield* fs.writeFileString(path.join(cwd, "file.txt"), "initial");
      yield* git.execute({ operation: "test", cwd, args: ["add", "."] });
      yield* git.execute({
        operation: "test",
        cwd,
        args: [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-m",
          "initial",
        ],
      });
      const threadId = ThreadId.make("async-group");
      const rootId = WorkspaceRootId.make("source");
      yield* tracker.begin({
        threadId,
        branch: null,
        baseRef: "main",
        stages: ["fetch", "checkout", "submodules", "setup-script", "agent"],
        fiber: null,
      });
      const layer = WorkspaceProvisioner.layer.pipe(
        Layer.provide(
          Layer.mock(TerminalManager.TerminalManager)({
            close: (input) =>
              Ref.update(closedTerminals, (current) => [...current, input.terminalId]),
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
            runForThread: (input) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(started, undefined);
                assert.deepEqual(yield* Ref.get(baselines), async ? [false] : []);
                const snapshot = yield* tracker.get(threadId);
                assert.equal(
                  snapshot?.stages.find((stage) => stage.id === "checkout")?.status,
                  "done",
                );
                if (input.observeCompletion?.onOutputLine)
                  yield* input.observeCompletion.onOutputLine("installing dependencies");
                yield* fs
                  .writeFileString(path.join(input.worktreePath, "generated.txt"), "setup output")
                  .pipe(Effect.orDie);
                return {
                  status: "started" as const,
                  scriptId: "setup",
                  scriptName: "Setup",
                  scriptCommand: "setup",
                  terminalId: "setup",
                  cwd: input.worktreePath,
                  async,
                  completion: Deferred.await(completion),
                };
              }),
          }),
        ),
        Layer.provide(
          Layer.mock(CheckpointStore.CheckpointStore)({
            captureCheckpoint: (input) =>
              fs.exists(path.join(input.cwd, "generated.txt")).pipe(
                Effect.flatMap((generated) =>
                  Ref.update(baselines, (current) => [...current, generated]),
                ),
                Effect.orDie,
                Effect.as(null),
              ),
          }),
        ),
        Layer.provide(ServerConfig.layerTest(temp, path.join(temp, "state"))),
      );
      yield* Effect.gen(function* () {
        const provisioner = yield* WorkspaceProvisioner.WorkspaceProvisioner;
        const preparing = yield* provisioner
          .prepare({
            threadId,
            projectId: ProjectId.make("async-project"),
            config: {
              version: 1,
              primaryRootId: rootId,
              roots: [
                {
                  id: rootId,
                  alias: "source",
                  sourcePath: cwd,
                  description: "",
                  accessIntent: "write",
                  defaultSelected: true,
                  setupScript: {
                    id: "setup",
                    name: "Setup",
                    command: "setup",
                    icon: "configure",
                    runOnWorktreeCreate: true,
                    async,
                  },
                },
              ],
            },
            strategy: { type: "worktree", baseRef: "main", startFromOrigin: false },
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(started);
        if (cancel) {
          yield* tracker.stream({ threadId }).pipe(
            Stream.filter((snapshot) => snapshot?.setupScript?.terminalId === "setup"),
            Stream.runHead,
          );
          yield* Fiber.interrupt(preparing);
          assert.deepEqual(yield* Ref.get(closedTerminals), ["setup"]);
          assert.deepEqual(yield* Ref.get(baselines), []);
          return;
        }
        if (!async) yield* Deferred.succeed(completion, { exitCode: 0, durationMs: 1 });
        const prepared = yield* Fiber.join(preparing);
        assert.equal(path.basename(prepared.workspace.resources[0]!.checkoutRoot), "source");
        assert.equal(yield* Deferred.isDone(completion), !async);
        assert.deepEqual(yield* Ref.get(baselines), [!async]);
        const snapshot = yield* tracker.get(threadId);
        assert.include(
          snapshot?.stages.find((stage) => stage.id === "setup-script")?.tail ?? [],
          "installing dependencies",
        );
        if (async) yield* Deferred.succeed(completion, { exitCode, durationMs: 1 });
        if (exitCode === 0) yield* prepared.completion;
        else assert.include((yield* prepared.completion.pipe(Effect.flip)).message, "Setup failed");
        const settled = yield* tracker.get(threadId);
        const setupStage = settled?.stages.find((stage) => stage.id === "setup-script");
        assert.equal(setupStage?.status, exitCode === 0 ? "done" : "failed");
        assert.isNotNull(setupStage?.endedAt);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "retains partial groups, resumes without recreating successful repositories, and freezes launch roots",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const sql = yield* SqlClient.SqlClient;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "workspace-group-test-" });
      const fail = yield* Ref.make(true);
      const failFetch = yield* Ref.make(false);
      const strictChild = yield* Ref.make(false);
      const failCheckout = yield* Ref.make(false);
      const setupBranches = yield* Ref.make<string[]>([]);
      const checkoutModes = yield* Ref.make<Array<boolean | undefined>>([]);
      const generatedBranch = "lg/fix-group-branches";
      const roots: Array<ProjectWorkspaceRoot> = [];
      for (const alias of ["frontend", "backend"]) {
        const cwd = path.join(temp, alias);
        yield* fs.makeDirectory(cwd);
        yield* git.execute({ operation: "test", cwd, args: ["init", "-b", "main"] });
        yield* fs.writeFileString(path.join(cwd, "file.txt"), alias);
        yield* git.execute({ operation: "test", cwd, args: ["add", "."] });
        yield* git.execute({
          operation: "test",
          cwd,
          args: [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "initial",
          ],
        });
        roots.push({
          id: WorkspaceRootId.make(alias),
          alias,
          sourcePath: cwd,
          description: "",
          accessIntent: "write" as const,
          defaultSelected: true,
          setupScript: {
            id: alias,
            name: "Setup",
            command: "setup",
            icon: "configure" as const,
            runOnWorktreeCreate: true,
            async: false,
          },
        });
      }
      const setupLayer = Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
        runForThread: (input) =>
          Effect.gen(function* () {
            const branch = (yield* git
              .execute({
                operation: "test",
                cwd: input.worktreePath,
                args: ["branch", "--show-current"],
              })
              .pipe(Effect.orDie)).stdout.trim();
            yield* Ref.update(setupBranches, (branches) => [...branches, branch]);
            const isFailure = input.worktreePath.endsWith("backend") && (yield* Ref.get(fail));
            yield* fs
              .writeFileString(path.join(input.worktreePath, "setup.txt"), "prepared")
              .pipe(Effect.orDie);
            return {
              status: "started" as const,
              scriptId: "setup",
              scriptName: "Setup",
              scriptCommand: "setup",
              terminalId: "setup",
              cwd: input.worktreePath,
              async: false,
              completion: Effect.succeed({ exitCode: isFailure ? 1 : 0, durationMs: 0 }),
            };
          }),
      });
      const layer = WorkspaceProvisioner.layer.pipe(
        Layer.provide(setupLayer),
        Layer.provide(
          Layer.succeed(GitVcsDriver.GitVcsDriver, {
            ...git,
            execute: (input) => git.execute(input),
            removeWorktree: (input) => git.removeWorktree(input),
            fetchWorktreeBaseCommit: (input) =>
              Ref.getAndSet(failFetch, false).pipe(
                Effect.tap(
                  () =>
                    input.onProgress?.({
                      remoteRefName: "origin/main",
                      attempt: 3,
                      maxAttempts: 3,
                      retryReason: "network",
                    }) ?? Effect.void,
                ),
                Effect.flatMap((fail) =>
                  fail
                    ? Effect.fail(
                        new GitCommandError({
                          operation: "GitVcsDriver.fetchRemote",
                          command: "git",
                          cwd: input.cwd,
                          detail: "Git command timed out.",
                        }),
                      )
                    : git.fetchWorktreeBaseCommit(input),
                ),
              ),
            createWorktree: (input, options) =>
              Ref.update(checkoutModes, (modes) => [...modes, options?.fastCheckout]).pipe(
                Effect.andThen(Ref.getAndSet(failCheckout, false)),
                Effect.flatMap((fail) =>
                  fail
                    ? Effect.fail(
                        new GitCommandError({
                          operation: "test.checkout",
                          command: "git worktree add",
                          cwd: input.cwd,
                          detail: "checkout unavailable",
                        }),
                      )
                    : Effect.void,
                ),
                Effect.andThen(git.createWorktree(input, options)),
              ),
          }),
        ),
        Layer.provide(
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Ref.get(strictChild).pipe(
              Effect.map((childWorktreesMainBranchOnly) => ({
                ...DEFAULT_SERVER_SETTINGS,
                fastWorktreeCheckout: true,
                childWorktreesMainBranchOnly,
              })),
            ),
          }),
        ),
        Layer.provide(
          Layer.mock(CheckpointStore.CheckpointStore)({
            captureCheckpoint: () => Effect.succeed(null),
          }),
        ),
        Layer.provide(ServerConfig.layerTest(temp, path.join(temp, "state"))),
      );
      yield* Effect.gen(function* () {
        const provisioner = yield* WorkspaceProvisioner.WorkspaceProvisioner;
        const input = {
          threadId: ThreadId.make("group-test"),
          projectId: ProjectId.make("multi"),
          config: { version: 1, primaryRootId: roots[0]!.id, roots },
          strategy: { type: "worktree" as const, baseRef: "main" },
          generatedBranchName: { branch: generatedBranch, exactName: false },
        };
        yield* git.execute({
          operation: "test",
          cwd: roots[1]!.sourcePath,
          args: ["checkout", "-b", "feature/backend"],
        });
        yield* git.execute({
          operation: "test",
          cwd: roots[1]!.sourcePath,
          args: ["branch", generatedBranch],
        });
        const invalidBase = yield* provisioner
          .prepare({
            ...input,
            config: {
              ...input.config,
              roots: [roots[0]!, { ...roots[1]!, defaultBaseRef: "feature/backend" }],
            },
          })
          .pipe(Effect.flip);
        assert.include(invalidBase.message, "main or master");
        assert.lengthOf(yield* sql`SELECT * FROM workspace_preparations`, 0);
        yield* Ref.set(failFetch, true);
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        yield* tracker.begin({
          threadId: input.threadId,
          branch: null,
          baseRef: "main",
          stages: ["fetch", "checkout"],
          fiber: null,
        });
        const fetchError = yield* provisioner.prepare(input).pipe(Effect.flip);
        assert.include(fetchError.message, "Git command timed out.");
        assert.equal(
          (yield* tracker.get(input.threadId))?.stages.find((stage) => stage.id === "fetch")
            ?.fetchProgress?.attempt,
          3,
        );
        assert.equal(
          (yield* tracker.get(input.threadId))?.stages.find((stage) => stage.id === "fetch")
            ?.status,
          "failed",
        );
        assert.lengthOf(yield* sql`SELECT * FROM workspace_preparations`, 0);
        const error = yield* provisioner.prepare(input).pipe(Effect.flip);
        assert.include(error.message, "Setup failed");
        assert.deepEqual(yield* Ref.get(checkoutModes), [true, true]);
        assert.deepEqual(yield* Ref.get(setupBranches), [generatedBranch, `${generatedBranch}-1`]);
        const [row] = yield* sql<{
          payload_json: string;
        }>`SELECT payload_json FROM workspace_preparations`;
        assert.isDefined(row);
        const records = yield* git.execute({
          operation: "test",
          cwd: roots[0]!.sourcePath,
          args: ["worktree", "list", "--porcelain"],
        });
        const prepared = records.stdout
          .split("\n")
          .filter((line) => line.startsWith("worktree "))
          .at(-1)!
          .slice(9);
        yield* fs.writeFileString(path.join(prepared, "keep.txt"), "user work");
        yield* Ref.set(fail, false);
        const { workspace } = yield* provisioner.prepare({
          ...input,
          generatedBranchName: { branch: "lg/different-on-retry", exactName: false },
          config: {
            ...input.config,
            version: 2,
            roots: [{ ...roots[0]!, sourcePath: "/missing" }],
          },
        });
        assert.equal(workspace.sourceProjectVersion, 1);
        assert.deepEqual(
          workspace.resources.map((resource) => path.basename(resource.checkoutRoot)),
          ["frontend", "backend"],
        );
        assert.deepEqual(yield* Ref.get(checkoutModes), [true, true]);
        assert.lengthOf(workspace.resources, 2);
        assert.deepEqual(
          workspace.bindings.map((binding) => binding.launchBranch),
          [generatedBranch, `${generatedBranch}-1`],
        );
        assert.deepEqual(yield* Ref.get(setupBranches), [
          generatedBranch,
          `${generatedBranch}-1`,
          `${generatedBranch}-1`,
        ]);
        assert.equal(workspace.resources[0]!.checkoutRoot, prepared);
        assert.equal(yield* fs.readFileString(path.join(prepared, "keep.txt")), "user work");
        for (const resource of workspace.resources) {
          assert.equal(resource.ownership, "managed");
          assert.equal(
            yield* fs.readFileString(path.join(resource.checkoutRoot, "setup.txt")),
            "prepared",
          );
        }
        yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, deleted_at, payload_json) VALUES (${input.threadId}, ${input.projectId}, 'test', 'codex', 'full-access', 'default', 'now', 'now', 'now', '{}')`;
        yield* Effect.gen(function* () {
          const cleanup = yield* WorkspaceCleanup.WorkspaceCleanup;
          const cleanupInput = {
            threadId: input.threadId,
            workspace,
            managedRoots: [yield* fs.realPath(temp)],
            isOccupied: () => Effect.succeed(false),
            beforeRemove: Effect.void,
          };
          for (const resource of workspace.resources)
            yield* fs.remove(path.join(resource.checkoutRoot, "setup.txt"));
          yield* fs.remove(path.join(prepared, "keep.txt"));
          const childRoot = path.join(workspace.resources[1]!.checkoutRoot, "src");
          yield* fs.makeDirectory(childRoot);
          const linkedRoot = path.join(temp, "linked-backend");
          yield* fs.symlink(childRoot, linkedRoot);
          yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES ('nested-project', 'Nested', ${linkedRoot}, '[]', 'now', 'now')`;
          const shared = yield* cleanup.remove(cleanupInput).pipe(Effect.flip);
          assert.include(shared.message, "used by a project");
          for (const resource of workspace.resources)
            assert.isTrue(yield* fs.exists(resource.checkoutRoot));
          yield* sql`DELETE FROM projection_projects WHERE project_id = 'nested-project'`;
          yield* fs.remove(childRoot, { recursive: true });
          yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json) VALUES ('legacy-history', ${input.projectId}, 'Legacy', 'codex', 'full-access', 'default', 'now', 'now', '{}')`;
          yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes (scope_id, thread_id, node_id, kind, ordinal_within_parent, advances_app_run_count, created_at, payload_json) VALUES ('legacy-scope', 'legacy-history', 'legacy-node', 'main', 0, 1, 'now', json_object('cwd', ${workspace.resources[1]!.checkoutRoot}))`;
          const historical = yield* cleanup.remove(cleanupInput).pipe(Effect.flip);
          assert.include(historical.message, "another task's history");
          for (const resource of workspace.resources)
            assert.isTrue(yield* fs.exists(resource.checkoutRoot));
          yield* sql`DELETE FROM orchestration_v2_projection_checkpoint_scopes WHERE scope_id = 'legacy-scope'`;
          yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'legacy-history'`;
          const occupied = yield* cleanup
            .remove({
              ...cleanupInput,
              isOccupied: (cwd) => Effect.succeed(cwd === workspace.resources[1]!.checkoutRoot),
            })
            .pipe(Effect.flip);
          assert.include(occupied.message, "open terminal");
          for (const resource of workspace.resources)
            assert.isTrue(yield* fs.exists(resource.checkoutRoot));
          const lockedRoot = workspace.resources[1]!.checkoutRoot;
          yield* git.execute({
            operation: "test",
            cwd: roots[1]!.sourcePath,
            args: ["worktree", "lock", lockedRoot],
          });
          const locked = yield* cleanup.remove(cleanupInput).pipe(Effect.flip);
          assert.include(locked.message, "locked");
          for (const resource of workspace.resources)
            assert.isTrue(yield* fs.exists(resource.checkoutRoot));
          yield* git.execute({
            operation: "test",
            cwd: roots[1]!.sourcePath,
            args: ["worktree", "unlock", lockedRoot],
          });
          const gitFile = path.join(lockedRoot, ".git");
          const gitFileContents = yield* fs.readFileString(gitFile);
          yield* fs.remove(gitFile);
          const missingGitFile = yield* cleanup.remove(cleanupInput).pipe(Effect.flip);
          assert.include(missingGitFile.message, "no longer a linked worktree");
          assert.isTrue(yield* fs.exists(prepared));
          assert.isTrue(yield* fs.exists(lockedRoot));
          yield* fs.writeFileString(gitFile, gitFileContents);

          // Deleted workspaces remove remaining untracked and ignored local files cleanly.
          const notes = path.join(lockedRoot, "notes.txt");
          yield* fs.writeFileString(notes, "uncommitted notes");
          yield* fs.writeFileString(
            path.join(roots[1]!.sourcePath, ".git/info/exclude"),
            "ignored.txt\n",
          );
          yield* fs.writeFileString(path.join(lockedRoot, "ignored.txt"), "ignored notes");
          yield* cleanup.remove(cleanupInput);
          yield* cleanup.remove(cleanupInput);
          for (const resource of workspace.resources)
            assert.isFalse(yield* fs.exists(resource.checkoutRoot));
        }).pipe(Effect.provide(WorkspaceCleanup.layer));
        const { workspace: selected } = yield* provisioner.prepare({
          ...input,
          threadId: ThreadId.make("scoped-setup"),
          scripts: [
            {
              id: "scope",
              name: "Scope",
              command: "setup",
              icon: "configure",
              runOnWorktreeCreate: true,
              repositoryRootIds: [roots[1]!.id],
            },
          ],
        });
        assert.isFalse(
          yield* fs.exists(path.join(selected.resources[0]!.checkoutRoot, "setup.txt")),
        );
        assert.isTrue(
          yield* fs.exists(path.join(selected.resources[1]!.checkoutRoot, "setup.txt")),
        );
        const { workspace: explicit } = yield* provisioner.prepare({
          ...input,
          threadId: ThreadId.make("explicit-group-branch"),
          strategy: { type: "worktree", baseRef: "main", branch: "feature/user-choice" },
        });
        assert.deepEqual(
          explicit.bindings.map((binding) => binding.launchBranch),
          ["feature/user-choice", "feature/user-choice"],
        );
        const { workspace: fallback } = yield* provisioner.prepare({
          ...input,
          threadId: ThreadId.make("group-name-unavailable"),
          generatedBranchName: undefined,
        });
        for (const binding of fallback.bindings) assert.match(binding.launchBranch!, /^t3-multi-/);
        yield* git.execute({
          operation: "test",
          cwd: roots[0]!.sourcePath,
          args: ["checkout", "main"],
        });
        const { workspace: local } = yield* provisioner.prepare({
          ...input,
          threadId: ThreadId.make("local-protected-main"),
          strategy: { type: "root" },
        });
        assert.equal(local.mode, "existing");
        assert.match(local.bindings[0]!.launchBranch!, /^t3\//);
        assert.equal(local.bindings[1]!.launchBranch, "feature/backend");
        assert.equal(local.resources[0]!.checkoutRoot, yield* fs.realPath(roots[0]!.sourcePath));
        const preparedPath = path.join(temp, "prepared-pr");
        yield* git.execute({
          operation: "test",
          cwd: roots[0]!.sourcePath,
          args: ["worktree", "add", "-b", "feature/prepared-pr", preparedPath, "main"],
        });
        yield* fs.writeFileString(path.join(preparedPath, "pr.txt"), "PR head");
        yield* git.execute({ operation: "test", cwd: preparedPath, args: ["add", "."] });
        yield* git.execute({
          operation: "test",
          cwd: preparedPath,
          args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "PR"],
        });
        const preparedHead = (yield* git.execute({
          operation: "test",
          cwd: preparedPath,
          args: ["rev-parse", "HEAD"],
        })).stdout.trim();
        const existingInput = {
          ...input,
          threadId: ThreadId.make("prepared-pr"),
          config: { ...input.config, roots: [roots[0]!] },
          strategy: {
            type: "existing_worktree" as const,
            worktreePath: preparedPath,
            branch: "feature/prepared-pr",
          },
        };
        const { workspace: existing } = yield* provisioner.prepare(existingInput);
        assert.equal(existing.mode, "isolated");
        assert.equal(existing.resources[0]!.checkoutRoot, yield* fs.realPath(preparedPath));
        assert.equal(existing.resources[0]!.ownership, "borrowed");
        assert.equal(existing.bindings[0]!.launchBranch, "feature/prepared-pr");
        assert.equal(existing.bindings[0]!.launchBaseCommit, preparedHead);
        assert.equal(
          existing.bindings[0]!.sourcePathAtBind,
          yield* fs.realPath(roots[0]!.sourcePath),
        );
        assert.isFalse(yield* fs.exists(path.join(preparedPath, "setup.txt")));
        yield* fs.writeFileString(path.join(preparedPath, "staged.txt"), "staged work");
        yield* git.execute({ operation: "test", cwd: preparedPath, args: ["add", "staged.txt"] });
        yield* fs.writeFileString(path.join(preparedPath, "pr.txt"), "PR head + unstaged");
        yield* fs.writeFileString(path.join(preparedPath, "untracked.txt"), "untracked work");
        const { workspace: carried } = yield* provisioner.prepare({
          ...existingInput,
          threadId: ThreadId.make("carried-fork"),
          strategy: {
            type: "worktree",
            baseRef: "feature/prepared-pr",
            startFromOrigin: false,
          },
          carryChanges: true,
          carrySourceWorkspace: existing,
          carrySourceWorktreePath: preparedPath,
        });
        const carriedRoot = carried.resources[0]!.checkoutRoot;
        assert.notEqual(carriedRoot, yield* fs.realPath(preparedPath));
        assert.equal(carried.bindings[0]!.launchBaseCommit, preparedHead);
        assert.equal(carried.bindings[0]!.launchBaseRef, "feature/prepared-pr");
        assert.equal(yield* fs.readFileString(path.join(carriedRoot, "staged.txt")), "staged work");
        assert.equal(
          yield* fs.readFileString(path.join(carriedRoot, "pr.txt")),
          "PR head + unstaged",
        );
        assert.equal(
          yield* fs.readFileString(path.join(carriedRoot, "untracked.txt")),
          "untracked work",
        );
        const carriedStaged = (yield* git.execute({
          operation: "test",
          cwd: carriedRoot,
          args: ["diff", "--cached", "--name-only"],
        })).stdout.trim();
        assert.equal(carriedStaged, "staged.txt");
        const carriedUnstaged = (yield* git.execute({
          operation: "test",
          cwd: carriedRoot,
          args: ["diff", "--name-only"],
        })).stdout.trim();
        assert.equal(carriedUnstaged, "pr.txt");
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const execute = driver.execute;
        const removeWorktree = driver.removeWorktree;
        const partialPaths: string[] = [];
        const executeSpy = vi.spyOn(driver, "execute").mockImplementation((request) =>
          request.operation === "carryCheckoutChanges.applyUnstaged"
            ? Effect.sync(() => partialPaths.push(request.cwd)).pipe(
                Effect.andThen(
                  Effect.fail(
                    new GitCommandError({
                      operation: "test",
                      command: "git apply",
                      cwd: request.cwd,
                      detail: "injected apply failure",
                    }),
                  ),
                ),
              )
            : execute(request),
        );
        const removeSpy = vi.spyOn(driver, "removeWorktree").mockImplementation((request) =>
          Effect.fail(
            new GitCommandError({
              operation: "test",
              command: "git worktree remove",
              cwd: request.cwd,
              detail: "injected locked directory",
            }),
          ),
        );
        const retryInput = {
          ...existingInput,
          threadId: ThreadId.make("carry-retry"),
          strategy: {
            type: "worktree" as const,
            baseRef: "removed-branch",
            startFromOrigin: false,
          },
          carryChanges: true,
          carrySourceWorkspace: existing,
        };
        yield* Effect.gen(function* () {
          const failed = yield* provisioner.prepare(retryInput).pipe(Effect.flip);
          assert.include(failed.message, "injected apply failure");
          assert.lengthOf(
            yield* sql`SELECT * FROM workspace_preparations WHERE thread_id = ${retryInput.threadId}`,
            1,
          );
          assert.lengthOf(partialPaths, 1);
          assert.isTrue(yield* fs.exists(partialPaths[0]!));
          executeSpy.mockImplementation(execute);
          removeSpy.mockImplementation(removeWorktree);
          const recovered = yield* provisioner.prepare(retryInput);
          assert.equal(
            recovered.workspace.resources[0]!.checkoutRoot,
            yield* fs.realPath(partialPaths[0]!),
          );
          assert.equal(
            yield* fs.readFileString(path.join(partialPaths[0]!, "staged.txt")),
            "staged work",
          );
          assert.equal(
            yield* fs.readFileString(path.join(partialPaths[0]!, "pr.txt")),
            "PR head + unstaged",
          );
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              executeSpy.mockRestore();
              removeSpy.mockRestore();
            }),
          ),
        );
        for (const root of roots) {
          yield* fs.writeFileString(path.join(root.sourcePath, "carry-multi.txt"), root.alias);
          yield* git.execute({
            operation: "test",
            cwd: root.sourcePath,
            args: ["add", "carry-multi.txt"],
          });
        }
        const multiPaths: string[] = [];
        const multiSpy = vi.spyOn(driver, "execute").mockImplementation((request) => {
          if (request.operation !== "carryCheckoutChanges.applyStaged") return execute(request);
          return Effect.sync(() => multiPaths.push(request.cwd)).pipe(
            Effect.andThen(
              request.cwd.endsWith("backend")
                ? Effect.fail(
                    new GitCommandError({
                      operation: "test",
                      command: "git apply",
                      cwd: request.cwd,
                      detail: "second repository apply failed",
                    }),
                  )
                : execute(request),
            ),
          );
        });
        const multiInput = {
          ...retryInput,
          threadId: ThreadId.make("carry-multi-retry"),
          config: input.config,
          carrySourceWorkspace: local,
        };
        yield* Effect.gen(function* () {
          const failed = yield* provisioner.prepare(multiInput).pipe(Effect.flip);
          assert.include(failed.message, "second repository apply failed");
          assert.lengthOf(multiPaths, 2);
          for (const prepared of multiPaths) assert.isFalse(yield* fs.exists(prepared));
          assert.lengthOf(
            yield* sql`SELECT * FROM workspace_preparations WHERE thread_id = ${multiInput.threadId}`,
            0,
          );
          multiSpy.mockImplementation(execute);
          const recovered = yield* provisioner.prepare(multiInput);
          for (const [index, resource] of recovered.workspace.resources.entries()) {
            assert.equal(
              yield* fs.readFileString(path.join(resource.checkoutRoot, "carry-multi.txt")),
              roots[index]!.alias,
            );
          }
          const unbound = yield* provisioner.prepare({
            ...multiInput,
            threadId: ThreadId.make("carry-unbound-root"),
            carrySourceWorkspace: existing,
          });
          assert.isFalse(
            yield* fs.exists(
              path.join(unbound.workspace.resources[1]!.checkoutRoot, "carry-multi.txt"),
            ),
          );
        }).pipe(Effect.ensuring(Effect.sync(() => multiSpy.mockRestore())));
        for (const [suffix, config, strategy, message] of [
          ["multi", input.config, existingInput.strategy, "single existing worktree"],
          [
            "branch",
            existingInput.config,
            { ...existingInput.strategy, branch: "changed" },
            "branch",
          ],
          [
            "repository",
            existingInput.config,
            { ...existingInput.strategy, worktreePath: roots[1]!.sourcePath },
            "another repository",
          ],
        ] as const) {
          const denied = yield* provisioner
            .prepare({
              ...existingInput,
              threadId: ThreadId.make(`prepared-pr-${suffix}`),
              config,
              strategy,
            })
            .pipe(Effect.flip);
          assert.include(denied.message, message);
        }
        const delegateCwd = roots[0]!.sourcePath;
        yield* git.execute({
          operation: "test",
          cwd: delegateCwd,
          args: ["checkout", "-b", "feature/delegate"],
        });
        yield* git.execute({
          operation: "test",
          cwd: delegateCwd,
          args: [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--allow-empty",
            "-m",
            "parent work",
          ],
        });
        const { commitSha } = yield* git.resolveCommit({ cwd: delegateCwd, revision: "HEAD" });
        const delegatedInput = {
          ...input,
          threadId: ThreadId.make("delegated-group"),
          strategy: { type: "worktree" as const, baseRef: commitSha, startFromOrigin: false },
          childWorktree: true,
        };
        yield* Ref.set(failCheckout, true);
        const failedCheckout = yield* provisioner.prepare(delegatedInput).pipe(Effect.flip);
        assert.include(failedCheckout.message, "checkout unavailable");
        yield* Ref.set(strictChild, true);
        const blocked = yield* provisioner.prepare(delegatedInput).pipe(Effect.flip);
        assert.include(blocked.message, "must start from main or master");
        yield* Ref.set(strictChild, false);
        const [savedPreparation] = yield* sql<{
          payload_json: string;
        }>`SELECT payload_json FROM workspace_preparations WHERE thread_id = ${delegatedInput.threadId}`;
        const preparationJson = Schema.fromJsonString(WorkspaceProvisioner.Preparation);
        const pending = yield* Schema.decodeEffect(preparationJson)(savedPreparation!.payload_json);
        const legacyPayload = yield* Schema.encodeEffect(preparationJson)({
          ...pending,
          resources: pending.resources.map((resource, index) => ({
            ...resource,
            path: path.join(path.dirname(resource.path), `${index + 1}-${resource.source.name}`),
          })),
        });
        yield* sql`UPDATE workspace_preparations SET payload_json = ${legacyPayload} WHERE thread_id = ${delegatedInput.threadId}`;
        const delegated = yield* provisioner.prepare(delegatedInput);
        yield* delegated.completion;
        assert.deepEqual(
          delegated.workspace.resources.map((resource) => path.basename(resource.checkoutRoot)),
          ["1-frontend", "2-backend"],
        );
        const checkout = delegated.workspace.resources[0]!.checkoutRoot;
        assert.equal(
          (yield* git.resolveCommit({ cwd: checkout, revision: "HEAD" })).commitSha,
          commitSha,
        );
        yield* fs.writeFileString(path.join(checkout, "legacy.txt"), "keep legacy work");
        const resumed = yield* provisioner.prepare(delegatedInput);
        assert.equal(resumed.workspace.resources[0]!.checkoutRoot, checkout);
        assert.equal(
          yield* fs.readFileString(path.join(checkout, "legacy.txt")),
          "keep legacy work",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live.each([
  {
    kind: "ASCII",
    names: ["repo", "repo", "repo-2", "REPO"],
    equivalentName: "REPO",
    distinctNames: ["repo", "repo-3", "repo-2", "REPO"],
    collidingNames: ["repo", "repo-3", "repo-2", "REPO-4"],
  },
  {
    kind: "Greek sigma",
    names: ["Σ", "ς", "ς-2"],
    equivalentName: "ς",
    distinctNames: ["Σ", "ς", "ς-2"],
    collidingNames: ["Σ", "ς-3", "ς-2"],
  },
  {
    kind: "multi-character Unicode",
    names: ["ß", "ss", "ss-2"],
    equivalentName: "ss",
    distinctNames: ["ß", "ss", "ss-2"],
    collidingNames: ["ß", "ss-3", "ss-2"],
  },
])(
  "keeps $kind repository names distinct without consuming another repository's name",
  ({ names, equivalentName, distinctNames, collidingNames }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "workspace-names-" });
      const roots: Array<ProjectWorkspaceRoot> = [];
      for (const [index, name] of names.entries()) {
        const cwd = path.join(temp, String(index), name);
        yield* fs.makeDirectory(cwd, { recursive: true });
        yield* git.execute({ operation: "test", cwd, args: ["init", "-b", "main"] });
        yield* fs.writeFileString(path.join(cwd, "file.txt"), String(index));
        yield* git.execute({ operation: "test", cwd, args: ["add", "."] });
        yield* git.execute({
          operation: "test",
          cwd,
          args: [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "initial",
          ],
        });
        roots.push({
          id: WorkspaceRootId.make(`root-${index}`),
          alias: `root-${index}`,
          sourcePath: cwd,
          description: "",
          accessIntent: "write",
          defaultSelected: true,
        });
      }
      const expectedNames = (yield* fs.exists(path.join(temp, "0", equivalentName)))
        ? collidingNames
        : distinctNames;
      const layer = WorkspaceProvisioner.layer.pipe(
        Layer.provide(Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({})),
        Layer.provide(
          Layer.mock(CheckpointStore.CheckpointStore)({
            captureCheckpoint: () => Effect.succeed(null),
          }),
        ),
        Layer.provide(ServerConfig.layerTest(temp, path.join(temp, "state"))),
      );
      yield* Effect.gen(function* () {
        const provisioner = yield* WorkspaceProvisioner.WorkspaceProvisioner;
        const { workspace, completion } = yield* provisioner.prepare({
          threadId: ThreadId.make("repository-names"),
          projectId: ProjectId.make("repository-names"),
          config: { version: 1, primaryRootId: roots[0]!.id, roots },
          strategy: { type: "worktree", baseRef: "main", startFromOrigin: false },
        });
        yield* completion;
        assert.deepEqual(
          workspace.resources.map((resource) => path.basename(resource.checkoutRoot)),
          expectedNames,
        );
        assert.deepEqual(
          workspace.bindings.map((binding) => binding.rootId),
          roots.map((root) => root.id),
        );
        for (const [index, resource] of workspace.resources.entries()) {
          assert.equal(
            yield* fs.readFileString(path.join(resource.checkoutRoot, "file.txt")),
            String(index),
          );
        }
        const workspaceDirectory = path.dirname(workspace.resources[0]!.checkoutRoot);
        assert.deepEqual(yield* fs.readDirectory(path.dirname(workspaceDirectory)), [
          path.basename(workspaceDirectory),
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);
