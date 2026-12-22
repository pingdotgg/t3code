// oxlint-disable effecttsgo/node-builtin-import -- Exercise Windows path semantics on any host.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  VcsUnsupportedOperationError,
  type ProjectTrackedFolder,
  type ThreadWorkspaceRevision,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as NodePath from "node:path";

import * as ServerConfig from "../config.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriver from "../vcs/VcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { repositoryIdentityResolverTestLayer } from "../../testkit/PullRequestFixtures.ts";
import { workspaceFixture } from "../../testkit/workspaceFixtures.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import { assertCheckoutIdle, busyThreadsInCheckout } from "./sharedCheckoutGuard.ts";

const projectId = ProjectId.make("project-a");
const otherProjectId = ProjectId.make("project-b");
const nestedProjectId = ProjectId.make("project-nested");
const childRepositoryProjectId = ProjectId.make("project-child-repository");
const trackedProjectId = ProjectId.make("project-tracked");
const trackedNestedProjectId = ProjectId.make("project-tracked-nested");
const missingTrackedProjectId = ProjectId.make("project-tracked-missing");

const thread = (
  title: string,
  overrides: {
    readonly projectId?: ProjectId;
    readonly worktreePath?: string | null;
    readonly activityRunStatus?: "preparing" | "starting" | "running" | "waiting" | null;
    readonly archived?: boolean;
    readonly workspace?: ThreadWorkspaceRevision;
  } = {},
) => ({
  archived: overrides.archived ?? false,
  id: ThreadId.make(title),
  title,
  projectId: overrides.projectId ?? projectId,
  worktreePath: overrides.worktreePath ?? null,
  ...(overrides.workspace === undefined ? {} : { workspace: overrides.workspace }),
  activityRunStatus:
    overrides.activityRunStatus === undefined ? "running" : overrides.activityRunStatus,
});

describe("busyThreadsInCheckout", () => {
  it("finds running local threads in the project root checkout", () => {
    const busy = busyThreadsInCheckout({
      checkoutPaths: ["/repo"],
      projectIds: new Set([projectId]),
      threads: [
        thread("local running"),
        thread("local idle", { activityRunStatus: null }),
        thread("worktree running", { worktreePath: "/worktrees/a" }),
        thread("other project", { projectId: otherProjectId }),
      ],
    });

    expect(busy.map(({ title }) => title)).toEqual(["local running"]);
  });

  it("finds running threads that share a worktree", () => {
    const busy = busyThreadsInCheckout({
      checkoutPaths: ["/worktrees/a"],
      projectIds: new Set(),
      threads: [
        thread("same worktree", { worktreePath: "/worktrees/a", activityRunStatus: "waiting" }),
        thread("other worktree", { worktreePath: "/worktrees/b" }),
        thread("local running"),
      ],
    });

    expect(busy.map(({ title }) => title)).toEqual(["same worktree"]);
  });
});

describe("assertCheckoutIdle", () => {
  const guardLayer = (input: {
    readonly repositoryRoot: string | ((cwd: string) => string | null);
    readonly threads: ReadonlyArray<ReturnType<typeof thread>>;
    readonly projects?: ReadonlyArray<{
      readonly id: ProjectId;
      readonly workspaceRoot: string;
      readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
    }>;
    readonly windows?: boolean;
    readonly taskFolder?: { readonly root: string; readonly projectPath: string };
  }) => {
    const databaseLayer = Layer.fresh(SqlitePersistence.layerMemory);
    const basePlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
    const layerPlatform = input.windows
      ? Layer.effect(
          Path.Path,
          Effect.map(Path.Path, (path) => ({
            ...path,
            sep: NodePath.win32.sep,
            relative: NodePath.win32.relative,
            isAbsolute: NodePath.win32.isAbsolute,
          })),
        ).pipe(Layer.provideMerge(basePlatform))
      : basePlatform;
    const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-shared-guard-",
    }).pipe(Layer.provide(layerPlatform));
    const layerServerSettings = ServerSettings.layerTest();
    const layerVcsDriver = Layer.mergeAll(GitVcsDriver.layer, GitVcsDriver.layerVcs).pipe(
      Layer.provideMerge(VcsProcess.layer),
      Layer.provide(layerServerConfig),
      Layer.provide(layerPlatform),
    );
    const layerVcsRegistry = Layer.effect(
      VcsDriverRegistry.VcsDriverRegistry,
      Effect.gen(function* () {
        const driver = yield* VcsDriver.VcsDriver;
        const detect: VcsDriverRegistry.VcsDriverRegistry["Service"]["detect"] = (resolveInput) => {
          const rootPath =
            typeof input.repositoryRoot === "function"
              ? input.repositoryRoot(resolveInput.cwd)
              : resolveInput.cwd === "/repo/missing"
                ? null
                : resolveInput.cwd.startsWith("/repo/child")
                  ? "/repo/child"
                  : input.repositoryRoot;
          if (rootPath === null) return Effect.succeed(null);
          return Effect.succeed({
            kind: "git" as const,
            repository: {
              kind: "git" as const,
              rootPath,
              metadataPath: null,
              freshness: {
                source: "live-local" as const,
                observedAt: DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"),
                expiresAt: Option.none(),
              },
            },
            driver,
          });
        };
        return VcsDriverRegistry.VcsDriverRegistry.of({
          get: (kind) =>
            kind === "git"
              ? Effect.succeed(driver)
              : Effect.fail(
                  new VcsUnsupportedOperationError({
                    operation: "VcsDriverRegistry.get",
                    kind,
                    detail: `No ${kind} VCS driver is registered.`,
                  }),
                ),
          detect,
          resolve: (resolveInput) =>
            detect(resolveInput).pipe(
              Effect.filterOrFail(
                (handle): handle is VcsDriverRegistry.VcsDriverHandle => handle !== null,
                () =>
                  new VcsUnsupportedOperationError({
                    operation: "VcsDriverRegistry.resolve",
                    kind: "unknown",
                    detail: `No supported VCS repository was detected at ${resolveInput.cwd}.`,
                  }),
              ),
            ),
        });
      }),
    ).pipe(Layer.provide(layerVcsDriver));
    const layerGitWorkflow = GitWorkflowService.layerGitOnly.pipe(
      Layer.provide(layerVcsRegistry),
      Layer.provideMerge(layerVcsDriver),
      Layer.provideMerge(layerPlatform),
    );
    const layerWorkspacePaths = Layer.succeed(
      WorkspacePaths.WorkspacePaths,
      WorkspacePaths.WorkspacePaths.of({
        normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
        resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
          Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
      }),
    );
    const layerProjects = RuntimeLayer.layerProjectService.pipe(
      Layer.provideMerge(ProjectEnrichmentService.layer),
      Layer.provideMerge(layerWorkspacePaths),
      Layer.provideMerge(repositoryIdentityResolverTestLayer()),
      Layer.provideMerge(
        Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
          invalidate: () => Effect.void,
          resolvePath: () => Effect.succeed(null),
        }),
      ),
      Layer.provideMerge(databaseLayer),
      Layer.provideMerge(layerServerSettings),
      Layer.provideMerge(layerServerConfig),
      Layer.provideMerge(layerPlatform),
    );
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
      { name: "shared-checkout-guard" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false },
    );
    const layerThreadManagement = ThreadManagementService.layer.pipe(
      Layer.provideMerge(DocumentText.layer),
      Layer.provideMerge(layerOrchestrator),
      Layer.provideMerge(CommandReceiptStore.layer),
      Layer.provideMerge(databaseLayer),
      Layer.provideMerge(layerServerSettings),
      Layer.provideMerge(layerPlatform),
    );
    const layerTaskFolders = TaskFolders.layer.pipe(
      Layer.provideMerge(TaskFolderStore.layer),
      Layer.provideMerge(LayoutCommandApprovals.layer),
      Layer.provideMerge(ProjectStore.layer),
      Layer.provideMerge(ProjectionStore.layer),
      Layer.provideMerge(ManagedPolicy.layerTest()),
      Layer.provideMerge(layerGitWorkflow),
      Layer.provideMerge(layerServerSettings),
      Layer.provideMerge(layerServerConfig),
      Layer.provideMerge(databaseLayer),
      Layer.provideMerge(layerPlatform),
    );

    const projectsToSeed = input.projects ?? [
      { id: projectId, workspaceRoot: "/repo" },
      {
        id: nestedProjectId,
        workspaceRoot: input.windows ? String.raw`C:\repo\packages\app` : "/repo/packages/app",
      },
      { id: childRepositoryProjectId, workspaceRoot: "/repo/child" },
      {
        id: trackedProjectId,
        workspaceRoot: "/workspace",
        trackedFolders: [{ path: "/repo", name: "repo" }],
      },
      {
        id: trackedNestedProjectId,
        workspaceRoot: "/workspace-nested",
        trackedFolders: [{ path: "/repo/packages/lib", name: "lib" }],
      },
      {
        id: missingTrackedProjectId,
        workspaceRoot: "/workspace-missing",
        trackedFolders: [{ path: "/repo/missing", name: "missing" }],
      },
      { id: otherProjectId, workspaceRoot: "/other" },
    ];

    const seed = Layer.effectDiscard(
      Effect.gen(function* () {
        const projectStore = yield* ProjectStore.ProjectStoreV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const taskFolderStore = yield* TaskFolderStore.TaskFolderStore;
        const nowIso = "2026-08-01T00:00:00.000Z";
        const now = DateTime.makeUnsafe(nowIso);
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "gpt-5" };

        for (const [index, project] of projectsToSeed.entries()) {
          yield* projectStore.apply({
            sequence: index + 1,
            eventId: EventId.make(`event:project:${project.id}`),
            aggregateKind: "project",
            aggregateId: project.id,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            occurredAt: nowIso,
            payload: {
              projectId: project.id,
              title: project.id,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: null,
              scripts: [],
              trackedFolders: project.trackedFolders ?? [],
              createdAt: nowIso,
              updatedAt: nowIso,
            },
          });
        }

        for (const candidate of input.threads) {
          yield* projectionStore.apply({
            id: EventId.make(`event:thread:${candidate.id}`),
            type: "thread.created",
            threadId: candidate.id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: candidate.id,
              projectId: candidate.projectId,
              title: candidate.title,
              providerInstanceId: instanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: candidate.worktreePath,
              ...(candidate.workspace === undefined ? {} : { workspace: candidate.workspace }),
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: null,
                relationshipToParent: null,
                rootThreadId: candidate.id,
              },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: candidate.archived ? now : null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });
          if (candidate.activityRunStatus !== null) {
            const runId = RunId.make(`run:${candidate.id}`);
            yield* projectionStore.apply({
              id: EventId.make(`event:run:${candidate.id}`),
              type: "run.created",
              threadId: candidate.id,
              runId,
              occurredAt: now,
              payload: {
                id: runId,
                threadId: candidate.id,
                ordinal: 1,
                providerInstanceId: instanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId: MessageId.make(`message:${candidate.id}`),
                rootNodeId: null,
                activeAttemptId: null,
                status: candidate.activityRunStatus,
                requestedAt: now,
                startedAt: now,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            });
          }
        }

        if (input.taskFolder !== undefined) {
          yield* taskFolderStore.put({
            root: input.taskFolder.root,
            projectId,
            projectRoot: "/shop",
            anchor: "/",
            projectPath: input.taskFolder.projectPath,
            projectIsWorktree: false,
            repositories: [],
          });
        }
      }),
    );

    const services = Layer.mergeAll(
      layerPlatform,
      layerGitWorkflow,
      layerProjects,
      layerThreadManagement,
      layerTaskFolders,
    );
    return seed.pipe(Layer.provideMerge(services));
  };

  it.effect("refuses a switch from a subdirectory of a busy checkout", () =>
    Effect.gen(function* () {
      const error = yield* assertCheckoutIdle("test", "/repo/src").pipe(
        Effect.flip,
        Effect.provide(guardLayer({ repositoryRoot: "/repo", threads: [thread("local running")] })),
      );
      expect(error.detail).toContain("'local running'");
    }),
  );

  it.effect(
    "refuses a switch in a repository of a running multi-repository thread's task folder",
    () =>
      Effect.gen(function* () {
        const error = yield* assertCheckoutIdle("test", "/tasks/a/shop/api").pipe(
          Effect.flip,
          Effect.provide(
            guardLayer({
              repositoryRoot: "/tasks/a/shop/api",
              projects: [
                {
                  id: projectId,
                  workspaceRoot: "/shop",
                  trackedFolders: [{ path: "/shop/api", name: "api" }],
                },
              ],
              threads: [thread("working on api", { worktreePath: "/tasks/a/shop" })],
              taskFolder: { root: "/tasks/a", projectPath: "/tasks/a/shop" },
            }),
          ),
        );
        expect(error.detail).toContain("'working on api'");
      }),
  );

  it.effect("refuses a switch while a nested project or archived thread is working", () =>
    Effect.gen(function* () {
      const error = yield* assertCheckoutIdle("test", "/repo").pipe(
        Effect.flip,
        Effect.provide(
          guardLayer({
            repositoryRoot: "/repo",
            threads: [
              thread("nested running", { projectId: nestedProjectId }),
              thread("archived running", { archived: true }),
              thread("other running", { projectId: otherProjectId }),
              thread("child repository running", { projectId: childRepositoryProjectId }),
            ],
          }),
        ),
      );
      // Exactly these two: a third busy thread would read "and 1 more".
      expect(error.detail).toMatch(
        /^'(nested|archived) running' and '(nested|archived) running' are still working/,
      );
    }),
  );

  it.effect("refuses a switch while a local thread shares the checkout via a tracked folder", () =>
    Effect.gen(function* () {
      const error = yield* assertCheckoutIdle("test", "/repo/src").pipe(
        Effect.flip,
        Effect.provide(
          guardLayer({
            repositoryRoot: "/repo",
            threads: [
              thread("tracked running", { projectId: trackedProjectId }),
              thread("tracked nested running", { projectId: trackedNestedProjectId }),
              thread("tracked worktree running", {
                projectId: trackedProjectId,
                worktreePath: "/worktrees/a",
              }),
              thread("tracked missing running", { projectId: missingTrackedProjectId }),
            ],
          }),
        ),
      );
      // Exactly these two: a third busy thread would read "and 1 more".
      expect(error.detail).toMatch(
        /^('tracked running' and 'tracked nested running'|'tracked nested running' and 'tracked running') are still working/,
      );
    }),
  );

  it.effect("matches Windows nested tracked folders without false prefix matches", () =>
    Effect.gen(function* () {
      const error = yield* assertCheckoutIdle("test", "C:\\repo\\src").pipe(
        Effect.flip,
        Effect.provide(
          guardLayer({
            repositoryRoot: (cwd) =>
              cwd.toLowerCase().startsWith("c:\\repo\\") ? "C:\\repo" : null,
            projects: [
              {
                id: trackedProjectId,
                workspaceRoot: "C:\\workspace",
                trackedFolders: [{ path: "C:\\repo", name: "repo" }],
              },
              {
                id: trackedNestedProjectId,
                workspaceRoot: "C:\\workspace-nested",
                trackedFolders: [{ path: "C:\\repo\\packages\\lib", name: "lib" }],
              },
              {
                id: otherProjectId,
                workspaceRoot: "C:\\workspace-other",
                trackedFolders: [{ path: "C:\\repo-other", name: "repo-other" }],
              },
            ],
            threads: [
              thread("win tracked running", { projectId: trackedProjectId }),
              thread("win nested running", { projectId: trackedNestedProjectId }),
              thread("win prefix other running", { projectId: otherProjectId }),
            ],
          }),
        ),
      );
      expect(error.detail).toMatch(
        /^('win tracked running' and 'win nested running'|'win nested running' and 'win tracked running') are still working/,
      );
    }),
  );

  it.effect("refuses a switch in a freshly discovered child repo before snapshot sync", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempRoot = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-shared-guard-test-",
      });
      const workspace = path.join(tempRoot, "workspace");
      const otherWorkspace = path.join(tempRoot, "other-workspace");
      const newRepo = path.join(workspace, "new-repo");
      const newRepoSrc = path.join(newRepo, "src");
      const ignoredRepo = path.join(workspace, "ignored-repo");
      for (const dir of [
        otherWorkspace,
        newRepoSrc,
        path.join(newRepo, ".git"),
        path.join(ignoredRepo, ".git"),
      ]) {
        yield* fileSystem.makeDirectory(dir, { recursive: true });
      }
      yield* fileSystem.writeFileString(
        path.join(workspace, "t3.json"),
        JSON.stringify({ ignoreRepositories: ["ignored-repo"] }),
      );

      const projects = [
        { id: trackedProjectId, workspaceRoot: workspace, trackedFolders: [] },
        { id: otherProjectId, workspaceRoot: otherWorkspace, trackedFolders: [] },
      ];
      const threads = [
        thread("workspace local running", { projectId: trackedProjectId }),
        thread("sibling local running", { projectId: otherProjectId }),
      ];

      const error = yield* assertCheckoutIdle("test", newRepoSrc).pipe(
        Effect.flip,
        Effect.provide(
          guardLayer({
            repositoryRoot: newRepo,
            projects,
            threads,
          }),
        ),
      );
      expect(error.detail).toMatch(/^'workspace local running' is still working/);

      yield* assertCheckoutIdle("test", ignoredRepo).pipe(
        Effect.provide(
          guardLayer({
            repositoryRoot: ignoredRepo,
            projects,
            threads,
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["direct", "symlink"])(
    "refuses a switch when a running project tracks the checkout via %s path",
    (spelling) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const repo = path.join(root, "api");
        const alias = path.join(root, "link");
        const workspaceRoot = path.join(root, "app");
        yield* fs.makeDirectory(workspaceRoot);
        yield* fs.makeDirectory(path.join(repo, ".git"), { recursive: true });
        yield* fs.symlink(repo, alias);
        const trackedFolders = [{ path: spelling === "direct" ? repo : alias, name: "api" }];
        const refusal = yield* assertCheckoutIdle("GitWorkflowService.switchRef", repo).pipe(
          Effect.match({ onFailure: (error) => error.detail, onSuccess: () => "allowed" }),
          Effect.provide(
            guardLayer({
              repositoryRoot: repo,
              projects: [
                { id: projectId, workspaceRoot, trackedFolders },
                { id: otherProjectId, workspaceRoot: repo },
              ],
              threads: [thread("editing api")],
            }),
          ),
        );
        expect(refusal).toContain("'editing api' is still working");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a switch while a thread works in a subfolder or symlink of the checkout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-shared-guard-sub-" }),
      );
      const repo = path.join(root, "repo");
      const repoSub = path.join(repo, "apps", "web");
      const nestedRepo = path.join(repo, "child");
      const otherRepo = path.join(root, "other");
      const aliasSub = path.join(root, "alias-sub");
      for (const dir of [repoSub, path.join(nestedRepo, ".git"), path.join(otherRepo, ".git")]) {
        yield* fs.makeDirectory(dir, { recursive: true });
      }
      yield* fs.symlink(repoSub, aliasSub);

      const check = (worktreePath: string) =>
        assertCheckoutIdle("GitWorkflowService.switchRef", repo).pipe(
          Effect.match({ onFailure: (error) => error.detail, onSuccess: () => "allowed" }),
          Effect.provide(
            guardLayer({
              repositoryRoot: (cwd) =>
                cwd === nestedRepo || cwd === otherRepo
                  ? cwd
                  : cwd === repo || cwd === repoSub
                    ? repo
                    : null,
              threads: [thread("running", { worktreePath })],
            }),
          ),
        );

      expect(yield* check(repoSub)).toContain("'running' is still working");
      expect(yield* check(aliasSub)).toContain("'running' is still working");
      expect(yield* check(nestedRepo)).toBe("allowed");
      expect(yield* check(otherRepo)).toBe("allowed");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("allows a switch when no thread is working", () =>
    assertCheckoutIdle("test", "/repo").pipe(
      Effect.provide(
        guardLayer({
          repositoryRoot: "/repo",
          threads: [
            thread("local idle", { activityRunStatus: null }),
            thread("tracked worktree running", {
              projectId: trackedProjectId,
              worktreePath: "/worktrees/a",
            }),
            thread("tracked missing running", { projectId: missingTrackedProjectId }),
          ],
        }),
      ),
    ),
  );

  it.effect("refuses a switch in a running thread's secondary workspace checkout", () =>
    Effect.gen(function* () {
      const busy = {
        ...thread("side chat", { worktreePath: "/tasks/frontend" }),
        workspace: workspaceFixture(),
      };
      const failure = yield* assertCheckoutIdle("test", "/tasks/backend").pipe(
        Effect.result,
        Effect.provide(guardLayer({ repositoryRoot: "/tasks/backend", threads: [busy] })),
      );
      expect(failure._tag).toBe("Failure");
    }),
  );

  it.effect("refuses to switch a Windows checkout shared by a busy nested project", () =>
    Effect.gen(function* () {
      const repositoryRoot = String.raw`C:\repo`;
      const failure = yield* assertCheckoutIdle("test", repositoryRoot).pipe(
        Effect.result,
        Effect.provide(
          guardLayer({
            repositoryRoot,
            threads: [thread("nested running", { projectId: nestedProjectId })],
            windows: true,
          }),
        ),
      );
      expect(failure._tag).toBe("Failure");
    }),
  );

  it.effect("matches the Git root to a Windows workspace resource using another slash style", () =>
    Effect.gen(function* () {
      const workspace = workspaceFixture();
      const busy = {
        ...thread("side chat", { worktreePath: String.raw`D:\another-repo` }),
        workspace: {
          ...workspace,
          resources: workspace.resources.map((resource, index) =>
            index === 0 ? { ...resource, checkoutRoot: String.raw`C:\repo` } : resource,
          ),
        },
      };
      const failure = yield* assertCheckoutIdle("test", String.raw`C:\repo\packages\app`).pipe(
        Effect.result,
        Effect.provide(guardLayer({ repositoryRoot: "C:/repo", threads: [busy], windows: true })),
      );
      expect(failure._tag).toBe("Failure");
    }),
  );
});
