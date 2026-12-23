import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as ManagedGuestWorkspace from "../workspace/ManagedGuestWorkspace.ts";
import * as ReviewService from "./ReviewService.ts";

function layer(input: {
  readonly workspaceRoot: string;
  readonly baseDir: string;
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
  const gitDriver = GitVcsDriver.layer.pipe(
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
    Layer.provide(gitDriver),
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        worktreesDirectory: input.worktreesDirectory ?? "",
        previousWorktreesDirectories: [...(input.previousWorktreesDirectories ?? [])],
      }),
    ),
    Layer.provide(serverConfig),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
}

describe("ReviewService", () => {
  it.effect("routes an owning thread's review to its guest and propagates a custody failure", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-workspace-" });
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-base-" });
      const cwd = "/host/pool/slots/slot-01";
      const threadId = ThreadId.make("guest-owner");
      const otherThreadId = ThreadId.make("different-thread");
      const sha = "1".repeat(40);
      const requests: Array<ReadonlyArray<string>> = [];
      const detectCalls: Array<{ readonly cwd: string }> = [];
      const checkout: ManagedGuestWorkspace.GuestWorkspace = {
        workspaceRoot: cwd,
        fileOp: () => Effect.die("Unexpected file operation"),
        git: ({ args }) =>
          Effect.sync(() => {
            requests.push(args);
            const stdout = args.includes("rev-parse")
              ? `${sha}\n`
              : args.includes("--numstat")
                ? [":100644 100644 0000000 0000000 M", "file.txt", "1\t0\tfile.txt", ""].join("\0")
                : "";
            return {
              code: ChildProcessSpawner.ExitCode(0),
              stdout,
              stderr: "",
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            };
          }),
      };
      const reviewLayer = layer({ workspaceRoot, baseDir, detectCalls }).pipe(
        Layer.provide(
          Layer.succeed(ManagedGuestWorkspace.ManagedGuestWorkspace, {
            resolve: (request) =>
              request.threadId === threadId && request.cwd === cwd
                ? Effect.succeed(checkout)
                : Effect.fail(
                    new ManagedGuestWorkspace.ManagedGuestWorkspaceError({ stage: "custody" }),
                  ),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const review = yield* ReviewService.ReviewService;
        const result = yield* review.getDiffPreview({
          cwd,
          threadId,
          sourceKind: "working-tree",
          metadataOnly: true,
        });
        assert.strictEqual(result.sources[0]?.kind, "working-tree");
        assert.deepStrictEqual(result.sources[0]?.files, [
          {
            path: "file.txt",
            previousPath: null,
            changeType: "change",
            additions: 1,
            deletions: 0,
          },
        ]);
        assert.isTrue(result.sources[0]?.patchesDeferred);
        const error = yield* review
          .getDiffPreview({
            cwd,
            threadId: otherThreadId,
            sourceKind: "working-tree",
          })
          .pipe(Effect.flip);
        assert.strictEqual(error._tag, "GitCommandError");
      }).pipe(Effect.provide(reviewLayer));
      assert.deepStrictEqual(detectCalls, []);
      assert.strictEqual(requests.length, 3);
      assert.isTrue(requests.every((args) => args[0] === "-C" && args[1] === "/workspace"));
    }).pipe(Effect.provide(NodeServices.layer)),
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
    }).pipe(Effect.provide(NodeServices.layer)),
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
    }).pipe(Effect.provide(NodeServices.layer)),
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
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
