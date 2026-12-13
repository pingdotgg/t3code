import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type ApplicationStoredEvent,
  CheckpointId,
  CheckpointRef,
  type CheckpointScopeId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { createAttachmentId } from "../attachmentStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceHost from "../device/DeviceHost.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlBuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import * as WorkflowAgentThreads from "../workflows/WorkflowAgentThreads.ts";
import { unavailable as unavailableForge, WorkflowForge } from "../workflows/WorkflowForge.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { ROLLBACK_FAILED_MESSAGE } from "./CheckpointRollbackService.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { layerNoTaskFolders } from "./ProviderTurnStartService.testkit.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import { shellStreamItemFromThreadShell } from "./ShellStream.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadIssueService from "./ThreadIssueService.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

type AnyCommand = Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0];
type OptionalCommandId<T> = T extends { readonly commandId: CommandId }
  ? Omit<T, "commandId"> & { readonly commandId?: CommandId }
  : T;

let seq = 0;
const nextTag = (prefix: string) => `${prefix}:${++seq}`;
const cid = CommandId.make;
const eid = EventId.make;
const mid = MessageId.make;
const nid = NodeId.make;
const pid = ProjectId.make;
const ptid = ProviderThreadId.make;
const psid = ProviderSessionId.make;
const pturnId = ProviderTurnId.make;
const rid = RunId.make;
const raid = RunAttemptId.make;
const rrid = RuntimeRequestId.make;
const stid = ScheduledTaskId.make;
const tid = ThreadId.make;
const tiid = TurnItemId.make;
const ckid = CheckpointId.make;
const ckref = CheckpointRef.make;

const layerProjectSetupScriptRunnerNoScript = Layer.succeed(
  ProjectSetupScriptRunner.ProjectSetupScriptRunner,
  { runForThread: () => Effect.succeed({ status: "no-script" }) },
);
const layerWorkspacePathsNoop = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});
const emptyEnrichment = {
  repositoryIdentity: null,
  faviconPath: null,
  repositoryIdentityResolved: false,
} as const;
const layerProjectEnrichmentNoop = Layer.succeed(
  ProjectEnrichmentService.ProjectEnrichmentService,
  {
    peek: () => Effect.succeed(emptyEnrichment),
    request: () => Effect.void,
    readRepositoryIdentity: () => Effect.succeed(null),
    getAvailable: () => Effect.succeed(emptyEnrichment),
    invalidate: () => Effect.void,
    refreshRepositoryIdentity: () => Effect.void,
    subscribeChanges: Effect.never,
  },
);
const layerServerEnvironmentTest = Layer.succeed(ServerEnvironment.ServerEnvironment, {
  getEnvironmentId: Effect.succeed(EnvironmentId.make("runtime-layer-test")),
  getDescriptor: Effect.die("unused ServerEnvironment.getDescriptor"),
});
const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-runtime-layer-",
}).pipe(Layer.provide(NodeServices.layer));

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const alternateInstanceId = ProviderInstanceId.make("codex_alternate");
const driver = ProviderDriverKind.make("codex");

const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
const layerGitVcsDriverTest = GitVcsDriver.layer.pipe(
  Layer.provide(layerVcsProcess),
  Layer.provide(NodeServices.layer),
);
const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(layerVcsProcess),
  Layer.provide(layerServerConfig),
  Layer.provide(NodeServices.layer),
);
const layerSourceControlProviderRegistryTest = SourceControlProviderRegistry.layer.pipe(
  Layer.provide(SourceControlBuiltInDrivers.layer),
  Layer.provide(ServerSourceControlHost.layer),
  Layer.provide(layerVcsDriverRegistryTest),
  Layer.provide(layerVcsProcess),
  Layer.provide(layerGitVcsDriverTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(FeatureFlags.layer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(ProcessRunner.layer),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(NodeServices.layer),
);
const layerPlatformTest = Layer.mergeAll(
  layerProjectSetupScriptRunnerNoScript,
  layerSourceControlProviderRegistryTest,
  layerGitVcsDriverTest,
  layerVcsDriverRegistryTest,
  layerProjectEnrichmentNoop,
  layerWorkspacePathsNoop,
  FeatureFlags.layer,
  FetchHttpClient.layer,
  WorktreeSetupTracker.layer,
  ProjectCloneTracker.layer.pipe(
    Layer.provide(
      SourceControlRepositoryService.layer.pipe(
        Layer.provide(layerGitVcsDriverTest),
        Layer.provide(layerSourceControlProviderRegistryTest),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provide(layerServerConfig),
);
const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(layerVcsDriverRegistryTest),
);

const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by lifecycle tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: { driverKind: driver, continuationKey: "codex:test" },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;
const alternateProviderInstance = {
  ...providerInstance,
  instanceId: alternateInstanceId,
  continuationIdentity: { driverKind: driver, continuationKey: "codex:test:alternate" },
  displayName: "Codex alternate test",
  orchestrationAdapter: { ...orchestrationAdapter, instanceId: alternateInstanceId },
} satisfies ProviderInstance;
const testInstances = [providerInstance, alternateProviderInstance];

const layerTestProviderInstanceRegistry = Layer.merge(
  ModelManifest.layerTest,
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (id) => Effect.succeed(testInstances.find((i) => i.instanceId === id)),
    listInstances: Effect.succeed(testInstances),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  }),
);
const layerProjectServiceTest = RuntimeLayer.layerProjectService.pipe(
  Layer.provide(layerProjectEnrichmentNoop),
  Layer.provide(layerWorkspacePathsNoop),
  Layer.provide(layerGitVcsDriverTest),
);
const layerGitWorkflowTest = Layer.merge(
  GitWorkflow.layerGitOnly.pipe(
    Layer.provide(layerGitVcsDriverTest),
    Layer.provide(layerVcsDriverRegistryTest),
    Layer.provide(NodeServices.layer),
  ),
  layerNoTaskFolders,
);
const layerProjectionReplayTest = ProjectionReplay.layer.pipe(
  Layer.provide(
    Layer.merge(
      EventStore.layerFromOrchestrationEventStore.pipe(
        Layer.provide(RuntimeLayer.layerEventInfrastructure),
      ),
      ProjectionStore.layer,
    ),
  ),
);
const layerBaseRuntime = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  RuntimeLayer.layerEventInfrastructure,
  EffectOutbox.layer,
  ProjectionStore.layer,
  ThreadCommandExecutor.layer,
);
const layerCommonDeps = Layer.mergeAll(
  layerGitWorkflowTest,
  McpSessionRegistryTestkit.layer,
  McpProviderSessions.layer,
  layerCheckpointStoreTest,
  layerTestProviderInstanceRegistry,
).pipe(Layer.provideMerge(Layer.mergeAll(layerPlatformTest, layerServerConfig)));

const makeRuntimeLayer = (settings?: Parameters<typeof ServerSettings.layerTest>[0]) =>
  Layer.mergeAll(layerProjectionReplayTest, layerBaseRuntime, ProjectStore.layer).pipe(
    Layer.provideMerge(layerProjectServiceTest),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest(settings)),
    Layer.provide(layerCommonDeps),
  );
const layerTest = makeRuntimeLayer();
const makeManagedProjectFolders = (scratch?: {
  readonly root: string;
  readonly projectId: ProjectId;
}) =>
  Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
    scratchRoot: scratch ? Effect.succeedSome(scratch.root) : Effect.succeedNone,
    settledScratchRoot: scratch ? Effect.succeedSome(scratch.root) : Effect.succeedNone,
    ensureScratchProject: scratch
      ? Effect.succeed({ projectId: scratch.projectId })
      : Effect.die("unused ensureScratchProject"),
    isScratchProject: (id) => Effect.succeed(scratch !== undefined && id === scratch.projectId),
    folderForThread: () => Effect.succeedNone,
    namedProjectsRoot: "/projects",
    createNamedProject: () => Effect.die("unused createNamedProject"),
  });

const layerTerminalManagerTest = Layer.effect(
  TerminalManager.TerminalManager,
  Effect.flatMap(ServerConfig.ServerConfig, (config) =>
    TerminalManager.makeWithOptions({
      logsDir: config.terminalLogsDir,
      ptyAdapter: { spawn: () => Effect.die("unused pty") },
    }),
  ),
).pipe(Layer.provide(ProcessRunner.layer));

const bootedSimulatorReady: DeviceHost.DeviceHostAgentReady = {
  nodePath: process.execPath,
  hub: { origin: "http://device.test" },
  agentDevice: null,
  helpers: { serveSimAxSettings: null, serveSimCli: null },
  run: () => Effect.die("Thread cleanup must not run host commands"),
  releaseAgentSession: () => Effect.void,
  devices: {
    list: Effect.succeed({
      devices: [
        {
          id: "phone",
          name: "iPhone",
          platform: "ios",
          version: "26",
          booted: true,
          physical: false,
        },
      ],
      detail: undefined,
    }),
    boot: () => Effect.die("The simulator is already booted"),
    attach: () => Effect.void,
    shutdown: () => Effect.die("Thread cleanup must keep the simulator booted"),
    screenshot: () => Effect.die("unused screenshot"),
  },
};
const bootedSimulatorHost = DeviceHost.DeviceHost.of({
  id: "local",
  label: "Local",
  summary: Effect.succeed({
    id: "local",
    label: "Local",
    kind: "local",
    hubInstalled: true,
    agentDeviceInstalled: true,
    platforms: [{ platform: "ios", available: true }],
  }),
  platformAvailability: (platform) => Effect.succeed({ platform, available: platform === "ios" }),
  ensureReady: () => Effect.succeed(bootedSimulatorReady),
  ensureAgentReady: () => Effect.succeed(bootedSimulatorReady),
  current: Effect.succeed(bootedSimulatorReady),
  stopAgent: Effect.void,
  stop: Effect.void,
});

const layerScheduledTasksForCleanup = RuntimeLayer.layerScheduledTask.pipe(
  Layer.provide(
    Layer.mergeAll(
      ManagedPolicy.layerTest(),
      ServerSecretStore.layer,
      SecretResolver.layer,
      Scheduler.layer,
      layerTerminalManagerTest,
      ProviderRegistry.layerEmpty,
    ),
  ),
);

const layerProjectDeletionTest = Layer.mergeAll(
  layerBaseRuntime,
  layerScheduledTasksForCleanup,
).pipe(
  Layer.provide(
    ResourceCleanupService.layer.pipe(
      Layer.provide(layerScheduledTasksForCleanup),
      Layer.provide(PreviewManager.layer),
      Layer.provide(layerTerminalManagerTest),
    ),
  ),
  Layer.provideMerge(
    Layer.effect(
      DeviceService.DeviceService,
      DeviceService.makeWithHosts(new Map([[bootedSimulatorHost.id, bootedSimulatorHost]])),
    ),
  ),
  Layer.provideMerge(layerProjectServiceTest),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provideMerge(layerCommonDeps),
);

const dispatch = Effect.fn("test.dispatch")(function* (command: OptionalCommandId<AnyCommand>) {
  return yield* (yield* Orchestrator.OrchestratorV2).dispatch({
    ...command,
    commandId: command.commandId ?? cid(nextTag(command.type)),
  } as AnyCommand);
});

const getProj = Effect.fn("test.getProj")(function* (threadId: ThreadId) {
  return yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
});

const getShell = Effect.fn("test.getShell")(function* (threadId: ThreadId) {
  return yield* (yield* Orchestrator.OrchestratorV2).getThreadShell(threadId);
});

const createProject = Effect.fn("test.createProject")(function* (
  projectId: ProjectId,
  title: string,
  workspaceRoot: string,
) {
  return yield* (yield* ProjectService.ProjectService).create({
    commandId: cid(nextTag(`project:${projectId}`)),
    projectId,
    title,
    workspaceRoot,
  });
});

const createThread = Effect.fn("test.createThread")(function* (
  threadId: ThreadId,
  options: {
    readonly commandId?: CommandId;
    readonly projectId?: ProjectId;
    readonly title?: string;
    readonly worktreePath?: string | null;
    readonly group?: { readonly id: string; readonly name: string };
  } = {},
) {
  return yield* dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: options.commandId ?? cid(`${threadId}:create`),
    threadId,
    projectId: options.projectId ?? pid(`${threadId}:project`),
    title: options.title ?? String(threadId),
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: options.worktreePath === undefined ? null : options.worktreePath,
    ...(options.group ? { group: options.group } : {}),
  });
});

const dispatchMessage = Effect.fn("test.dispatchMessage")(function* (
  threadId: ThreadId,
  key: string,
  options: {
    readonly text?: string;
    readonly dispatchMode?: {
      readonly type: "start_immediately" | "queue_after_active" | "defer_start";
    };
    readonly createdBy?: "user" | "agent";
    readonly creationSource?: "web" | "server";
    readonly selection?: ModelSelection;
    readonly outputSchema?: { readonly type: "object" };
    readonly freshContext?: boolean;
    readonly restartContinuationOfRunId?: RunId;
  } = {},
) {
  return yield* dispatch({
    type: "message.dispatch",
    createdBy: options.createdBy ?? "user",
    creationSource: options.creationSource ?? "web",
    commandId: cid(`${threadId}:${key}`),
    threadId,
    messageId: mid(`${threadId}:${key}`),
    text: options.text ?? key,
    attachments: [],
    modelSelection: options.selection ?? modelSelection,
    dispatchMode: options.dispatchMode ?? { type: "start_immediately" },
    ...(options.outputSchema ? { outputSchema: options.outputSchema } : {}),
    ...(options.freshContext !== undefined ? { freshContext: options.freshContext } : {}),
    ...(options.restartContinuationOfRunId
      ? { restartContinuationOfRunId: options.restartContinuationOfRunId }
      : {}),
  });
});

const makeGate = Deferred.make<void>();
const writeEv = Effect.fn("test.writeEv")(function* (
  ...events: ReadonlyArray<OrchestrationV2DomainEvent>
) {
  return yield* (yield* EventSink.EventSinkV2).write({ events });
});
const runEv = (
  run: OrchestrationV2Run,
  patch: Partial<OrchestrationV2Run>,
  now: DateTime.Utc,
  id = nextTag(`run:${run.id}`),
): OrchestrationV2DomainEvent => ({
  id: eid(id),
  type: "run.updated",
  threadId: run.threadId,
  runId: run.id,
  ...(run.rootNodeId ? { nodeId: run.rootNodeId } : {}),
  providerInstanceId: run.providerInstanceId,
  occurredAt: now,
  payload: { ...run, ...patch },
});
const errorItemEv = (
  run: OrchestrationV2Run,
  now: DateTime.Utc,
  title: string,
  failure: Extract<
    Extract<OrchestrationV2DomainEvent, { readonly type: "turn-item.updated" }>["payload"],
    { readonly type: "error" }
  >["failure"],
): OrchestrationV2DomainEvent => ({
  id: eid(nextTag("err")),
  type: "turn-item.updated",
  threadId: run.threadId,
  runId: run.id,
  ...(run.rootNodeId ? { nodeId: run.rootNodeId } : {}),
  providerInstanceId: run.providerInstanceId,
  occurredAt: now,
  payload: {
    ...makeTurnItemBase(tiid(nextTag("err")), run.threadId, now, {
      runId: run.id,
      nodeId: run.rootNodeId,
      providerThreadId: run.providerThreadId,
      ordinal: 2,
      status: "failed",
      title,
    }),
    type: "error",
    failure,
  },
});

const writeRunUpdate = Effect.fn("test.writeRunUpdate")(function* (
  run: OrchestrationV2Run,
  patch: Partial<OrchestrationV2Run>,
  now?: DateTime.Utc,
) {
  const at = now ?? (yield* DateTime.now);
  yield* writeEv(runEv(run, patch, at));
});
const cancelTurnStarts = Effect.fn("test.cancelTurnStarts")(function* (threadId: ThreadId) {
  return yield* (yield* EffectOutbox.EffectOutboxV2).cancelUnsettled({
    threadId,
    effectTypes: ["provider-turn.start"],
    reason: "fixture",
  });
});
const forkThread = Effect.fn("test.forkThread")(function* (
  sourceThreadId: ThreadId,
  runId: RunId,
  targetThreadId: ThreadId,
) {
  return yield* dispatch({
    type: "thread.fork",
    sourceThreadId,
    targetThreadId,
    sourcePoint: { type: "run", runId },
    createdBy: "user",
    creationSource: "web",
  });
});
const stubRollbackSession = Effect.fn("test.stubRollbackSession")(function* (
  rollbackThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["rollbackThread"],
) {
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const spy = vi.spyOn(sessions, "open").mockReturnValue(
    Effect.succeed({
      rollbackThread,
    } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
});

const delegateTask = Effect.fn("test.delegateTask")(function* (
  parentThreadId: ThreadId,
  task: string,
  completionWake: "always" | "settled_only",
) {
  yield* createThread(parentThreadId, { worktreePath: process.cwd() });
  yield* dispatchMessage(parentThreadId, "first", { text: task });
  const parentRun = (yield* getProj(parentThreadId)).runs[0]!;
  yield* dispatch({
    type: "delegated_task.request",
    createdBy: "agent",
    creationSource: "mcp",
    parentThreadId,
    parentRunId: parentRun.id,
    parentNodeId: parentRun.rootNodeId!,
    task,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake,
  });
  const childThreadId = (yield* getProj(parentThreadId)).subagents[0]!.childThreadId!;
  return { parentRun, childThreadId };
});

const seedProject = Effect.fn("test.seedProject")(function* (
  projectId: ProjectId,
  title: string,
  workspaceRoot: string,
  createdAt: string,
  defaultModelSelection: ModelSelection | null = null,
) {
  yield* (yield* ProjectStore.ProjectStoreV2).apply({
    sequence: 0,
    eventId: eid(`seed:${projectId}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: createdAt,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title,
      workspaceRoot,
      defaultModelSelection,
      scripts: [],
      createdAt,
      updatedAt: createdAt,
    },
  });
});

const moveProject = Effect.fn("test.moveProject")(function* (
  projectId: ProjectId,
  workspaceRoot: string,
  updatedAt: string,
) {
  yield* (yield* ProjectStore.ProjectStoreV2).apply({
    sequence: 0,
    eventId: eid(`move:${projectId}:${workspaceRoot}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: updatedAt,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.meta-updated",
    payload: { projectId, workspaceRoot, updatedAt },
  });
});

const makeTurnItemBase = (
  id: TurnItemId,
  threadId: ThreadId,
  now: DateTime.Utc,
  overrides: {
    readonly runId?: RunId | null;
    readonly nodeId?: NodeId | null;
    readonly providerThreadId?: ProviderThreadId | null;
    readonly ordinal?: number;
    readonly status?: "waiting" | "completed" | "failed";
    readonly title?: string | null;
    readonly completedAt?: DateTime.Utc | null;
  } = {},
) => ({
  id,
  threadId,
  runId: overrides.runId ?? null,
  nodeId: overrides.nodeId ?? null,
  providerThreadId: overrides.providerThreadId ?? null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: overrides.ordinal ?? 0,
  status: overrides.status ?? ("completed" as const),
  title: overrides.title ?? null,
  startedAt: now,
  completedAt: overrides.completedAt === undefined ? now : overrides.completedAt,
  updatedAt: now,
});

const makeCheckpointCapturedEvent = (
  id: string,
  threadId: ThreadId,
  checkpointId: CheckpointId,
  scope: { readonly id: CheckpointScopeId; readonly nodeId: NodeId },
  ref: string,
  status: "missing" | "error" | "stale" | "ready",
  now: DateTime.Utc,
): OrchestrationV2DomainEvent => ({
  id: eid(id),
  type: "checkpoint.captured",
  threadId,
  occurredAt: now,
  payload: {
    id: checkpointId,
    threadId,
    scopeId: scope.id,
    runId: null,
    nodeId: scope.nodeId,
    parentCheckpointId: null,
    ordinalWithinScope: 0,
    appRunOrdinal: null,
    ref: ckref(ref),
    status,
    files: [],
    capturedAt: now,
  },
});

const expectDispatchError = Effect.fn("test.expectDispatchError")(function* (
  command: OptionalCommandId<AnyCommand>,
) {
  const error = yield* dispatch(command).pipe(Effect.flip);
  assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
  return error;
});

const holdBusyLock = Effect.fn("test.holdBusyLock")(function* (
  busyThreadId: ThreadId,
  label: string,
  order: Array<string>,
) {
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const lockHeld = yield* Deferred.make<void>();
  const fiber = yield* executor
    .withLock(
      busyThreadId,
      Deferred.succeed(lockHeld, undefined).pipe(
        Effect.andThen(Effect.sleep("1 minute")),
        Effect.andThen(Effect.sync(() => order.push(label))),
      ),
    )
    .pipe(Effect.forkScoped);
  yield* Deferred.await(lockHeld);
  return fiber;
});

const writeRunAndMessage = Effect.fn("test.writeRunAndMessage")(function* (input: {
  readonly threadId: ThreadId;
  readonly key: string;
  readonly ordinal: number;
  readonly status: "completed" | "queued";
  readonly text: string;
  readonly attachments?: ReadonlyArray<{
    readonly type: "image";
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
  }>;
  readonly extraEvents?: (
    runId: RunId,
    now: DateTime.Utc,
  ) => ReadonlyArray<OrchestrationV2DomainEvent>;
}) {
  const now = yield* DateTime.now;
  const runId = rid(`${input.key}:run`);
  const messageId = mid(`${input.key}:message`);
  const completed = input.status === "completed";
  yield* writeEv(
    {
      id: eid(`${input.key}:run`),
      type: "run.created",
      threadId: input.threadId,
      runId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId: input.threadId,
        ordinal: input.ordinal,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: messageId,
        rootNodeId: null,
        activeAttemptId: null,
        status: input.status,
        requestedAt: now,
        startedAt: completed ? now : null,
        completedAt: completed ? now : null,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
    {
      id: eid(`${input.key}:message`),
      type: "message.updated",
      threadId: input.threadId,
      runId,
      occurredAt: now,
      payload: {
        id: messageId,
        threadId: input.threadId,
        runId,
        nodeId: null,
        role: "user",
        text: input.text,
        attachments: input.attachments ?? [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
      },
    },
    ...(input.extraEvents ? input.extraEvents(runId, now) : []),
  );
  return runId;
});

const writeHtmlRenderRun = Effect.fn("test.writeHtmlRenderRun")(function* (input: {
  readonly threadId: ThreadId;
  readonly key: string;
  readonly ordinal: number;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const attachmentId = createAttachmentId(input.threadId, "html")!;
  const pagePath = (yield* Path.Path).join(attachmentsDir, `${attachmentId}.html`);
  yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
  yield* fileSystem.writeFileString(pagePath, "<p>Page</p>");
  const runId = yield* writeRunAndMessage({
    threadId: input.threadId,
    key: `html-fork:${input.key}`,
    ordinal: input.ordinal,
    status: "completed",
    text: "Publish a page",
    extraEvents: (id, now) => [
      {
        id: eid(`html-fork-item:${input.key}`),
        type: "turn-item.updated",
        threadId: input.threadId,
        runId: id,
        occurredAt: now,
        payload: {
          ...makeTurnItemBase(tiid(`html-fork-item:${input.key}`), input.threadId, now, {
            runId: id,
          }),
          type: "dynamic_tool",
          toolName: "mcp__t3-code__html_render",
          input: {},
          output: [
            {
              type: "text",
              text: JSON.stringify({ htmlRender: { attachmentId, title: "Page", height: 300 } }),
            },
          ],
        },
      },
    ],
  });
  return { runId, pagePath };
});

const seedPendingQuestion = Effect.fn("test.seedPendingQuestion")(function* (
  threadId: ThreadId,
  responseCapability: OrchestrationV2RuntimeRequest["responseCapability"],
  options: { readonly simple?: boolean } = {},
) {
  const now = yield* DateTime.now;
  const [requestId, nodeId, itemId] = [
    rrid(`${threadId}:req`),
    nid(`${threadId}:node`),
    tiid(`${threadId}:item`),
  ];
  yield* writeEv(
    {
      id: eid(`${threadId}:node-ev`),
      type: "node.updated",
      threadId,
      nodeId,
      occurredAt: now,
      payload: {
        id: nodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    },
    {
      id: eid(`${threadId}:req-ev`),
      type: "runtime-request.updated",
      threadId,
      nodeId,
      occurredAt: now,
      payload: {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability,
        createdAt: now,
        resolvedAt: null,
      },
    },
    {
      id: eid(`${threadId}:item-ev`),
      type: "turn-item.updated",
      threadId,
      nodeId,
      occurredAt: now,
      payload: {
        ...makeTurnItemBase(itemId, threadId, now, {
          nodeId,
          status: "waiting",
          completedAt: null,
        }),
        type: "user_input_request",
        requestId,
        ...(options.simple
          ? {
              responseMode: "message" as const,
              questions: [{ id: "choice", header: "Choice", question: "Continue?", options: [] }],
            }
          : {
              questions: [
                { id: "color", header: "Color", question: "Which color?", options: [] },
                {
                  id: "sizes",
                  header: "Sizes",
                  question: "Which sizes?",
                  options: [],
                  multiSelect: true,
                },
                {
                  id: "note",
                  header: "Note",
                  question: "Anything else?",
                  options: [],
                  required: false,
                },
              ],
            }),
      },
    },
  );
  return { requestId, nodeId, itemId };
});

it.layer(layerProjectDeletionTest)("project deletion during thread commands", (it) => {
  it.effect(
    "deleting a thread removes its thread-bound automations through the effect worker",
    () =>
      Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const tasks = yield* ScheduledTaskService.ScheduledTaskService;
        const projectId = pid("automation-delete-project:thread");
        const otherProjectId = pid("automation-other-project");
        const threadId = tid("automation-delete-thread:thread");
        const otherThreadId = tid("automation-surviving-thread:thread");
        yield* createProject(
          projectId,
          "Automation lifecycle",
          "/work/automation-lifecycle/thread",
        );
        yield* createThread(threadId, { projectId });
        yield* createThread(otherThreadId, { projectId: otherProjectId });
        const save = (name: string, target: ThreadId | null, webhook = false) =>
          tasks.upsert({
            threadMode: target === null ? "new_thread" : "continue",
            id: stid(`automation:thread:${name}`),
            title: name,
            prompt: "Check orchestration progress",
            enabled: !webhook,
            schedule: webhook ? { type: "webhook" } : { type: "interval", everyMs: 60_000 },
            projectId: target === otherThreadId ? otherProjectId : projectId,
            threadId: target,
            workspaceStrategy: { type: "root" },
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "agent",
            creationSource: "mcp",
          });
        const { task: bound } = yield* save("bound", threadId);
        const { task: webhook } = yield* save("webhook", threadId, true);
        const { task: independent } = yield* save("independent", null);
        yield* save("detached", threadId);
        const { task: detached } = yield* save("detached", null);
        yield* save("moved", threadId);
        const { task: moved } = yield* save("moved", otherThreadId);
        const { task: other } = yield* save("other", otherThreadId);
        const triggerHook = () =>
          tasks.triggerWebhook({
            hookId: webhook.id,
            token: webhook.webhook!.path.split("/").at(-1)!,
            method: "POST",
            path: webhook.webhook!.path,
            query: "",
            headers: {},
            body: new Uint8Array(),
            bodyText: "",
          });
        yield* triggerHook();
        assert.lengthOf((yield* tasks.listWebhookDeliveries({ id: webhook.id })).deliveries, 1);

        yield* dispatch({ type: "thread.archive", threadId });
        yield* worker.drain();
        assert.include(
          (yield* tasks.list()).tasks.map((t) => t.id),
          bound.id,
        );

        yield* dispatch({ type: "thread.delete", threadId });
        yield* worker.drain();
        const remainingIds = (yield* tasks.list()).tasks.map((t) => t.id);
        assert.notInclude(remainingIds, bound.id);
        assert.notInclude(remainingIds, webhook.id);
        assert.includeMembers(remainingIds, [independent.id, detached.id, moved.id, other.id]);
        assert.lengthOf((yield* tasks.listWebhookDeliveries({ id: webhook.id })).deliveries, 0);
        assert.equal(
          (yield* tasks.runNow({ id: bound.id }).pipe(Effect.flip)).message,
          "Schedule task not found.",
        );
        assert.equal((yield* triggerHook())._tag, "not_found");
        yield* tasks.deleteForThread(threadId);
        assert.sameMembers(
          (yield* tasks.list()).tasks.map((t) => t.id),
          remainingIds,
        );
      }),
  );

  it.effect.each(["archive", "thread delete", "project delete"] as const)(
    "%s releases the thread's devices and keeps them booted",
    (lifecycle) =>
      Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const devices = yield* DeviceService.DeviceService;
        yield* devices.configure({ enabled: true, agentAccessEnabled: true });
        const projectId = pid(`device-cleanup-project:${lifecycle}`);
        const threadId = tid(`device-cleanup-thread:${lifecycle}`);
        const otherThreadId = tid(`device-surviving-thread:${lifecycle}`);
        yield* createProject(projectId, "Device cleanup", `/work/device-cleanup/${lifecycle}`);
        for (const id of [threadId, otherThreadId]) {
          yield* createThread(id, {
            projectId: id === threadId ? projectId : pid("device-cleanup-other-project"),
          });
          yield* devices.open({ threadId: id, deviceId: "phone", platform: "ios" });
        }
        const otherSessions = yield* devices.sessionsForThread(otherThreadId);
        if (lifecycle === "project delete") {
          yield* projects.delete({
            commandId: cid(`device-cleanup:${lifecycle}`),
            projectId,
            force: true,
          });
        } else {
          yield* dispatch({
            type: lifecycle === "archive" ? "thread.archive" : "thread.delete",
            threadId,
          });
        }
        yield* worker.drain();
        assert.deepEqual(yield* devices.sessionsForThread(threadId), []);
        assert.deepEqual(yield* devices.sessionsForThread(otherThreadId), otherSessions);
        assert.isTrue((yield* devices.state).devices[0]?.booted);
      }),
  );

  it.effect.each(["no fork", "a live fork"] as const)(
    "a queued edit's cleanup keeps a file earlier history still shows, with %s",
    (fork) =>
      Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const key = `queued-edit-shared-file-${fork.replaceAll(" ", "-")}`;
        const threadId = tid(key);
        const storedFile = (name: string) =>
          ({
            type: "image",
            id: createAttachmentId(threadId)!,
            name: `${name}.png`,
            mimeType: "image/png",
            sizeBytes: 5,
          }) as const;
        const [shared, dropped] = [storedFile("shared"), storedFile("dropped")];
        const filePath = (file: typeof shared) => path.join(attachmentsDir, `${file.id}.png`);
        yield* fileSystem.writeFileString(filePath(shared), "bytes");
        yield* fileSystem.writeFileString(filePath(dropped), "bytes");
        yield* createThread(threadId, { projectId: pid("queued-edit-shared-file-project") });

        const sourceRunId = yield* writeRunAndMessage({
          threadId,
          key: `${key}:source`,
          ordinal: 1,
          status: "completed",
          text: "Send source work",
          attachments: [shared],
        });
        if (fork !== "no fork") yield* forkThread(threadId, sourceRunId, tid(`${key}:fork`));
        const queuedRunId = yield* writeRunAndMessage({
          threadId,
          key: `${key}:queued`,
          ordinal: 2,
          status: "queued",
          text: "Send queued work",
          attachments: [shared, dropped],
        });
        yield* dispatch({
          type: "queued-run.edit",
          threadId,
          runId: queuedRunId,
          text: "Send queued work without files",
          attachments: [],
        });
        yield* worker.drain();
        assert.isFalse(yield* fileSystem.exists(filePath(dropped)));
        assert.equal(yield* fileSystem.readFileString(filePath(shared)), "bytes");

        if (fork !== "no fork") {
          const laterRunId = yield* writeRunAndMessage({
            threadId,
            key: `${key}:later`,
            ordinal: 3,
            status: "completed",
            text: "Send later work",
            attachments: [shared],
          });
          const laterForkId = tid(`${key}:later-fork`);
          yield* forkThread(threadId, laterRunId, laterForkId);
          for (const id of [threadId, laterForkId]) {
            yield* dispatch({ type: "thread.delete", threadId: id });
            yield* worker.drain();
            assert.equal(yield* fileSystem.readFileString(filePath(shared)), "bytes");
          }
          yield* dispatch({ type: "thread.delete", threadId: tid(`${key}:fork`) });
          yield* worker.drain();
          assert.isFalse(yield* fileSystem.exists(filePath(shared)));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("waits for an in-flight thread update before planning deletion", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const eventSink = yield* EventSink.EventSinkV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const projectId = pid("runtime-project-delete-concurrent");
      const threadId = tid("runtime-thread-delete-concurrent");
      const updateCommandId = cid("runtime-thread-delete-concurrent-update");
      yield* createProject(projectId, "Concurrent deletion", "/work/concurrent-deletion");
      yield* createThread(threadId, { projectId, title: "Original title" });

      const [updateReady, releaseUpdate, deletionQueued] = [
        yield* makeGate,
        yield* makeGate,
        yield* makeGate,
      ];
      const { commitCommand } = eventSink;
      const { withLock } = executor;
      let lockRequests = 0;
      const commitSpy = vi
        .spyOn(eventSink, "commitCommand")
        .mockImplementation((input) =>
          input.commandId === updateCommandId
            ? Deferred.succeed(updateReady, undefined).pipe(
                Effect.andThen(Deferred.await(releaseUpdate)),
                Effect.andThen(commitCommand(input)),
              )
            : commitCommand(input),
        );
      const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
        key,
        effect,
      ) =>
        key === threadId && ++lockRequests === 2
          ? Deferred.succeed(deletionQueued, undefined).pipe(Effect.andThen(withLock(key, effect)))
          : withLock(key, effect);
      const lockSpy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
      yield* Effect.gen(function* () {
        const updateFiber = yield* dispatch({
          type: "thread.metadata.update",
          commandId: updateCommandId,
          threadId,
          title: "Updated before deletion",
        }).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(
          Deferred.await(updateReady),
          Fiber.join(updateFiber).pipe(
            Effect.andThen(Effect.die("The update completed before reaching its commit barrier.")),
          ),
        );
        const deleteFiber = yield* projects
          .delete({
            commandId: cid("runtime-project-delete-concurrent-delete"),
            projectId,
            force: true,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(
          Deferred.await(deletionQueued),
          Fiber.join(deleteFiber).pipe(
            Effect.andThen(Effect.die("Project deletion bypassed the in-flight thread command.")),
          ),
        );
        yield* Deferred.succeed(releaseUpdate, undefined);
        yield* Fiber.join(updateFiber);
        const deletedProject = yield* Fiber.join(deleteFiber);
        const projection = yield* getProj(threadId);
        assert.isNotNull(deletedProject.deletedAt);
        assert.isNotNull(projection.thread.deletedAt);
        assert.equal(projection.thread.title, "Updated before deletion");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            commitSpy.mockRestore();
            lockSpy.mockRestore();
          }),
        ),
      );
    }),
  );

  it.effect("deleted sources keep the html_render pages any live fork shows", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const projectId = pid("html-fork-project");
      const [sourceThreadId, forkThreadId] = [tid("html-fork-source"), tid("html-fork-target")];
      yield* createProject(projectId, "Page family", "/work/html-fork");
      yield* createThread(sourceThreadId, { projectId, title: "Page source" });
      const inherited = yield* writeHtmlRenderRun({
        threadId: sourceThreadId,
        key: "inherited",
        ordinal: 1,
      });
      yield* forkThread(sourceThreadId, inherited.runId, forkThreadId);
      const forkPage = yield* writeHtmlRenderRun({
        threadId: forkThreadId,
        key: "fork",
        ordinal: 1,
      });
      const [first, second] = [tid("html-fork-first"), tid("html-fork-second")];
      yield* forkThread(forkThreadId, forkPage.runId, first);
      // Project deletion goes newest first, so it reaches `second` before `first`.
      yield* TestClock.adjust("1 second");
      yield* forkThread(forkThreadId, forkPage.runId, second);
      const firstRun = yield* writeHtmlRenderRun({ threadId: first, key: "first", ordinal: 1 });
      const later = yield* writeHtmlRenderRun({
        threadId: sourceThreadId,
        key: "later",
        ordinal: 2,
      });
      const pagesOnDisk = Effect.gen(function* () {
        yield* worker.drain();
        return yield* Effect.forEach([inherited, forkPage, later], (p) =>
          fileSystem.exists(p.pagePath),
        );
      });
      yield* dispatch({ type: "thread.delete", threadId: forkThreadId });
      yield* dispatch({ type: "thread.delete", threadId: sourceThreadId });
      assert.deepEqual(yield* pagesOnDisk, [true, true, false]);

      const [firstPlanned, releaseFirst] = [yield* makeGate, yield* makeGate];
      const blocked = yield* Queue.unbounded<void>();
      const { getThreadAttachmentIds } = projections;
      const attachmentSpy = vi
        .spyOn(projections, "getThreadAttachmentIds")
        .mockImplementation((threadId) =>
          threadId === first
            ? getThreadAttachmentIds(threadId).pipe(
                Effect.tap(() => Deferred.succeed(firstPlanned, undefined)),
                Effect.tap(() => Deferred.await(releaseFirst)),
              )
            : getThreadAttachmentIds(threadId),
        );
      const deletionHeld = yield* Ref.make(false);
      const requestsHeld = (held: Effect.Effect<boolean>) =>
        Effect.all([Deferred.isDone(firstPlanned), held]).pipe(
          Effect.flatMap(([planned, isHeld]) =>
            planned && isHeld ? Queue.offer(blocked, undefined) : Effect.void,
          ),
        );
      const { withLock, withDeletionLock } = executor;
      const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
        key,
        effect,
      ) => requestsHeld(Effect.succeed(key === first)).pipe(Effect.andThen(withLock(key, effect)));
      const observeDeletion: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withDeletionLock"] =
        (effect) =>
          requestsHeld(Ref.get(deletionHeld)).pipe(
            Effect.andThen(
              withDeletionLock(
                Ref.set(deletionHeld, true).pipe(
                  Effect.andThen(effect),
                  Effect.ensuring(Ref.set(deletionHeld, false)),
                ),
              ),
            ),
          );
      const lockSpy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
      const deletionSpy = vi
        .spyOn(executor, "withDeletionLock")
        .mockImplementation(observeDeletion);
      const forkOfDeleted = yield* Effect.gen(function* () {
        const firstFiber = yield* dispatch({ type: "thread.delete", threadId: first }).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(firstPlanned);
        const forkFiber = yield* forkThread(first, firstRun.runId, tid("html-fork-late")).pipe(
          Effect.match({
            onSuccess: () => "created",
            onFailure: (e) => ("cause" in e ? String(e.cause) : e._tag),
          }),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Effect.raceFirst(Queue.take(blocked), Fiber.await(forkFiber));
        const projectFiber = yield* projects
          .delete({ commandId: cid("html-fork-project-delete"), projectId, force: true })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(Queue.take(blocked), Fiber.await(projectFiber));
        yield* Deferred.succeed(releaseFirst, undefined);
        yield* Fiber.join(firstFiber);
        yield* Fiber.join(projectFiber);
        return yield* Fiber.join(forkFiber);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            lockSpy.mockRestore();
            deletionSpy.mockRestore();
            attachmentSpy.mockRestore();
          }),
        ),
      );
      assert.deepEqual(
        { afterLastForks: yield* pagesOnDisk, forkOfDeleted },
        { afterLastForks: [false, false, false], forkOfDeleted: `Thread ${first} was deleted.` },
      );
    }),
  );
});

it.layer(layerTest)("OrchestrationV2LayerLive", (it) => {
  it.effect("projects a rollback that fails every attempt and clears it on the next one", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = tid("runtime-rollback-failure");
      yield* createThread(threadId, { worktreePath: "/tmp/t3-runtime-rollback-failure" });
      yield* dispatchMessage(threadId, "message");
      const scope = (yield* getProj(threadId)).checkpointScopes[0]!;
      const checkpointId = ckid("runtime-rollback-failure-checkpoint");
      yield* writeEv(
        makeCheckpointCapturedEvent(
          "rb-fail-ev",
          threadId,
          checkpointId,
          scope,
          "refs/t3/rb-fail",
          "ready",
          yield* DateTime.now,
        ),
      );
      yield* cancelTurnStarts(threadId);
      const rollback = (commandId: CommandId) =>
        dispatch({
          type: "checkpoint.rollback",
          commandId,
          threadId,
          checkpointId,
          scopeId: scope.id,
          restoreFiles: false,
        });

      const rollbackCmd = cid("runtime-rollback-failure-rollback");
      yield* rollback(rollbackCmd);
      for (let attempt = 0; attempt < 5; attempt++) {
        yield* worker.drain();
        yield* TestClock.adjust("30 seconds");
      }
      assert.equal((yield* outbox.listByCommandId(rollbackCmd))[0]?.status, "failed");
      assert.deepEqual((yield* getProj(threadId)).thread.rollbackFailure, {
        requestId: rollbackCmd,
        message: ROLLBACK_FAILED_MESSAGE,
      });
      yield* rollback(cid("runtime-rollback-failure-retry"));
      assert.isNull((yield* getProj(threadId)).thread.rollbackFailure);
    }),
  );

  it.effect("captures and repeatedly rewinds non-Git conversations without losing run links", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "t3-non-git-rewind-",
      });
      const threadId = tid("runtime-non-git-rewind");
      const rollbackThread = vi.fn(
        ({ providerThread }: ProviderAdapter.ProviderAdapterV2RollbackThreadInput) =>
          Effect.succeed({
            providerThread: {
              ...providerThread,
              nativeThreadRef: {
                driver,
                nativeId: "rewound-native-thread",
                strength: "strong" as const,
              },
            },
            messages: [],
            runtimeRequests: [],
          }),
      );
      yield* stubRollbackSession(rollbackThread);
      yield* createThread(threadId, { worktreePath: cwd });

      const completeMessage = Effect.fn("test.completeNonGitMessage")(function* (name: string) {
        yield* dispatchMessage(threadId, name);
        const proj = yield* getProj(threadId);
        const run = proj.runs.find((c) => c.userMessageId === `${threadId}:${name}`)!;
        const node = proj.nodes.find((c) => c.id === run.rootNodeId)!;
        const pt = proj.providerThreads.find((c) => c.id === run.providerThreadId)!;
        const now = yield* DateTime.now;
        const commandId = cid(`${name}-complete`);
        yield* cancelTurnStarts(threadId);
        yield* eventSink.writeWithEffects({
          commandId,
          events: [
            runEv(run, { status: "waiting", startedAt: now }, now, `${name}-run`),
            {
              id: eid(`${name}-node`),
              type: "node.updated",
              threadId,
              runId: run.id,
              nodeId: node.id,
              occurredAt: now,
              payload: { ...node, status: "completed", completedAt: now },
            },
            {
              id: eid(`${name}-turn`),
              type: "provider-turn.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                id: pturnId(`${name}-turn`),
                providerThreadId: pt.id,
                nodeId: node.id,
                runAttemptId: run.activeAttemptId,
                nativeTurnRef: null,
                ordinal: run.ordinal,
                status: "completed",
                startedAt: now,
                completedAt: now,
              },
            },
          ],
          effects: [
            {
              id: `${name}-capture`,
              commandId,
              threadId,
              request: {
                type: "checkpoint.capture",
                runId: run.id,
                scopeId: node.checkpointScopeId!,
              },
            },
          ],
        });
        yield* worker.drain();
        const captured = yield* getProj(threadId);
        assert.equal(captured.runs.find((c) => c.id === run.id)?.status, "completed");
        const checkpoint = captured.checkpoints.find((c) => c.runId === run.id)!;
        assert.equal(checkpoint.status, "missing");
        return { run, checkpoint };
      });

      const [first, second] = [
        yield* completeMessage("non-git-first"),
        yield* completeMessage("non-git-second"),
      ];
      const before = yield* getProj(threadId);
      assert.equal(
        before.checkpoints.find((c) => c.id === first.checkpoint.id)?.runId,
        first.run.id,
      );
      const baseline = before.checkpoints.find((c) => c.ordinalWithinScope === 0)!;
      assert.equal(baseline.status, "missing");
      const rb = (
        checkpointId: CheckpointId,
        scopeId: CheckpointScopeId,
        commandId: CommandId,
        restoreFiles?: boolean,
      ) =>
        dispatch({
          type: "checkpoint.rollback",
          commandId,
          threadId,
          checkpointId,
          scopeId,
          ...(restoreFiles !== undefined ? { restoreFiles } : {}),
        });

      for (const cp of [baseline, first.checkpoint]) {
        for (const restoreFiles of [undefined, true]) {
          const commandId = cid(`non-git-files-${cp.id}-${restoreFiles}`);
          yield* rb(cp.id, cp.scopeId, commandId, restoreFiles).pipe(Effect.flip);
          assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
        }
      }
      assert.equal(rollbackThread.mock.calls.length, 0);

      const rewind = Effect.fn("test.rewindNonGit")(function* (name: string) {
        const commandId = cid(name);
        yield* rb(baseline.id, baseline.scopeId, commandId, false);
        yield* worker.drain();
        assert.deepEqual(
          (yield* outbox.listByCommandId(commandId)).map((e) => e.status),
          ["succeeded"],
        );
        const proj = yield* getProj(threadId);
        assert.ok(proj.runs.every((r) => r.status === "rolled_back"));
        assert.isNull(proj.providerThreads[0]!.lastRunOrdinal);
        assert.equal(proj.providerThreads[0]!.nativeThreadRef?.nativeId, "rewound-native-thread");
        assert.isNull(proj.thread.rollbackFailure);
      });

      yield* rewind("non-git-rewind-first");
      assert.equal(rollbackThread.mock.calls[0]![0].target.type, "thread_start");
      assert.deepEqual(
        rollbackThread.mock.calls[0]![0].providerThreadTurns.map((t) => t.id),
        [pturnId("non-git-first-turn"), pturnId("non-git-second-turn")],
      );
      const discardedId = cid("non-git-discarded-target");
      yield* rb(second.checkpoint.id, second.checkpoint.scopeId, discardedId, false).pipe(
        Effect.flip,
      );
      assert.deepEqual(yield* outbox.listByCommandId(discardedId), []);
      assert.equal(rollbackThread.mock.calls.length, 1);

      const resent = yield* completeMessage("non-git-resent");
      assert.isAbove(resent.run.ordinal, second.run.ordinal);
      yield* rewind("non-git-rewind-again");
      assert.equal(rollbackThread.mock.calls.length, 2);
      assert.deepEqual(
        rollbackThread.mock.calls[1]![0].providerThreadTurns.map((t) => t.id),
        [pturnId("non-git-resent-turn")],
      );
    }).pipe(Effect.provide(Layer.merge(Layer.fresh(layerTest), NodeServices.layer))),
  );

  it.effect("rejects non-ready rollback targets before persisting events or effects", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const [threadId, projectId] = [
        tid("runtime-rollback-readiness"),
        pid("runtime-rollback-readiness-project"),
      ];
      yield* createThread(threadId, { projectId, worktreePath: process.cwd() });
      yield* dispatchMessage(threadId, "message");
      const scope = (yield* getProj(threadId)).checkpointScopes[0]!;
      const now = yield* DateTime.now;
      const checkpointId = ckid("runtime-rollback-checkpoint");
      const rb = (commandId: CommandId, restoreFiles?: boolean) =>
        dispatch({
          type: "checkpoint.rollback",
          commandId,
          threadId,
          checkpointId,
          scopeId: scope.id,
          ...(restoreFiles !== undefined ? { restoreFiles } : {}),
        });
      const expectRejected = Effect.fn("test.expectRejectedRollback")(function* (
        commandId: CommandId,
        restoreFiles?: boolean,
      ) {
        const beforeSeq = yield* orchestrator.getThreadEventSequence(threadId);
        const error = yield* rb(commandId, restoreFiles).pipe(Effect.flip);
        assert.equal(yield* orchestrator.getThreadEventSequence(threadId), beforeSeq);
        assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
        return error;
      });
      const expectAccepted = Effect.fn("test.expectAcceptedRollback")(function* (
        commandId: CommandId,
        restoreFiles?: boolean,
      ) {
        const res = yield* rb(commandId, restoreFiles);
        assert.deepEqual(
          res.storedEvents.map((s) => s.event.type),
          ["thread.metadata-updated", "checkpoint.rollback-requested"],
        );
        assert.deepEqual(
          (yield* outbox.listByCommandId(commandId)).map((e) => e.request.type),
          ["provider-thread.rollback"],
        );
      });

      for (const status of ["missing", "error", "stale", "ready"] as const) {
        const commandId = cid(`runtime-rollback-${status}`);
        yield* writeEv(
          makeCheckpointCapturedEvent(
            `rb-${status}`,
            threadId,
            checkpointId,
            scope,
            `refs/t3/rb-${status}`,
            status,
            now,
          ),
        );
        if (status !== "ready") {
          const error = yield* expectRejected(commandId);
          assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
          assert.equal(
            error.cause,
            `Checkpoint ${checkpointId} is ${status} and cannot be restored.`,
          );
          assert.deepEqual(
            yield* eventSink.readByCommandId({ commandId }).pipe(Stream.runCollect),
            [],
          );
          if (status === "error")
            yield* expectAccepted(cid("runtime-rollback-error-conversation"), false);
          continue;
        }
        yield* expectAccepted(commandId);
        const path = yield* Path.Path.pipe(
          Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        yield* createThread(tid("runtime-rollback-ancestor"), {
          projectId,
          worktreePath: path.dirname(process.cwd()),
        });
        assert.match(
          String((yield* expectRejected(cid("runtime-rollback-overlap"))).cause),
          /isolated worktree/,
        );
        yield* dispatch({ type: "thread.metadata.update", threadId, worktreePath: null });
        assert.match(
          String((yield* expectRejected(cid("runtime-rollback-shared"))).cause),
          /isolated worktree/,
        );
        yield* expectAccepted(cid("runtime-rollback-conv-only"), false);
        yield* dispatch({ type: "thread.delete", threadId });
        const deleted = yield* expectRejected(cid("runtime-rollback-deleted"), false);
        assert.instanceOf(deleted, Orchestrator.OrchestratorDispatchError);
        assert.equal(deleted.cause, `Thread ${threadId} is deleted.`);
      }
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("starts an idle thread's queued run while another thread's lock is busy", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const startRun = Effect.fnUntraced(function* (threadId: ThreadId) {
        yield* createThread(threadId, { worktreePath: process.cwd() });
        yield* dispatchMessage(threadId, "first");
        const run = (yield* getProj(threadId)).runs[0]!;
        yield* writeRunUpdate(run, { status: "running", startedAt: now }, now);
        return run;
      });
      const busyThreadId = tid("runtime-run-end-isolation-busy");
      const idleThreadId = tid("runtime-run-end-isolation-idle");
      const [busyRun, idleRun] = [yield* startRun(busyThreadId), yield* startRun(idleThreadId)];
      yield* dispatchMessage(idleThreadId, "queued", {
        dispatchMode: { type: "queue_after_active" },
      });
      const queuedRun = (yield* getProj(idleThreadId)).runs.find((r) => r.status === "queued")!;

      const order: string[] = [];
      const queuedRunStarted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (e) =>
            e.type === "run.updated" &&
            e.payload.id === queuedRun.id &&
            e.payload.status !== "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.andThen(Effect.sync(() => order.push("idle thread's queued run started"))),
        Effect.forkScoped,
      );
      const busyLock = yield* holdBusyLock(busyThreadId, "busy thread's lock released", order);

      yield* writeRunUpdate(
        busyRun,
        { status: "completed", startedAt: now, completedAt: now },
        now,
      );
      yield* writeRunUpdate(
        idleRun,
        { status: "completed", startedAt: now, completedAt: now },
        now,
      );
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(busyLock);
      yield* Fiber.join(queuedRunStarted);
      assert.deepEqual(order, ["idle thread's queued run started", "busy thread's lock released"]);
    }),
  );

  it.effect.each(["queue-resume", "send-now"] as const)(
    "starts queued work once its predecessor's checkpoint capture settles (%s)",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = tid(`runtime-capture-${mode}`);
        yield* createThread(threadId, { worktreePath: process.cwd() });
        yield* dispatchMessage(threadId, "first");
        for (const name of mode === "send-now" ? ["older", "selected"] : ["queued"]) {
          yield* dispatchMessage(threadId, name, { dispatchMode: { type: "queue_after_active" } });
        }
        const { runs, checkpointScopes } = yield* getProj(threadId);
        const run = runs.find((c) => c.status !== "queued")!;
        const targetRun = runs.find(
          (c) => c.userMessageId === `${threadId}:${mode === "send-now" ? "selected" : "queued"}`,
        )!;
        yield* cancelTurnStarts(threadId);
        const firstStarted = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (e) =>
              e.type === "run.updated" &&
              e.payload.threadId === threadId &&
              e.payload.id !== run.id &&
              e.payload.status !== "queued",
          ),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped,
        );
        const captureEffectId = `effect:checkpoint.capture:${run.id}`;
        const captureSeen = yield* makeGate;
        const readEffect = outbox.get;
        const getSpy = vi
          .spyOn(outbox, "get")
          .mockImplementation((effectId) =>
            readEffect(effectId).pipe(
              Effect.tap((effect) =>
                effectId === captureEffectId &&
                Option.exists(effect, ({ status }) => status === "pending" || status === "running")
                  ? Deferred.succeed(captureSeen, undefined)
                  : Effect.void,
              ),
            ),
          );
        yield* Effect.addFinalizer(() => Effect.sync(() => getSpy.mockRestore()));
        const now = yield* DateTime.now;
        yield* eventSink.writeWithEffects({
          commandId: cid(`${threadId}:completed`),
          events: [
            runEv(run, { status: "completed", startedAt: now, completedAt: now }, now),
            ...(mode === "send-now"
              ? runs
                  .filter((c) => c.status === "queued")
                  .map((c) => runEv(c, { queueHeld: true }, now))
              : []),
          ],
          effects: [
            {
              id: captureEffectId,
              commandId: cid(`${threadId}:capture`),
              threadId,
              request: {
                type: "checkpoint.capture",
                runId: run.id,
                scopeId: checkpointScopes[0]!.id,
              },
              availableAt: DateTime.makeUnsafe(0),
            },
          ],
        });
        yield* Deferred.await(captureSeen);
        if (mode === "send-now") {
          yield* dispatch({ type: "queued-run.start", threadId, runId: targetRun.id });
        }
        const workerId = `worker:${threadId}`;
        assert.equal(Option.getOrThrow(yield* outbox.claimNext({ workerId })).id, captureEffectId);
        if (mode === "queue-resume") {
          assert.equal(
            (yield* getProj(threadId)).runs.find((c) => c.id === targetRun.id)?.status,
            "queued",
          );
        }
        assert.isTrue(yield* outbox.fail({ effectId: captureEffectId, workerId, error: "failed" }));
        const [started] = yield* Fiber.join(firstStarted);
        assert.equal(
          started?.type === "run.updated" ? started.payload.id : undefined,
          targetRun.id,
        );
      }),
  );

  // regression: one coordinator's busy lock held up every other coordinator's question wake
  it.effect("wakes an idle coordinator for its task's question while another's lock is busy", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const setupCoordinator = Effect.fnUntraced(function* (parentThreadId: ThreadId) {
        const { childThreadId } = yield* delegateTask(
          parentThreadId,
          "Research the sources.",
          "settled_only",
        );
        const childRun = (yield* getProj(childThreadId)).runs[0]!;
        const requestId = rrid(`${childThreadId}:question`);
        return {
          wakeMessageId: mid(`message:delegated-task-question:${parentThreadId}:${requestId}`),
          ask: eventSink.write({
            events: [
              {
                id: eid(`${childThreadId}:question-event`),
                type: "runtime-request.updated",
                threadId: childThreadId,
                runId: childRun.id,
                occurredAt: now,
                payload: {
                  id: requestId,
                  nodeId: childRun.rootNodeId!,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
            ],
          }),
        };
      });
      yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor.pipe(
        Effect.flatMap((reactor) => reactor.start()),
        Effect.provide(DelegatedTaskQuestionReactor.layer),
      );
      const busyThreadId = tid("runtime-question-wake-busy");
      const [busy, idle] = [
        yield* setupCoordinator(busyThreadId),
        yield* setupCoordinator(tid("runtime-question-wake-idle")),
      ];

      const order: string[] = [];
      const idleWoken = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter((e) => e.type === "message.updated" && e.payload.id === idle.wakeMessageId),
        Stream.take(1),
        Stream.runDrain,
        Effect.andThen(Effect.sync(() => order.push("idle coordinator woken"))),
        Effect.forkScoped,
      );
      const busyLock = yield* holdBusyLock(busyThreadId, "busy coordinator's lock released", order);

      yield* busy.ask;
      yield* idle.ask;
      yield* Fiber.join(idleWoken);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(busyLock);
      assert.deepEqual(order, ["idle coordinator woken", "busy coordinator's lock released"]);
    }),
  );

  it.effect(
    "answers async questions with attachments after provider exit, snooze, and departing guards",
    () =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = tid("runtime-async-question");
        yield* createThread(threadId, { worktreePath: process.cwd() });
        const { requestId, nodeId, itemId } = yield* seedPendingQuestion(threadId, {
          type: "message",
        });
        const now = yield* DateTime.now;
        const beforeSnooze = yield* getProj(threadId);
        yield* dispatch({
          type: "thread.snooze",
          threadId,
          snoozedUntil: "2099-07-25T09:00:00.000Z",
        });
        const snoozed = yield* getProj(threadId);
        assert.isNotNull(snoozed.thread.snoozedUntil);
        assert.deepEqual(snoozed.runtimeRequests, beforeSnooze.runtimeRequests);

        // Re-snoozing to the same wake time after a newer question must refresh snoozedAt.
        const priorSnooze = DateTime.makeUnsafe(DateTime.toEpochMillis(now) - 1_000);
        yield* writeEv({
          id: eid("runtime-async-question-earlier-snooze-event"),
          type: "thread.snoozed",
          threadId,
          occurredAt: priorSnooze,
          payload: { ...snoozed.thread, snoozedAt: priorSnooze },
        });
        yield* dispatch({
          type: "thread.snooze",
          threadId,
          snoozedUntil: "2099-07-25T09:00:00.000Z",
        });
        assert.deepEqual((yield* getProj(threadId)).thread.snoozedAt, now);
        yield* dispatch({ type: "thread.unsnooze", threadId, reason: "user" });
        assert.isNull((yield* getProj(threadId)).thread.snoozedUntil);

        const respond = (
          t: ThreadId,
          req: RuntimeRequestId,
          answers: Record<string, string | ReadonlyArray<string>>,
          extra: {
            readonly commandId?: CommandId;
            readonly attachmentsByQuestionId?: Record<
              string,
              ReadonlyArray<{
                readonly type: "image";
                readonly id: string;
                readonly name: string;
                readonly mimeType: string;
                readonly sizeBytes: number;
              }>
            >;
          } = {},
        ) =>
          dispatch({
            type: "runtime-request.respond",
            threadId: t,
            requestId: req,
            answers,
            ...extra,
          });

        const beforeInvalid = yield* getProj(threadId);
        const beforeSequence = yield* eventSink.latestSequence();
        for (const [i, answers] of [
          { color: " ", sizes: ["Small"] },
          { color: "Blue", sizes: ["Small", " "] },
          { color: "Blue", sizes: ["Small"], extra: " " },
        ].entries()) {
          const commandId = cid(`async-q-invalid:${i}`);
          assert.equal(
            (yield* respond(threadId, requestId, answers, { commandId }).pipe(Effect.result))._tag,
            "Failure",
          );
          assert.deepEqual(yield* getProj(threadId), beforeInvalid);
          assert.equal(yield* eventSink.latestSequence(), beforeSequence);
          assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
        }

        const answerCmd = cid("async-q-answer");
        const answers = { color: "  Blue  ", sizes: [], note: "" };
        const accepted = yield* respond(threadId, requestId, answers, { commandId: answerCmd });
        assert.equal(
          (yield* respond(threadId, requestId, answers, { commandId: answerCmd })).sequence,
          accepted.sequence,
        );
        const answered = yield* getProj(threadId);
        assert.deepInclude(answered.runtimeRequests[0], { status: "resolved", answers });
        assert.equal(answered.nodes.find((n) => n.id === nodeId)?.status, "completed");
        const answeredItem = answered.turnItems.find((i) => i.id === itemId);
        assert.equal(answeredItem?.status, "completed");
        if (answeredItem?.type === "user_input_request") {
          assert.deepEqual(answeredItem.questionAnswer, {
            requestId,
            answers,
            attachmentsByQuestionId: {},
            questionTextById: {
              color: "Which color?",
              sizes: "Which sizes?",
              note: "Anything else?",
            },
          });
        }
        assert.equal(
          answered.messages[0]?.text,
          "Which color?\nBlue\n\nWhich sizes?\nNone selected",
        );
        assert.deepEqual(
          (yield* outbox.listByCommandId(answerCmd)).map((e) => e.request.type),
          ["provider-turn.start"],
        );
        assert.equal(
          (yield* respond(threadId, requestId, answers).pipe(Effect.result))._tag,
          "Failure",
        );

        const filesThreadId = tid("async-q-files");
        yield* createThread(filesThreadId, { worktreePath: process.cwd() });
        const { requestId: filesReq } = yield* seedPendingQuestion(filesThreadId, {
          type: "message",
        });
        const screenshot = {
          type: "image" as const,
          id: createAttachmentId(filesThreadId)!,
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 3,
        };
        yield* respond(
          filesThreadId,
          filesReq,
          { color: "", sizes: ["Small"], note: "" },
          { attachmentsByQuestionId: { color: [screenshot] } },
        );
        const withFiles = yield* getProj(filesThreadId);
        assert.equal(withFiles.messages[0]?.text, "Which color?\n\nWhich sizes?\nSmall");
        assert.deepEqual(withFiles.messages[0]?.attachments, [screenshot]);

        const [movingThreadId, movingProjectId] = [
          tid("async-q-moving"),
          pid("async-q-moving-proj"),
        ];
        yield* createThread(movingThreadId, {
          projectId: movingProjectId,
          worktreePath: process.cwd(),
        });
        const { requestId: movingReq } = yield* seedPendingQuestion(movingThreadId, {
          type: "message",
        });
        yield* dispatch({
          type: "thread.handoff.update",
          threadId: movingThreadId,
          expected: null,
          handoff: {
            handoffId: "test-move",
            environmentId: EnvironmentId.make("box"),
            label: "Box",
            state: "departing",
            projectId: movingProjectId,
          },
        });
        const movedError = yield* respond(movingThreadId, movingReq, {
          color: "Blue",
          sizes: [],
          note: "",
        }).pipe(Effect.flip);
        const movingProj = yield* getProj(movingThreadId);
        assert.lengthOf(movingProj.runs, 0);
        assert.include(movedError, {
          _tag: "OrchestratorThreadMovedError",
          state: "departing",
          label: "Box",
        });
        assert.strictEqual(
          movingProj.runtimeRequests.find((r) => r.id === movingReq)?.status,
          "pending",
        );
      }),
  );

  it.effect("dismisses message-capable questions directly and while settling", () =>
    Effect.gen(function* () {
      for (const [name, action] of [
        ["runtime-dismiss-question", "dismiss"],
        ["runtime-settle-question", "settle"],
      ] as const) {
        const threadId = tid(`${name}-thread`);
        yield* createThread(threadId, { worktreePath: process.cwd() });
        const { requestId, nodeId, itemId } = yield* seedPendingQuestion(
          threadId,
          { type: "message" },
          { simple: true },
        );
        yield* dispatch(
          action === "dismiss"
            ? { type: "thread.user-input.dismiss", threadId, requestId }
            : { type: "thread.settle", threadId },
        );
        const proj = yield* getProj(threadId);
        if (action === "settle") assert.equal(proj.thread.settledOverride, "settled");
        else assert.lengthOf(proj.messages, 0);
        assert.deepInclude(proj.runtimeRequests[0], { status: "resolved", decision: "cancel" });
        assert.equal(proj.nodes.find((n) => n.id === nodeId)?.status, "cancelled");
        assert.equal(proj.turnItems.find((i) => i.id === itemId)?.status, "cancelled");
      }
    }),
  );
});

it.layer(Layer.fresh(layerTest))("OrchestrationV2 legacy import", (it) => {
  it.effect("hydrates imported transcripts before commands and propagates hydration failures", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const metadataThreadId = tid("runtime-layer-legacy-metadata-thread");
      const failureThreadId = tid("runtime-layer-legacy-failure-thread");
      const projectId = pid("runtime-layer-legacy-project");

      yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, default_model_selection_json, scripts_json, created_at, updated_at, deleted_at) VALUES (${projectId}, 'Legacy project', '/tmp/runtime-layer-legacy-project', '{"instanceId":"codex","model":"gpt-5.4"}', '[]', '2026-01-01T00:00:00.000Z', '2026-01-04T00:00:00.000Z', NULL)`;
      yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id, created_at, updated_at, archived_at, settled_override, settled_at, deleted_at) VALUES (${metadataThreadId}, ${projectId}, 'Legacy metadata title', '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', 'default', 'main', '/tmp/runtime-layer-legacy-project', NULL, '2026-01-01T00:00:00.000Z', '2026-01-04T00:00:00.000Z', NULL, NULL, NULL, NULL), (${failureThreadId}, ${projectId}, 'Legacy failure title', '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', 'default', 'main', '/tmp/runtime-layer-legacy-project', NULL, '2026-01-01T00:00:00.000Z', '2026-01-04T00:00:00.000Z', NULL, NULL, NULL, NULL)`;
      yield* sql`INSERT INTO projection_thread_messages (message_id, thread_id, turn_id, role, text, attachments_json, is_streaming, created_at, updated_at) VALUES ('message:legacy:1', ${metadataThreadId}, NULL, 'user', 'First imported question', '[]', 0, '2026-01-01T01:00:00.000Z', '2026-01-01T01:00:00.000Z'), ('message:legacy:2', ${metadataThreadId}, NULL, 'assistant', 'First imported answer', '[]', 0, '2026-01-02T01:00:00.000Z', '2026-01-02T01:00:00.000Z'), ('message:legacy:3', ${metadataThreadId}, NULL, 'user', 'Latest imported question', '[]', 0, '2026-01-03T01:00:00.000Z', '2026-01-03T01:00:00.000Z'), ('message:legacy:failure', ${failureThreadId}, NULL, 'user', 'Imported context must load before archive', '[]', 0, '2026-01-03T01:00:00.000Z', '2026-01-03T01:00:00.000Z')`;

      yield* importer.reconcileShells;
      assert.isTrue((yield* maintenance.verify).valid);
      yield* threadManagement.dispatch({
        type: "thread.metadata.update",
        commandId: cid("runtime-layer-legacy-metadata-update"),
        threadId: metadataThreadId,
        title: "Updated after import",
      });
      const updated = yield* threadManagement.getThreadProjection(metadataThreadId);
      assert.equal(updated.thread.title, "Updated after import");
      assert.deepEqual(
        updated.messages.map((m) => m.text),
        ["First imported question", "First imported answer", "Latest imported question"],
      );

      yield* sql`ALTER TABLE projection_thread_messages RENAME TO projection_thread_messages_unavailable`;
      const { projectionFailure, hydrationFailure } = yield* Effect.all({
        projectionFailure: threadManagement.getThreadProjection(failureThreadId).pipe(Effect.flip),
        hydrationFailure: threadManagement
          .dispatch({
            type: "thread.archive",
            commandId: cid("runtime-layer-legacy-failed-archive"),
            threadId: failureThreadId,
          })
          .pipe(Effect.flip),
      }).pipe(
        Effect.ensuring(
          sql`ALTER TABLE projection_thread_messages_unavailable RENAME TO projection_thread_messages`.pipe(
            Effect.orDie,
          ),
        ),
      );
      assert.instanceOf(projectionFailure, Orchestrator.OrchestratorProjectionError);
      assert.instanceOf(projectionFailure.cause, LegacyV1ThreadImporter.LegacyV1ThreadImportError);
      assert.instanceOf(hydrationFailure, Orchestrator.OrchestratorDispatchError);
      assert.instanceOf(hydrationFailure.cause, LegacyV1ThreadImporter.LegacyV1ThreadImportError);
      assert.isNull((yield* getProj(failureThreadId)).thread.archivedAt);

      yield* threadManagement.dispatch({
        type: "thread.archive",
        commandId: cid("runtime-layer-legacy-retried-archive"),
        threadId: failureThreadId,
      });
      assert.isNotNull(
        (yield* threadManagement.getThreadProjection(failureThreadId)).thread.archivedAt,
      );
    }),
  );
});

it.layer(layerTest)("OrchestrationV2LayerLive lifecycle", (it) => {
  it.effect("deleting a thread deletes nested and archived subagent threads", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const [parentId, childId, grandchildId, otherId] = [
        tid("del-parent"),
        tid("del-child"),
        tid("del-grandchild"),
        tid("del-other"),
      ];
      yield* createThread(parentId, { title: "Parent" });
      const parent = (yield* getProj(parentId)).thread;
      const subagentOf = (
        id: ThreadId,
        parentThreadId: ThreadId,
        archived: boolean,
      ): OrchestrationV2DomainEvent => ({
        id: eid(nextTag("sub")),
        type: "thread.created",
        threadId: id,
        occurredAt: now,
        payload: {
          ...parent,
          id,
          creationSource: "provider",
          archivedAt: archived ? now : null,
          lineage: { parentThreadId, rootThreadId: parentId, relationshipToParent: "subagent" },
        },
      });
      yield* writeEv(
        subagentOf(childId, parentId, true),
        subagentOf(grandchildId, childId, false),
        subagentOf(otherId, tid("del-sibling"), false),
      );
      yield* dispatch({ type: "thread.delete", threadId: parentId });
      assert.isNotNull((yield* getProj(childId)).thread.deletedAt);
      assert.isNotNull((yield* getProj(grandchildId)).thread.deletedAt);
      assert.isNull((yield* getProj(otherId)).thread.deletedAt);
    }),
  );

  it.effect("applies lifecycle commands idempotently and emits archive/removal shell deltas", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const threadId = tid("runtime-layer-lifecycle-thread");
      const projectId = pid("runtime-layer-lifecycle-project");
      yield* seedProject(
        projectId,
        "Lifecycle project",
        "/workspace/project",
        "2026-09-07T00:00:00.000Z",
      );
      const createCmd = cid("runtime-layer-lifecycle-create");
      const firstCreate = yield* createThread(threadId, { commandId: createCmd, projectId });
      const retriedCreate = yield* createThread(threadId, { commandId: createCmd, projectId });
      assert.equal(retriedCreate.sequence, firstCreate.sequence);
      assert.lengthOf(retriedCreate.storedEvents, 1);

      yield* dispatch({
        type: "thread.metadata.update",
        threadId,
        title: "Renamed lifecycle thread",
        branch: "feature/v2",
        worktreePath: "/tmp/t3-v2-worktree",
      });
      yield* expectDispatchError({
        type: "thread.metadata.update",
        threadId,
        branch: "feature/stale",
        worktreePath: "/tmp/stale-worktree",
        expectedWorktreePath: null,
      });
      const prSnapshot = yield* orchestrator.getShellSnapshot();
      const pr = {
        projectId,
        repository: "owner/repository",
        number: 24,
        url: "https://github.com/owner/repository/pull/24",
      };
      const expectedPrBase = {
        workspaceRoot: "/workspace/project",
        branch: "feature/v2",
        worktreePath: "/tmp/t3-v2-worktree",
        linkedPullRequest: null,
        branchPullRequest: null,
      };
      const prSyncBase = {
        type: "thread.pull-request.sync" as const,
        threadId,
        projectId,
        snapshotSequence: prSnapshot.snapshotSequence,
      };
      yield* moveProject(projectId, "/workspace/moved", "2026-09-07T00:01:00.000Z");
      yield* expectDispatchError({
        ...prSyncBase,
        expected: expectedPrBase,
        branchPullRequest: pr,
      });
      yield* moveProject(projectId, "/workspace/project", "2026-09-07T00:02:00.000Z");
      yield* dispatch({ type: "thread.visit", threadId, visitedAt: "2026-09-07T00:02:30.000Z" });
      yield* dispatch({ ...prSyncBase, expected: expectedPrBase, branchPullRequest: pr });
      assert.deepEqual((yield* getProj(threadId)).thread.branchPullRequest, pr);
      for (const sync of [
        { expected: expectedPrBase, branchPullRequest: null },
        {
          expected: { ...expectedPrBase, branchPullRequest: pr },
          branchPullRequest: pr,
          linkedPullRequest: pr,
        },
      ]) {
        yield* expectDispatchError({ ...prSyncBase, ...sync });
      }

      yield* dispatch({
        type: "thread.runtime-mode.set",
        threadId,
        runtimeMode: "approval-required",
      });
      yield* dispatch({ type: "thread.interaction-mode.set", threadId, interactionMode: "plan" });
      yield* dispatch({
        type: "thread.model-selection.set",
        threadId,
        modelSelection: { ...modelSelection, model: "gpt-5.5" },
      });
      yield* dispatch({ type: "thread.active.reorder", threadId, orderKey: "a0" });
      assert.equal((yield* getProj(threadId)).thread.activeOrderKey, "a0");

      const currentShell = Effect.map(getShell(threadId), (s) => s!);
      const untaggedShell = yield* currentShell;
      assert.deepEqual(untaggedShell.activeOrderAt, yield* DateTime.now);
      yield* TestClock.adjust("1 minute");
      for (const [step, tag, tagged, expected] of [
        ["add", "demo", true, ["demo"]],
        ["retry", "demo", true, ["demo"]],
        ["add-other", "private", true, ["demo", "private"]],
        ["remove", "demo", false, ["private"]],
        ["remove-last", "private", false, []],
      ] as const) {
        yield* dispatch({ type: "thread.tag.set", threadId, tag, tagged });
        assert.deepEqual((yield* currentShell).tags ?? [], expected, step);
      }
      const taggedShell = yield* currentShell;
      assert.deepEqual(taggedShell.updatedAt, untaggedShell.updatedAt);

      const group = { id: "handoff", name: "Remote work" };
      const groupCmd = (commandId: string, expectedGroup: typeof group | null = null) => ({
        type: "thread.group.set" as const,
        commandId: cid(commandId),
        threadId,
        group,
        expectedGroup,
      });
      yield* expectDispatchError(groupCmd("lifecycle-group-off"));
      yield* settings.updateSettings({ threadGroupsEnabled: true });
      yield* dispatch(groupCmd("lifecycle-group"));
      const seqBeforeSameGroup = (yield* orchestrator.getShellSnapshot()).snapshotSequence;
      assert.isUndefined((yield* dispatch(groupCmd("lifecycle-same-group", group))).replayed);
      assert.isTrue((yield* dispatch(groupCmd("lifecycle-same-group", group))).replayed);
      assert.equal((yield* orchestrator.getShellSnapshot()).snapshotSequence, seqBeforeSameGroup);
      yield* expectDispatchError({
        type: "thread.group.set",
        threadId,
        group: { id: "other", name: "Review" },
        expectedGroup: null,
      });
      const groupedShell = yield* currentShell;
      assert.deepEqual(groupedShell.group, group);
      assert.deepEqual(groupedShell.updatedAt, taggedShell.updatedAt);
      const createdGroup = (id: string) =>
        createThread(tid(id), { projectId, group }).pipe(
          Effect.andThen(getProj(tid(id))),
          Effect.map((p) => p.thread.group ?? null),
        );
      assert.deepEqual(yield* createdGroup("lifecycle-grouped-create"), group);
      const sleepers = { id: "sleepers", name: "Sleeping" };
      for (const day of ["20", "25", "22"]) {
        const id = tid(`lifecycle-sleeper-${day}`);
        yield* createThread(id, { projectId, group: sleepers });
        yield* dispatch({
          type: "thread.snooze",
          threadId: id,
          snoozedUntil: `2099-07-${day}T09:00:00.000Z`,
        });
      }
      const joinerId = tid("lifecycle-joiner");
      yield* createThread(joinerId, { projectId });
      yield* dispatch({ type: "thread.group.set", threadId: joinerId, group: sleepers });
      assert.equal(
        DateTime.formatIso((yield* getProj(joinerId)).thread.snoozedUntil!),
        "2099-07-25T09:00:00.000Z",
      );
      yield* settings.updateSettings({ threadGroupsEnabled: false });
      assert.isNull(yield* createdGroup("lifecycle-ungrouped-create"));

      const preAuto = yield* getProj(threadId);
      yield* expectDispatchError({
        type: "thread.auto-settle",
        threadId,
        snapshotAt: DateTime.makeUnsafe(DateTime.toEpochMillis(preAuto.thread.updatedAt) - 1),
      });
      yield* dispatch({
        type: "thread.auto-settle",
        threadId,
        snapshotAt: preAuto.thread.updatedAt,
      });
      assert.deepInclude((yield* getProj(threadId)).thread, {
        settledOverride: "settled",
        activeOrderKey: null,
      });
      yield* dispatch({ type: "thread.unsettle", threadId, reason: "user" });
      yield* expectDispatchError({
        type: "thread.auto-settle",
        threadId,
        snapshotAt: (yield* getProj(threadId)).thread.updatedAt,
      });
      yield* dispatch({ type: "thread.settle", threadId });
      assert.isNotNull((yield* getProj(threadId)).thread.settledAt);
      yield* dispatch({ type: "thread.unsettle", threadId, reason: "user" });
      const activeProj = yield* getProj(threadId);
      assert.equal(activeProj.thread.settledOverride, "active");
      assert.deepEqual((yield* currentShell).unsettledAt, activeProj.thread.unsettledAt);
      yield* dispatch({ type: "thread.settle", threadId });
      yield* dispatch({ type: "thread.pin", threadId });
      assert.equal((yield* getProj(threadId)).thread.settledOverride, "active");

      const ids = (xs: ReadonlyArray<{ readonly id: ThreadId }>) => xs.map((t) => t.id);
      const removedDelta = Effect.fn("test.removedDelta")(function* (
        stored: Parameters<typeof shellStreamItemFromThreadShell>[0]["stored"],
      ) {
        return shellStreamItemFromThreadShell({ stored, shell: yield* getShell(threadId) });
      });

      const archive = yield* dispatch({ type: "thread.archive", threadId });
      const archivedShell = yield* orchestrator.getShellSnapshot();
      assert.notInclude(ids(archivedShell.threads), threadId);
      assert.include(ids(archivedShell.archivedThreads), threadId);
      assert.lengthOf(
        (yield* orchestrator.getShellSnapshot({ location: "active" })).archivedThreads,
        0,
      );
      assert.include(
        ids((yield* orchestrator.getShellSnapshot({ location: "archive" })).archivedThreads),
        threadId,
      );
      assert.deepEqual(yield* removedDelta(archive.storedEvents[0]!), {
        kind: "thread.removed",
        sequence: archive.sequence,
        location: "active",
        threadId,
      });

      const remove = yield* dispatch({ type: "thread.delete", threadId });
      const deletedShell = yield* orchestrator.getShellSnapshot();
      assert.notInclude(ids(deletedShell.threads), threadId);
      assert.notInclude(ids(deletedShell.archivedThreads), threadId);
      assert.deepEqual(yield* removedDelta(remove.storedEvents[0]!), {
        kind: "thread.removed",
        sequence: remove.sequence,
        location: "active",
        threadId,
      });
      const finalThread = (yield* getProj(threadId)).thread;
      assert.deepInclude(finalThread, {
        title: "Renamed lifecycle thread",
        branch: "feature/v2",
        worktreePath: "/tmp/t3-v2-worktree",
        runtimeMode: "approval-required",
        interactionMode: "plan",
      });
      assert.equal(finalThread.modelSelection.model, "gpt-5.5");
      assert.isNotNull(finalThread.archivedAt);
      assert.isNotNull(finalThread.deletedAt);
    }),
  );

  it.effect.each([
    ["completed", "shell", false],
    ["cancelled", "shell", false],
    ["completed", "watchdog-monitor", false],
    ["failed", "awaited-monitor", false],
    ["completed", "awaited-monitor", true],
  ] as const)(
    "admits a restart continuation of a %s run that lost a %s: %s",
    ([status, kind, admitted]) =>
      Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = tid(`runtime-layer-restart-${status}-${kind}-source`);
        yield* createThread(threadId, { worktreePath: "/tmp/runtime-layer-restart-failed" });
        yield* dispatchMessage(threadId, "user-message", { text: "Original work" });
        const original = (yield* getProj(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: cid(`restart-${status}-${kind}-reconcile`),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            {
              id: eid(`restart-${status}-${kind}-run`),
              type: "run.updated",
              threadId,
              runId: original.id,
              occurredAt: now,
              payload: { ...original, status, completedAt: now },
            },
            {
              id: eid(`restart-${status}-${kind}-work`),
              type: "run.background-work-cancelled",
              threadId,
              runId: original.id,
              occurredAt: now,
              payload: {
                runId: original.id,
                restartCancelledBackgroundWork: [
                  kind === "shell"
                    ? { kind, label: "sleep 25" }
                    : {
                        kind: "monitor",
                        label: "sleep 25",
                        ...(kind === "awaited-monitor" ? { awaited: true as const } : {}),
                      },
                ],
              },
            },
          ],
          effects: [],
        });
        yield* dispatchMessage(threadId, "continuation", {
          text: "Note: the T3 server restarted.",
          createdBy: "agent",
          creationSource: "server",
          restartContinuationOfRunId: original.id,
        });
        const proj = yield* getProj(threadId);
        assert.equal(proj.runs[0]?.status, status);
        assert.deepEqual(
          proj.runs.slice(1).map((r) => r.restartContinuationOfRunId),
          admitted ? [original.id] : [],
        );
      }),
  );

  it.effect("settles a thread its own agent settled once the turn completes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const threadId = tid("runtime-layer-settle-after-run-thread");
      yield* createThread(threadId, { worktreePath: "/tmp/runtime-layer-settle-after-run" });
      yield* dispatchMessage(threadId, "message", { text: "Fix it and then settle this thread." });
      const run = (yield* getProj(threadId)).runs[0]!;
      const settled = yield* orchestrator
        .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "thread.settled" })
        .pipe(Stream.runHead, Effect.forkChild);
      assert.deepEqual(
        yield* threadManagement.settleThread({
          threadId,
          commandId: cid("settle-after-run"),
          byOwnAgent: true,
        }),
        { settlesWhenTurnEnds: true },
      );
      assert.isNull((yield* getProj(threadId)).thread.settledOverride);
      const now = yield* DateTime.now;
      yield* writeRunUpdate(run, { status: "completed", startedAt: now, completedAt: now }, now);
      yield* Fiber.join(settled);
      assert.equal((yield* getProj(threadId)).thread.settledOverride, "settled");
    }),
  );

  it.effect("archive keeps preparing and queued runs cancelled through disposal and replay", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const threadId = tid("runtime-layer-archive-preparing-thread");
      yield* createThread(threadId);
      yield* dispatchMessage(threadId, "prepare", { dispatchMode: { type: "defer_start" } });
      yield* dispatchMessage(threadId, "queued", { dispatchMode: { type: "queue_after_active" } });
      const before = yield* getProj(threadId);
      const run = before.runs[0]!;
      assert.equal(run.status, "preparing");
      assert.equal(before.runs[1]?.status, "queued");
      const preparation = before.turnItems.find((i) => i.type === "command_execution")!;
      assert.equal(preparation.status, "running");

      const now = yield* DateTime.now;
      yield* writeEv(
        ...before.runs.map((owner) =>
          runEv(
            owner,
            { delegatedCompletion: { disposition: "open", nextGeneration: 1, delivery: null } },
            now,
          ),
        ),
      );
      const archiveCmd = {
        type: "thread.archive" as const,
        commandId: cid("archive-preparing-archive"),
        threadId,
      };
      const archivedResult = yield* dispatch(archiveCmd);
      assert.equal((yield* dispatch(archiveCmd)).sequence, archivedResult.sequence);

      const assertCancelled = Effect.gen(function* () {
        const proj = yield* getProj(threadId);
        assert.lengthOf(proj.runs, 2);
        for (const cancelled of proj.runs) {
          assert.equal(cancelled.status, "cancelled");
          assert.equal(cancelled.delegatedCompletion?.disposition, "disposed");
          assert.isNull(cancelled.queuePosition);
          assert.isNotNull(cancelled.completedAt);
          assert.equal(
            proj.attempts.find((r) => r.id === cancelled.activeAttemptId)?.status,
            "cancelled",
          );
          assert.equal(proj.nodes.find((r) => r.id === cancelled.rootNodeId)?.status, "cancelled");
        }
        assert.deepInclude(
          proj.turnItems.find((c) => c.id === preparation.id),
          {
            status: "cancelled",
            title: "Workspace preparation cancelled",
          },
        );
        assert.isEmpty((yield* getShell(threadId))!.pendingBackgroundTasks);
        assert.equal(yield* orchestrator.resumeQueuedRuns, 0);
      });
      assert.isNotNull((yield* getProj(threadId)).thread.archivedAt);
      yield* assertCancelled;
      assert.isTrue((yield* maintenance.rebuild).valid);
      yield* assertCancelled;

      yield* dispatch({ type: "thread.unarchive", threadId });
      for (const callback of [
        { type: "prepared-run.progress", phase: "setup" },
        { type: "prepared-run.release" },
        {
          type: "prepared-run.fail",
          failure: {
            class: "validation_error",
            message: "Late preparation failure",
            code: null,
            retryable: false,
          },
        },
      ] as const) {
        assert.equal(
          (yield* dispatch({ ...callback, threadId, runId: run.id }).pipe(Effect.flip))._tag,
          "OrchestratorDispatchError",
        );
      }
      yield* assertCancelled;
      assert.isTrue((yield* maintenance.rebuild).valid);
      yield* assertCancelled;
    }),
  );

  it.effect("keeps held agent messages while the thread's worktree setup is unresolved", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const setupQueueThread = Effect.fn("test.setupQueueThread")(function* (threadId: ThreadId) {
        yield* createThread(threadId, { worktreePath: process.cwd() });
        const send = (key: string, start: boolean) =>
          dispatchMessage(threadId, key, {
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: start ? "start_immediately" : "queue_after_active" },
          });
        const runFor = (key: string) =>
          Effect.map(getProj(threadId), ({ runs }) => {
            const run = runs.find((c) => c.userMessageId === `${threadId}:${key}`);
            assert.isDefined(run);
            return run;
          });
        const startedRunIds = yield* Queue.unbounded<RunId>();
        yield* eventSink
          .stream({ threadId, afterSequence: yield* orchestrator.getThreadEventSequence(threadId) })
          .pipe(
            Stream.runForEach((s) =>
              s.event.type === "run.updated" && s.event.payload.status === "starting"
                ? Queue.offer(startedRunIds, s.event.payload.id)
                : Effect.void,
            ),
            Effect.forkScoped,
          );
        yield* Effect.yieldNow;
        const end = Effect.fn("test.endQueuedRun")(function* (
          key: string,
          status: "completed" | "failed",
          patch: Partial<OrchestrationV2Run> = {},
        ) {
          const run = yield* runFor(key);
          const now = yield* DateTime.now;
          yield* writeEv(
            ...(status === "failed"
              ? [
                  errorItemEv(run, now, "Provider failure", {
                    class: "provider_error",
                    message: "Provider failed.",
                    code: "provider_failed",
                    retryable: null,
                  }),
                ]
              : []),
            runEv(run, { status, startedAt: now, completedAt: now, ...patch }, now),
          );
        });
        const awaitHeld = Effect.fn("test.awaitHeld")(function* (key: string) {
          const run = yield* runFor(key);
          yield* eventSink.stream({ threadId, afterSequence: 0, eventType: "run.updated" }).pipe(
            Stream.filter(
              (s) =>
                s.event.type === "run.updated" &&
                s.event.payload.id === run.id &&
                s.event.payload.queueHeld === true,
            ),
            Stream.runHead,
          );
        });
        return { send, runFor, end, startedRunIds, awaitHeld };
      });

      const dispatcherId = tid("runtime-layer-held-queue-worktree");
      const [dispatcher, witness] = [
        yield* setupQueueThread(dispatcherId),
        yield* setupQueueThread(tid("runtime-layer-held-queue-witness")),
      ];
      yield* dispatcher.send("setup", true);
      yield* dispatcher.send("issue", false);
      yield* dispatcher.end("setup", "failed", {
        workspacePreparation: { type: "worktree", baseRef: "main" },
        startedAt: null,
      });
      yield* dispatcher.awaitHeld("issue");
      assert.isTrue((yield* dispatcher.runFor("issue")).queueHeld);
      yield* dispatcher.send("tick", true);
      assert.equal((yield* dispatcher.runFor("tick")).status, "starting");
      yield* witness.send("active", true);
      yield* witness.send("queued", false);
      const { thread } = yield* getProj(dispatcherId);
      yield* writeEv({
        id: eid(`${dispatcherId}:worktree-missing`),
        type: "thread.metadata-updated",
        threadId: dispatcherId,
        occurredAt: yield* DateTime.now,
        payload: { ...thread, worktreePath: null },
      });
      yield* dispatcher.end("tick", "completed");
      yield* witness.end("active", "completed");
      assert.equal(yield* Queue.take(witness.startedRunIds), (yield* witness.runFor("queued")).id);
      assert.isTrue((yield* dispatcher.runFor("issue")).queueHeld);
      const resume = yield* dispatch({ type: "queue.resume", threadId: dispatcherId }).pipe(
        Effect.flip,
      );
      assert.include(String(resume.cause), "Retry worktree setup");
      assert.isTrue((yield* dispatcher.runFor("issue")).queueHeld);
    }),
  );

  it.effect(
    "sends a delegated task's prompt again after a startup cut it before the provider accepted it",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const parentThreadId = tid("delegate-resend-startup");
        const { childThreadId: threadId } = yield* delegateTask(
          parentThreadId,
          "Review the diff",
          "always",
        );
        const before = yield* getProj(threadId);
        const run = before.runs[0]!;
        const attempt = before.attempts.find((r) => r.id === run.activeAttemptId)!;
        const rootNode = before.nodes.find((r) => r.id === run.rootNodeId)!;
        const startedAt = yield* DateTime.now;
        yield* writeEv(
          runEv(run, { status: "running", startedAt }, startedAt),
          {
            id: eid(`${threadId}:running:attempt`),
            type: "run-attempt.updated",
            threadId,
            runId: run.id,
            nodeId: rootNode.id,
            occurredAt: startedAt,
            payload: { ...attempt, status: "running", startedAt },
          },
          {
            id: eid(`${threadId}:running:node`),
            type: "node.updated",
            threadId,
            runId: run.id,
            nodeId: rootNode.id,
            occurredAt: startedAt,
            payload: { ...rootNode, status: "running", startedAt },
          },
        );
        const expectResent = Effect.gen(function* () {
          const child = yield* getProj(threadId);
          assert.deepEqual(
            child.runs.map((r) => [r.id, r.status, r.startedAt]),
            [[run.id, "starting", null]],
          );
          assert.deepEqual(child.messages, before.messages);
          const starts = yield* outbox.listByCommandId(cid(`command:restart-resend:${run.id}`));
          assert.deepEqual(
            starts.filter((e) => e.status === "pending").map((e) => e.request),
            [{ type: "provider-turn.start", runId: run.id }],
          );
        });
        yield* recovery.reconcile("startup");
        yield* expectResent;
        yield* TestClock.adjust("1 second");
        yield* recovery.reconcile("startup");
        yield* orchestrator.recoverDelegatedTasks;
        yield* expectResent;
        assert.deepInclude((yield* getProj(parentThreadId)).subagents[0], {
          status: "running",
          result: null,
        });
      }),
  );
});

const layerWorkflowAgentThreadsDependencies = Layer.mergeAll(
  ThreadLaunchService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProjectSetupScriptRunnerNoScript,
        makeManagedProjectFolders(),
        CommandReceiptStore.layer,
        RuntimeLayer.layerEventSink,
        IdAllocator.layer,
      ),
    ),
  ),
  ThreadIssueService.layer,
  PeerMcpClient.layer.pipe(Layer.provideMerge(PeerLinks.layer)),
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ProviderRegistry.layerEmpty,
      layerTerminalManagerTest,
      TextGeneration.layer.pipe(Layer.provide(ProviderInstallationGate.layer)),
      ServerSecretStore.layer,
      layerServerEnvironmentTest,
      layerCheckpointStoreTest,
      layerGitWorkflowTest,
    ),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      ServerSettings.layerTest(),
      layerTestProviderInstanceRegistry,
      layerPlatformTest,
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, layerServerConfig)),
);
const workflowAgentsLayer = (forge: WorkflowForge["Service"] = unavailableForge) =>
  WorkflowAgentThreads.layer.pipe(
    Layer.provide(
      Layer.mergeAll(layerWorkflowAgentThreadsDependencies, Layer.succeed(WorkflowForge, forge)),
    ),
  );

it.layer(Layer.fresh(layerTest))(
  "workflow replies, pending interruption, and owed output",
  (it) => {
    it.effect("collects a step's reply without reading the rest of its thread", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const [projectId, threadId] = [pid("workflow-reply"), tid("workflow-reply")];
        yield* createProject(projectId, "Workflow reply", "/tmp/workflow-reply");
        yield* createThread(threadId, { projectId });
        const now = yield* DateTime.now;
        const providerThreadId = ptid(`${threadId}:pt`);
        const [earlier, step] = [rid(`${threadId}:1`), rid(`${threadId}:2`)];
        const [attemptId, nodeId, messageId] = [
          raid(`${step}:a`),
          nid(`${step}:n`),
          mid(`${step}:m`),
        ];
        yield* writeEv(
          {
            id: eid(`${step}:run`),
            type: "run.updated",
            threadId,
            runId: step,
            occurredAt: now,
            payload: {
              id: step,
              threadId,
              ordinal: 2,
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              providerThreadId,
              userMessageId: mid(`${step}:prompt`),
              rootNodeId: nodeId,
              activeAttemptId: attemptId,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: eid(`${step}:msg`),
            type: "message.updated",
            threadId,
            runId: step,
            occurredAt: now,
            payload: {
              id: messageId,
              threadId,
              runId: step,
              nodeId,
              role: "assistant",
              text: "This step's reply.",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: eid(`${step}:item`),
            type: "turn-item.updated",
            threadId,
            runId: step,
            occurredAt: now,
            payload: {
              ...makeTurnItemBase(tiid(`${step}:item`), threadId, now, {
                runId: step,
                nodeId,
                providerThreadId,
                ordinal: 200,
              }),
              type: "assistant_message",
              messageId,
              text: "This step's reply.",
              streaming: false,
            },
          },
          {
            id: eid(`${step}:pturn`),
            type: "provider-turn.updated",
            threadId,
            runId: step,
            occurredAt: now,
            payload: {
              id: pturnId(`${step}:pturn`),
              providerThreadId,
              nodeId,
              runAttemptId: attemptId,
              nativeTurnRef: null,
              ordinal: 2,
              status: "completed",
              startedAt: now,
              completedAt: now,
              model: "gpt-5.4-mini",
            },
          },
        );
        const at = DateTime.formatIso(now);
        yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json) VALUES ('obsolete-reply', ${threadId}, ${earlier}, NULL, 'assistant', 0, ${at}, ${at}, '{"obsolete":true}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, type, status, ordinal, updated_at, payload_json) VALUES ('obsolete-item', ${threadId}, ${earlier}, NULL, NULL, NULL, 'assistant_message', 'completed', 101, ${at}, '{"obsolete":true}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, payload_json) VALUES ('obsolete-turn', ${threadId}, ${providerThreadId}, 'obsolete-node', ${`${earlier}:attempt`}, 3, 'completed', '{"obsolete":true}')`;

        const result = yield* WorkflowAgents.pipe(
          Effect.flatMap((agents) => agents.result({ threadId, turnId: step })),
          Effect.provide(workflowAgentsLayer()),
        );
        assert.deepEqual(result, {
          ending: "completed",
          detail: "",
          reply:
            "Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\nThis step's reply.",
        });
      }),
    );

    it.effect("starts a step's turn without waiting on its issue tracker, and gives up on it", () =>
      Effect.gen(function* () {
        const [projectId, threadId] = [pid("workflow-issue"), tid("workflow-issue")];
        yield* createProject(projectId, "Workflow issue", "/tmp/workflow-issue");
        yield* createThread(threadId, { projectId });
        const [reading, gaveUp] = [yield* makeGate, yield* makeGate];
        const hungTracker = {
          ...unavailableForge,
          issues: {
            ...unavailableForge.issues,
            read: () =>
              Deferred.succeed(reading, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(gaveUp, undefined)),
              ),
          },
        };
        yield* Effect.gen(function* () {
          const turn = yield* (yield* WorkflowAgents).start({
            key: "run/fix/0",
            origin: { runId: "run", workflow: "triage", step: "fix" },
            title: "triage: fix",
            prompt: "Fix it.",
            outputSchema: undefined,
            model: undefined,
            project: undefined,
            environment: undefined,
            thread: threadId,
            issue: { project: projectId, url: "https://github.com/acme/app/issues/7" },
          });
          assert.equal(turn.threadId, threadId);
          yield* Deferred.await(reading);
          yield* TestClock.adjust("30 seconds");
          yield* Deferred.await(gaveUp);
        }).pipe(Effect.provide(workflowAgentsLayer(hungTracker)));
      }),
    );

    it.effect("a first prompt stopped before provider start keeps a thread-start checkpoint", () =>
      Effect.gen(function* () {
        const threadManagement = yield* ThreadManagementService.ThreadManagementService;
        const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const [projectId, threadId] = [
          pid("runtime-layer-unsent-edit-project"),
          tid("runtime-layer-unsent-edit-thread"),
        ];
        yield* createProject(
          projectId,
          "Unsent edit project",
          "/tmp/runtime-layer-unsent-edit-project",
        );
        yield* createThread(threadId, { projectId });
        yield* dispatchMessage(threadId, "message", { text: "Stopped while starting." });
        const run = (yield* getProj(threadId)).runs[0]!;
        assert.equal(run.status, "starting");

        yield* threadManagement.interruptThread({
          projectId,
          commandId: cid("unsent-edit-interrupt"),
          threadId,
          runId: run.id,
        });
        yield* effectWorker.drain();
        const baseline = (yield* getProj(threadId)).checkpoints.find(
          (c) => c.ordinalWithinScope === 0 && c.appRunOrdinal === null,
        );
        assert.isDefined(baseline);

        const rollbackThread = vi.fn(() => Effect.die("no provider conversation to roll back"));
        yield* stubRollbackSession(rollbackThread);
        yield* dispatch({
          type: "checkpoint.rollback",
          threadId,
          checkpointId: baseline.id,
          scopeId: baseline.scopeId,
          restoreFiles: false,
        });
        yield* effectWorker.drain();
        const rewound = yield* getProj(threadId);
        assert.isNull(rewound.thread.rollbackFailure);
        assert.equal(rewound.runs[0]?.status, "rolled_back");
        assert.equal(rollbackThread.mock.calls.length, 0);
      }),
    );

    it.effect("takes a result a completed turn still owes from the turn after it", () =>
      Effect.gen(function* () {
        const threadManagement = yield* ThreadManagementService.ThreadManagementService;
        const [projectId, threadId] = [
          pid("runtime-layer-owed-output-project"),
          tid("runtime-layer-owed-output-thread"),
        ];
        yield* createProject(
          projectId,
          "Owed output project",
          "/tmp/runtime-layer-owed-output-project",
        );
        yield* createThread(threadId, { projectId });
        const runOf = Effect.fn("test.owedRunOf")(function* (key: string) {
          return (yield* getProj(threadId)).runs.find(
            (r) => r.userMessageId === `${threadId}:${key}`,
          )!;
        });
        const complete = Effect.fn("test.owedComplete")(function* (key: string) {
          const run = yield* runOf(key);
          yield* writeRunUpdate(
            run,
            { status: "completed", completedAt: run.requestedAt },
            run.requestedAt,
          );
        });
        const submit = (key: string, json = '{"head":"abc"}') =>
          threadManagement.submitRunOutput({
            threadId,
            commandId: cid(`owed-submit-${key}`),
            json,
          });
        const refused = Effect.fn("test.owedRefused")(function* (key: string) {
          assert.include((yield* submit(key).pipe(Effect.flip)).message, "not asked for a result");
        });

        yield* dispatchMessage(threadId, "asked", { outputSchema: { type: "object" } });
        const asked = yield* runOf("asked");
        yield* complete("asked");
        yield* dispatchMessage(threadId, "woken");
        assert.equal((yield* submit("asked")).runId, asked.id);
        assert.deepEqual(
          (yield* getProj(threadId)).runs.find((r) => r.id === asked.id)?.output?.value,
          {
            head: "abc",
          },
        );

        yield* complete("woken");
        yield* dispatchMessage(threadId, "next", { outputSchema: { type: "object" } });
        assert.equal((yield* submit("asked")).runId, asked.id);
        assert.isUndefined((yield* runOf("next")).output);

        yield* complete("next");
        yield* dispatchMessage(threadId, "correction", { outputSchema: { type: "object" } });
        yield* submit("correction");
        yield* complete("correction");
        yield* dispatchMessage(threadId, "plain");
        yield* refused("plain");

        yield* complete("plain");
        yield* dispatchMessage(threadId, "before-fresh", { outputSchema: { type: "object" } });
        yield* complete("before-fresh");
        yield* dispatchMessage(threadId, "fresh", { freshContext: true });
        yield* refused("fresh");
      }),
    );
  },
);

const SCRATCH_ROOT = "/tmp/runtime-layer-promotion-scratch";
const SCRATCH_PROJECT_ID = pid("runtime-layer-promotion-scratch");
const layerScratchPromotionTest = ThreadWorkspaceService.layer.pipe(
  Layer.provide(makeManagedProjectFolders({ root: SCRATCH_ROOT, projectId: SCRATCH_PROJECT_ID })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(layerProjectDeletionTest),
);

it.layer(layerScratchPromotionTest)("turning a No project thread into a project", (it) => {
  const setup = Effect.fn("test.setupScratch")(function* (name: string) {
    const projects = yield* ProjectService.ProjectService;
    const folder = `${SCRATCH_ROOT}/2026-01-01-${name}`;
    if (Option.isNone(yield* projects.getById(SCRATCH_PROJECT_ID))) {
      yield* createProject(SCRATCH_PROJECT_ID, "No project", SCRATCH_ROOT);
    }
    const mkThread = (suffix: string, worktreePath: string) => {
      const id = tid(`promotion-${name}-${suffix}`);
      return createThread(id, {
        projectId: SCRATCH_PROJECT_ID,
        title: `${name} ${suffix}`,
        worktreePath,
      }).pipe(Effect.as(id));
    };
    return { folder, mkThread };
  });
  const saveBoundTask = Effect.fn("test.saveBoundTask")(function* (id: string, threadId: ThreadId) {
    return (yield* (yield* ScheduledTaskService.ScheduledTaskService).upsert({
      id: stid(id),
      title: "Bound",
      prompt: "Check in",
      enabled: true,
      schedule: { type: "interval", everyMs: 60_000 },
      projectId: SCRATCH_PROJECT_ID,
      threadId,
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "web",
    })).task;
  });

  it.effect("moves every thread in the folder and its bound tasks into one project", () =>
    Effect.gen(function* () {
      const promotion = yield* ThreadWorkspaceService.ThreadWorkspaceService;
      const projects = yield* ProjectService.ProjectService;
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      const { folder, mkThread } = yield* setup("moves");
      const [threadId, siblingId, otherId] = [
        yield* mkThread("main", folder),
        yield* mkThread("sibling", folder),
        yield* mkThread("other", `${SCRATCH_ROOT}/2026-01-01-elsewhere`),
      ];
      const task = yield* saveBoundTask("promotion-moves-bound", siblingId);
      yield* dispatch({ type: "thread.archive", threadId: siblingId });

      const { projectId } = yield* promotion.promote({ threadId });
      assert.deepInclude(Option.getOrUndefined(yield* projects.getById(projectId)), {
        workspaceRoot: folder,
        title: "moves main",
      });
      for (const id of [threadId, siblingId]) {
        assert.deepInclude(yield* getShell(id), { projectId, worktreePath: null });
      }
      assert.equal((yield* getShell(otherId))?.projectId, SCRATCH_PROJECT_ID);
      assert.equal((yield* tasks.list()).tasks.find((c) => c.id === task.id)?.projectId, projectId);
      assert.deepEqual(yield* promotion.promote({ threadId }), { projectId });
    }),
  );

  it.effect("moves a thread and its schedule and starts the next run in the destination", () =>
    Effect.gen(function* () {
      const workspace = yield* ThreadWorkspaceService.ThreadWorkspaceService;
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      const destination = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "t3-thread-move-",
      });
      const newProjectId = pid("move-thread-destination");
      yield* createProject(newProjectId, "Destination", destination);
      const { folder, mkThread } = yield* setup("workspace-move");
      const threadId = yield* mkThread("main", folder);
      const task = yield* saveBoundTask("move-thread-bound", threadId);
      const target = { type: "project", projectId: newProjectId } as const;
      assert.deepEqual(yield* workspace.moveWorkspace({ threadId, target }), {
        projectId: newProjectId,
        cwd: destination,
      });
      assert.deepInclude(yield* getShell(threadId), {
        projectId: newProjectId,
        worktreePath: null,
      });
      assert.deepInclude(
        (yield* tasks.list()).tasks.find((c) => c.id === task.id),
        { threadId, projectId: newProjectId },
      );

      yield* dispatchMessage(threadId, "send", { text: "Continue in the destination." });
      assert.equal((yield* getProj(threadId)).checkpointScopes.at(-1)?.cwd, destination);
      assert.match(
        (yield* workspace.moveWorkspace({ threadId, target }).pipe(Effect.flip)).message,
        /Finish or stop/,
      );
    }).pipe(Effect.scoped),
  );

  it.effect.each(["completed", "interrupted"] as const)("repairs after %s capture", (status) =>
    Effect.gen(function* () {
      const workspace = yield* ThreadWorkspaceService.ThreadWorkspaceService;
      const projects = yield* ProjectService.ProjectService;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const [missing, replacement] = [
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-repair-missing-" }),
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-repair-replacement-" }),
      ];
      const prefix = `repair-${status}`;
      const projectId = pid(`${prefix}-project`);
      yield* createProject(projectId, "Repair", missing);
      const [failed, idle] = [tid(`${prefix}-failed`), tid(`${prefix}-idle`)];
      yield* createThread(failed, { projectId });
      yield* createThread(idle, { projectId });
      const providerSessionId = psid(`${prefix}-session`);
      yield* dispatchMessage(idle, "send");
      if (status === "completed") {
        yield* dispatchMessage(idle, "queue", { dispatchMode: { type: "queue_after_active" } });
      }
      const { runs, checkpointScopes } = yield* getProj(idle);
      const run = runs[0]!;
      const captureEffectId = `effect:checkpoint.capture:${run.id}`;
      const now = yield* DateTime.now;
      yield* cancelTurnStarts(idle);
      yield* eventSink.writeWithEffects({
        commandId: cid(`${prefix}-session-seed`),
        events: [
          runEv(run, { status, startedAt: now, completedAt: now }, now),
          {
            id: eid(`${prefix}-session-attached`),
            type: "provider-session.attached",
            threadId: idle,
            driver,
            occurredAt: now,
            payload: {
              id: providerSessionId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              status: "ready",
              cwd: missing,
              model: modelSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          },
        ],
        effects: [
          {
            id: captureEffectId,
            commandId: cid(`${prefix}-capture`),
            threadId: idle,
            request: {
              type: "checkpoint.capture",
              runId: run.id,
              scopeId: checkpointScopes[0]!.id,
            },
          },
        ],
      });
      if (status === "completed") {
        const queued = runs.find((c) => c.status === "queued")!;
        assert.isAbove(queued.ordinal, run.ordinal);
        assert.isNull(queued.startedAt);
        yield* dispatch({ type: "queued-run.cancel", threadId: idle, runId: queued.id });
      }
      yield* fileSystem.remove(missing, { recursive: true });

      const target = { type: "project-directory", path: replacement } as const;
      const root = projects.getById(projectId).pipe(Effect.map(Option.getOrThrow));
      const session = getProj(idle).pipe(
        Effect.map(({ providerSessions }) =>
          providerSessions.find((s) => s.id === providerSessionId),
        ),
      );
      const assertBlocked = Effect.fn("test.assertRepairBlocked")(function* (threadId: ThreadId) {
        const result = yield* workspace.moveWorkspace({ threadId, target }).pipe(Effect.result);
        assert.equal((yield* root).workspaceRoot, missing);
        assert.match(Option.getOrThrow(Result.getFailure(result)).message, /saving a checkpoint/);
      });
      yield* assertBlocked(failed);
      yield* assertBlocked(idle);
      assert.equal((yield* session)?.status, "ready");
      if (status === "interrupted") {
        yield* dispatch({ type: "thread.archive", threadId: idle });
        yield* assertBlocked(failed);
      }
      assert.deepEqual(
        yield* outbox.cancelUnsettled({
          threadId: idle,
          effectTypes: ["checkpoint.capture"],
          reason: "checkpoint capture settled by fixture",
        }),
        [captureEffectId],
      );
      assert.deepEqual(yield* workspace.moveWorkspace({ threadId: failed, target }), {
        projectId,
        cwd: replacement,
      });
      assert.equal((yield* root).workspaceRoot, replacement);
      assert.isUndefined(yield* session);
    }).pipe(Effect.scoped),
  );
});

it.layer(Layer.fresh(layerTest))("PR link events", (it) => {
  it.effect("persists only the changed PR link and replays it without losing other links", () =>
    Effect.gen(function* () {
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const sql = yield* SqlClient.SqlClient;
      const threadId = tid("compact-pr-sync");
      yield* createThread(threadId);
      const prUrl = (n: number) => `https://github.com/pingdotgg/t3code/pull/${n}`;
      const base = { threadId, host: "github.com", repository: "pingdotgg/t3code" };
      for (const number of [1, 2]) {
        yield* dispatch({
          type: "thread.pull-request.link",
          ...base,
          number,
          url: prUrl(number),
          source: "manual",
          ...(number === 2 ? { repositoryWebUrl: prUrl(2) } : {}),
        });
      }
      const watchedLink = { url: prUrl(3), repositoryWebUrl: prUrl(3), source: "manual" as const };
      yield* dispatch({
        type: "thread.pull-request.watch",
        ...base,
        number: 3,
        watching: true,
        link: watchedLink,
      });
      yield* dispatch({ type: "thread.pull-request.watch", ...base, number: 2, watching: true });
      const before = yield* getShell(threadId);
      yield* dispatch({
        type: "thread.pull-request-link.sync",
        commandId: cid("compact-pr-sync"),
        ...base,
        number: 2,
        snapshot: {
          state: "open",
          title: "Updated PR",
          headBranch: "feature/pr",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "2026-10-13T12:00:00.000Z",
        },
        stack: {
          kind: "native",
          id: "updated",
          number: 2,
          url: prUrl(2),
          base: "main",
          layers: [],
        },
      });
      const rows = yield* sql<{
        event_type: string;
        payload_json: string;
      }>`SELECT event_type, payload_json FROM orchestration_events WHERE command_id = 'compact-pr-sync'`;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.event_type, "thread.pull-request-link-updated");
      const payload = JSON.parse(rows[0]!.payload_json);
      assert.equal(payload.number, 2);
      assert.isUndefined(payload.pullRequests);
      const after = yield* getShell(threadId);
      assert.equal(after?.pullRequests?.length, 3);
      assert.deepEqual(after?.pullRequests?.[0], before?.pullRequests?.[0]);
      assert.deepEqual(after?.pullRequests?.[2], before?.pullRequests?.[2]);
      assert.equal(after?.pullRequests?.[1]?.stack?.id, "updated");
      assert.propertyVal(after?.pullRequests?.[1], "repositoryWebUrl", prUrl(2));
      assert.deepInclude(after?.pullRequests?.[2], watchedLink);
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.deepEqual((yield* getShell(threadId))?.pullRequests, after?.pullRequests);
    }),
  );
});

it.layer(Layer.fresh(layerTest))("shared application data plane", (it) => {
  it.effect("orders retained project transactions and V2 thread transactions in one source", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const [projectId, threadId] = [
        pid("runtime-layer-shared-project"),
        tid("runtime-layer-shared-thread"),
      ];
      const projectInput = {
        commandId: cid("runtime-layer-shared-project-create"),
        projectId,
        title: "Shared application source",
        workspaceRoot: "/tmp/runtime-layer-shared-project",
      };
      const created = yield* projects.create(projectInput);
      assert.deepEqual(yield* projects.create(projectInput), created);

      const delivered = yield* Queue.unbounded<ApplicationStoredEvent>();
      yield* applicationEvents.streamApplicationEvents().pipe(
        Stream.take(2),
        Stream.runForEach((e) => Queue.offer(delivered, e)),
        Effect.forkScoped,
      );
      const projectEvent = yield* Queue.take(delivered);
      assert.isTrue("aggregateKind" in projectEvent && projectEvent.aggregateId === projectId);

      const threadResult = yield* createThread(threadId, { projectId });
      const threadEvent = yield* Queue.take(delivered);
      assert.equal(threadEvent.sequence, threadResult.sequence);
      assert.isAbove(threadEvent.sequence, projectEvent.sequence);
      assert.isTrue("aggregateKind" in projectEvent && "event" in threadEvent);
      assert.equal((yield* projects.getById(projectId))._tag, "Some");

      assert.deepEqual(
        yield* sql<{
          readonly aggregate_kind: string;
          readonly aggregate_id: string;
        }>`SELECT aggregate_kind, aggregate_id FROM orchestration_command_receipts ORDER BY result_sequence ASC`,
        [
          { aggregate_kind: "project", aggregate_id: projectId },
          { aggregate_kind: "thread", aggregate_id: threadId },
        ],
      );
      const retiredWrites = yield* sql<{
        readonly count: number;
      }>`SELECT (SELECT COUNT(*) FROM orchestration_v2_events) + (SELECT COUNT(*) FROM orchestration_v2_command_receipts) AS count`;
      assert.equal(retiredWrites[0]?.count, 0);
    }),
  );
});

it.layer(layerTest)("usage-limit recovery", (it) => {
  it.effect.each([
    "resume",
    "archive",
    "stop",
    "manual-snooze",
    "auto-settle",
    "auto-settle-disabled",
  ] as const)("guards a scheduled usage-limit continuation against %s", (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const [threadId, projectId] = [
        tid(`recovery:${scenario}`),
        pid(`recovery:project:${scenario}`),
      ];
      const now = yield* DateTime.now;
      yield* seedProject(
        projectId,
        "Recovery project",
        process.cwd(),
        DateTime.formatIso(now),
        modelSelection,
      );
      yield* createThread(threadId, { projectId });
      yield* dispatchMessage(threadId, "message", { dispatchMode: { type: "defer_start" } });
      const proj = yield* getProj(threadId);
      const run = proj.runs[0]!;
      const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
      yield* writeEv(
        runEv(run, { status: "failed", completedAt: now }, now),
        errorItemEv(run, now, "Usage limit reached", {
          class: "usage_limit",
          message: "Plan limit reached.",
          code: "usageLimitExceeded",
          retryable: null,
          resetAt,
        }),
      );
      const delegated = scenario === "auto-settle" || scenario === "auto-settle-disabled";
      if (delegated) {
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({ autoResumeLimitedThreads: scenario === "auto-settle" });
        yield* Effect.addFinalizer(() =>
          settings.updateSettings({ autoResumeLimitedThreads: false }).pipe(Effect.ignore),
        );
        const parentThreadId = tid(`recovery:parent:${scenario}`);
        yield* createThread(parentThreadId, { projectId });
        yield* writeEv({
          id: eid(`recovery:lineage:${scenario}`),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: now,
          payload: {
            ...proj.thread,
            lineage: {
              parentThreadId,
              rootThreadId: parentThreadId,
              relationshipToParent: "subagent",
            },
          },
        });
        const settleResult = yield* dispatch({
          type: "thread.auto-settle",
          threadId,
          snapshotAt: now,
        }).pipe(Effect.exit);
        assert.equal(settleResult._tag, scenario === "auto-settle" ? "Failure" : "Success");
        assert.equal(
          (yield* getProj(threadId)).thread.settledOverride,
          scenario === "auto-settle" ? null : "settled",
        );
        if (scenario === "auto-settle-disabled") return;
      }
      const arm = limitRecoveryCommand(
        (yield* getShell(threadId))!,
        true,
        DateTime.toEpochMillis(now),
        false,
      );
      assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
      const automaticArm = { commandId: arm.commandId, threadId, limitRecovery: arm.limitRecovery };
      yield* orchestrator.autoArmLimitRecovery(automaticArm);
      let armedShell = (yield* getShell(threadId))!;
      if (delegated) {
        assert.deepEqual(armedShell.updatedAt, now);
        const error = yield* expectDispatchError({
          type: "thread.auto-settle",
          threadId,
          snapshotAt: now,
        });
        assert.equal(error.cause, "The delegated thread is waiting for usage-limit recovery.");
        assert.isTrue((yield* getProj(threadId)).thread.limitRecovery?.autoResume);
        yield* dispatch({ type: "thread.metadata.update", threadId, limitRecovery: null });
        yield* orchestrator.autoArmLimitRecovery(automaticArm);
        const restored = (yield* getProj(threadId)).thread.limitRecovery;
        assert.deepInclude(restored, { runId: run.id, autoResume: true });
        assert.notEqual(restored?.requestId, arm.commandId);
        yield* orchestrator.autoArmLimitRecovery(automaticArm);
        assert.equal(
          (yield* getProj(threadId)).thread.limitRecovery?.requestId,
          restored?.requestId,
        );
        armedShell = (yield* getShell(threadId))!;
      }
      if (scenario === "manual-snooze") {
        yield* dispatch({ type: "thread.snooze", threadId, snoozedUntil: resetAt });
        yield* dispatch({
          type: "thread.metadata.update",
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: false, snooze: false },
        });
        assert.equal(
          DateTime.toEpochMillis((yield* getProj(threadId)).thread.snoozedUntil!),
          Date.parse(resetAt),
        );
      }
      yield* TestClock.adjust("1 minute");
      const resume = limitRecoveryCommand(
        armedShell,
        true,
        DateTime.toEpochMillis(yield* DateTime.now),
      );
      assert.isNotNull(resume);
      if (scenario === "archive" || scenario === "stop") {
        yield* dispatch({
          type: scenario === "archive" ? "thread.archive" : "thread.stop",
          threadId,
        });
      }
      const before = yield* getProj(threadId);
      yield* orchestrator.dispatch(resume!);
      yield* orchestrator.dispatch(resume!);
      const after = yield* getProj(threadId);
      const resumes = scenario === "resume" || scenario === "auto-settle";
      assert.lengthOf(after.runs, before.runs.length + (resumes ? 1 : 0));
      if (resumes) assert.equal(after.runs.at(-1)?.status, "starting");
    }),
  );
});

const queueResumeDisabledInstanceProjectId = pid("project:queue-resume-disabled-instance");
const layerQueueResumeDisabledInstanceTest = makeRuntimeLayer({
  providerInstances: { [alternateInstanceId]: { driver: "codex", enabled: true } },
  projectSettingsOverrides: {
    [queueResumeDisabledInstanceProjectId]: {
      providerInstances: { [alternateInstanceId]: { enabled: false } },
    },
  },
});

it.layer(layerQueueResumeDisabledInstanceTest)(
  "queue.resume on a project-disabled instance",
  (it) => {
    it.effect.each(["queue.resume", "queued-run.start"] as const)(
      "blocks %s on a queued run whose instance the project turned off",
      (mode) =>
        Effect.gen(function* () {
          const threadId = tid(`disabled-instance:${mode}`);
          yield* createThread(threadId, { projectId: queueResumeDisabledInstanceProjectId });
          yield* dispatchMessage(threadId, "active", { dispatchMode: { type: "defer_start" } });
          yield* dispatchMessage(threadId, "queued", {
            selection: { instanceId: alternateInstanceId, model: "gpt-5.5" },
            dispatchMode: { type: "queue_after_active" },
          });
          const before = yield* getProj(threadId);
          const activeRun = before.runs.find((r) => r.status !== "queued")!;
          const queuedRun = before.runs.find((r) => r.status === "queued")!;
          yield* writeRunUpdate(activeRun, {
            status: mode === "queue.resume" ? "completed" : "interrupted",
            completedAt: yield* DateTime.now,
          });

          if (mode === "queue.resume") {
            yield* dispatch({ type: "queue.resume", threadId });
            assert.deepInclude(
              (yield* getProj(threadId)).runs.find((r) => r.id === queuedRun.id),
              {
                status: "queued",
                queueHeld: true,
              },
            );
          } else {
            const rejected = yield* dispatch({
              type: "queued-run.start",
              threadId,
              runId: queuedRun.id,
            }).pipe(Effect.flip);
            assert.include(String(rejected.cause), alternateInstanceId);
            assert.equal(
              (yield* getProj(threadId)).runs.find((r) => r.id === queuedRun.id)?.status,
              "queued",
            );
          }
        }),
    );
  },
);
