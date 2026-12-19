import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ManagedProjectFolders from "./ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as ProjectSetupScriptRunner from "./ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as ScratchThreadAutoAssignService from "./ScratchThreadAutoAssignService.ts";
import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";
import * as ThreadWorkspaceService from "./ThreadWorkspaceService.ts";
import * as WorktreeSetupTracker from "./WorktreeSetupTracker.ts";

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const NOW = DateTime.makeUnsafe("2026-12-16T03:00:00Z");

function makeRuntimeTestLayer(options?: {
  readonly decorateThreadManagement?: (
    base: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
  readonly decorateProjectService?: (
    base: ProjectService.ProjectService["Service"],
  ) => ProjectService.ProjectService["Service"];
}) {
  const layerRoot = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerConfigAndSettings = Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-scratch-auto-assign-test-" }),
    ServerSettings.layerTest(),
    ProcessRunner.layer,
    FeatureFlags.layer,
    FetchHttpClient.layer,
    SqlitePersistence.layerMemory,
  ).pipe(Layer.provideMerge(layerRoot));

  const layerVcsProcess = VcsProcess.layer.pipe(Layer.provideMerge(layerConfigAndSettings));
  const layerGitVcsDriver = GitVcsDriver.layer.pipe(Layer.provideMerge(layerVcsProcess));
  const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(Layer.provideMerge(layerVcsProcess));

  const layerSourceControl = SourceControlProviderRegistry.layer.pipe(
    Layer.provide(SourceControlBuiltInDrivers.layer),
    Layer.provide(ServerSourceControlHost.layer),
    Layer.provideMerge(layerGitVcsDriver),
    Layer.provideMerge(layerVcsDriverRegistry),
  );

  const layerFavicon = ProjectFaviconResolver.layer.pipe(
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(T3ProjectFileLoader.layer),
    Layer.provideMerge(layerConfigAndSettings),
  );
  const layerRepoIdentity = RepositoryIdentityResolver.layer.pipe(
    Layer.provideMerge(layerConfigAndSettings),
  );
  const layerEnrichment = ProjectEnrichmentService.layer.pipe(
    Layer.provideMerge(layerFavicon),
    Layer.provideMerge(layerRepoIdentity),
  );
  const layerProjectServiceBase = RuntimeLayer.layerProjectService.pipe(
    Layer.provideMerge(layerEnrichment),
    Layer.provideMerge(layerSourceControl),
  );
  const layerProjectService = options?.decorateProjectService
    ? Layer.effect(
        ProjectService.ProjectService,
        Effect.map(ProjectService.ProjectService, options.decorateProjectService),
      ).pipe(Layer.provideMerge(layerProjectServiceBase))
    : layerProjectServiceBase;

  const driver = ProviderDriverKind.make("codex");
  const orchestrationAdapter = {
    instanceId: modelSelection.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("unused session"),
  } as ProviderAdapter.ProviderAdapter["Service"];
  const providerInstance: ProviderInstance = {
    instanceId: modelSelection.instanceId,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: "codex:test" },
    displayName: "Codex test",
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
    orchestrationAdapter,
    textGeneration: {} as ProviderInstance["textGeneration"],
  };
  const layerProviderInstances = Layer.merge(
    ModelManifest.layerTest,
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (id) =>
        Effect.succeed(id === providerInstance.instanceId ? providerInstance : undefined),
      listInstances: Effect.succeed([providerInstance]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  );

  const layerPlatformDeps = Layer.mergeAll(
    layerProviderInstances,
    ProviderInstallationGate.layer,
    McpSessionRegistryTestkit.layer,
    McpProviderSessions.layer,
    WorktreeSetupTracker.layer,
    ProjectCloneTracker.layer.pipe(
      Layer.provide(SourceControlRepositoryService.layer.pipe(Layer.provide(layerSourceControl))),
    ),
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("scratch-auto-assign-test")),
      getDescriptor: Effect.die("unused"),
    }),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: () => Effect.succeed({ status: "no-script" }),
    }),
    CheckpointStore.layer,
    GitWorkflow.layerGitOnly,
    layerNoTaskFolders,
  ).pipe(Layer.provideMerge(layerProjectService));

  const layerBaseOrchestration = Layer.mergeAll(
    RuntimeLayer.layer,
    RuntimeLayer.layerEventSink,
    RuntimeLayer.layerEventInfrastructure,
    ProjectStore.layer,
    ProjectionStore.layer,
    EffectOutbox.layer,
    ThreadCommandExecutor.layer,
    CommandReceiptStore.layer,
  ).pipe(Layer.provideMerge(layerPlatformDeps));

  const layerThreads = options?.decorateThreadManagement
    ? Layer.effect(
        ThreadManagementService.ThreadManagementService,
        Effect.map(
          ThreadManagementService.ThreadManagementService,
          options.decorateThreadManagement,
        ),
      ).pipe(Layer.provideMerge(layerBaseOrchestration))
    : layerBaseOrchestration;

  const unsupportedTask = () => Effect.die("unused ScheduledTaskService");
  const layerScheduledTasksNoop = Layer.succeed(ScheduledTaskService.ScheduledTaskService, {
    list: unsupportedTask,
    find: () => Effect.succeed(null),
    findSettled: () => Effect.succeed(null),
    subscribeList: () => Stream.empty,
    upsert: unsupportedTask,
    setEnabled: unsupportedTask,
    delete: unsupportedTask,
    deleteForThread: unsupportedTask,
    moveThreadTasks: () => Effect.void,
    runNow: unsupportedTask,
    rotateWebhookToken: unsupportedTask,
    listWebhookDeliveries: unsupportedTask,
    getWebhookDelivery: unsupportedTask,
    triggerWebhook: unsupportedTask,
  });

  const layerManagedFolders = ManagedProjectFolders.layer.pipe(Layer.provideMerge(layerThreads));
  const layerThreadWorkspace = ThreadWorkspaceService.layer.pipe(
    Layer.provideMerge(layerManagedFolders),
    Layer.provideMerge(layerScheduledTasksNoop),
  );

  return ScratchThreadAutoAssignService.layerWithOptions({ excludedTempRoots: [] }).pipe(
    Layer.provideMerge(layerThreadWorkspace),
  );
}

const initRepo = Effect.fn("initRepo")(function* (
  dir: string,
  originUrl = "https://github.com/example/orbit.git",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  yield* fileSystem.makeDirectory(dir, { recursive: true });
  yield* processRunner.run({ command: "git", args: ["init", "-q", dir] });
  yield* processRunner.run({
    command: "git",
    args: ["-C", dir, "remote", "add", "origin", originUrl],
  });
  return yield* fileSystem.realPath(dir);
});

const seedCompletedScratchTurn = Effect.fn("seedCompletedScratchTurn")(function* (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly fileName: string;
  readonly folderSuffix: string;
  readonly emitRunUpdated?: boolean;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;

  const { projectId: scratchProjectId } = yield* managedFolders.ensureScratchProject;
  const scratchRoot = Option.getOrThrow(yield* managedFolders.scratchRoot);
  const threadDir = path.join(scratchRoot, input.folderSuffix);
  yield* fileSystem.makeDirectory(threadDir, { recursive: true });

  yield* orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`create:${input.threadId}`),
    threadId: input.threadId,
    projectId: scratchProjectId,
    title: `Thread ${input.threadId}`,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: threadDir,
  });

  const userMessageId = MessageId.make(`msg:${input.runId}`);
  const nodeId = NodeId.make(`node:${input.runId}`);
  const itemId = TurnItemId.make(`item:${input.runId}`);

  const completedRun: OrchestrationV2Run = {
    id: input.runId,
    threadId: input.threadId,
    ordinal: 1,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId,
    rootNodeId: nodeId,
    activeAttemptId: null,
    status: "completed",
    requestedAt: NOW,
    startedAt: NOW,
    completedAt: NOW,
    checkpointId: null,
    contextHandoffId: null,
  };

  yield* eventSink.write({
    events: [
      {
        id: EventId.make(`run-created:${input.runId}`),
        type: "run.created",
        threadId: input.threadId,
        runId: input.runId,
        occurredAt: NOW,
        payload: { ...completedRun, status: "running", completedAt: null },
      },
      {
        id: EventId.make(`turn-item:${input.runId}`),
        type: "turn-item.updated",
        threadId: input.threadId,
        runId: input.runId,
        occurredAt: NOW,
        payload: {
          id: itemId,
          threadId: input.threadId,
          runId: input.runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: NOW,
          completedAt: NOW,
          updatedAt: NOW,
          type: "file_change",
          fileName: input.fileName,
        },
      },
      ...(input.emitRunUpdated === false
        ? []
        : [
            {
              id: EventId.make(`run-completed:${input.runId}`),
              type: "run.updated" as const,
              threadId: input.threadId,
              runId: input.runId,
              occurredAt: NOW,
              payload: completedRun,
            } satisfies OrchestrationV2DomainEvent,
          ]),
    ],
  });

  return { scratchProjectId, completedRun };
});

it.layer(makeRuntimeTestLayer())("ScratchThreadAutoAssignService", (it) => {
  it.effect(
    "creates missing project with logo, reuses existing project, and respects toggle & guards",
    () =>
      Effect.gen(function* () {
        const autoAssign = yield* ScratchThreadAutoAssignService.ScratchThreadAutoAssignService;
        const projects = yield* ProjectService.ProjectService;
        const faviconResolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const serverSettings = yield* ServerSettings.ServerSettingsService;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-auto-assign-repos-",
        });
        const realHome = path.join(workspace, "real-home");
        const linkHome = path.join(workspace, "link-home");
        yield* fileSystem.makeDirectory(realHome, { recursive: true });
        yield* fileSystem.symlink(realHome, linkHome);

        const orbitReal = yield* initRepo(
          path.join(realHome, "orbit"),
          "https://github.com/example/orbit.git",
        );
        const logoPath = path.join(orbitReal, ".github/assets/logo.svg");
        yield* fileSystem.makeDirectory(path.dirname(logoPath), { recursive: true });
        yield* fileSystem.writeFileString(logoPath, "<svg/>");

        // 1. Auto-creates project with home-symlinked workspaceRoot and moves scratch thread
        const thread1 = ThreadId.make("auto-create-1");
        const run1 = RunId.make("run-create-1");
        yield* seedCompletedScratchTurn({
          threadId: thread1,
          runId: run1,
          fileName: path.join(linkHome, "orbit/.github/assets/logo.svg"),
          folderSuffix: "2026-12-16-one",
        });

        const moved1 = yield* autoAssign
          .evaluateThread({ threadId: thread1, completedRunId: run1 })
          .pipe(Effect.provideService(HostProcess.HomeDirectory, linkHome));

        assert.isTrue(moved1.moved);
        assert.isDefined(moved1.projectId);
        const createdProject = Option.getOrThrow(yield* projects.getById(moved1.projectId!));
        assert.equal(createdProject.title, "orbit");
        assert.equal(createdProject.workspaceRoot, path.join(linkHome, "orbit"));
        const shell1 = yield* orchestrator.getThreadShell(thread1);
        assert.equal(shell1?.projectId, createdProject.id);
        assert.isNull(shell1?.worktreePath);
        assert.equal(
          yield* faviconResolver.resolvePath(createdProject.workspaceRoot),
          path.join(createdProject.workspaceRoot, ".github/assets/logo.svg"),
        );

        // 2. Reuses existing active project without creating a duplicate
        const thread2 = ThreadId.make("auto-reuse-2");
        const run2 = RunId.make("run-reuse-2");
        yield* seedCompletedScratchTurn({
          threadId: thread2,
          runId: run2,
          fileName: path.join(orbitReal, "src/index.ts"),
          folderSuffix: "2026-12-16-two",
        });
        const moved2 = yield* autoAssign.evaluateThread({
          threadId: thread2,
          completedRunId: run2,
        });
        assert.deepEqual(moved2, { moved: true, projectId: createdProject.id });

        // 3. Respects autoAssignScratchThreads = false
        yield* serverSettings.updateSettings({ autoAssignScratchThreads: false });
        const otherRepo = yield* initRepo(
          path.join(realHome, "disabled-repo"),
          "https://github.com/example/disabled-repo.git",
        );
        const thread3 = ThreadId.make("auto-disabled-3");
        const run3 = RunId.make("run-disabled-3");
        const { scratchProjectId } = yield* seedCompletedScratchTurn({
          threadId: thread3,
          runId: run3,
          fileName: path.join(otherRepo, "main.ts"),
          folderSuffix: "2026-12-16-three",
        });
        const moved3 = yield* autoAssign.evaluateThread({
          threadId: thread3,
          completedRunId: run3,
        });
        assert.deepEqual(moved3, { moved: false });
        assert.equal((yield* orchestrator.getThreadShell(thread3))?.projectId, scratchProjectId);

        // 4. Re-enable and verify archived destination project is skipped
        yield* serverSettings.updateSettings({ autoAssignScratchThreads: true });
        const archivedRepo = yield* initRepo(
          path.join(realHome, "archived-repo"),
          "https://github.com/example/archived-repo.git",
        );
        const archivedProject = yield* projects.create({
          commandId: CommandId.make("create-archived"),
          projectId: ProjectId.make("archived-proj"),
          title: "archived-repo",
          workspaceRoot: archivedRepo,
        });
        yield* projects.update({
          commandId: CommandId.make("archive-proj"),
          projectId: archivedProject.id,
          archived: true,
        });
        const thread4 = ThreadId.make("auto-archived-4");
        const run4 = RunId.make("run-archived-4");
        yield* seedCompletedScratchTurn({
          threadId: thread4,
          runId: run4,
          fileName: path.join(archivedRepo, "index.ts"),
          folderSuffix: "2026-12-16-four",
        });
        const moved4 = yield* autoAssign.evaluateThread({
          threadId: thread4,
          completedRunId: run4,
        });
        assert.deepEqual(moved4, { moved: false });

        // 5. Skips subagent child threads even when they have a full qualifying run & repo edit
        const subagentId = ThreadId.make("subagent-child");
        const subRunId = RunId.make("run-subagent");
        const subRepo = yield* initRepo(
          path.join(realHome, "subagent-ignored-repo"),
          "https://github.com/example/subagent-ignored-repo.git",
        );
        const subCompletedRun: OrchestrationV2Run = {
          id: subRunId,
          threadId: subagentId,
          ordinal: 1,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`msg:${subRunId}`),
          rootNodeId: NodeId.make(`node:${subRunId}`),
          activeAttemptId: null,
          status: "completed",
          requestedAt: NOW,
          startedAt: NOW,
          completedAt: NOW,
          checkpointId: null,
          contextHandoffId: null,
        };
        const scratchWorktree = (yield* orchestrator.getThreadShell(thread3))!.worktreePath;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed-subagent-thread"),
              type: "thread.created",
              threadId: subagentId,
              occurredAt: NOW,
              payload: {
                id: subagentId,
                projectId: scratchProjectId,
                title: "Subagent",
                createdBy: "agent",
                creationSource: "server",
                providerInstanceId: modelSelection.instanceId,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: scratchWorktree,
                activeProviderThreadId: null,
                lineage: {
                  rootThreadId: thread3,
                  parentThreadId: thread3,
                  relationshipToParent: "subagent",
                },
                forkedFrom: { type: "node", nodeId: NodeId.make("subagent-parent-node") },
                createdAt: NOW,
                updatedAt: NOW,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
            },
            {
              id: EventId.make(`run-created:${subRunId}`),
              type: "run.created",
              threadId: subagentId,
              runId: subRunId,
              occurredAt: NOW,
              payload: { ...subCompletedRun, status: "running", completedAt: null },
            },
            {
              id: EventId.make(`turn-item:${subRunId}`),
              type: "turn-item.updated",
              threadId: subagentId,
              runId: subRunId,
              occurredAt: NOW,
              payload: {
                id: TurnItemId.make(`item:${subRunId}`),
                threadId: subagentId,
                runId: subRunId,
                nodeId: NodeId.make(`node:${subRunId}`),
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: null,
                startedAt: NOW,
                completedAt: NOW,
                updatedAt: NOW,
                type: "file_change",
                fileName: path.join(subRepo, "index.ts"),
              },
            },
            {
              id: EventId.make(`run-completed:${subRunId}`),
              type: "run.updated",
              threadId: subagentId,
              runId: subRunId,
              occurredAt: NOW,
              payload: subCompletedRun,
            },
          ],
        });
        assert.deepEqual(
          yield* autoAssign.evaluateThread({ threadId: subagentId, completedRunId: subRunId }),
          { moved: false },
        );
        assert.isUndefined(
          (yield* projects.listShells()).find((p) => p.title === "subagent-ignored-repo"),
        );

        // 6. Drops rolled-back runs so a later completed turn in another repo succeeds
        const rollbackThreadId = ThreadId.make("auto-rollback-6");
        const rolledBackRunId = RunId.make("run-rolled-back-6");
        const goodRunId = RunId.make("run-good-6");
        const { completedRun: rolledRun } = yield* seedCompletedScratchTurn({
          threadId: rollbackThreadId,
          runId: rolledBackRunId,
          fileName: path.join(otherRepo, "abandoned.ts"),
          folderSuffix: "2026-12-16-six",
          emitRunUpdated: false,
        });
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`run-rolled-back:${rolledBackRunId}`),
              type: "run.updated",
              threadId: rollbackThreadId,
              runId: rolledBackRunId,
              occurredAt: NOW,
              payload: { ...rolledRun, status: "rolled_back" },
            },
            {
              id: EventId.make(`run-created:${goodRunId}`),
              type: "run.created",
              threadId: rollbackThreadId,
              runId: goodRunId,
              occurredAt: NOW,
              payload: {
                ...rolledRun,
                id: goodRunId,
                ordinal: 2,
                userMessageId: MessageId.make(`msg:${goodRunId}`),
                rootNodeId: NodeId.make(`node:${goodRunId}`),
                status: "running",
                completedAt: null,
              },
            },
            {
              id: EventId.make(`turn-item:${goodRunId}`),
              type: "turn-item.updated",
              threadId: rollbackThreadId,
              runId: goodRunId,
              occurredAt: NOW,
              payload: {
                id: TurnItemId.make(`item:${goodRunId}`),
                threadId: rollbackThreadId,
                runId: goodRunId,
                nodeId: NodeId.make(`node:${goodRunId}`),
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: null,
                startedAt: NOW,
                completedAt: NOW,
                updatedAt: NOW,
                type: "file_change",
                fileName: path.join(orbitReal, "recovered.ts"),
              },
            },
            {
              id: EventId.make(`run-completed:${goodRunId}`),
              type: "run.updated",
              threadId: rollbackThreadId,
              runId: goodRunId,
              occurredAt: NOW,
              payload: {
                ...rolledRun,
                id: goodRunId,
                ordinal: 2,
                userMessageId: MessageId.make(`msg:${goodRunId}`),
                rootNodeId: NodeId.make(`node:${goodRunId}`),
                status: "completed",
              },
            },
          ],
        });
        const movedRollback = yield* autoAssign.evaluateThread({
          threadId: rollbackThreadId,
          completedRunId: goodRunId,
        });
        assert.deepEqual(movedRollback, { moved: true, projectId: createdProject.id });

        // 7. When 1 active + 1 archived project share realPath, reuses the single active project
        const splitArchived = yield* projects.create({
          commandId: CommandId.make("create-split-archived"),
          projectId: ProjectId.make("split-archived-proj"),
          title: "orbit-old",
          workspaceRoot: orbitReal,
        });
        yield* projects.update({
          commandId: CommandId.make("archive-split-proj"),
          projectId: splitArchived.id,
          archived: true,
        });
        const splitThreadId = ThreadId.make("auto-split-7");
        const splitRunId = RunId.make("run-split-7");
        yield* seedCompletedScratchTurn({
          threadId: splitThreadId,
          runId: splitRunId,
          fileName: path.join(orbitReal, "active-wins.ts"),
          folderSuffix: "2026-12-16-seven",
        });
        const movedSplit = yield* autoAssign.evaluateThread({
          threadId: splitThreadId,
          completedRunId: splitRunId,
        });
        assert.deepEqual(movedSplit, { moved: true, projectId: createdProject.id });
      }),
  );
});

it.effect(
  "awaits unsettled checkpoint capture, handles ProjectConflictError on create, and preserves manual move",
  () =>
    Effect.gen(function* () {
      const checkpointBlockerPending = { value: true };
      const captureStarted = yield* Deferred.make<void>();
      const captureRelease = yield* Deferred.make<void>();
      const conflictState = { exercised: false, createAttempted: false };
      const createPause = yield* Deferred.make<void>();
      const createProceed = yield* Deferred.make<void>();
      let pauseNextCreate = false;

      const layer = makeRuntimeTestLayer({
        decorateThreadManagement: (base) =>
          ThreadManagementService.ThreadManagementService.of({
            ...base,
            getWorkspaceMoveBlocker: (records) =>
              checkpointBlockerPending.value
                ? Effect.succeed("checkpoint-capture" as const)
                : base.getWorkspaceMoveBlocker(records),
            awaitUnsettledCheckpointCaptures: () =>
              Deferred.succeed(captureStarted, undefined).pipe(
                Effect.andThen(Deferred.await(captureRelease)),
                Effect.andThen(
                  Effect.sync(() => {
                    checkpointBlockerPending.value = false;
                  }),
                ),
              ),
          }),
        decorateProjectService: (base) =>
          ProjectService.ProjectService.of({
            ...base,
            create: (input) =>
              Effect.gen(function* () {
                if (pauseNextCreate && input.commandId.startsWith("scratch-auto-assign-project:")) {
                  pauseNextCreate = false;
                  yield* Deferred.succeed(createPause, undefined);
                  yield* Deferred.await(createProceed);
                  return yield* base.create(input);
                }
                if (
                  !conflictState.exercised &&
                  input.commandId.startsWith("scratch-auto-assign-project:")
                ) {
                  conflictState.createAttempted = true;
                  // Simulate a concurrent winner created AFTER listShells saw none.
                  const winner = yield* base.create({
                    commandId: CommandId.make("winner-create-inside-race"),
                    projectId: ProjectId.make("winner-project"),
                    title: "race-repo",
                    workspaceRoot: input.workspaceRoot,
                  });
                  conflictState.exercised = true;
                  return yield* new ProjectService.ProjectConflictError({
                    projectId: input.projectId,
                    workspaceRoot: input.workspaceRoot,
                    conflictingProjectId: winner.id,
                  });
                }
                return yield* base.create(input);
              }),
          }),
      });

      yield* Effect.gen(function* () {
        const autoAssign = yield* ScratchThreadAutoAssignService.ScratchThreadAutoAssignService;
        const projects = yield* ProjectService.ProjectService;
        const threadWorkspace = yield* ThreadWorkspaceService.ThreadWorkspaceService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-auto-assign-race-",
        });
        const repo = yield* initRepo(
          path.join(workspace, "race-repo"),
          "https://github.com/example/race-repo.git",
        );
        const manualRepo = yield* initRepo(
          path.join(workspace, "manual-repo"),
          "https://github.com/example/manual-repo.git",
        );
        const manualProject = yield* projects.create({
          commandId: CommandId.make("manual-proj-create"),
          projectId: ProjectId.make("manual-project"),
          title: "manual-repo",
          workspaceRoot: manualRepo,
        });

        const threadId = ThreadId.make("race-thread");
        const runId = RunId.make("race-run");
        const { completedRun } = yield* seedCompletedScratchTurn({
          threadId,
          runId,
          fileName: path.join(repo, "app.ts"),
          folderSuffix: "2026-12-16-race",
          emitRunUpdated: false,
        });

        yield* autoAssign.start();
        const eventSink = yield* EventSink.EventSinkV2;
        const subscribedMoved = yield* Deferred.make<void>();
        yield* Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
          event.type === "thread.metadata-updated" &&
          event.threadId === threadId &&
          event.payload.worktreePath === null
            ? Deferred.succeed(subscribedMoved, undefined)
            : Effect.void,
        ).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;

        yield* eventSink.write({
          events: [
            {
              id: EventId.make("race-run-completed"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: NOW,
              payload: completedRun,
            },
          ],
        });

        // Checkpoint capture blocks initial run, then releases and triggers true ProjectConflictError inside create.
        yield* Deferred.await(captureStarted);
        yield* Deferred.succeed(captureRelease, undefined);

        yield* Deferred.await(subscribedMoved);
        yield* autoAssign.drain;

        assert.isTrue(conflictState.createAttempted);
        assert.isTrue(conflictState.exercised);
        const shell = yield* orchestrator.getThreadShell(threadId);
        assert.equal(shell?.projectId, ProjectId.make("winner-project"));
        assert.isNull(shell?.worktreePath);

        // Concurrent manual move before moveWorkspace executes is never overwritten by auto-assign
        const manualWinRepo = yield* initRepo(
          path.join(workspace, "manual-win-repo"),
          "https://github.com/example/manual-win-repo.git",
        );
        const manualRaceThread = ThreadId.make("manual-race-thread");
        const manualRaceRun = RunId.make("manual-race-run");
        const { completedRun: manualRaceCompletedRun } = yield* seedCompletedScratchTurn({
          threadId: manualRaceThread,
          runId: manualRaceRun,
          fileName: path.join(manualWinRepo, "index.ts"),
          folderSuffix: "2026-12-16-manual-race",
          emitRunUpdated: false,
        });
        pauseNextCreate = true;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("manual-race-completed"),
              type: "run.updated",
              threadId: manualRaceThread,
              runId: manualRaceRun,
              occurredAt: NOW,
              payload: manualRaceCompletedRun,
            },
          ],
        });
        yield* Deferred.await(createPause);
        yield* threadWorkspace.moveWorkspace({
          threadId: manualRaceThread,
          target: { type: "project", projectId: manualProject.id },
        });
        yield* Deferred.succeed(createProceed, undefined);
        yield* autoAssign.drain;

        const manualShell = yield* orchestrator.getThreadShell(manualRaceThread);
        assert.equal(manualShell?.projectId, manualProject.id);
      }).pipe(Effect.provide(layer));
    }),
);
