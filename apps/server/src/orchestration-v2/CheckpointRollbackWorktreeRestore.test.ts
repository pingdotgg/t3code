import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  GitRefName,
  NodeId,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import { ThreadWorktreeRestore } from "../workspace/ThreadWorktreeRestore.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkspaceRepositoryResolver from "../workspace/WorkspaceRepositoryResolver.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import { layerThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
    spawner.string(ChildProcess.make("git", args, { cwd })),
  );

const makeRollbackHarness = Effect.fn("makeRollbackHarness")(function* (options: {
  readonly prefix: string;
  readonly driver?: string;
  readonly expectedDriver?: string;
  readonly instanceId?: string;
  readonly registeredDrivers?: Map<string, string>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: options.prefix }),
  );
  const workspaceRoot = path.join(baseDir, "repo");
  const worktreesDir = path.join(baseDir, "worktrees");
  const worktreePath = path.join(worktreesDir, "repo", "feature");
  const branch = "feature/rollback";

  yield* fileSystem.makeDirectory(workspaceRoot, { recursive: true });
  yield* fileSystem.makeDirectory(path.dirname(worktreePath), { recursive: true });
  yield* runGit(workspaceRoot, ["init", "-b", "main"]);
  yield* runGit(workspaceRoot, ["config", "user.name", "Test User"]);
  yield* runGit(workspaceRoot, ["config", "user.email", "test@example.com"]);
  yield* fileSystem.writeFileString(path.join(workspaceRoot, "file.txt"), "initial\n");
  yield* runGit(workspaceRoot, ["add", "."]);
  yield* runGit(workspaceRoot, ["commit", "-m", "init"]);
  yield* runGit(workspaceRoot, ["branch", branch]);
  yield* runGit(workspaceRoot, ["worktree", "add", worktreePath, branch]);

  const calls: Array<string> = [];
  let openCalls = 0;
  const restoreEntered = Deferred.makeUnsafe<void>();
  const releaseRestore = Deferred.makeUnsafe<void>();

  const instanceId = ProviderInstanceId.make(
    options.instanceId ?? "rollback-worktree-provider-instance",
  );
  const driver = ProviderDriverKind.make(options.driver ?? "codex");
  const registeredDrivers =
    options.registeredDrivers ?? new Map<string, string>([[instanceId, driver]]);

  const threadId = ThreadId.make(`${options.prefix}-thread`);
  const projectId = ProjectId.make(`${options.prefix}-project`);
  const providerThreadId = ProviderThreadId.make(`${options.prefix}-provider-thread`);
  const providerSessionId = ProviderSessionId.make(`${options.prefix}-provider-session`);

  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerPlatform = Layer.mergeAll(
    ServerConfig.layerTest(workspaceRoot, baseDir),
    ServerSettings.layerTest(),
    ManagedPolicy.layerTest(),
  ).pipe(Layer.provideMerge(layerNode));
  const layerPersistence = SqlitePersistence.layerMemory.pipe(Layer.provideMerge(layerPlatform));
  const layerEventInfra = RuntimeLayer.layerEventInfrastructure.pipe(
    Layer.provideMerge(layerPersistence),
  );
  const layerVcs = Layer.mergeAll(VcsDriverRegistry.layer, GitVcsDriver.layer).pipe(
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(VcsProjectConfig.layer),
    Layer.provideMerge(layerPlatform),
  );
  const layerCoreStores = Layer.mergeAll(
    ProjectStore.layer,
    ProjectionStore.layer,
    IdAllocator.layer,
    ThreadCommandExecutor.layer,
    TaskFolderStore.layer,
  ).pipe(Layer.provideMerge(layerEventInfra));
  const layerStores = RuntimeLayer.layerEventSink.pipe(Layer.provideMerge(layerCoreStores));

  const layerGitOnly = GitWorkflowService.layerGitOnly.pipe(Layer.provideMerge(layerVcs));
  const layerObservedGitWorkflow = Layer.effect(
    GitWorkflowService.GitWorkflowService,
    Effect.map(GitWorkflowService.GitWorkflowService, (real) =>
      GitWorkflowService.GitWorkflowService.of({
        ...real,
        pruneWorktrees: (input) =>
          Effect.sync(() => {
            calls.push("prune");
          }).pipe(Effect.andThen(real.pruneWorktrees(input))),
        createWorktree: (input, createOptions) =>
          Effect.sync(() => {
            calls.push("create");
          }).pipe(Effect.andThen(real.createWorktree(input, createOptions))),
      }),
    ),
  ).pipe(Layer.provide(layerGitOnly));

  const layerWorkspace = Layer.mergeAll(
    WorkspaceRepositoryResolver.layer,
    WorkspaceFolders.layer,
    LayoutCommandApprovals.layer,
    CheckpointStore.layer,
  ).pipe(
    Layer.provideMerge(layerVcs),
    Layer.provideMerge(layerStores),
    Layer.provideMerge(layerObservedGitWorkflow),
  );
  const layerTaskFolders = TaskFolders.layer.pipe(Layer.provideMerge(layerWorkspace));

  const layerRealCheckpoints = CheckpointService.layer.pipe(Layer.provideMerge(layerTaskFolders));
  const layerObservedCheckpoints = Layer.effect(
    CheckpointService.CheckpointServiceV2,
    Effect.map(CheckpointService.CheckpointServiceV2, (real) =>
      CheckpointService.CheckpointServiceV2.of({
        ...real,
        restore: (input) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(restoreEntered, undefined);
            yield* Deferred.await(releaseRestore);
            yield* real.restore(input);
            calls.push("files");
          }),
      }),
    ),
  ).pipe(Layer.provide(layerRealCheckpoints));

  const layerWorkspacePaths = WorkspacePaths.layer.pipe(
    Layer.provideMerge(T3ProjectFileLoader.layer),
    Layer.provideMerge(layerPlatform),
  );
  const layerProjectSupport = Layer.mergeAll(
    RepositoryIdentityResolver.layer,
    ProjectFaviconResolver.layer,
    LegacyV1ThreadImporter.layer,
  ).pipe(Layer.provideMerge(layerWorkspacePaths), Layer.provideMerge(layerStores));
  const layerProjects = ProjectService.layer.pipe(
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provideMerge(layerProjectSupport),
    Layer.provideMerge(layerTaskFolders),
  );
  const layerRealWorktreeRestore = layerThreadWorktreeRestore.pipe(
    Layer.provideMerge(layerProjects),
    Layer.provideMerge(layerObservedGitWorkflow),
  );
  const layerWorktreeRestore = Layer.effect(
    ThreadWorktreeRestore,
    Effect.map(ThreadWorktreeRestore, (real) =>
      ThreadWorktreeRestore.of({
        ...real,
        takeRecreated: (recordedThreadId, takeOptions) =>
          Effect.sync(() => {
            if (takeOptions?.action === "record") {
              assert.deepEqual(
                {
                  threadId: recordedThreadId,
                  projectId: takeOptions.projectId,
                  worktreePath: takeOptions.worktreePath,
                },
                { threadId, projectId, worktreePath },
              );
              calls.push("recreated");
            }
            return undefined;
          }),
      }),
    ),
  ).pipe(Layer.provide(layerRealWorktreeRestore));

  const layerSessions = Layer.succeed(
    ProviderSessionManager.ProviderSessionManagerV2,
    ProviderSessionManager.ProviderSessionManagerV2.of({
      shutdown: Effect.void,
      checkCompatible: (input) =>
        Effect.suspend(() => {
          calls.push("checkCompatible");
          return registeredDrivers.get(input.instanceId) === input.expectedDriver
            ? Effect.void
            : Effect.fail(
                new ProviderSessionManager.ProviderSessionOpenError({
                  instanceId: input.instanceId,
                  providerSessionId: input.providerSessionId,
                }),
              );
        }),
      open: () =>
        Effect.sync(() => {
          openCalls += 1;
        }).pipe(Effect.andThen(Effect.die("a rollback with no runs must not open a session"))),
      get: () => Effect.succeedNone,
      isLive: () => Effect.succeed(false),
      releaseIfIdle: () => Effect.succeed(false),
      close: () => Effect.void,
      closeInstance: () => Effect.void,
      withInstanceClosed: (_instanceId, effect) => effect,
      release: () => Effect.void,
      detach: () => Effect.void,
      otherWorkingThreads: () => Effect.succeed([]),
      releaseUnlessBusy: () => Effect.succeed(true),
      holdForTurnStart: (_input, effect) => effect,
      forgetLoadedProviderThread: () => Effect.void,
      subscribePromptSuggestion: () => Stream.empty,
    }),
  );

  const layerRuntimePolicy = Layer.succeed(
    RuntimePolicy.RuntimePolicyV2,
    RuntimePolicy.RuntimePolicyV2.of({
      resolve: ({ thread }) =>
        Effect.succeed({
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          cwd: thread.worktreePath ?? workspaceRoot,
          approvalPolicy: "never",
          sandboxPolicy: { type: "dangerFullAccess" },
        }),
    }),
  );

  const layerBase = Layer.mergeAll(
    layerPlatform,
    layerVcs,
    layerStores,
    layerTaskFolders,
    layerObservedCheckpoints,
    layerObservedGitWorkflow,
    layerWorktreeRestore,
    layerSessions,
    layerRuntimePolicy,
  );

  const layer = CheckpointRollbackService.layer.pipe(Layer.provideMerge(layerBase));

  return {
    baseDir,
    workspaceRoot,
    worktreePath,
    branch,
    threadId,
    projectId,
    providerThreadId,
    providerSessionId,
    instanceId,
    driver,
    calls,
    getOpenCalls: () => openCalls,
    restoreEntered,
    releaseRestore,
    layer,
  };
});

const seedNoRunRollbackState = Effect.fn("seedNoRunRollbackState")(function* (input: {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly threadId: ThreadId;
  readonly worktreePath: string;
  readonly branch: string;
  readonly providerThreadId: ProviderThreadId;
  readonly providerSessionId: ProviderSessionId;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
}) {
  const now = yield* DateTime.now;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const checkpoints = yield* CheckpointService.CheckpointServiceV2;
  const modelSelection = { instanceId: input.instanceId, model: "test-model" };

  yield* projectStore.apply({
    type: "project.created",
    eventId: EventId.make(`${input.projectId}:created`),
    sequence: 1,
    aggregateKind: "project",
    aggregateId: input.projectId,
    occurredAt: now.toString(),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    payload: {
      projectId: input.projectId,
      title: "Rollback Worktree Project",
      workspaceRoot: input.workspaceRoot,
      defaultModelSelection: modelSelection,
      scripts: [],
      createdAt: now.toString(),
      updatedAt: now.toString(),
    },
  });

  const scope = yield* checkpoints.prepareRootRunScope({
    threadId: input.threadId,
    runId: RunId.make(`${input.threadId}:seed-run`),
    rootNodeId: NodeId.make(`${input.threadId}:seed-node`),
    providerThreadId: input.providerThreadId,
    cwd: input.worktreePath,
    createdAt: now,
  });
  yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 });
  const checkpoint = yield* checkpoints.materializeBaselineCheckpoint({
    scope,
    ordinalWithinScope: 0,
    nodeId: scope.nodeId,
    capturedAt: now,
  });

  const threadPayload: OrchestrationV2AppThread = {
    id: input.threadId,
    projectId: input.projectId,
    title: "Rollback Worktree Thread",
    providerInstanceId: input.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: GitRefName.make(input.branch),
    worktreePath: input.worktreePath,
    activeProviderThreadId: input.providerThreadId,
    createdBy: "user",
    creationSource: "web",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    archivedAt: null,
    settledAt: null,
    settledOverride: null,
    lastVisitedAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  };

  yield* eventSink.write({
    commandId: CommandId.make(`${input.threadId}:seed`),
    events: [
      {
        id: EventId.make(`${input.threadId}:created`),
        type: "thread.created",
        threadId: input.threadId,
        occurredAt: now,
        payload: { ...threadPayload, activeProviderThreadId: null },
      },
      {
        id: EventId.make(`${input.threadId}:provider-thread`),
        type: "provider-thread.updated",
        threadId: input.threadId,
        providerInstanceId: input.instanceId,
        occurredAt: now,
        payload: {
          id: input.providerThreadId,
          driver: input.driver,
          providerInstanceId: input.instanceId,
          providerSessionId: input.providerSessionId,
          appThreadId: input.threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        id: EventId.make(`${input.threadId}:metadata`),
        type: "thread.metadata-updated",
        threadId: input.threadId,
        occurredAt: now,
        payload: threadPayload,
      },
      {
        id: EventId.make(`${input.threadId}:scope`),
        type: "checkpoint-scope.created",
        threadId: input.threadId,
        providerInstanceId: input.instanceId,
        occurredAt: now,
        payload: scope,
      },
      {
        id: EventId.make(`${input.threadId}:checkpoint`),
        type: "checkpoint.captured",
        threadId: input.threadId,
        providerInstanceId: input.instanceId,
        occurredAt: now,
        payload: checkpoint,
      },
    ],
  });

  return { checkpointId: checkpoint.id, scopeId: scope.id };
});

it.effect.each(["cleanup-first", "rollback-first"] as const)(
  "no-run rollback checks compatibility without opening a session and records recreated worktree (%s)",
  (order) =>
    Effect.gen(function* () {
      const harness = yield* makeRollbackHarness({ prefix: `t3-rollback-${order}` });
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const releaseCleanup = Deferred.makeUnsafe<void>();
      let cleanupEntered = false;

      yield* Effect.gen(function* () {
        const { checkpointId, scopeId } = yield* seedNoRunRollbackState(harness);
        yield* fileSystem.writeFileString(path.join(harness.worktreePath, "file.txt"), "dirty\n");

        const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
        const cleanupEffect = withWorkspaceLease(
          harness.worktreePath,
          Effect.gen(function* () {
            cleanupEntered = true;
            if (order === "cleanup-first") yield* Deferred.await(releaseCleanup);
            yield* fileSystem.remove(harness.worktreePath, { recursive: true, force: true });
            harness.calls.push("cleanup");
          }),
        );

        const cleanup =
          order === "cleanup-first"
            ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
            : undefined;
        const rollback = yield* service
          .execute({
            threadId: harness.threadId,
            providerThreadId: harness.providerThreadId,
            checkpointId,
            scopeId,
            restoreFiles: true,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));

        if (order === "cleanup-first") {
          assert.deepEqual(harness.calls, []);
          yield* Deferred.succeed(releaseCleanup, undefined);
          yield* Deferred.await(harness.restoreEntered);
          yield* Deferred.succeed(harness.releaseRestore, undefined);
          if (cleanup !== undefined) yield* Fiber.join(cleanup);
          yield* Fiber.join(rollback);
          assert.deepEqual(harness.calls, [
            "cleanup",
            "checkCompatible",
            "recreated",
            "prune",
            "create",
            "checkCompatible",
            "files",
          ]);
          assert.equal(
            yield* fileSystem.readFileString(path.join(harness.worktreePath, "file.txt")),
            "initial\n",
          );
        } else {
          yield* Deferred.await(harness.restoreEntered);
          const laterCleanup = yield* cleanupEffect.pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          assert.isFalse(cleanupEntered);
          yield* Deferred.succeed(harness.releaseRestore, undefined);
          yield* Fiber.join(rollback);
          yield* Fiber.join(laterCleanup);
          assert.isTrue(cleanupEntered);
          assert.deepEqual(harness.calls, ["checkCompatible", "files", "cleanup"]);
        }
        assert.equal(harness.getOpenCalls(), 0);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "checks provider compatibility before recreating a leftover folder and preserves user files on refusal",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeRollbackHarness({
        prefix: "t3-rollback-retired",
        driver: "grok",
        instanceId: "grok",
        registeredDrivers: new Map<string, string>(),
      });
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      yield* Effect.gen(function* () {
        const { checkpointId, scopeId } = yield* seedNoRunRollbackState(harness);
        // Simulate a failed worktree removal that left behind a folder with unsaved files.
        yield* fileSystem.remove(harness.worktreePath, { recursive: true, force: true });
        yield* fileSystem.makeDirectory(harness.worktreePath, { recursive: true });
        yield* fileSystem.writeFileString(path.join(harness.worktreePath, "unsaved.txt"), "keep");
        harness.calls.push("cleanup");

        const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
        const error = yield* service
          .execute({
            threadId: harness.threadId,
            providerThreadId: harness.providerThreadId,
            checkpointId,
            scopeId,
            restoreFiles: true,
          })
          .pipe(Effect.flip);

        assert.equal(error._tag, "CheckpointRollbackExecutionError");
        assert.deepEqual(harness.calls, ["cleanup", "checkCompatible"]);
        assert.equal(harness.getOpenCalls(), 0);
        assert.deepEqual(yield* fileSystem.readDirectory(harness.worktreePath), ["unsaved.txt"]);
        assert.equal(
          yield* fileSystem.readFileString(path.join(harness.worktreePath, "unsaved.txt")),
          "keep",
        );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
