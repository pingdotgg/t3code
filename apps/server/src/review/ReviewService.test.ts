import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { EventId, GitCommandError, ProjectId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as ReviewService from "./ReviewService.ts";

function layer(input: {
  readonly gitLayer?: typeof GitVcsDriver.layer;
  readonly workspaceRoot: string;
  readonly baseDir: string;
  readonly invalidations?: string[];
  readonly detectCalls?: Array<{ readonly cwd: string }>;
  readonly worktreesDirectory?: string;
  readonly previousWorktreesDirectories?: ReadonlyArray<string>;
  readonly projectRoots?: ReadonlyArray<string> | "unavailable";
  /** Tracked by the first project. */
  readonly trackedFolders?: ReadonlyArray<string>;
  readonly threadWorktrees?: ReadonlyArray<{ worktreePath: string; deleted?: boolean }>;
}) {
  const projectRoots = input.projectRoots ?? [];
  const sqlite = SqlitePersistence.layerMemory;
  const projectStore =
    projectRoots === "unavailable"
      ? Layer.effect(
          ProjectStore.ProjectStoreV2,
          Effect.map(ProjectStore.ProjectStoreV2, (store) =>
            ProjectStore.ProjectStoreV2.of({
              ...store,
              listShells: () =>
                Effect.fail(
                  new ProjectStore.ProjectStoreV2Error({ operation: "list", cause: "offline" }),
                ),
            }),
          ),
        ).pipe(Layer.provide(ProjectStore.layer), Layer.provide(sqlite))
      : Layer.effectDiscard(
          Effect.gen(function* () {
            const projects = yield* ProjectStore.ProjectStoreV2;
            for (const [index, root] of projectRoots.entries()) {
              const id = ProjectId.make(`project-${index}`);
              yield* projects.apply({
                aggregateKind: "project",
                aggregateId: id,
                sequence: 1,
                eventId: EventId.make(`event-review-project-${index}`),
                type: "project.created",
                occurredAt: "2026-01-01T00:00:00.000Z",
                commandId: null,
                causationEventId: null,
                correlationId: null,
                metadata: {},
                payload: {
                  projectId: id,
                  title: `Project ${index}`,
                  workspaceRoot: root,
                  ...(index === 0 && input.trackedFolders !== undefined
                    ? {
                        trackedFolders: input.trackedFolders.map((path) => ({
                          path,
                          name: path,
                        })),
                      }
                    : {}),
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                },
              });
            }
          }),
        ).pipe(Layer.provideMerge(ProjectStore.layer), Layer.provide(sqlite));
  const serverConfig = ServerConfig.layerTest(input.workspaceRoot, input.baseDir);
  const gitDriver = (input.gitLayer ?? GitVcsDriver.layer).pipe(
    Layer.provide(serverConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ReviewService.layer.pipe(
    Layer.provide(KnownWorkspaces.layer),
    Layer.provide(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          for (const [index, thread] of (input.threadWorktrees ?? []).entries()) {
            yield* sql`
              INSERT INTO orchestration_v2_projection_threads (
                thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
                created_at, updated_at, deleted_at, payload_json
              ) VALUES (
                ${`thread-${index}`}, 'project-0', 'Thread', 'codex', 'full-access', 'default',
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
                ${thread.deleted ? "2026-01-02T00:00:00.000Z" : null},
                ${JSON.stringify({ worktreePath: thread.worktreePath })}
              )
            `;
          }
        }),
      ).pipe(Layer.provideMerge(sqlite)),
    ),
    Layer.provide(projectStore),
    Layer.provide(
      Layer.effect(
        GitWorkflowService.GitWorkflowService,
        Effect.map(GitWorkflowService.GitWorkflowService, (workflow) =>
          GitWorkflowService.GitWorkflowService.of({
            ...workflow,
            // Commit message generation needs a model provider; the test only checks the commit.
            generateStagedCommitMessage: () => Effect.succeed("Generated staged commit"),
            invalidateLocalStatus: (cwd) =>
              Effect.sync(() => {
                input.invalidations?.push(cwd);
              }),
          }),
        ),
      ).pipe(Layer.provide(GitWorkflowService.layerGitOnly)),
    ),
    Layer.provide(
      Layer.effect(
        VcsDriverRegistry.VcsDriverRegistry,
        Effect.map(VcsDriverRegistry.VcsDriverRegistry, (registry) =>
          VcsDriverRegistry.VcsDriverRegistry.of({
            ...registry,
            detect: (request) =>
              Effect.suspend(() => {
                input.detectCalls?.push({ cwd: request.cwd });
                return registry.detect(request);
              }),
          }),
        ),
      ).pipe(
        Layer.provide(VcsDriverRegistry.layer),
        Layer.provide(VcsProcess.layer),
        Layer.provide(serverConfig),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Layer.provideMerge(gitDriver),
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        worktreesDirectory: input.worktreesDirectory ?? "",
        previousWorktreesDirectories: [...(input.previousWorktreesDirectories ?? [])],
      }),
    ),
    Layer.provide(serverConfig),
    Layer.provideMerge(NodeServices.layer),
  );
}

describe("ReviewService", () => {
  it.effect("stages a hunk, stages its file, and unstages without changing the working copy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-staging-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-state-" });
      yield* Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        const service = yield* ReviewService.ReviewService;
        const run = (args: ReadonlyArray<string>) =>
          git
            .execute({ operation: "review.test", cwd: workspaceRoot, args })
            .pipe(Effect.map((result) => result.stdout));
        yield* run(["init"]);
        yield* run(["config", "user.name", "Test"]);
        yield* run(["config", "user.email", "test@example.com"]);
        yield* fs.makeDirectory(`${workspaceRoot}/nested`);
        yield* fs.writeFileString(`${workspaceRoot}/file.txt`, "one\ntwo\nthree\n");
        yield* run(["add", "."]);
        yield* run(["commit", "-m", "initial"]);
        const contents = "ONE\ntwo\nTHREE\n";
        yield* fs.writeFileString(`${workspaceRoot}/file.txt`, contents);
        const patch =
          "diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1,2 +1,2 @@\n-one\n+ONE\n two\n";
        for (const cwd of [workspaceRoot, `${workspaceRoot}/nested`]) {
          yield* service.setStaged({ cwd, paths: ["file.txt"], staged: true, patch });
          assert.include(yield* run(["diff", "--cached"]), "+ONE");
          assert.notInclude(yield* run(["diff", "--cached"]), "+THREE");
          assert.include(yield* run(["diff"]), "+THREE");
          yield* service.setStaged({ cwd, paths: ["file.txt"], staged: false, patch });
          assert.equal(yield* run(["diff", "--cached"]), "");
        }
        for (const cwd of [workspaceRoot, `${workspaceRoot}/nested`]) {
          yield* service.setStaged({ cwd, paths: ["file.txt"], staged: true });
          assert.include(yield* run(["diff", "--cached"]), "+THREE");
          yield* service.setStaged({ cwd, paths: ["file.txt"], staged: false });
          assert.equal(yield* run(["diff", "--cached"]), "");
        }
        assert.equal(yield* fs.readFileString(`${workspaceRoot}/file.txt`), contents);
      }).pipe(Effect.provide(layer({ workspaceRoot, baseDir })));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "commits only staged content, amends without another commit, and reports a failed push after committing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-commit-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-state-" });
        yield* Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          const service = yield* ReviewService.ReviewService;
          const run = (args: string[]) =>
            git
              .execute({ operation: "review.test", cwd: workspaceRoot, args })
              .pipe(Effect.map((result) => result.stdout.trim()));
          yield* run(["init", "-b", "main"]);
          yield* run(["config", "user.name", "Test"]);
          yield* run(["config", "user.email", "test@example.com"]);
          yield* fs.writeFileString(`${workspaceRoot}/file.txt`, "initial\n");
          yield* run(["add", "."]);
          yield* run(["commit", "-m", "initial"]);
          yield* fs.writeFileString(`${workspaceRoot}/file.txt`, "staged\n");
          yield* run(["add", "file.txt"]);
          yield* fs.writeFileString(`${workspaceRoot}/file.txt`, "unstaged\n");
          const originalMessage = "index only\n\nKeep the original commit context.";
          const committed = yield* service.commit({
            cwd: workspaceRoot,
            message: originalMessage,
            action: "commit",
          });
          assert.strictEqual(committed.pushStatus, "not-requested");
          assert.strictEqual(yield* run(["show", "HEAD:file.txt"]), "staged");
          assert.strictEqual(yield* fs.readFileString(`${workspaceRoot}/file.txt`), "unstaged\n");
          const amended = yield* service.commit({
            cwd: workspaceRoot,
            message: "   ",
            action: "amend",
          });
          assert.notStrictEqual(amended.commitSha, "");
          assert.strictEqual(yield* run(["rev-list", "--count", "HEAD"]), "2");
          assert.strictEqual(yield* run(["log", "-1", "--format=%s"]), "index only");
          assert.strictEqual(yield* run(["log", "-1", "--format=%B"]), originalMessage);
          yield* run(["add", "file.txt"]);
          const pushed = yield* service.commit({
            cwd: workspaceRoot,
            message: "push fails",
            action: "commit-push",
          });
          assert.strictEqual(pushed.pushStatus, "failed");
          assert.strictEqual(yield* run(["show", "HEAD:file.txt"]), "unstaged");
          assert.strictEqual(yield* run(["rev-list", "--count", "HEAD"]), "3");
          const remote = `${baseDir}/remote.git`;
          yield* run(["init", "--bare", remote]);
          yield* run(["remote", "add", "origin", remote]);
          yield* fs.writeFileString(`${workspaceRoot}/file.txt`, "pushed\n");
          yield* run(["add", "file.txt"]);
          const success = yield* service.commit({
            cwd: workspaceRoot,
            message: "local remote",
            action: "commit-push",
          });
          assert.strictEqual(success.pushStatus, "pushed");
          assert.strictEqual(
            yield* run([`--git-dir=${remote}`, "rev-parse", "refs/heads/main"]),
            success.commitSha,
          );
          yield* fs.writeFileString(`${workspaceRoot}/file.txt`, "generated\n");
          yield* run(["add", "file.txt"]);
          yield* fs.writeFileString(`${workspaceRoot}/file.txt`, "still unstaged\n");
          assert.strictEqual(
            yield* service.generateCommitMessage({ cwd: workspaceRoot }),
            "Generated staged commit",
          );
          yield* service.commit({ cwd: workspaceRoot, message: "  ", action: "commit" });
          assert.strictEqual(yield* run(["log", "-1", "--format=%s"]), "Generated staged commit");
          assert.strictEqual(yield* run(["show", "HEAD:file.txt"]), "generated");
          assert.strictEqual(
            yield* fs.readFileString(`${workspaceRoot}/file.txt`),
            "still unstaged\n",
          );
        }).pipe(Effect.provide(layer({ workspaceRoot, baseDir })));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "reverts only selected unstaged edits and untracked files while preserving the index and neighboring files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-revert-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-state-" });
        yield* Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          const service = yield* ReviewService.ReviewService;
          const run = (args: string[]) =>
            git
              .execute({ operation: "review.test", cwd: workspaceRoot, args })
              .pipe(Effect.map((result) => result.stdout.trim()));
          yield* run(["init"]);
          yield* run(["config", "user.name", "Test"]);
          yield* run(["config", "user.email", "test@example.com"]);
          yield* fs.makeDirectory(`${workspaceRoot}/src`);
          yield* fs.writeFileString(`${workspaceRoot}/src/[literal].txt`, "initial\n");
          yield* run(["add", "."]);
          yield* run(["commit", "-m", "initial"]);
          yield* fs.writeFileString(`${workspaceRoot}/src/[literal].txt`, "staged\n");
          yield* run(["add", "."]);
          yield* fs.writeFileString(`${workspaceRoot}/keep.txt`, "keep\n");
          for (const cwd of [workspaceRoot, `${workspaceRoot}/src`]) {
            yield* fs.writeFileString(`${workspaceRoot}/src/[literal].txt`, "unstaged\n");
            yield* fs.writeFileString(`${workspaceRoot}/src/new.txt`, "new\n");
            yield* service.revert({ cwd, paths: ["src/[literal].txt", "src/new.txt"] });
            assert.strictEqual(
              yield* fs.readFileString(`${workspaceRoot}/src/[literal].txt`),
              "staged\n",
            );
            assert.strictEqual(yield* run(["show", ":src/[literal].txt"]), "staged");
            assert.strictEqual(yield* fs.exists(`${workspaceRoot}/src/new.txt`), false);
            assert.strictEqual(yield* fs.readFileString(`${workspaceRoot}/keep.txt`), "keep\n");
          }
          const traversal = yield* service
            .revert({ cwd: workspaceRoot, paths: ["../keep.txt"] })
            .pipe(Effect.flip);
          assert.strictEqual(traversal._tag, "GitCommandError");
        }).pipe(Effect.provide(layer({ workspaceRoot, baseDir })));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("reports a partial revert and refreshes status when cleaning fails after restore", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-review-failed-clean-",
      });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-state-" });
      const invalidations: string[] = [];
      const mutations: string[] = [];
      const failure = new GitCommandError({
        operation: "test.clean",
        cwd: workspaceRoot,
        command: "git clean",
        detail: "Cannot remove selected file.",
      });
      const gitLayer = Layer.effect(
        GitVcsDriver.GitVcsDriver,
        Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          return {
            ...git,
            execute: (request: Parameters<typeof git.execute>[0]) =>
              request.args[0] === "clean"
                ? Effect.fail(failure)
                : git.execute(request).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        if (request.args[0] === "restore") mutations.push("restore");
                      }),
                    ),
                  ),
          };
        }),
      ).pipe(Layer.provide(GitVcsDriver.layer));
      const error = yield* Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        const service = yield* ReviewService.ReviewService;
        const run = (args: string[]) =>
          git.execute({ operation: "review.test", cwd: workspaceRoot, args });
        yield* run(["init"]);
        yield* fs.writeFileString(`${workspaceRoot}/tracked.txt`, "index contents\n");
        yield* run(["add", "tracked.txt"]);
        yield* fs.writeFileString(`${workspaceRoot}/tracked.txt`, "unstaged edits\n");
        yield* fs.writeFileString(`${workspaceRoot}/untracked.txt`, "untracked contents\n");
        return yield* service
          .revert({ cwd: workspaceRoot, paths: ["tracked.txt", "untracked.txt"] })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(layer({ workspaceRoot, baseDir, gitLayer, invalidations })));
      assert.strictEqual(
        yield* fs.readFileString(`${workspaceRoot}/tracked.txt`),
        "index contents\n",
      );
      assert.strictEqual(
        yield* fs.readFileString(`${workspaceRoot}/untracked.txt`),
        "untracked contents\n",
      );
      assert.deepStrictEqual(mutations, ["restore"]);
      assert.deepStrictEqual(invalidations, [workspaceRoot]);
      assert.strictEqual(error._tag, "GitCommandError");
      assert.strictEqual(
        "operation" in error ? error.operation : undefined,
        "ReviewService.revert.untracked",
      );
      assert.include("detail" in error ? error.detail : "", "partially completed");
      assert.strictEqual("cause" in error ? error.cause : undefined, failure);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("reverts a hunk or selected addition without changing the index or other edits", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-review-partial-revert-",
      });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-state-" });
      yield* Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        const service = yield* ReviewService.ReviewService;
        const run = (args: string[]) =>
          git
            .execute({ operation: "review.test", cwd: workspaceRoot, args })
            .pipe(Effect.map((result) => result.stdout));
        yield* fs.makeDirectory(`${workspaceRoot}/nested`);
        yield* run(["init"]);
        yield* run(["config", "user.name", "Test"]);
        yield* run(["config", "user.email", "test@example.com"]);
        yield* fs.writeFileString(`${workspaceRoot}/file.txt`, "alpha\nbeta\ngamma\ndelta\n");
        yield* run(["add", "."]);
        yield* run(["commit", "-m", "initial"]);
        const index = "ALPHA\nbeta\ngamma\ndelta\n";
        yield* fs.writeFileString(`${workspaceRoot}/file.txt`, index);
        yield* run(["add", "."]);
        yield* fs.writeFileString(
          `${workspaceRoot}/file.txt`,
          "ALPHA\nBETA\nextra\nGAMMA\ndelta\n",
        );
        const header = "diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n";
        yield* service.revert({
          cwd: `${workspaceRoot}/nested`,
          paths: [],
          patch: header + "@@ -3,0 +3,1 @@\n+extra\n",
        });
        assert.strictEqual(
          yield* fs.readFileString(`${workspaceRoot}/file.txt`),
          "ALPHA\nBETA\nGAMMA\ndelta\n",
        );
        const hunk = header + "@@ -2,1 +2,1 @@\n-beta\n+BETA\n";
        yield* service.revert({ cwd: workspaceRoot, paths: [], patch: hunk });
        assert.strictEqual(
          yield* fs.readFileString(`${workspaceRoot}/file.txt`),
          "ALPHA\nbeta\nGAMMA\ndelta\n",
        );
        assert.strictEqual(yield* run(["show", ":file.txt"]), index);
        const stale = yield* service
          .revert({ cwd: workspaceRoot, paths: [], patch: hunk })
          .pipe(Effect.flip);
        assert.strictEqual(stale._tag, "GitCommandError");
        assert.strictEqual(
          yield* fs.readFileString(`${workspaceRoot}/file.txt`),
          "ALPHA\nbeta\nGAMMA\ndelta\n",
        );
        assert.strictEqual(yield* run(["show", ":file.txt"]), index);
      }).pipe(Effect.provide(layer({ workspaceRoot, baseDir })));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("rejects diff preview cwd outside the configured workspace roots", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-outside-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const detectCalls: Array<{ readonly cwd: string }> = [];

      const error = yield* Effect.gen(function* () {
        const review = yield* ReviewService.ReviewService;
        return yield* review.getDiffPreview({ cwd: outsideRoot }).pipe(Effect.flip);
      }).pipe(Effect.provide(layer({ workspaceRoot, baseDir, detectCalls })));

      assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      assert.strictEqual(error.operation, "ReviewService.getDiffPreview");
      assert.match(
        "detail" in error ? error.detail : "",
        /must stay within the configured workspace root/,
      );
      assert.deepStrictEqual(detectCalls, []);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "allows previous custom worktree locations but never a filesystem root",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
        const previous = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-old-worktrees-" });
        const outsideRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-outside-" });

        const result = yield* Effect.gen(function* () {
          const review = yield* ReviewService.ReviewService;
          return yield* review.getDiffPreview({ cwd: previous });
        }).pipe(
          Effect.provide(
            layer({
              workspaceRoot,
              baseDir,
              worktreesDirectory: "/",
              previousWorktreesDirectories: [previous],
            }),
          ),
        );
        assert.strictEqual(result.cwd, previous);

        const rootLink = `${baseDir}/root-link`;
        yield* fs.symlink("/", rootLink);
        for (const worktreesDirectory of ["/", rootLink]) {
          const error = yield* Effect.gen(function* () {
            const review = yield* ReviewService.ReviewService;
            return yield* review.getDiffPreview({ cwd: outsideRoot }).pipe(Effect.flip);
          }).pipe(Effect.provide(layer({ workspaceRoot, baseDir, worktreesDirectory })));
          assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows registered project roots outside the server cwd", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-project-" });
      const projectChild = `${projectRoot}/packages/app`;
      yield* fs.makeDirectory(projectChild, { recursive: true });
      const sibling = `${projectRoot}-sibling`;
      yield* fs.makeDirectory(sibling);
      yield* Effect.addFinalizer(() => fs.remove(sibling, { recursive: true }).pipe(Effect.ignore));

      const review = (cwd: string, projectRoots: ReadonlyArray<string> | "unavailable") =>
        Effect.gen(function* () {
          const service = yield* ReviewService.ReviewService;
          return yield* service.getDiffPreview({ cwd });
        }).pipe(Effect.provide(layer({ workspaceRoot, baseDir, projectRoots })));

      assert.strictEqual((yield* review(projectRoot, [projectRoot])).cwd, projectRoot);
      assert.strictEqual((yield* review(projectChild, [projectRoot])).cwd, projectChild);
      const dottedChild = `${projectRoot}/..feature`;
      yield* fs.makeDirectory(dottedChild);
      assert.strictEqual((yield* review(dottedChild, [projectRoot])).cwd, dottedChild);
      for (const [cwd, projectRoots] of [
        [sibling, [projectRoot]],
        [projectRoot, []],
        [projectRoot, "unavailable"],
      ] as const) {
        const error = yield* review(cwd, projectRoots).pipe(Effect.flip);
        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("allows a project's tracked folders outside the project folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-project-" });
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-tracked-" });
      const repository = `${outside}/api`;
      const nested = `${repository}/src`;
      const untracked = `${outside}/web`;
      const linked = `${outside}/api-link`;
      const missing = `${outside}/gone`;
      yield* fs.makeDirectory(nested, { recursive: true });
      yield* fs.makeDirectory(untracked);
      yield* fs.symlink(repository, linked);

      const review = (
        cwd: string,
        trackedFolders: ReadonlyArray<string>,
        projectRoots: ReadonlyArray<string> = [projectRoot],
      ) =>
        Effect.gen(function* () {
          const service = yield* ReviewService.ReviewService;
          return yield* service.getDiffPreview({ cwd });
        }).pipe(Effect.provide(layer({ workspaceRoot, baseDir, projectRoots, trackedFolders })));

      assert.strictEqual((yield* review(repository, [repository])).cwd, repository);
      assert.strictEqual((yield* review(nested, [repository])).cwd, nested);
      // Tracked under a symlink's name, reached by the real path, and the reverse.
      assert.strictEqual((yield* review(repository, [linked])).cwd, repository);
      assert.strictEqual((yield* review(linked, [repository])).cwd, linked);
      // A tracked folder that is gone stays known, as a missing project folder does.
      assert.strictEqual((yield* review(missing, [missing])).cwd, missing);
      for (const [cwd, trackedFolders, projectRoots] of [
        [untracked, [repository], [projectRoot]],
        [outside, [repository], [projectRoot]],
        [repository, [], [projectRoot]],
        // A deleted project is no longer listed, and its tracked folders go with it.
        [repository, [repository], []],
      ] as const) {
        const error = yield* review(cwd, trackedFolders, projectRoots).pipe(Effect.flip);
        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows the worktree a thread is bound to, and nothing else outside the project", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const project = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-project-" });
      const worktreesParent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-worktrees-" });
      const bound = `${worktreesParent}/bound`;
      const deleted = `${worktreesParent}/deleted`;
      const unbound = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-unbound-" });
      const claimed = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-claimed-" });

      yield* Effect.gen(function* () {
        const git = yield* GitVcsDriver.GitVcsDriver;
        const run = (...args: ReadonlyArray<string>) =>
          git.execute({ operation: "ReviewService.test.git", cwd: project, args });
        yield* run("init", "-b", "main");
        yield* run(
          "-c",
          "user.name=ReviewService",
          "-c",
          "user.email=review@example.test",
          "commit",
          "--allow-empty",
          "-m",
          "init",
        );
        yield* run("worktree", "add", "--detach", bound);
        yield* run("worktree", "add", "--detach", deleted);
      }).pipe(
        Effect.provide(
          GitVcsDriver.layer.pipe(
            Layer.provide(ServerConfig.layerTest(workspaceRoot, baseDir)),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      yield* fs.makeDirectory(`${bound}/sub`);

      const review = (cwd: string) =>
        Effect.gen(function* () {
          const service = yield* ReviewService.ReviewService;
          return yield* service.getDiffPreview({ cwd });
        }).pipe(
          Effect.provide(
            layer({
              workspaceRoot,
              baseDir,
              projectRoots: [project],
              threadWorktrees: [
                { worktreePath: bound },
                { worktreePath: claimed },
                { worktreePath: deleted, deleted: true },
                { worktreePath: "t3-review-relative" },
                { worktreePath: "/" },
              ],
            }),
          ),
        );

      for (const cwd of [bound, `${bound}/sub`]) {
        assert.strictEqual((yield* review(cwd)).cwd, cwd);
      }
      for (const cwd of [deleted, unbound, claimed, `${process.cwd()}/t3-review-relative`]) {
        const error = yield* review(cwd).pipe(Effect.flip);
        assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
