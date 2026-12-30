import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  BotId,
  CommandId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ScheduledTaskId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { TANDEM_MESSAGE_ID_PREFIX } from "@t3tools/contracts/desktopControl";
import { TANDEM_DRAFT_MESSAGE_ID_PREFIX } from "@t3tools/contracts/desktopControl";
import { type BotAsker } from "@t3tools/contracts/bots";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { GitCommandError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isLiveSubagentShell,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ProviderCapabilities,
} from "@t3tools/contracts/orchestrationV2";
import {
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  OrchestratorMcpTarget,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpThreadListResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask, ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as TandemApprovals from "../desktopControl/TandemApprovals.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { makeThread, runEvent, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import {
  OrchestratorProjectionError,
  OrchestratorThreadAboveModeLimitError,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import { buildUnavailableProviderSnapshot } from "../provider/unavailableProviderSnapshot.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as BotThreads from "../bots/BotThreads.ts";
import { TEAM_RELAY_BOT_CHANNEL } from "../teamRelay/wakeProof.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as SqlClient from "effect/sql/SqlClient";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { resolveRuntimeMode, taskPrompt } from "./delegatedTaskModes.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const decodeTarget = Schema.decodeUnknownEffect(OrchestratorMcpTarget);

// Fork bot cases build the service over per-case fakes and their own in-memory database. They
// provide it with Layer.fresh so the suite's shared memo map never hands one case another case's
// bot fencing rows.
const layerOrchestratorService = OrchestratorMcpService.layer.pipe(
  // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

// The fork bot capability cases expect no workspace-scoped provider snapshot.
const layerForkProviderRegistry = (providers: ReadonlyArray<ServerProvider>) =>
  Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(ProviderRegistry.ProviderRegistry, (real) => ({
      ...real,
      refreshWorkspaceSnapshot: () => Effect.succeed([]),
    })),
  ).pipe(Layer.provide(ProviderRegistryMock.layer(providers)));

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const defaultEnvDescriptor: ExecutionEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("environment:mcp-service-test"),
  label: "MCP Test",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
    mcpModeLimitHeader: true,
    linkFence: true,
  },
};

const makeStubAdapter = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind = ProviderDriverKind.make("codex"),
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed in this test."),
});

const makeThreadProjection = (
  id: ThreadId,
  overrides: Partial<Omit<OrchestrationV2ThreadProjection, "thread">> & {
    readonly thread?: Partial<OrchestrationV2ThreadProjection["thread"]>;
  } = {},
): OrchestrationV2ThreadProjection => {
  const base = idleThreadProjection(liveThreadShell(id));
  const { thread: threadOverrides, ...rest } = overrides;
  return {
    ...base,
    ...rest,
    thread: { ...base.thread, ...threadOverrides },
  };
};

const makeSubagent = (
  overrides: Partial<OrchestrationV2Subagent> & {
    readonly id: NodeId;
    readonly threadId: ThreadId;
  },
): OrchestrationV2Subagent => ({
  runId: null,
  parentNodeId: NodeId.make("node:parent-root"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerThreadId: null,
  childThreadId: null,
  nativeTaskRef: null,
  prompt: "Task prompt",
  title: null,
  model: "gpt-5.4",
  status: "running",
  result: null,
  startedAt: null,
  completedAt: null,
  updatedAt: EPOCH,
  ...overrides,
});

const makeRun = (
  overrides: Partial<OrchestrationV2Run> & {
    readonly id: RunId;
    readonly threadId: ThreadId;
  },
): OrchestrationV2Run => ({
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${overrides.id}`),
  rootNodeId: null,
  activeAttemptId: null,
  status: "running",
  requestedAt: EPOCH,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const makeMessage = (
  overrides: Partial<OrchestrationV2ConversationMessage> & {
    readonly id: MessageId;
    readonly threadId: ThreadId;
    readonly text: string;
  },
): OrchestrationV2ConversationMessage => ({
  createdBy: "agent",
  creationSource: "provider",
  runId: null,
  nodeId: null,
  role: "assistant",
  attachments: [],
  streaming: false,
  createdAt: EPOCH,
  updatedAt: EPOCH,
  ...overrides,
});

const makeContextTransfer = (
  overrides: Partial<OrchestrationV2ContextTransfer> & {
    readonly id: ContextTransferId;
    readonly sourceThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly sourcePoint: OrchestrationV2ContextTransfer["sourcePoint"];
  },
): OrchestrationV2ContextTransfer => ({
  type: "subagent_result",
  basePoint: null,
  sourceProviderInstanceId: null,
  targetProviderInstanceId: null,
  targetRunId: null,
  status: "consumed",
  resolution: null,
  createdBy: "agent",
  error: null,
  createdAt: EPOCH,
  updatedAt: EPOCH,
  consumedAt: EPOCH,
  ...overrides,
});

const makeRuntimeRequest = (
  overrides: Partial<OrchestrationV2RuntimeRequest> & {
    readonly id: RuntimeRequestId;
    readonly nodeId: NodeId;
  },
): OrchestrationV2RuntimeRequest => ({
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input",
  status: "pending",
  responseCapability: {
    type: "live",
    providerSessionId: ProviderSessionId.make("provider-session:test"),
  },
  createdAt: EPOCH,
  resolvedAt: null,
  ...overrides,
});

const makeExecutionNode = (
  overrides: Partial<OrchestrationV2ExecutionNode> & {
    readonly id: NodeId;
    readonly threadId: ThreadId;
  },
): OrchestrationV2ExecutionNode => ({
  runId: null,
  parentNodeId: null,
  rootNodeId: overrides.id,
  kind: "root_turn",
  status: "running",
  countsForRun: true,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  runtimeRequestId: null,
  checkpointScopeId: null,
  startedAt: EPOCH,
  completedAt: null,
  ...overrides,
});

const makeProject = (
  overrides: Partial<Project> & {
    readonly id: ProjectId;
    readonly workspaceRoot: string;
  },
): Project => ({
  title: overrides.id,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-18T00:00:00.000Z",
  updatedAt: "2026-10-18T00:00:00.000Z",
  deletedAt: null,
  ...overrides,
});

const emptyDispatchResult: Orchestrator.OrchestratorV2DispatchResult = {
  sequence: 1,
  storedEvents: [],
};

const subagentUpdatedEvent = (
  sequence: number,
  payload: OrchestrationV2Subagent,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:subagent:${sequence}:${payload.id}`),
    type: "subagent.updated",
    threadId: payload.threadId,
    occurredAt: EPOCH,
    payload,
  },
});

const runCreatedEvent = (
  sequence: number,
  payload: OrchestrationV2Run,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:run-created:${sequence}:${payload.id}`),
    type: "run.created",
    threadId: payload.threadId,
    runId: payload.id,
    occurredAt: EPOCH,
    payload,
  },
});

const runUpdatedEvent = (
  sequence: number,
  payload: OrchestrationV2Run,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:run-updated:${sequence}:${payload.id}`),
    type: "run.updated",
    threadId: payload.threadId,
    runId: payload.id,
    occurredAt: EPOCH,
    payload,
  },
});

const runtimeRequestUpdatedEvent = (
  sequence: number,
  threadId: ThreadId,
  payload: OrchestrationV2RuntimeRequest,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:runtime-request:${sequence}:${payload.id}`),
    type: "runtime-request.updated",
    threadId,
    occurredAt: EPOCH,
    payload,
  },
});

const simulatedDispatchError = (command: OrchestrationV2ServerCommand, detail: string) =>
  new Orchestrator.OrchestratorDispatchError({
    commandId: command.commandId,
    commandType: command.type,
    cause: new Error(detail),
  });

const makeShellSnapshot = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): OrchestrationV2ThreadShellSnapshot => ({
  schemaVersion: 1,
  snapshotSequence: 0,
  threads,
  archivedThreads: [],
});

type TestServerSettingsInput = Parameters<typeof ServerSettings.layerTest>[0];

const layerMcpSupportBase = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-service-support-",
  name: "mcp-service-support",
  environmentDescriptor: defaultEnvDescriptor,
});

type McpSupportBase = Layer.Success<typeof layerMcpSupportBase>;

interface McpServiceOverrides {
  readonly settings?: TestServerSettingsInput;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly wrapProviderRegistry?: (
    real: ProviderRegistry.ProviderRegistry["Service"],
  ) => ProviderRegistry.ProviderRegistry["Service"];
  readonly adapterInstanceIds?: ReadonlyArray<ProviderInstanceId>;
  readonly wrapThreads?: (
    real: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
  readonly wrapThreadLaunch?: (
    real: ThreadLaunchService.ThreadLaunchService["Service"],
  ) => ThreadLaunchService.ThreadLaunchService["Service"];
  readonly wrapGit?: (
    real: GitVcsDriver.GitVcsDriver["Service"],
  ) => GitVcsDriver.GitVcsDriver["Service"];
  readonly wrapProjects?: (
    real: ProjectService.ProjectService["Service"],
  ) => ProjectService.ProjectService["Service"];
  readonly wrapScheduledTasks?: (
    real: ScheduledTaskService.ScheduledTaskService["Service"],
  ) => ScheduledTaskService.ScheduledTaskService["Service"];
}

const layerOrchestratorMcp = (
  overrides: McpServiceOverrides = {},
): Layer.Layer<OrchestratorMcpService.OrchestratorMcpService, never, McpSupportBase> => {
  let layer: Layer.Layer<OrchestratorMcpService.OrchestratorMcpService, never, McpSupportBase> =
    OrchestratorMcpService.layer;
  if (overrides.settings !== undefined) {
    layer = layer.pipe(
      Layer.provide(ServerSettings.layerTest(overrides.settings).pipe(Layer.orDie)),
    );
  }
  if (overrides.providers !== undefined || overrides.wrapProviderRegistry !== undefined) {
    const base = ProviderRegistryMock.layer(overrides.providers ?? []);
    const providerLayer =
      overrides.wrapProviderRegistry === undefined
        ? base
        : Layer.effect(
            ProviderRegistry.ProviderRegistry,
            Effect.map(ProviderRegistry.ProviderRegistry, overrides.wrapProviderRegistry),
          ).pipe(Layer.provide(base));
    layer = layer.pipe(Layer.provide(providerLayer));
  }
  if (overrides.adapterInstanceIds !== undefined) {
    layer = layer.pipe(
      Layer.provide(
        ProviderAdapterRegistry.layerFromAdapters(
          overrides.adapterInstanceIds.map((instanceId) => makeStubAdapter(instanceId)),
        ),
      ),
    );
  }
  if (overrides.wrapThreads !== undefined) {
    const wrap = overrides.wrapThreads;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, wrap),
        ),
      ),
    );
  }
  if (overrides.wrapThreadLaunch !== undefined) {
    const wrap = overrides.wrapThreadLaunch;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          ThreadLaunchService.ThreadLaunchService,
          Effect.map(ThreadLaunchService.ThreadLaunchService, wrap),
        ),
      ),
    );
  }
  if (overrides.wrapGit !== undefined) {
    const wrap = overrides.wrapGit;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(GitVcsDriver.GitVcsDriver, Effect.map(GitVcsDriver.GitVcsDriver, wrap)),
      ),
    );
  }
  if (overrides.wrapProjects !== undefined) {
    const wrap = overrides.wrapProjects;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          ProjectService.ProjectService,
          Effect.map(ProjectService.ProjectService, wrap),
        ),
      ),
    );
  }
  if (overrides.wrapScheduledTasks !== undefined) {
    const wrap = overrides.wrapScheduledTasks;
    layer = layer.pipe(
      Layer.provide(
        Layer.effect(
          ScheduledTaskService.ScheduledTaskService,
          Effect.map(ScheduledTaskService.ScheduledTaskService, wrap),
        ),
      ),
    );
  }
  return layer;
};

const layerIsolatedMcpEnvironment = (options: {
  readonly name: string;
  readonly runtimePolicyOverride?: { readonly cwd?: string };
  readonly settings?: TestServerSettingsInput;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly adapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly wrapThreads?: (
    real: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
  readonly wrapRemoteDelegation?: (
    real: RemoteDelegation.RemoteDelegation["Service"],
    orchestrator: Orchestrator.OrchestratorV2["Service"],
  ) => RemoteDelegation.RemoteDelegation["Service"];
}) => {
  const layerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: `t3-${options.name}-`,
  }).pipe(Layer.provide(NodeServices.layer));
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerSettings = ServerSettings.layerTest(options.settings ?? {});
  const layerAdapters = ProviderAdapterRegistry.layerFromAdapters(options.adapters);
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
  ).pipe(Layer.provideMerge(layerDatabase));
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    {
      name: options.name,
      ...(options.runtimePolicyOverride === undefined
        ? {}
        : { runtimePolicyOverride: options.runtimePolicyOverride }),
    },
    layerAdapters,
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerThreadsBase = ThreadManagementService.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, layerSettings)),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
    Layer.provideMerge(layerSecrets),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(defaultEnvDescriptor.environmentId),
    getDescriptor: Effect.succeed(defaultEnvDescriptor),
  });
  const layerPeerLinks = PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provide(FetchHttpClient.layer),
  );
  const layerSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
    Layer.provideMerge(layerPeerLinks),
    Layer.provideMerge(layerEnv),
    Layer.provideMerge(layerThreadsBase),
    Layer.provideMerge(layerAdapters),
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerProviders = ProviderRegistryMock.layer(options.providers ?? []);
  const layerThreads =
    options.wrapThreads === undefined
      ? Layer.empty
      : Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, options.wrapThreads),
        );
  const layerRemote =
    options.wrapRemoteDelegation === undefined
      ? Layer.empty
      : Layer.effect(
          RemoteDelegation.RemoteDelegation,
          Effect.gen(function* () {
            const real = yield* RemoteDelegation.RemoteDelegation;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            return options.wrapRemoteDelegation!(real, orchestrator);
          }),
        );
  return OrchestratorMcpService.layer.pipe(
    Layer.provide(layerProviders),
    Layer.provide(layerAdapters),
    Layer.provide(layerThreads),
    Layer.provide(layerRemote),
    Layer.provideMerge(layerSupport),
    Layer.fresh,
  );
};

it.layer(layerMcpSupportBase)("OrchestratorMcpService", (it) => {
  it.effect("task_status retries with a fresh id after sending the result", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-ack-parent");
      const childThreadId = ThreadId.make("thread:mcp-ack-child");
      const childRunId = RunId.make("run:mcp-ack-child");
      const taskId = NodeId.make("node:mcp-ack-task");
      const resultTransferId = ContextTransferId.make("transfer:mcp-ack-result");
      const acknowledgementCommandIds = yield* Ref.make<ReadonlyArray<string>>([]);
      const acknowledgementAttempts = yield* Ref.make(0);
      const completedTask = makeSubagent({
        id: taskId,
        threadId: parentThreadId,
        childThreadId,
        title: "Merge",
        model: "gpt-5.6-terra",
        status: "completed",
        result: "terminal result",
        completionDelivery: { state: "pending", observedByRunId: null },
      });
      const parentProjection = makeThreadProjection(parentThreadId, {
        subagents: [completedTask],
      });
      const childProjection = makeThreadProjection(childThreadId, {
        thread: { title: "Child" },
        runs: [
          makeRun({
            id: childRunId,
            threadId: childThreadId,
            ordinal: 1,
            status: "completed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          }),
          makeRun({
            id: RunId.make("run:mcp-ack-continuation"),
            threadId: childThreadId,
            ordinal: 2,
            status: "failed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:02:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
          }),
        ],
        contextTransfers: [
          makeContextTransfer({
            id: resultTransferId,
            sourceThreadId: childThreadId,
            targetThreadId: parentThreadId,
            sourcePoint: { threadId: childThreadId, runId: childRunId },
          }),
        ],
        messages: [
          makeMessage({
            id: MessageId.make("message:mcp-ack-result"),
            threadId: childThreadId,
            runId: childRunId,
            role: "assistant",
            text: "terminal result",
            createdAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
            updatedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          }),
        ],
      });
      let hasNestedWork = true;
      let settleAfterTaskRead = false;
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-ack"),
        requestNamespace: "provider-session:mcp-ack",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-ack",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const pending = yield* service.taskStatus(scope, taskId);
        assert.equal(pending.status, "running");
        assert.equal(pending.workState, "waiting_for_children");
        assert.isNull(pending.summary);
        assert.isNull(pending.resultContextTransferId);
        assert.equal(yield* Ref.get(acknowledgementAttempts), 0);
        hasNestedWork = false;
        const unsent = yield* service.taskStatus(scope, taskId);
        assert.equal(unsent.summary, "terminal result");
        assert.equal(yield* Ref.get(acknowledgementAttempts), 0);

        // The first dispatch fails after the response has already been written.
        const sent = yield* service.taskStatus(
          { ...scope, afterResponseSent: (work) => work },
          taskId,
        );
        assert.equal(sent.summary, "terminal result");
        assert.equal(yield* Ref.get(acknowledgementAttempts), 1);

        // Completion lands after task selection, before the remaining parent/child reads.
        hasNestedWork = true;
        settleAfterTaskRead = true;
        const afterSend = yield* Deferred.make<Effect.Effect<void>>();
        const result = yield* service.taskStatus(
          {
            ...scope,
            afterResponseSent: (work) => Deferred.succeed(afterSend, work).pipe(Effect.asVoid),
          },
          taskId,
        );
        assert.equal(result.status, "completed");
        assert.equal(result.summary, "terminal result");
        assert.equal(yield* Ref.get(acknowledgementAttempts), 1);
        const acknowledge = yield* Deferred.await(afterSend);
        yield* acknowledge;
        assert.equal(result.latestTerminalRunId, childRunId);
        assert.equal(result.latestTerminalStatus, "completed");
        assert.equal(result.resultContextTransferId, resultTransferId);
        const commandIds = yield* Ref.get(acknowledgementCommandIds);
        assert.equal(commandIds.length, 2);
        assert.notEqual(commandIds[0], commandIds[1]);

        const missing = yield* service
          .taskStatus(scope, NodeId.make("node:mcp-ack-missing"))
          .pipe(Effect.flip);
        assert.equal(missing.code, "task_not_found");
        assert.include(missing.message, "No delegated task with id node:mcp-ack-missing");
        assert.include(missing.message, `${taskId} (Merge)`);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.sync(() => {
                    if (threadId !== parentThreadId) {
                      return hasNestedWork
                        ? {
                            ...childProjection,
                            contextTransfers: [],
                            subagents: [{ ...completedTask, status: "running" as const }],
                          }
                        : childProjection;
                    }
                    const snapshot = hasNestedWork
                      ? {
                          ...parentProjection,
                          subagents: parentProjection.subagents.map((task) => ({
                            ...task,
                            result: null,
                            status: "running" as const,
                          })),
                        }
                      : parentProjection;
                    if (settleAfterTaskRead) {
                      settleAfterTaskRead = false;
                      hasNestedWork = false;
                    }
                    return snapshot;
                  }),
                delegatedTaskResultPending: () => Effect.succeed(false),
                findAppOwnedTaskThreadId: () => Effect.succeed(null),
                dispatch: (command) =>
                  Ref.update(acknowledgementCommandIds, (commandIds) => [
                    ...commandIds,
                    String(command.commandId),
                  ]).pipe(
                    Effect.andThen(Ref.updateAndGet(acknowledgementAttempts, (count) => count + 1)),
                    Effect.flatMap((attempt) =>
                      attempt === 1
                        ? Effect.fail(
                            simulatedDispatchError(command, "simulated acknowledgement failure"),
                          )
                        : Effect.succeed(emptyDispatchResult),
                    ),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("reports a restart-cut child as working until its continuation settles", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-restart-parent");
      const childThreadId = ThreadId.make("thread:mcp-restart-child");
      const taskId = NodeId.make("node:mcp-restart-task");
      const cutRunId = RunId.make("run:mcp-restart-child");
      const continuationRunId = RunId.make("run:mcp-restart-continuation");
      const dispatched = yield* Ref.make(0);
      let awaitsRestart = true;
      let readFails = true;
      const parentProjection = makeThreadProjection(parentThreadId, {
        subagents: [
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            status: "running",
            completionDelivery: { state: "pending", observedByRunId: null },
          }),
        ],
      });
      const baseChildRuns: ReadonlyArray<OrchestrationV2Run> = [
        makeRun({
          id: cutRunId,
          threadId: childThreadId,
          ordinal: 1,
          status: "cancelled",
          delegatedTaskId: taskId,
          startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
          completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
        }),
        makeRun({
          id: RunId.make("run:mcp-restart-later"),
          threadId: childThreadId,
          ordinal: 2,
          status: "running",
        }),
      ];
      const childProjection = makeThreadProjection(childThreadId, {
        thread: { title: "Child" },
        runs: baseChildRuns,
      });
      let childRuns: ReadonlyArray<OrchestrationV2Run> = baseChildRuns;
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-restart"),
        afterResponseSent: (work) => work,
        requestNamespace: "provider-session:mcp-restart",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-restart",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const failed = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(failed.code, "orchestration_error");
        assert.equal(yield* Ref.get(dispatched), 0);
        readFails = false;
        const held = yield* service.taskStatus(scope, taskId);
        assert.equal(held.status, "running");
        assert.equal(held.workState, "working");
        assert.isNull(held.summary);
        assert.isNull(held.latestTerminalRunId);
        assert.isNull(held.latestTerminalStatus);
        assert.equal(yield* Ref.get(dispatched), 0);

        const continuationRun = makeRun({
          id: continuationRunId,
          threadId: childThreadId,
          ordinal: 3,
          status: "running",
          delegatedTaskId: taskId,
          startedAt: DateTime.makeUnsafe("2026-10-03T10:06:00Z"),
          restartContinuationOfRunId: cutRunId,
        });
        childRuns = [...baseChildRuns, continuationRun];
        const continuing = yield* service.taskStatus(scope, taskId);
        assert.equal(continuing.status, "running");
        assert.isNull(continuing.latestTerminalRunId);
        assert.isNull(continuing.latestTerminalStatus);

        // A second restart cut the continuation, and its own continuation declined.
        childRuns = [
          ...baseChildRuns,
          {
            ...continuationRun,
            status: "cancelled",
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
        ];
        awaitsRestart = false;
        const settled = yield* service.taskStatus(scope, taskId);
        assert.equal(settled.status, "cancelled");
        assert.equal(settled.latestTerminalRunId, continuationRunId);
        assert.equal(settled.latestTerminalStatus, "cancelled");
        assert.equal(yield* Ref.get(dispatched), 1);

        // A continuation cancelled before it started leaves the cut run as the result.
        childRuns = [
          ...baseChildRuns,
          { ...continuationRun, status: "cancelled", startedAt: null },
        ];
        const unstarted = yield* service.taskStatus(scope, taskId);
        assert.equal(unstarted.latestTerminalRunId, cutRunId);
        assert.equal(unstarted.latestTerminalStatus, "cancelled");

        // That unstarted continuation was itself continued, so the whole chain is still live.
        childRuns = [
          ...baseChildRuns,
          { ...continuationRun, status: "cancelled", startedAt: null },
          {
            ...continuationRun,
            id: RunId.make("run:mcp-restart-continuation-2"),
            ordinal: 4,
            restartContinuationOfRunId: continuationRunId,
          },
        ];
        const chained = yield* service.taskStatus(scope, taskId);
        assert.isNull(chained.latestTerminalRunId);
        assert.isNull(chained.latestTerminalStatus);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId
                      ? parentProjection
                      : { ...childProjection, runs: childRuns },
                  ),
                delegatedTaskResultPending: () =>
                  readFails
                    ? Effect.fail(new OrchestratorProjectionError({ threadId: childThreadId }))
                    : Effect.succeed(awaitsRestart),
                dispatch: () =>
                  Ref.update(dispatched, (count) => count + 1).pipe(Effect.as(emptyDispatchResult)),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("takes a silent run's report only from the same task's earlier runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-report-parent");
      const childThreadId = ThreadId.make("thread:mcp-report-child");
      const taskA = NodeId.make("node:mcp-report-task-a");
      const taskB = NodeId.make("node:mcp-report-task-b");
      const silent = "Child task completed without an assistant result.";
      const parentProjection = makeThreadProjection(parentThreadId, {
        subagents: [taskA, taskB].map((id) =>
          makeSubagent({
            id,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            status: "running",
          }),
        ),
      });
      const run = (ordinal: number, delegatedTaskId: NodeId) =>
        makeRun({
          id: RunId.make(`run:mcp-report-${ordinal}`),
          threadId: childThreadId,
          ordinal,
          status: "completed",
          delegatedTaskId,
          startedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:00Z`),
          completedAt: DateTime.makeUnsafe(`2026-10-24T10:0${ordinal}:30Z`),
        });
      const runs = [run(1, taskA), run(2, taskA), run(3, taskB)];
      let reports: ReadonlyArray<readonly [number, string]> = [];
      // The wrapper ignores run filters, so every report is loaded whichever runs are asked for.
      const childProjection = () =>
        makeThreadProjection(childThreadId, {
          thread: { title: "Child task" },
          runs,
          messages: reports.map(([ordinal, text]) =>
            makeMessage({
              id: MessageId.make(`message:mcp-report-${ordinal}`),
              threadId: childThreadId,
              runId: runs[ordinal - 1]!.id,
              role: "assistant",
              text,
              createdAt: runs[ordinal - 1]!.completedAt!,
              updatedAt: runs[ordinal - 1]!.completedAt!,
            }),
          ),
        });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-report"),
        requestNamespace: "provider-session:mcp-report",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-report",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        // Task A reported, then a run queued behind the report ended without text.
        reports = [[1, "REPORT-A"]];
        const reported = yield* service.taskStatus(scope, taskA);
        assert.equal(reported.status, "completed");
        assert.equal(reported.summary, "REPORT-A");
        assert.equal(reported.latestTerminalRunId, runs[2]!.id);
        assert.equal(reported.latestTerminalSummary, silent);
        assert.equal((yield* service.taskStatus(scope, taskB)).summary, silent);

        // A later task's report is not the result of a task that said nothing.
        reports = [[3, "REPORT-B"]];
        const quiet = yield* service.taskStatus(scope, taskA);
        assert.equal(quiet.summary, silent);
        assert.equal(quiet.latestTerminalSummary, "REPORT-B");
        assert.equal((yield* service.taskStatus(scope, taskB)).summary, "REPORT-B");
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId ? parentProjection : childProjection(),
                  ),
                delegatedTaskResultPending: () => Effect.succeed(false),
                dispatch: () => Effect.succeed(emptyDispatchResult),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("tells the parent to end its turn only while its task still runs", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-next-parent");
      const childThreadId = ThreadId.make("thread:mcp-next-child");
      const taskId = NodeId.make("node:mcp-next-task");
      const followupTaskId = NodeId.make("node:mcp-next-peer-followup");
      let finished = false;
      let firstRun = false;
      let restarted = false;
      let quietFollowup = false;
      let joined = false;
      let pendingRequest: "live" | "message" | null = null;
      const parentProjection = () =>
        makeThreadProjection(parentThreadId, {
          subagents: [
            makeSubagent({
              id: taskId,
              threadId: parentThreadId,
              childThreadId,
              model: "gpt-5.6-terra",
              status: finished ? "completed" : "running",
              result: finished ? "done" : null,
              completionDelivery: { state: "pending", observedByRunId: null },
            }),
            ...(quietFollowup
              ? [
                  makeSubagent({
                    id: followupTaskId,
                    threadId: parentThreadId,
                    childThreadId,
                    model: "gpt-5.6-terra",
                    status: "running",
                    result: null,
                    completionDelivery: { state: "pending", observedByRunId: null },
                  }),
                ]
              : []),
          ],
        });
      const childRun = (): OrchestrationV2Run =>
        makeRun({
          id: RunId.make("run:mcp-next-child"),
          threadId: childThreadId,
          ordinal: 1,
          status: restarted ? "cancelled" : finished && !firstRun ? "completed" : "running",
          // A task's first run is untagged; the child's fork node names the task.
          ...(quietFollowup
            ? { delegatedTaskId: followupTaskId }
            : firstRun
              ? {}
              : { delegatedTaskId: taskId }),
        });
      const childProjection = () =>
        makeThreadProjection(childThreadId, {
          thread: {
            title: "Child task",
            forkedFrom: { type: "node", nodeId: taskId },
          },
          runs: [childRun()],
          messages: joined
            ? [
                makeMessage({
                  id: MessageId.make("message:mcp-next-steer"),
                  threadId: childThreadId,
                  runId: childRun().id,
                  role: "user",
                  text: "also lint",
                  senderThreadId: parentThreadId,
                }),
              ]
            : [],
          runtimeRequests:
            pendingRequest === null
              ? []
              : [
                  makeRuntimeRequest({
                    id: RuntimeRequestId.make("request:mcp-next"),
                    nodeId: NodeId.make("node:mcp-next-child-root"),
                    kind: "user_input",
                    status: "pending",
                    responseCapability:
                      pendingRequest === "live"
                        ? {
                            type: "live",
                            providerSessionId: ProviderSessionId.make("provider-session:mcp-next"),
                          }
                        : { type: "message" },
                  }),
                ],
        });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-next"),
        requestNamespace: "provider-session:mcp-next",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-next",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const running = yield* service.taskStatus(scope, taskId);
        assert.equal(running.status, "running");
        assert.equal(running.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        const waiting = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(waiting.timedOut);
        assert.equal(waiting.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // A child waiting on a question or approval needs an answer, not a wake.
        pendingRequest = "live";
        const asking = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(asking.timedOut);
        assert.notProperty(asking, "next");

        // A question answered by message does not stop the child.
        pendingRequest = "message";
        const working = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(working.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // After a server restart nothing runs until that question is answered.
        restarted = true;
        const recovered = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(recovered.status, "cancelled");
        assert.isTrue(recovered.timedOut);
        assert.notProperty(recovered, "next");
        restarted = false;
        pendingRequest = null;

        firstRun = true;
        const first = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(first.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);

        // An untagged run after the task has its result is no longer that task.
        finished = true;
        const followUp = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(followUp.timedOut);
        assert.notProperty(followUp, "next");
        firstRun = false;

        const completed = yield* service.taskStatus(scope, taskId);
        assert.equal(completed.status, "completed");
        assert.notProperty(completed, "next");
        const waited = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(waited.status, "completed");
        assert.notProperty(waited, "next");

        // A peer-initiated follow-up is tracked quietly and will not wake the parent.
        finished = false;
        quietFollowup = true;
        const quietStatus = yield* service.taskStatus(scope, followupTaskId);
        assert.equal(quietStatus.status, "running");
        assert.notProperty(quietStatus, "next");
        const quietWait = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.isTrue(quietWait.timedOut);
        assert.notProperty(quietWait, "next");

        // The parent's steer into it is owed the result, so the wake is promised again.
        joined = true;
        const joinedStatus = yield* service.taskStatus(scope, followupTaskId);
        assert.equal(joinedStatus.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        const joinedWait = yield* service.waitForThread(scope, { threadId: childThreadId });
        assert.equal(joinedWait.next, ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
        joined = false;
        quietFollowup = false;
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId ? parentProjection() : childProjection(),
                  ),
                getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                getProjectThreadRecords: () => Effect.succeed(childProjection()),
                waitForThread: () =>
                  Effect.succeed({
                    threadId: childThreadId,
                    run: childRun(),
                    timedOut: !finished || firstRun,
                  }),
                recoveredQuestionPending: () =>
                  Effect.succeed(restarted && pendingRequest === "message"),
                dispatch: () => Effect.succeed(emptyDispatchResult),
              }),
          }),
        ),
      );
    }),
  );

  it.effect.each(["no runs", "a finished run"] as const)(
    "cancels an orphaned follow-up through its parent when the child has %s",
    (childState) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-orphan-parent");
        const childThreadId = ThreadId.make("thread:mcp-orphan-child");
        const taskId = NodeId.make("node:mcp-orphan-task");
        const parentRunId = RunId.make("run:mcp-orphan-parent");
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const status = yield* Ref.make<OrchestrationV2Subagent["status"]>("running");
        const parentProjection = (taskStatus: OrchestrationV2Subagent["status"]) =>
          makeThreadProjection(parentThreadId, {
            subagents: [
              makeSubagent({
                id: taskId,
                threadId: parentThreadId,
                runId: parentRunId,
                childThreadId,
                model: "gpt-5.6-terra",
                status: taskStatus,
                completionDelivery: { state: "pending", observedByRunId: null },
              }),
            ],
          });
        // A finished run whose binding to the follow-up was lost.
        const childProjection = makeThreadProjection(childThreadId, {
          thread: { title: "Child" },
          runs:
            childState === "no runs"
              ? []
              : [
                  makeRun({
                    id: RunId.make("run:mcp-orphan-child"),
                    threadId: childThreadId,
                    ordinal: 1,
                    status: "completed",
                  }),
                ],
        });
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-orphan"),
          requestNamespace: "provider-session:mcp-orphan",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-orphan",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.cancelTask(scope, {
            taskId,
            clientRequestId: "cancel-orphan-task",
          });
          assert.deepEqual(result, { taskId, status: "cancelled" });
          const commands = yield* Ref.get(dispatched);
          // A child whose run finished can still run another turn's work, so it is stopped too.
          assert.deepEqual(
            commands.flatMap((command) =>
              command.type === "thread.stop" ? [command.threadId] : [],
            ),
            childState === "a finished run" ? [childThreadId] : [],
          );
          const stop = commands.find((command) => command.type === "subagent.stop");
          if (stop?.type !== "subagent.stop") return;
          assert.deepEqual(
            { threadId: stop.threadId, runId: stop.runId, subagentId: stop.subagentId },
            { threadId: parentThreadId, runId: parentRunId, subagentId: taskId },
          );
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  getThreadRecords: (threadId) =>
                    threadId === parentThreadId
                      ? Effect.map(Ref.get(status), parentProjection)
                      : Effect.succeed(childProjection),
                  getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                  listAppOwnedChildThreadIds: () => Effect.succeed([]),
                  delegatedTaskResultPending: () => Effect.succeed(false),
                  stopDelegatedTasks: () => Effect.void,
                  cancelDelegatedTask: ({ command }) =>
                    Ref.update(dispatched, (commands) => [...commands, command]),
                  // The orchestrator's subagent.stop repair is covered in ThreadStop.test.ts.
                  dispatch: (command) =>
                    Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                      Effect.andThen(
                        command.type === "subagent.stop"
                          ? Ref.set(status, "cancelled")
                          : Effect.void,
                      ),
                      Effect.as(emptyDispatchResult),
                    ),
                }),
            }),
          ),
        );
      }),
  );

  it.effect("returns cancel requested when post-stop disposal fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const parentProjection = makeThreadProjection(parentThreadId, {
        subagents: [
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            completionDelivery: { state: "pending", observedByRunId: null },
          }),
        ],
      });
      const childProjection = makeThreadProjection(childThreadId, {
        thread: { title: "Child" },
        runs: [makeRun({ id: childRunId, threadId: childThreadId, status: "running" })],
      });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.cancelTask(scope, {
          taskId,
          clientRequestId: "cancel-dispose-failed-task",
        });
        assert.equal(result.status, "cancel_requested");
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => command.type),
          ["thread.stop", "delegated_task.completion-delivery.dispose"],
        );
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
                getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                listAppOwnedChildThreadIds: () => Effect.succeed([]),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.andThen(
                      command.type === "delegated_task.completion-delivery.dispose"
                        ? Effect.fail(simulatedDispatchError(command, "simulated disposal failure"))
                        : Effect.succeed(emptyDispatchResult),
                    ),
                  ),
                stopDelegatedTasks: () => Effect.void,
                cancelDelegatedTask: ({ command, stopDescendants }) =>
                  stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
                    Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("sends as the user only from a run the Tandem pill started or steered", () =>
    Effect.gen(function* () {
      const senderId = ThreadId.make("thread:tandem-sender");
      const targetId = ThreadId.make("thread:tandem-target");
      const runId = RunId.make("run:tandem-sender");
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:tandem"),
        requestNamespace: "provider-session:tandem",
        thread: {
          threadId: senderId,
          providerSessionId: "provider-session:tandem",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const target = makeThreadProjection(targetId, { thread: { title: "Rollout" } });
      const sendAs = (
        trigger: { readonly id: string; readonly createdBy: "user" | "agent" },
        verdict: TandemApprovals.Verdict = "free",
        fails?: ThreadManagementService.ThreadManagementError,
      ) =>
        Effect.gen(function* () {
          const undone = yield* Ref.make(0);
          const sent = yield* Ref.make<ThreadManagementService.ThreadManagementSendInput[]>([]);
          const sender = makeThreadProjection(senderId, {
            runs: [makeRun({ id: runId, threadId: senderId, status: "running" })],
            messages: [
              makeMessage({
                id: MessageId.make(trigger.id),
                threadId: senderId,
                runId,
                role: "user",
                createdBy: trigger.createdBy,
                creationSource: "server",
                text: "Tell the rollout thread to fix the waypoint",
              }),
            ],
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            yield* (yield* TandemApprovals.TandemApprovals).serve({
              check: () => Effect.succeed(verdict),
              undone: () => Ref.update(undone, (count) => count + 1),
              declined: () => Effect.void,
            });
            const sending = service.sendToThread(scope, { threadId: targetId, message: "Fix it" });
            yield* fails === undefined ? sending : Effect.flip(sending);
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    getThreadRecords: (threadId) =>
                      Effect.succeed(threadId === senderId ? sender : target),
                    getProjectThreadRecords: () => Effect.succeed(target),
                    getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                    sendToThread: (input) =>
                      Ref.update(sent, (all) => [...all, input]).pipe(
                        Effect.andThen(fails === undefined ? Effect.void : Effect.fail(fails)),
                        Effect.as({
                          dispatch: emptyDispatchResult,
                          message: makeMessage({
                            id: input.messageId,
                            threadId: targetId,
                            text: input.text,
                          }),
                          run: makeRun({ id: RunId.make("run:tandem-target"), threadId: targetId }),
                          turnItem: null,
                          delivery: "started" as const,
                        }),
                      ),
                  }),
              }).pipe(Layer.provideMerge(TandemApprovals.layer)),
            ),
          );
          const [input] = yield* Ref.get(sent);
          if (fails !== undefined) return { undone: yield* Ref.get(undone) };
          return { createdBy: input?.createdBy, senderThreadId: input?.senderThreadId };
        });

      assert.deepEqual(yield* sendAs({ id: `${TANDEM_MESSAGE_ID_PREFIX}1`, createdBy: "user" }), {
        createdBy: "user",
        senderThreadId: senderId,
      });
      assert.deepEqual(yield* sendAs({ id: "message:ordinary", createdBy: "user" }), {
        createdBy: "agent",
        senderThreadId: senderId,
      });
      assert.deepEqual(yield* sendAs({ id: `${TANDEM_MESSAGE_ID_PREFIX}2`, createdBy: "agent" }), {
        createdBy: "agent",
        senderThreadId: senderId,
      });

      // For a bubble the approval on record decides, whichever words its run began with.
      const draft = { id: `${TANDEM_DRAFT_MESSAGE_ID_PREFIX}b1`, createdBy: "user" } as const;
      assert.deepEqual(yield* sendAs(draft, "approved"), {
        createdBy: "user",
        senderThreadId: senderId,
      });
      const typed = { id: `${TANDEM_MESSAGE_ID_PREFIX}3`, createdBy: "user" } as const;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(sendAs(typed, "refused"))));

      // The approval is only given back when the message certainly never went out.
      const unread = (sent: { readonly afterDispatch?: true }) =>
        new ThreadManagementService.ThreadManagementProjectionLoadError({
          projectId: target.thread.projectId,
          threadId: targetId,
          ...sent,
          cause: "unreadable",
        });
      assert.deepEqual(yield* sendAs(draft, "approved", unread({ afterDispatch: true })), {
        undone: 0,
      });
      assert.deepEqual(yield* sendAs(draft, "approved", unread({})), { undone: 1 });

      const draftExit = yield* Effect.exit(
        sendAs({ id: `${TANDEM_DRAFT_MESSAGE_ID_PREFIX}u-1:1`, createdBy: "user" }),
      );
      assert.isTrue(Exit.isFailure(draftExit));
    }),
  );

  it.effect("refuses to cancel a task whose child now runs above the parent's modes", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const parentProjection = makeThreadProjection(parentThreadId, {
        thread: { runtimeMode: "approval-required", interactionMode: "plan" },
        subagents: [
          makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            model: "gpt-5.6-terra",
            completionDelivery: { state: "pending", observedByRunId: null },
          }),
        ],
      });
      const childProjection = makeThreadProjection(childThreadId, {
        thread: { title: "Child" },
        runs: [makeRun({ id: childRunId, threadId: childThreadId, status: "running" })],
      });
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-above-modes" })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.deepEqual(yield* Ref.get(dispatched), []);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId) =>
                  Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
                getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                listAppOwnedChildThreadIds: () => Effect.succeed([]),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.andThen(
                      command.type === "delegated_task.completion-delivery.dispose"
                        ? Effect.fail(simulatedDispatchError(command, "simulated disposal failure"))
                        : Effect.succeed(emptyDispatchResult),
                    ),
                  ),
                stopDelegatedTasks: () => Effect.void,
                cancelDelegatedTask: ({ command, stopDescendants }) =>
                  stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
                    Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  const cancelOverRaisedGrandchild = (
    child: {
      readonly raisedDuringStop?: boolean;
      readonly stopParent?: boolean;
    } = {},
  ) =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-grandchild-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-grandchild-child");
      const grandchildThreadId = ThreadId.make("thread:mcp-cancel-grandchild-grandchild");
      const taskId = NodeId.make("node:mcp-cancel-grandchild-task");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const stoppedBelow = yield* Ref.make(false);
      const subagentReads = yield* Ref.make<ReadonlyArray<ProjectionRecordFilter | undefined>>([]);
      const appOwnedTask = (
        id: string,
        threadId: ThreadId,
        childId: ThreadId,
        settled?: "settled",
      ) =>
        makeSubagent({
          id: NodeId.make(id),
          threadId,
          childThreadId: childId,
          model: "gpt-5.6-terra",
          status: settled === undefined ? "running" : "completed",
          result: settled === undefined ? null : "Done.",
          completionDelivery: {
            state: settled === undefined ? "pending" : "delivered",
            observedByRunId: null,
          },
        });
      // Older tasks the parent and child dispatched and that have long settled.
      const settledThreadId = ThreadId.make("thread:mcp-cancel-grandchild-settled");
      const projections = new Map<ThreadId, OrchestrationV2ThreadProjection>([
        [
          parentThreadId,
          makeThreadProjection(parentThreadId, {
            thread: { runtimeMode: "approval-required", interactionMode: "default" },
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-old",
                parentThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask(taskId, parentThreadId, childThreadId),
            ],
          }),
        ],
        [
          childThreadId,
          makeThreadProjection(childThreadId, {
            thread: { title: "Child" },
            runs: [
              makeRun({
                id: RunId.make("run:mcp-cancel-grandchild-child"),
                threadId: childThreadId,
                status: "running",
              }),
            ],
            subagents: [
              appOwnedTask(
                "node:mcp-cancel-grandchild-done",
                childThreadId,
                settledThreadId,
                "settled",
              ),
              appOwnedTask("node:mcp-cancel-grandchild-below", childThreadId, grandchildThreadId),
            ],
          }),
        ],
        [settledThreadId, makeThreadProjection(settledThreadId)],
        [grandchildThreadId, makeThreadProjection(grandchildThreadId)],
      ]);
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-grandchild"),
        requestNamespace: "provider-session:mcp-cancel-grandchild",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-grandchild",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      return yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error =
          child.stopParent === true
            ? yield* service
                .interruptThread(scope, {
                  threadId: parentThreadId,
                  stop: true,
                  clientRequestId: "stop-grandchild-above-modes",
                })
                .pipe(Effect.flip)
            : yield* service
                .cancelTask(scope, { taskId, clientRequestId: "cancel-grandchild-above-modes" })
                .pipe(Effect.flip);
        // No read decodes every task a thread has dispatched.
        for (const filter of yield* Ref.get(subagentReads)) {
          assert.isTrue(
            filter?.subagentIds !== undefined || filter?.omitSettledSubagents !== undefined,
          );
        }
        return {
          code: error.code,
          dispatched: yield* Ref.get(dispatched),
          stoppedBelow: yield* Ref.get(stoppedBelow),
        };
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: (threadId, fields, filter) =>
                  ((fields as ReadonlyArray<string>).includes("subagents")
                    ? Ref.update(subagentReads, (reads) => [...reads, filter])
                    : Effect.void
                  ).pipe(Effect.as(projections.get(threadId)!)),
                listAppOwnedChildThreadIds: (threadId) =>
                  Effect.succeed(
                    projections
                      .get(threadId)!
                      .subagents.flatMap((task) =>
                        task.origin === "app_owned" && task.childThreadId !== null
                          ? [task.childThreadId]
                          : [],
                      ),
                  ),
                getThreadShell: (threadId) =>
                  Effect.succeed(
                    threadId === grandchildThreadId && child.raisedDuringStop !== true
                      ? liveThreadShell(threadId)
                      : liveThreadShell(threadId, { runtimeMode: "approval-required" }),
                  ),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.as(emptyDispatchResult),
                  ),
                cancelDelegatedTask: ({ command, stopDescendants }) =>
                  stopDescendants(() => Effect.die("No remote descendants in this test")).pipe(
                    Effect.andThen(Ref.update(dispatched, (commands) => [...commands, command])),
                  ),
                stopDelegatedTasks: () =>
                  Effect.gen(function* () {
                    const limit = yield* DispatchModeLimit;
                    if (child.raisedDuringStop === true && limit?.refused !== undefined) {
                      const refusal: DispatchModeRefusal = {
                        threadId: grandchildThreadId,
                        mode: "runtime",
                        runtimeMode: "full-access",
                        interactionMode: "default",
                      };
                      yield* Ref.set(limit.refused, refusal);
                      return yield* new OrchestratorThreadAboveModeLimitError({
                        commandId: CommandId.make("stop-grandchild"),
                        threadId: grandchildThreadId,
                        mode: "runtime",
                        runtimeMode: "full-access",
                        interactionMode: "default",
                      });
                    }
                    yield* Ref.set(stoppedBelow, true);
                  }),
              }),
          }),
        ),
      );
    });

  it.effect("refuses to cancel a task when a task under it now runs above the parent's modes", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* cancelOverRaisedGrandchild(), {
        code: "runtime_mode_escalation_denied",
        dispatched: [],
        stoppedBelow: false,
      });
    }),
  );

  it.effect("stops a thread's tasks within the caller's modes", () =>
    Effect.gen(function* () {
      const outcome = yield* cancelOverRaisedGrandchild({
        raisedDuringStop: true,
        stopParent: true,
      });
      assert.equal(outcome.code, "runtime_mode_escalation_denied");
      assert.isFalse(outcome.stoppedBelow);
      assert.deepInclude(outcome.dispatched[0], { type: "thread.stop", stopDelegatedTasks: false });
    }),
  );
});

it.layer(layerMcpSupportBase)("OrchestratorMcpService provider resolution", (it) => {
  const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
  const childThreadId = ThreadId.make("thread:mcp-providers-child");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const taskId = NodeId.make("node:mcp-providers-task");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const antigravityInstanceId = ProviderInstanceId.make("antigravity");

  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-providers"),
    requestNamespace: "provider-session:mcp-providers",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:mcp-providers",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const providerSnapshot = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model?: string;
    readonly enabled?: boolean;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: input.enabled !== false,
    version: input.enabled === false ? null : "test",
    status: input.enabled === false ? "disabled" : "ready",
    auth: { status: input.enabled === false ? "unknown" : "authenticated" },
    ...(input.enabled === false ? { message: "Provider is disabled in T3 Code settings." } : {}),
    checkedAt: "2026-09-13T00:00:00.000Z",
    models:
      input.model === undefined
        ? []
        : [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });

  const parentProjection = (
    subagents: ReadonlyArray<OrchestrationV2Subagent>,
    modelSelection: ModelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" },
  ): OrchestrationV2ThreadProjection =>
    makeThreadProjection(parentThreadId, {
      thread: {
        projectId,
        title: "MCP parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      runs: [
        makeRun({
          id: parentRunId,
          threadId: parentThreadId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: codexInstanceId,
          modelSelection,
        }),
      ],
      subagents,
    });

  const childProjection = makeThreadProjection(childThreadId, {
    thread: { title: "Child" },
  });

  it.effect.each([
    "parent completion",
    "nested child completion",
    "child run completion",
    "child question",
    "child approval",
    "Node fetch's 300 s idle timeout",
  ] as const)("a task wait still returns on %s", (wake) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const subscribed = yield* Deferred.make<void>();
      const nestedId = NodeId.make("node:mcp-wait-nested");
      const childRunId = RunId.make("run:mcp-wait-child");
      const childRootId = NodeId.make("node:mcp-wait-child-root");
      const eventThreadId = wake === "parent completion" ? parentThreadId : childThreadId;
      const eventType =
        wake === "child run completion"
          ? "run.updated"
          : wake === "child question" || wake === "child approval"
            ? "runtime-request.updated"
            : "subagent.updated";
      const terminal = wake.endsWith("completion");
      let ready = false;
      const task = () =>
        makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          providerInstanceId: codexInstanceId,
          childThreadId,
          model: "gpt-5.4",
          status: ready && terminal ? "completed" : "running",
          result: ready && wake === "parent completion" ? "done" : null,
        });
      const childRun = () =>
        makeRun({
          id: childRunId,
          threadId: childThreadId,
          ordinal: 1,
          status:
            wake === "nested child completion" || (ready && terminal) ? "completed" : "running",
          startedAt: DateTime.makeUnsafe(0),
          completedAt: ready && terminal ? DateTime.makeUnsafe(1) : null,
        });
      const pendingRequest = () =>
        makeRuntimeRequest({
          id: RuntimeRequestId.make("request:mcp-wait-answer"),
          nodeId: childRootId,
          kind: wake === "child question" ? "user_input" : "command",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("provider-session:mcp-wait"),
          },
          createdAt: DateTime.makeUnsafe(0),
        });
      const child = () =>
        makeThreadProjection(childThreadId, {
          thread: { title: "Child" },
          runs: [childRun()],
          subagents:
            wake === "nested child completion"
              ? [
                  makeSubagent({
                    id: nestedId,
                    threadId: childThreadId,
                    status: ready ? "completed" : "running",
                  }),
                ]
              : [],
          nodes: [
            makeExecutionNode({
              id: childRootId,
              threadId: childThreadId,
              runId: childRunId,
            }),
          ],
          runtimeRequests: ready && !terminal ? [pendingRequest()] : [],
        });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(subscribed);
        if (wake === "Node fetch's 300 s idle timeout") {
          // Nothing is written during the wait, so undici drops the call at 300 s, before any handle.
          const beforeClientTimeout = yield* Fiber.join(waiting).pipe(
            Effect.timeoutOption(Duration.seconds(299)),
            Effect.forkChild,
          );
          yield* TestClock.adjust(Duration.seconds(299));
          const result = yield* Fiber.join(beforeClientTimeout);
          assert.isTrue(
            Option.isSome(result),
            "a wait without timeoutMs was still silent at 299 s, so a Node MCP client loses the taskId",
          );
          if (Option.isSome(result)) {
            assert.equal(result.value.taskId, taskId);
            assert.isTrue(result.value.waitTimedOut);
          }
          return;
        }
        ready = true;
        if (wake === "parent completion") {
          yield* Queue.offer(events, subagentUpdatedEvent(2, { ...task(), id: nestedId }));
        }
        const wakeEvent: OrchestrationV2StoredEvent =
          eventType === "run.updated"
            ? runUpdatedEvent(3, childRun())
            : eventType === "runtime-request.updated"
              ? runtimeRequestUpdatedEvent(3, eventThreadId, pendingRequest())
              : subagentUpdatedEvent(
                  3,
                  wake === "parent completion"
                    ? task()
                    : makeSubagent({
                        id: nestedId,
                        threadId: eventThreadId,
                        status: "completed",
                      }),
                );
        yield* Queue.offer(events, wakeEvent);
        const result = yield* Fiber.join(waiting);
        assert.isFalse(result.waitTimedOut);
        if (terminal) {
          assert.equal(result.status, "completed");
          if (wake === "parent completion") assert.equal(result.summary, "done");
        } else {
          assert.equal(result.status, "running");
          if (wake === "child question") assert.isTrue(result.hasPendingQuestion);
          else {
            assert.deepEqual(result.pendingApproval, {
              requestId: "request:mcp-wait-answer",
              kind: "command",
              runId: childRunId,
            });
          }
        }
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            providers: [
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ],
            adapterInstanceIds: [codexInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                hasReceipt: () => Effect.succeed(false),
                assertProviderInstanceEnabled: () => Effect.void,
                isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                getThreadRecords: (threadId) =>
                  Effect.sync(() =>
                    threadId === parentThreadId ? parentProjection([task()]) : child(),
                  ),
                getThreadEventSequence: () => Effect.succeed(0),
                delegatedTaskResultPending: () => Effect.succeed(false),
                streamStoredEventsFrom: (input) =>
                  input?.threadId === eventThreadId && input.eventType === eventType
                    ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                        Stream.drain,
                        Stream.concat(Stream.fromQueue(events)),
                      )
                    : Stream.never,
                dispatch: () =>
                  Effect.succeed({
                    sequence: 1,
                    storedEvents: [subagentUpdatedEvent(1, task())],
                  }),
              }),
          }),
        ),
      );
    }),
  );

  it.effect.each([
    { name: "default", timeoutMs: undefined, budgetMs: 30_000 },
    { name: "capped", timeoutMs: 3_600_000, budgetMs: 45_000 },
  ])("returns task and thread handles at the $name wait budget", (scenario) =>
    Effect.gen(function* () {
      const subscribed = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const threadWaitBudgets = yield* Ref.make<ReadonlyArray<number | undefined>>([]);
      const task = makeSubagent({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        providerInstanceId: codexInstanceId,
        childThreadId,
        model: "gpt-5.4",
        status: "running",
      });
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const budget = scenario.timeoutMs === undefined ? {} : { timeoutMs: scenario.timeoutMs };
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait", ...budget })
          .pipe(
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Deferred.await(subscribed);
        yield* TestClock.adjust(Duration.millis(scenario.budgetMs - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        yield* TestClock.adjust(Duration.millis(1));
        const result = yield* Fiber.join(waiting);
        assert.include(result, { taskId, childThreadId, status: "running", waitTimedOut: true });
        assert.include((yield* Ref.get(dispatched)).at(-1), {
          type: "delegated_task.wake-policy",
          completionWake: "always",
        });

        if (scenario.timeoutMs === undefined) {
          yield* service.waitForThread(scope, { threadId: parentThreadId });
          assert.deepEqual(yield* Ref.get(threadWaitBudgets), [scenario.budgetMs]);
        } else {
          const overCap = yield* service
            .waitForThread(scope, { threadId: parentThreadId, timeoutMs: scenario.timeoutMs })
            .pipe(Effect.flip);
          assert.equal(overCap.code, "invalid_request");
          assert.include(overCap.message, "45000");
          const nonPositive = yield* service
            .waitForThread(scope, { threadId: parentThreadId, timeoutMs: 0 })
            .pipe(Effect.flip);
          assert.equal(nonPositive.code, "invalid_request");
          assert.include(nonPositive.message, "45000");
          assert.deepEqual(yield* Ref.get(threadWaitBudgets), []);

          yield* service.waitForThread(scope, {
            threadId: parentThreadId,
            timeoutMs: scenario.budgetMs,
          });
          // Older linked peers still send 50 s slices and stay compatible.
          yield* service.waitForThread(
            {
              ...scope,
              thread: undefined,
              client: { sessionId: "peer", label: "peer", access: "auto", linked: true },
            },
            { threadId: parentThreadId, timeoutMs: 50_000 },
          );
          assert.deepEqual(yield* Ref.get(threadWaitBudgets), [
            scenario.budgetMs,
            scenario.budgetMs,
          ]);
        }
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            providers: [
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ],
            adapterInstanceIds: [codexInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                hasReceipt: () => Effect.succeed(false),
                assertProviderInstanceEnabled: () => Effect.void,
                isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId ? parentProjection([task]) : childProjection,
                  ),
                getProjectThreadRecords: (input) =>
                  Effect.succeed(
                    input.threadId === parentThreadId ? parentProjection([task]) : childProjection,
                  ),
                getThreadEventSequence: () => Effect.succeed(0),
                delegatedTaskResultPending: () => Effect.succeed(false),
                streamStoredEventsFrom: () =>
                  Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.never),
                  ),
                waitForThread: (input) =>
                  Ref.update(threadWaitBudgets, (budgets) => [...budgets, input.timeoutMs]).pipe(
                    Effect.as({ threadId: parentThreadId, run: null, timedOut: true }),
                  ),
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.as({
                      sequence: 1,
                      storedEvents: [subagentUpdatedEvent(1, task)],
                    }),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect("keeps a secret request pending for its ten-minute default", () =>
    Effect.gen(function* () {
      const pending = yield* Deferred.make<void>();
      const returned = yield* Deferred.make<void>();
      const statuses = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .requestSecret(scope, {
            label: "Token",
            reason: "Connect the account.",
          })
          .pipe(
            Effect.tap(() => Deferred.succeed(returned, undefined)),
            Effect.forkChild,
          );
        yield* Deferred.await(pending);
        yield* TestClock.adjust(Duration.millis(600_000 - 1));
        assert.isFalse(yield* Deferred.isDone(returned));
        assert.deepEqual(yield* Ref.get(statuses), ["pending"]);
        yield* TestClock.adjust(Duration.millis(1));
        assert.include(yield* Fiber.join(waiting), { status: "timed_out" });
        assert.deepEqual(yield* Ref.get(statuses), ["pending", "cancelled"]);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: () => Effect.succeed(parentProjection([])),
                dispatch: (command) => {
                  if (command.type !== "secret_request.record") {
                    return Effect.die("Unexpected command");
                  }
                  return Ref.update(statuses, (values) => [...values, command.secretStatus]).pipe(
                    Effect.andThen(Deferred.succeed(pending, undefined)),
                    Effect.as(emptyDispatchResult),
                  );
                },
              }),
          }),
        ),
      );
    }),
  );

  // Command receipts dedupe by commandId, so a later run reusing the identity gets no card.
  it.effect("opens a new secret card when a later run reuses a clientRequestId", () =>
    Effect.gen(function* () {
      const runId = yield* Ref.make(parentRunId);
      const pending = yield* Queue.unbounded<{
        readonly commandId: CommandId;
        readonly turnItemId: string;
      }>();
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const ask = Effect.gen(function* () {
          const call = yield* service
            .requestSecret(scope, {
              label: "Router API key",
              reason: "Reads the firewall rules.",
              clientRequestId: "router-key",
              timeoutMs: 1_000,
            })
            .pipe(Effect.forkChild);
          const card = yield* Queue.take(pending);
          yield* TestClock.adjust(Duration.seconds(1));
          assert.include(yield* Fiber.join(call), { status: "timed_out" });
          return card;
        });

        const first = yield* ask;
        assert.deepEqual(yield* ask, first);
        yield* Ref.set(runId, RunId.make("run:mcp-providers-parent-later"));
        const later = yield* ask;
        assert.notEqual(later.commandId, first.commandId);
        assert.notEqual(later.turnItemId, first.turnItemId);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: () =>
                  Ref.get(runId).pipe(
                    Effect.map((id) => {
                      const projection = parentProjection([]);
                      return {
                        ...projection,
                        runs: projection.runs.map((run) => ({ ...run, id })),
                      };
                    }),
                  ),
                dispatch: (command) => {
                  if (command.type !== "secret_request.record") {
                    return Effect.die("Unexpected command");
                  }
                  return (
                    command.secretStatus === "pending"
                      ? Queue.offer(pending, {
                          commandId: command.commandId,
                          turnItemId: command.turnItemId,
                        })
                      : Effect.void
                  ).pipe(Effect.as(emptyDispatchResult));
                },
              }),
          }),
        ),
      );
    }),
  );

  it.effect(
    "advertises orchestration capability from registered adapters rather than a driver allowlist",
    () =>
      Effect.gen(function* () {
        const disabledAntigravityInstanceId = ProviderInstanceId.make("antigravity-alt");
        const disabledWithoutAdapterInstanceId = ProviderInstanceId.make("codex-without-adapter");
        const projectDisabledInstanceId = ProviderInstanceId.make("codex-project-off");
        const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
        const forkShadow = yield* buildUnavailableProviderSnapshot({
          driverKind: "forkOnly",
          instanceId: forkOnlyInstanceId,
          reason: "Driver 'forkOnly' is not registered in this build.",
          checkedAt: "2026-09-13T00:00:00.000Z",
        });
        let providers: ReadonlyArray<ServerProvider> = [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("pi"),
            driver: ProviderDriverKind.make("pi"),
            model: "pi-model",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("acpRegistry"),
            driver: ProviderDriverKind.make("acpRegistry"),
            model: "acp-model",
          }),
          providerSnapshot({
            instanceId: antigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
          }),
          providerSnapshot({
            instanceId: disabledAntigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: disabledWithoutAdapterInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
            enabled: false,
          }),
          providerSnapshot({
            instanceId: projectDisabledInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          forkShadow,
        ];

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const capabilities = yield* service.capabilities(scope);
          const byId = new Map(
            capabilities.providers.map((provider) => [provider.providerInstanceId, provider]),
          );
          for (const provider of providers) {
            assert.equal(byId.get(provider.instanceId)?.authStatus, provider.auth.status);
            assert.deepEqual(
              byId.get(provider.instanceId)?.models.map((model) => model.id),
              provider.models.map((model) => model.slug),
            );
          }

          providers = providers.map((provider) => ({
            ...provider,
            models: [
              ...provider.models,
              {
                slug: `${provider.driver}/custom-model-after-refresh`,
                name: "Custom model",
                isCustom: true,
                capabilities: null,
              },
            ],
          }));
          const refreshed = yield* service.capabilities(scope);
          for (const provider of providers) {
            assert.deepEqual(
              refreshed.providers
                .find((entry) => entry.providerInstanceId === provider.instanceId)
                ?.models.map((model) => model.id),
              provider.models.map((model) => model.slug),
            );
          }

          for (const instanceId of [
            codexInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
          ]) {
            const entry = byId.get(instanceId);
            assert.isDefined(entry);
            assert.isTrue(
              entry!.canRunChildTask,
              `expected ${instanceId} to advertise canRunChildTask`,
            );
            assert.isTrue(entry!.canRunCrossProviderChildTask);
            assert.deepEqual(entry!.constraints, []);
          }

          const disabled = byId.get(disabledAntigravityInstanceId);
          assert.isDefined(disabled);
          assert.isFalse(disabled!.canRunChildTask);
          assert.isFalse(disabled!.canRunCrossProviderChildTask);
          assert.deepEqual(disabled!.constraints, ["Provider instance is disabled."]);

          const projectDisabled = byId.get(projectDisabledInstanceId);
          assert.isDefined(projectDisabled);
          assert.isFalse(projectDisabled!.canRunChildTask);
          assert.deepEqual(projectDisabled!.constraints, ["Provider instance is disabled."]);

          const disabledWithoutAdapter = byId.get(disabledWithoutAdapterInstanceId);
          assert.isDefined(disabledWithoutAdapter);
          assert.isFalse(disabledWithoutAdapter!.canRunChildTask);
          assert.isFalse(disabledWithoutAdapter!.canRunCrossProviderChildTask);
          assert.deepEqual(disabledWithoutAdapter!.constraints, [
            "No V2 provider adapter is registered.",
            "Provider instance is disabled.",
          ]);

          const fork = byId.get(forkOnlyInstanceId);
          assert.isDefined(fork);
          assert.isFalse(fork!.canRunChildTask);
          assert.isFalse(fork!.canRunCrossProviderChildTask);
          assert.deepEqual(fork!.constraints, [
            "No V2 provider adapter is registered.",
            "Driver 'forkOnly' is not registered in this build.",
            "Provider instance is disabled.",
          ]);
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              settings: {
                providerInstances: {
                  [ProviderInstanceId.make("pi")]: {
                    driver: ProviderDriverKind.make("pi"),
                    enabled: true,
                  },
                  [ProviderInstanceId.make("acpRegistry")]: {
                    driver: ProviderDriverKind.make("acpRegistry"),
                    enabled: true,
                  },
                  [antigravityInstanceId]: {
                    driver: ProviderDriverKind.make("antigravity"),
                    enabled: true,
                  },
                  [projectDisabledInstanceId]: { driver: ProviderDriverKind.make("codex") },
                },
                projectSettingsOverrides: {
                  [projectId]: {
                    providerInstances: { [projectDisabledInstanceId]: { enabled: false } },
                  },
                },
              },
              wrapProviderRegistry: (real) =>
                ProviderRegistry.ProviderRegistry.of({
                  ...real,
                  getProviders: Effect.sync(() => providers),
                }),
              adapterInstanceIds: [
                codexInstanceId,
                projectDisabledInstanceId,
                ProviderInstanceId.make("claudeAgent"),
                ProviderInstanceId.make("pi"),
                ProviderInstanceId.make("acpRegistry"),
                antigravityInstanceId,
                disabledAntigravityInstanceId,
              ],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  getThreadRecords: () => Effect.succeed(parentProjection([])),
                }),
            }),
          ),
        );
      }),
  );

  describe("listed models", () => {
    const opencodeInstanceId = ProviderInstanceId.make("opencode");
    const model = (slug: string, extra: Partial<ServerProvider["models"][number]> = {}) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
      ...extra,
    });
    const opencodeSlugs = Array.from(
      { length: 12 },
      (_, index) => `oc/m${String(index + 1).padStart(2, "0")}`,
    );
    const catalog: ReadonlyArray<ServerProvider> = [
      {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
        displayName: "Codex",
        models: [
          model("gpt-6", {
            name: "Sol",
            capabilities: {
              optionDescriptors: [
                {
                  id: "effort",
                  label: "Reasoning",
                  description: "How hard the model thinks.",
                  type: "select",
                  options: [
                    { id: "low", label: "Low", description: "Fast." },
                    { id: "high", label: "High", isDefault: true },
                    { id: "ultrathink", label: "Ultrathink" },
                  ],
                  promptInjectedValues: ["ultrathink"],
                },
                { id: "fastMode", label: "Fast", type: "boolean" },
                {
                  id: "agent",
                  label: "Agent",
                  type: "select",
                  options: [{ id: "build", label: "Build" }],
                  currentValue: "build",
                },
              ],
            },
          }),
          model("gpt-5", { name: "Code Legacy", isLegacy: true }),
          model("gpt-4", { isLegacy: true }),
          model("gpt-3", { name: "GPT-3", isLegacy: true }),
          model("my-alpha", { isCustom: true }),
        ],
      },
      {
        ...providerSnapshot({
          instanceId: opencodeInstanceId,
          driver: ProviderDriverKind.make("opencode"),
        }),
        models: [
          ...opencodeSlugs.map((slug) =>
            model(slug, {
              isLegacy: slug === "oc/m03",
              ...(slug === "oc/m10" ? { aliases: ["oc/m10-previous"] } : {}),
            }),
          ),
          model("oc-custom", { isCustom: true }),
        ],
      },
    ];

    const capabilitiesWith = (search?: string, providers = catalog) =>
      Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.capabilities(scope, search === undefined ? {} : { search });
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            settings: {
              favorites: [
                { provider: codexInstanceId, model: "gpt-4" },
                { provider: opencodeInstanceId, model: "oc/m10-previous" },
              ],
              providerModelPreferences: {
                [opencodeInstanceId]: { hiddenModels: ["oc/m02"], modelOrder: ["oc/m12"] },
              },
            },
            providers,
            adapterInstanceIds: [codexInstanceId, opencodeInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: () =>
                  Effect.succeed(
                    parentProjection([], { instanceId: codexInstanceId, model: "gpt-3" }),
                  ),
              }),
          }),
        ),
      );

    const listing = (capabilities: OrchestratorMcpCapabilitiesResult) =>
      capabilities.providers.map((provider) => ({
        id: provider.providerInstanceId,
        models: provider.models.map((entry) => entry.id),
        omitted: provider.omittedModels ?? 0,
      }));

    it.effect(
      "skips legacy models, lists the first 8 of large catalogs, and keeps pinned models",
      () =>
        Effect.gen(function* () {
          assert.deepEqual(listing(yield* capabilitiesWith()), [
            // gpt-4 is a favorite and gpt-3 is the caller's model; legacy gpt-5 is left out.
            { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
            {
              id: opencodeInstanceId,
              models: [
                "oc/m12",
                "oc/m01",
                "oc/m04",
                "oc/m05",
                "oc/m06",
                "oc/m07",
                "oc/m08",
                "oc/m09",
                "oc/m10",
                "oc-custom",
              ],
              omitted: 2,
            },
          ]);
        }),
    );

    it.effect("search matches every word and caps each provider's matches", () =>
      Effect.gen(function* () {
        assert.deepEqual(listing(yield* capabilitiesWith("GPT 5")), [
          { id: codexInstanceId, models: ["gpt-5"], omitted: 0 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        const opencode = listing(yield* capabilitiesWith("oc/m"))[1];
        assert.deepEqual(opencode, {
          id: opencodeInstanceId,
          models: ["oc/m12", "oc/m01", "oc/m03", "oc/m04", "oc/m05", "oc/m06", "oc/m07", "oc/m08"],
          omitted: 3,
        });
        // A word naming the provider matches all its models, so legacy ones stay out.
        assert.deepEqual(listing(yield* capabilitiesWith("Codex")), [
          { id: codexInstanceId, models: ["gpt-6", "gpt-4", "gpt-3", "my-alpha"], omitted: 1 },
          { id: opencodeInstanceId, models: [], omitted: 0 },
        ]);
        assert.deepEqual(listing(yield* capabilitiesWith(" ")), listing(yield* capabilitiesWith()));
        for (const search of ["code", "codex code", "  CODE  "]) {
          assert.deepEqual(listing(yield* capabilitiesWith(search))[0], {
            id: codexInstanceId,
            models: ["gpt-5"],
            omitted: 0,
          });
        }
        assert.deepEqual(
          listing(yield* capabilitiesWith("open"))[1],
          listing(yield* capabilitiesWith())[1],
        );
        assert.deepEqual(listing(yield* capabilitiesWith("codex gpt 5"))[0], {
          id: codexInstanceId,
          models: ["gpt-5"],
          omitted: 0,
        });
      }),
    );

    it.effect("search matches accents written precomposed or with combining marks", () =>
      Effect.gen(function* () {
        // The name is decomposed (NFD); searches arrive in either form, or as an unaccented prefix.
        const [codex, opencode] = catalog;
        const providers = [
          { ...codex!, models: [...codex!.models, model("gpt-7", { name: "Cafe\u0301" })] },
          opencode!,
        ];
        for (const search of ["cafe", "caf\u00e9", "CAFE\u0301"]) {
          assert.deepEqual(listing(yield* capabilitiesWith(search, providers))[0], {
            id: codexInstanceId,
            models: ["gpt-7"],
            omitted: 0,
          });
        }
      }),
    );

    it.effect("describes models by id, distinct label, and option values", () =>
      Effect.gen(function* () {
        const codex = (yield* capabilitiesWith()).providers[0];
        assert.deepEqual(codex?.models.slice(0, 4), [
          {
            id: "gpt-6",
            label: "Sol",
            options: [
              { id: "effort", values: ["low", "high"], default: "high" },
              { id: "fastMode", values: [false, true] },
              { id: "agent", values: ["build"], default: "build" },
            ],
          },
          { id: "gpt-4", favorite: true },
          { id: "gpt-3" },
          { id: "my-alpha" },
        ]);
      }),
    );
  });

  it.effect.each(["already advertised", "newly advertised", "still unavailable"] as const)(
    "rechecks a delegated model that is %s",
    (availability) =>
      Effect.gen(function* () {
        const museInstanceId = ProviderInstanceId.make("muse");
        const model = "muse-wonder-1.0";
        const provider = (advertisedModel: string) =>
          providerSnapshot({
            instanceId: museInstanceId,
            driver: ProviderDriverKind.make("muse"),
            model: advertisedModel,
          });
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const refreshedInstances: Array<ProviderInstanceId> = [];
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          childThreadId,
          providerInstanceId: museInstanceId,
          driver: ProviderDriverKind.make("muse"),
          model,
          status: "running",
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegation = service.delegateTask(scope, {
            task: "Review the change.",
            target: { providerInstanceId: museInstanceId, model },
            mode: "async",
            clientRequestId: availability,
          });
          if (availability === "still unavailable") {
            const error = yield* delegation.pipe(Effect.flip);
            assert.equal(error.code, "model_unavailable");
            assert.deepEqual(commands, []);
          } else {
            const result = yield* delegation;
            assert.equal(result.model, model);
            assert.equal(commands.length, 1);
            assert.deepEqual((commands[0] as { modelSelection: unknown }).modelSelection, {
              instanceId: museInstanceId,
              model,
            });
          }
          assert.deepEqual(
            refreshedInstances,
            availability === "already advertised" ? [] : [museInstanceId],
          );
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                provider(availability === "already advertised" ? model : "muse-spark-1.3"),
              ],
              wrapProviderRegistry: (real) =>
                ProviderRegistry.ProviderRegistry.of({
                  ...real,
                  refreshInstance: (instanceId) =>
                    Effect.sync(() => {
                      refreshedInstances.push(instanceId);
                      return [
                        provider(availability === "still unavailable" ? "muse-spark-1.3" : model),
                      ];
                    }),
                }),
              adapterInstanceIds: [museInstanceId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId
                        ? parentProjection(commands.length > 0 ? [task] : [])
                        : {
                            ...childProjection,
                            thread: {
                              ...childProjection.thread,
                              providerInstanceId: museInstanceId,
                              modelSelection: { instanceId: museInstanceId, model },
                            },
                          },
                    ),
                  dispatch: (command) =>
                    Effect.sync(() => {
                      commands.push(command);
                      return {
                        sequence: 1,
                        storedEvents: [subagentUpdatedEvent(1, task)],
                      };
                    }),
                }),
            }),
          ),
        );
      }),
  );

  it.effect("re-probes a signed-out provider before reporting it unable to run a child task", () =>
    Effect.gen(function* () {
      const piInstanceId = ProviderInstanceId.make("pi");
      const pi = providerSnapshot({
        instanceId: piInstanceId,
        driver: ProviderDriverKind.make("pi"),
        model: "pi-model",
      });
      const codex = providerSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        model: "gpt-5.4",
      });
      let providers: ReadonlyArray<ServerProvider> = [
        codex,
        { ...pi, status: "warning", auth: { status: "unauthenticated" } },
      ];
      const refreshedInstances: Array<ProviderInstanceId> = [];
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const capabilities = yield* service.capabilities(scope);
        const entry = capabilities.providers.find(
          (provider) => provider.providerInstanceId === piInstanceId,
        );
        assert.equal(entry?.canRunChildTask, true);
        assert.deepEqual(refreshedInstances, [piInstanceId]);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            settings: {
              providerInstances: {
                [piInstanceId]: { driver: ProviderDriverKind.make("pi"), enabled: true },
              },
            },
            wrapProviderRegistry: (real) =>
              ProviderRegistry.ProviderRegistry.of({
                ...real,
                getProviders: Effect.sync(() => providers),
                refreshInstance: (instanceId) =>
                  Effect.sync(() => {
                    refreshedInstances.push(instanceId);
                    providers = [codex, pi];
                    return providers;
                  }),
              }),
            adapterInstanceIds: [codexInstanceId, piInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadRecords: () => Effect.succeed(parentProjection([])),
              }),
          }),
        ),
      );
    }),
  );

  // docs/user/multi-repo-projects.md: each repository branches from the thread's base branch.
  it.effect(
    "starts a worktree child of a multi-repository project from the parent task folder's branch",
    () =>
      Effect.gen(function* () {
        // The parent works in its task folder on its own branch; the project folder is not a repository.
        const workspaceRoot = "/work/several-repos";
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          childThreadId,
          providerInstanceId: codexInstanceId,
          model: "gpt-5.4",
          status: "running",
        });
        const notARepository = (cwd: string) =>
          new GitCommandError({
            operation: "GitVcsDriver.resolveCommit",
            command: "git rev-parse --verify HEAD^{commit}",
            cwd,
            detail: "fatal: not a git repository (or any of the parent directories): .git",
          });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service
            .delegateTask(scope, {
              task: "Add a line to a/README.md.",
              isolation: "worktree",
              mode: "async",
              clientRequestId: "worktree-several-repos-parent-branch",
            })
            .pipe(Effect.result);
          assert.isTrue(
            Result.isSuccess(result),
            `worktree isolation was refused: ${Result.isFailure(result) ? result.failure.message : ""}`,
          );
          assert.deepInclude((commands[0] as { workspaceStrategy?: object }).workspaceStrategy, {
            baseRef: "feature/parent",
            repositories: [{ path: `${workspaceRoot}/a` }],
          });
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                providerSnapshot({
                  instanceId: codexInstanceId,
                  driver: ProviderDriverKind.make("codex"),
                  model: "gpt-5.4",
                }),
              ],
              adapterInstanceIds: [codexInstanceId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId
                        ? (() => {
                            const parent = parentProjection(commands.length > 0 ? [task] : []);
                            return {
                              ...parent,
                              thread: {
                                ...parent.thread,
                                worktreePath: "/work/task-folders/parent/several-repos",
                                branch: "feature/parent",
                              },
                            };
                          })()
                        : childProjection,
                    ),
                  dispatch: (command) =>
                    Effect.sync(() => {
                      commands.push(command);
                      return {
                        sequence: 1,
                        storedEvents: [subagentUpdatedEvent(1, task)],
                      };
                    }),
                }),
              wrapProjects: (real) =>
                ProjectService.ProjectService.of({
                  ...real,
                  getById: () =>
                    Effect.succeedSome(
                      makeProject({ id: projectId, title: "parent", workspaceRoot }),
                    ),
                }),
              wrapThreadLaunch: (real) =>
                ThreadLaunchService.ThreadLaunchService.of({
                  ...real,
                  isNonGitProject: () => Effect.succeed(true),
                  childWorktreeRepositories: () => Effect.succeed([{ path: `${workspaceRoot}/a` }]),
                }),
              wrapGit: (real) =>
                GitVcsDriver.GitVcsDriver.of({
                  ...real,
                  resolveCommit: ({ cwd }) => Effect.fail(notARepository(cwd)),
                }),
            }),
          ),
        );
      }),
  );

  // docs/user/multi-repo-projects.md: each repository starts from the thread's base branch
  // where it has one, so the child's launch has to carry the parent's branch, not only its commit.
  it.effect(
    "names the parent's branch as a worktree child's base so other repositories can match it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const workspaceRoot = yield* fileSystem.realPath(
            yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-mcp-delegate-base-" }),
          );
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "delegate@example.test"],
            ["config", "user.name", "Delegate"],
            ["commit", "--allow-empty", "-m", "main"],
            ["checkout", "-b", "release"],
            ["commit", "--allow-empty", "-m", "release"],
          ]) {
            yield* git.execute({ operation: "delegate-base-test", cwd: workspaceRoot, args });
          }
          const commands: Array<OrchestrationV2ServerCommand> = [];
          const task = makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            providerInstanceId: codexInstanceId,
            model: "gpt-5.4",
            status: "running",
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            yield* service.delegateTask(scope, {
              task: "Change a and b together.",
              isolation: "worktree",
              mode: "async",
              clientRequestId: "worktree-parent-branch",
            });
            const workspaceStrategy = (commands[0] as { workspaceStrategy?: unknown })
              .workspaceStrategy;
            assert.include(
              JSON.stringify(workspaceStrategy),
              "release",
              "the child's workspace names only the parent's commit, so other repositories fall back to their default branch",
            );
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                providers: [
                  providerSnapshot({
                    instanceId: codexInstanceId,
                    driver: ProviderDriverKind.make("codex"),
                    model: "gpt-5.4",
                  }),
                ],
                adapterInstanceIds: [codexInstanceId],
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed(false),
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? (() => {
                              const parent = parentProjection(commands.length > 0 ? [task] : []);
                              return {
                                ...parent,
                                thread: { ...parent.thread, worktreePath: null, branch: "release" },
                              };
                            })()
                          : childProjection,
                      ),
                    dispatch: (command) =>
                      Effect.sync(() => {
                        commands.push(command);
                        return {
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, task)],
                        };
                      }),
                  }),
                wrapProjects: (real) =>
                  ProjectService.ProjectService.of({
                    ...real,
                    getById: () =>
                      Effect.succeedSome(
                        makeProject({ id: projectId, title: "parent", workspaceRoot }),
                      ),
                  }),
                wrapThreadLaunch: (real) =>
                  ThreadLaunchService.ThreadLaunchService.of({
                    ...real,
                    isNonGitProject: () => Effect.succeed(false),
                    childWorktreeRepositories: () => Effect.undefined,
                  }),
              }),
            ),
          );
        }),
      ),
  );

  // Past TASK_FOLDER_DEFAULT_REPOSITORIES_MAX the launch's default selection takes none,
  // and delegate_task cannot name repositories, so a Git-root project must pass them itself.
  it.effect(
    "a worktree child of a Git-root project with more than 8 nested repositories gets them",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const workspaceRoot = yield* fileSystem.realPath(
            yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-mcp-delegate-nested-" }),
          );
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "delegate@example.test"],
            ["config", "user.name", "Delegate"],
            ["commit", "--allow-empty", "-m", "root"],
          ]) {
            yield* git.execute({ operation: "delegate-nested-test", cwd: workspaceRoot, args });
          }
          const nested = Array.from({ length: 9 }, (_, index) => ({
            path: `${workspaceRoot}/nested${index + 1}`,
          }));
          const commands: Array<OrchestrationV2ServerCommand> = [];
          const task = makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            providerInstanceId: codexInstanceId,
            model: "gpt-5.4",
            status: "running",
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const result = yield* service
              .delegateTask(scope, {
                task: "List your folder.",
                isolation: "worktree",
                mode: "async",
                clientRequestId: "worktree-git-root-many-nested",
              })
              .pipe(Effect.result);
            // Refusing with a reason is also acceptable; launching silently without them is not.
            if (Result.isFailure(result)) return;
            const workspaceStrategy = (commands[0] as { workspaceStrategy?: object })
              .workspaceStrategy;
            assert.deepInclude(
              workspaceStrategy,
              { repositories: nested, discoveredOptional: true },
              `the child launched without the project's nested repositories: ${JSON.stringify(workspaceStrategy)}`,
            );
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                providers: [
                  providerSnapshot({
                    instanceId: codexInstanceId,
                    driver: ProviderDriverKind.make("codex"),
                    model: "gpt-5.4",
                  }),
                ],
                adapterInstanceIds: [codexInstanceId],
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed(false),
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? (() => {
                              const parent = parentProjection(commands.length > 0 ? [task] : []);
                              return {
                                ...parent,
                                thread: { ...parent.thread, worktreePath: null, branch: "main" },
                              };
                            })()
                          : childProjection,
                      ),
                    dispatch: (command) =>
                      Effect.sync(() => {
                        commands.push(command);
                        return {
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, task)],
                        };
                      }),
                  }),
                wrapProjects: (real) =>
                  ProjectService.ProjectService.of({
                    ...real,
                    getById: () =>
                      Effect.succeedSome(
                        makeProject({ id: projectId, title: "parent", workspaceRoot }),
                      ),
                  }),
                wrapThreadLaunch: (real) =>
                  ThreadLaunchService.ThreadLaunchService.of({
                    ...real,
                    isNonGitProject: () => Effect.succeed(false),
                    // What the project's task-folder plan offers for its 9 tracked repositories.
                    childWorktreeRepositories: () => Effect.succeed(nested),
                  }),
              }),
            ),
          );
        }),
      ),
  );

  it.effect.each([
    {
      name: "the owner's personal bot can target a local project",
      native: true,
      asker: "owner",
      project: true,
    },
    {
      name: "another asker cannot target a local project",
      native: true,
      asker: "slack",
      project: true,
    },
    {
      name: "a team bot cannot target a local project",
      native: true,
      asker: "owner",
      project: true,
      team: true,
    },
    { name: "a Claude-like helper runs as the bot's own thread", native: true, asker: "owner" },
    { name: "the owner may use an unfenced provider", native: false, asker: "owner" },
    {
      name: "a team bot cannot delegate unfenced even for its owner",
      native: false,
      asker: "owner",
      team: true,
    },
    { name: "another asker may not use an unfenced provider", native: false, asker: "slack" },
    { name: "a bot's helper may not delegate again", native: true, asker: "owner", nested: true },
  ] as const)("bot delegate_task: $name", ({ native, asker, ...rest }) =>
    Effect.gen(function* () {
      const project = "project" in rest && rest.project;
      const otherProjectId = ProjectId.make("project:other");
      const nested = "nested" in rest && rest.nested;
      const team = "team" in rest && rest.team;
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const task = makeSubagent({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Summarize the diff.",
        title: null,
        model: "gpt-5.4",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      });
      let delegated = false;
      const botParent = () => {
        const projection = parentProjection(delegated ? [task] : []);
        return {
          ...projection,
          thread: {
            ...projection.thread,
            lineage: {
              parentThreadId: nested ? ThreadId.make("thread:bot-root") : null,
              relationshipToParent: nested ? "subagent" : null,
              rootThreadId: parentThreadId,
            },
          },
        } as unknown as OrchestrationV2ThreadProjection;
      };
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        SqlitePersistence.layerMemory,
        // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? botParent() : childProjection),
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          assertProviderInstanceEnabled: () => Effect.void,
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(Effect.sync(() => void (delegated = true))),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never),
            ),
        }),
        // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
        Layer.mock(BotThreads.BotThreads)({
          forThread: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? {
                    botId: BotId.make("bot-helper"),
                    name: "Helper",
                    brainPath: "/bots/helper",
                    kind: team ? ("team" as const) : ("personal" as const),
                    enabled: true,
                    toolPolicy: { mcpServers: [], allow: ["*"], deny: [] },
                    instructions: "",
                    rulesRev: 0,
                    runtimeMode: "approval-required" as const,
                  }
                : undefined,
            ),
          askerForMessage: () =>
            Effect.succeed(
              asker === "owner"
                ? BotThreads.T3_OWNER_ASKER
                : { channel: "slack", id: "U1", displayName: "Someone" },
            ),
        }),
        ProviderRegistryMock.layer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            list: () => Effect.succeed([codexInstanceId]),
            get: (instanceId) =>
              Effect.succeed({
                instanceId,
                getCapabilities: () =>
                  Effect.succeed({ toolPolicy: { enforcement: native ? "native" : "none" } }),
              } as unknown as ProviderAdapter.ProviderAdapter["Service"]),
          }),
        ),
        // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            id === otherProjectId
              ? Effect.succeedSome({ id, title: "Code", workspaceRoot: "/work/code" } as Project)
              : id === projectId
                ? Effect.succeedSome({
                    id,
                    title: "Workspace",
                    workspaceRoot: "/work/workspace",
                    deletedAt: null,
                  } as Project)
                : Effect.succeedNone,
        }),
        // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
        Layer.mock(SecretRequests.SecretRequests)({}),
        // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ServerSettings.layerTest(),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const sql = yield* SqlClient.SqlClient;
        const result = yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            mode: "async",
            clientRequestId: "bot-delegate-1",
            ...(project ? { target: { projectId: otherProjectId } } : {}),
          })
          .pipe(Effect.result);
        const commands = yield* Ref.get(dispatched);
        const fenced = yield* sql<{ readonly thread_id: string; readonly channel: string }>`
          SELECT thread_id, channel FROM bot_conversation
        `;
        const turns = yield* sql<{ readonly message_id: string }>`SELECT message_id FROM bot_turn`;
        if (nested || ((!native || project) && (team || asker !== "owner"))) {
          assert.isTrue(Result.isFailure(result));
          if (Result.isFailure(result)) assert.equal(result.failure.code, "capability_denied");
          assert.lengthOf(commands, 0);
          assert.lengthOf(fenced, 0);
          return;
        }
        assert.isTrue(Result.isSuccess(result));
        assert.lengthOf(commands, 1);
        // The parent here is full-access; a bot's helper never runs above approval-required.
        assert.deepInclude(commands[0], {
          type: project ? "delegated_task.project.request" : "delegated_task.request",
          ...(project ? { projectId: otherProjectId } : {}),
          completionWake: "always",
          parentThreadId,
          runtimeMode: "approval-required",
        });
        const commandId = commands[0]?.commandId;
        assert.isDefined(commandId);
        const child = IdAllocator.derive.delegatedTaskThread({ commandId: commandId! });
        assert.deepEqual(fenced, [{ thread_id: child, channel: "delegate" }]);
        assert.deepEqual(turns, [
          { message_id: IdAllocator.derive.delegatedTaskMessage({ commandId: commandId! }) },
        ]);
      }).pipe(
        Effect.provide(
          Layer.fresh(layerOrchestratorService.pipe(Layer.provideMerge(layerDependencies))),
        ),
      );
    }),
  );

  it.effect(
    "bot delegate_task enforces sibling/guest/disabled boundaries, excludes brain and archived projects, and preserves personal bot parent without brainPath",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const otherProjectId = ProjectId.make("project:code");
          const botsRootProjectId = ProjectId.make("project:bots-root");
          const otherBrainProjectId = ProjectId.make("project:other-brain");
          const builtinBrainProjectId = ProjectId.make("project:builtin-brain");
          const archivedProjectId = ProjectId.make("project:archived");
          const deletedProjectId = ProjectId.make("project:deleted");
          const remoteEnvId = EnvironmentId.make("env:remote-box");
          const configLayer = ServerConfig.layerTest(process.cwd(), {
            prefix: "t3-bot-delegate-boundaries-",
          }).pipe(Layer.provide(NodeServices.layer));
          const configCtx = yield* Layer.build(configLayer);
          const baseDir = configCtx.mapUnsafe.get(ServerConfig.ServerConfig.key) as {
            readonly baseDir: string;
          };
          const projectMap = new Map<ProjectId, Project>([
            [
              projectId,
              {
                id: projectId,
                title: "Bots",
                workspaceRoot: `${baseDir.baseDir}/bots`,
                deletedAt: null,
              } as Project,
            ],
            [
              otherProjectId,
              {
                id: otherProjectId,
                title: "Code",
                workspaceRoot: "/work/code",
                deletedAt: null,
              } as Project,
            ],
            [
              botsRootProjectId,
              {
                id: botsRootProjectId,
                title: "Bots Root",
                workspaceRoot: `${baseDir.baseDir}/bots`,
                deletedAt: null,
              } as Project,
            ],
            [
              otherBrainProjectId,
              {
                id: otherBrainProjectId,
                title: "Other Bot Brain",
                workspaceRoot: `${baseDir.baseDir}/bots/other-bot`,
                deletedAt: null,
              } as Project,
            ],
            [
              builtinBrainProjectId,
              {
                id: builtinBrainProjectId,
                title: "Built-in Brain",
                workspaceRoot: "/Users/owner/.trucode/bots/another",
                deletedAt: null,
              } as Project,
            ],
            [
              archivedProjectId,
              {
                id: archivedProjectId,
                title: "Archived",
                workspaceRoot: "/work/archived",
                archivedAt: "2026-10-01T00:00:00.000Z",
                deletedAt: null,
              } as Project,
            ],
            [
              deletedProjectId,
              {
                id: deletedProjectId,
                title: "Deleted",
                workspaceRoot: "/work/deleted",
                deletedAt: "2026-10-01T00:00:00.000Z",
              } as Project,
            ],
          ]);

          const runCase = (options: {
            readonly asker: BotAsker;
            readonly target?: {
              readonly projectId?: ProjectId;
              readonly environmentId?: EnvironmentId;
            };
            readonly enabled?: boolean;
            readonly allow?: ReadonlyArray<string>;
            readonly brainPath?: string;
            readonly native?: boolean;
          }) =>
            Effect.gen(function* () {
              const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
              const remoteCalls = yield* Ref.make(0);
              const task = makeSubagent({
                id: taskId,
                threadId: parentThreadId,
                runId: parentRunId,
                parentNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: codexInstanceId,
                providerThreadId: null,
                childThreadId,
                nativeTaskRef: null,
                prompt: "Work on repo.",
                title: null,
                model: "gpt-5.4",
                status: "running",
                result: null,
                startedAt: null,
                completedAt: null,
              });
              let delegated = false;
              const botParent = () => {
                const projection = parentProjection(delegated ? [task] : []);
                return {
                  ...projection,
                  thread: {
                    ...projection.thread,
                    lineage: {
                      parentThreadId: null,
                      relationshipToParent: null,
                      rootThreadId: parentThreadId,
                    },
                  },
                } as unknown as OrchestrationV2ThreadProjection;
              };
              const deps = Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                SqlitePersistence.layerMemory,
                Layer.succeedContext(configCtx),
                // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  hasReceipt: () => Effect.succeed(false),
                  getThreadRecords: (threadId) =>
                    Effect.succeed(threadId === parentThreadId ? botParent() : childProjection),
                  isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                  assertProviderInstanceEnabled: () => Effect.void,
                  dispatch: (command) =>
                    Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                      Effect.andThen(Effect.sync(() => void (delegated = true))),
                      Effect.as({
                        sequence: 1,
                        storedEvents: [
                          {
                            sequence: 1,
                            commandId: null,
                            event: { type: "subagent.updated", payload: task },
                          },
                        ],
                      } as never),
                    ),
                }),
                // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
                Layer.mock(BotThreads.BotThreads)({
                  forThread: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId
                        ? {
                            botId: BotId.make("bot-sevro"),
                            name: "Sevro",
                            ...(options.brainPath === undefined
                              ? {}
                              : { brainPath: options.brainPath }),
                            kind: "personal" as const,
                            enabled: options.enabled ?? true,
                            toolPolicy: {
                              mcpServers: [],
                              allow: [...(options.allow ?? ["*"])],
                              deny: [],
                            },
                            instructions: "",
                            rulesRev: 0,
                            runtimeMode: "approval-required" as const,
                          }
                        : undefined,
                    ),
                  askerForMessage: () => Effect.succeed(options.asker),
                }),
                ProviderRegistryMock.layer([
                  providerSnapshot({
                    instanceId: codexInstanceId,
                    driver: ProviderDriverKind.make("codex"),
                    model: "gpt-5.4",
                  }),
                ]),
                Layer.succeed(
                  ProviderAdapterRegistry.ProviderAdapterRegistryV2,
                  ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
                    list: () => Effect.succeed([codexInstanceId]),
                    get: (instanceId) =>
                      Effect.succeed({
                        instanceId,
                        getCapabilities: () =>
                          Effect.succeed({
                            toolPolicy: {
                              enforcement: (options.native ?? true) ? "native" : "none",
                            },
                          }),
                      } as unknown as ProviderAdapter.ProviderAdapter["Service"]),
                  }),
                ),
                // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
                Layer.mock(ProjectService.ProjectService)({
                  getById: (id) => Effect.succeed(Option.fromNullishOr(projectMap.get(id))),
                }),
                // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
                Layer.mock(SecretRequests.SecretRequests)({}),
                // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
                Layer.mock(RemoteDelegation.RemoteDelegation)({
                  delegate: () =>
                    Ref.update(remoteCalls, (count) => count + 1).pipe(Effect.as({ taskId })),
                }),
                // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
                Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
                ServerSettings.layerTest(),
              );
              return yield* Effect.gen(function* () {
                const service = yield* OrchestratorMcpService.OrchestratorMcpService;
                const result = yield* service
                  .delegateTask(scope, {
                    task: "Work on repo.",
                    mode: "async",
                    clientRequestId: "bot-boundary-1",
                    ...(options.target === undefined ? {} : { target: options.target }),
                  })
                  .pipe(Effect.result);
                return {
                  result,
                  commands: yield* Ref.get(dispatched),
                  remoteCalls: yield* Ref.get(remoteCalls),
                };
              }).pipe(
                Effect.provide(
                  Layer.fresh(layerOrchestratorService.pipe(Layer.provideMerge(deps))),
                ),
              );
            });

          // Even an owner-rooted sibling bot cannot cross-project, go remote, or run unfenced.
          const ownerRootedSibling: BotAsker = {
            channel: BotThreads.BOT_CHANNEL,
            id: BotThreads.formatBotAskerId("bot-other", 1),
            displayName: "Sibling Bot",
            ownerRooted: true,
          };
          for (const target of [
            { projectId: otherProjectId },
            { environmentId: remoteEnvId },
          ] as const) {
            const denied = yield* runCase({ asker: ownerRootedSibling, target });
            assert.isTrue(Result.isFailure(denied.result));
            if (Result.isFailure(denied.result)) {
              assert.equal(denied.result.failure.code, "capability_denied");
              assert.notInclude(denied.result.failure.message, "provider cannot limit");
            }
            assert.lengthOf(denied.commands, 0);
            assert.equal(denied.remoteCalls, 0);
          }
          const unfencedSibling = yield* runCase({ asker: ownerRootedSibling, native: false });
          assert.isTrue(Result.isFailure(unfencedSibling.result));
          if (Result.isFailure(unfencedSibling.result)) {
            assert.equal(unfencedSibling.result.failure.code, "capability_denied");
          }

          // Disabled bot and policy-denied delegate_task are refused.
          const disabled = yield* runCase({ asker: BotThreads.T3_OWNER_ASKER, enabled: false });
          assert.isTrue(Result.isFailure(disabled.result));
          if (Result.isFailure(disabled.result)) {
            assert.equal(disabled.result.failure.code, "capability_denied");
          }
          const policyDenied = yield* runCase({
            asker: BotThreads.T3_OWNER_ASKER,
            allow: ["Read"],
          });
          assert.isTrue(Result.isFailure(policyDenied.result));
          if (Result.isFailure(policyDenied.result)) {
            assert.equal(policyDenied.result.failure.code, "capability_denied");
          }

          // Verified Relay owner DM works cross-project even when the personal bot has no brainPath.
          const relayOwner = yield* runCase({
            asker: {
              channel: TEAM_RELAY_BOT_CHANNEL,
              id: "person-owner",
              displayName: "Owner",
              verifiedOwnerDm: true,
            },
            target: { projectId: otherProjectId },
          });
          assert.isTrue(Result.isSuccess(relayOwner.result));
          assert.lengthOf(relayOwner.commands, 1);
          assert.deepInclude(relayOwner.commands[0], {
            type: "delegated_task.project.request",
            projectId: otherProjectId,
            parentThreadId,
            runtimeMode: "approval-required",
          });

          // Brain projects (local root, child brain, built-in path, or explicit own brain project) are denied.
          for (const brainTarget of [
            botsRootProjectId,
            otherBrainProjectId,
            builtinBrainProjectId,
            projectId,
          ]) {
            const brainDenied = yield* runCase({
              asker: BotThreads.T3_OWNER_ASKER,
              brainPath: `${baseDir.baseDir}/bots/sevro`,
              target: { projectId: brainTarget },
            });
            assert.isTrue(Result.isFailure(brainDenied.result));
            if (Result.isFailure(brainDenied.result)) {
              assert.equal(brainDenied.result.failure.code, "capability_denied");
              assert.include(brainDenied.result.failure.message.toLowerCase(), "brain");
            }
            assert.lengthOf(brainDenied.commands, 0);
          }

          // Archived and deleted projects are refused as invalid targets.
          for (const inactiveTarget of [archivedProjectId, deletedProjectId]) {
            const inactive = yield* runCase({
              asker: BotThreads.T3_OWNER_ASKER,
              target: { projectId: inactiveTarget },
            });
            assert.isTrue(Result.isFailure(inactive.result));
            if (Result.isFailure(inactive.result)) {
              assert.equal(inactive.result.failure.code, "invalid_request");
            }
            assert.lengthOf(inactive.commands, 0);
          }
        }),
      ),
  );

  it.effect("orchestrator_capabilities tells the truth about what a bot can delegate", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
        const codeProjectId = ProjectId.make("project:code");
        const conflictProjectId = ProjectId.make("project:conflict");
        const brainProjectId = ProjectId.make("project:brain");
        const archivedProjectId = ProjectId.make("project:archived");
        const configLayer = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-bot-capabilities-",
        }).pipe(Layer.provide(NodeServices.layer));
        const configCtx = yield* Layer.build(configLayer);
        const baseDir = configCtx.mapUnsafe.get(ServerConfig.ServerConfig.key) as {
          readonly baseDir: string;
        };
        const projectMap = new Map<ProjectId, Project>([
          [
            projectId,
            {
              id: projectId,
              title: "Workspace",
              workspaceRoot: "/work/workspace",
              deletedAt: null,
            } as Project,
          ],
          [
            codeProjectId,
            {
              id: codeProjectId,
              title: "Code",
              workspaceRoot: "/work/code",
              deletedAt: null,
            } as Project,
          ],
          [
            conflictProjectId,
            {
              id: conflictProjectId,
              title: "Conflict",
              workspaceRoot: "/work/conflict",
              deletedAt: null,
            } as Project,
          ],
          [
            brainProjectId,
            {
              id: brainProjectId,
              title: "Bots",
              workspaceRoot: `${baseDir.baseDir}/bots`,
              deletedAt: null,
            } as Project,
          ],
          [
            archivedProjectId,
            {
              id: archivedProjectId,
              title: "Archived",
              workspaceRoot: "/work/archived",
              archivedAt: "2026-10-01T00:00:00.000Z",
              deletedAt: null,
            } as Project,
          ],
        ]);

        const inspect = (options: {
          readonly kind?: "personal" | "team";
          readonly asker: BotAsker;
          readonly enabled?: boolean;
          readonly subagent?: boolean;
          readonly allow?: ReadonlyArray<string>;
          readonly targetProjectId?: ProjectId;
        }) => {
          const parentState = () => {
            const base = parentProjection([]);
            return {
              ...base,
              thread: {
                ...base.thread,
                lineage: {
                  parentThreadId: options.subagent ? ThreadId.make("thread:bot-root") : null,
                  relationshipToParent: options.subagent ? "subagent" : null,
                  rootThreadId: parentThreadId,
                },
              },
            } as unknown as OrchestrationV2ThreadProjection;
          };
          const deps = Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeedContext(configCtx),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadRecords: () => Effect.succeed(parentState()),
            }),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(BotThreads.BotThreads)({
              forThread: () =>
                Effect.succeed({
                  botId: BotId.make("bot-sevro"),
                  name: "Sevro",
                  kind: options.kind ?? "personal",
                  enabled: options.enabled ?? true,
                  toolPolicy: {
                    mcpServers: [],
                    allow: [...(options.allow ?? ["*"])],
                    deny: [],
                  },
                  instructions: "",
                  rulesRev: 0,
                  runtimeMode: "approval-required" as const,
                  gateway: {
                    name: "trusphere-gateway",
                    mcpUrl: "https://gateway.example.test/mcp",
                    tokenUrl: "https://gateway.example.test/token",
                    clientId: "client-1",
                    subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
                    extraParams: [],
                  },
                }),
              askerForMessage: () => Effect.succeed(options.asker),
            }),
            layerForkProviderRegistry([
              providerSnapshot({
                instanceId: claudeInstanceId,
                driver: ProviderDriverKind.make("claudeAgent"),
                model: "claude-sonnet-4-6",
              }),
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ]),
            Layer.succeed(
              ProviderAdapterRegistry.ProviderAdapterRegistryV2,
              ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
                list: () => Effect.succeed([claudeInstanceId, codexInstanceId]),
                get: (instanceId) =>
                  Effect.succeed({
                    instanceId,
                    getCapabilities: () =>
                      Effect.succeed({
                        toolPolicy: {
                          enforcement: instanceId === claudeInstanceId ? "native" : "none",
                        },
                      }),
                  } as unknown as ProviderAdapter.ProviderAdapter["Service"]),
              }),
            ),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(ProjectService.ProjectService)({
              getById: (id) => Effect.succeed(Option.fromNullishOr(projectMap.get(id))),
              workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
            }),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(SecretRequests.SecretRequests)({}),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(RemoteDelegation.RemoteDelegation)({}),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            ServerSettings.layerTest({
              providerInstances: {
                [claudeInstanceId]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  enabled: true,
                },
                [codexInstanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
              },
              projectSettingsOverrides: {
                [codeProjectId]: {
                  providerInstances: { [codexInstanceId]: { enabled: false } },
                },
                [conflictProjectId]: {
                  mcpServers: {
                    "trusphere-gateway": {
                      enabled: true,
                      transport: { type: "http", url: "https://other.example.test/mcp" },
                    },
                  },
                },
              },
            }),
          );
          return Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service
              .capabilities(
                scope,
                options.targetProjectId === undefined ? {} : { projectId: options.targetProjectId },
              )
              .pipe(Effect.result);
          }).pipe(
            Effect.provide(Layer.fresh(layerOrchestratorService.pipe(Layer.provideMerge(deps)))),
          );
        };

        // Owner of a personal bot can run both fenced and unfenced providers, at bot.runtimeMode.
        const ownerResult = yield* inspect({ asker: BotThreads.T3_OWNER_ASKER });
        assert.isTrue(Result.isSuccess(ownerResult));
        if (Result.isSuccess(ownerResult)) {
          const caps = ownerResult.success;
          assert.equal(caps.runtimeMode, "approval-required");
          assert.isTrue(caps.features.appOwnedSubagents);
          assert.isTrue(caps.features.batchThreadCreation);
          assert.isFalse(caps.features.scheduledTasks);
          assert.equal(caps.features.maxBatchThreads, 20);
          assert.isTrue(
            caps.providers.find((p) => p.providerInstanceId === claudeInstanceId)?.canRunChildTask,
          );
          assert.isTrue(
            caps.providers.find((p) => p.providerInstanceId === codexInstanceId)?.canRunChildTask,
          );
        }

        // Automated routines/proactive checks on a personal bot cannot create top-level Code threads.
        const automatedResult = yield* inspect({ asker: BotThreads.AUTOMATED_OWNER_ASKER });
        assert.isTrue(Result.isSuccess(automatedResult));
        if (Result.isSuccess(automatedResult)) {
          assert.isTrue(automatedResult.success.features.appOwnedSubagents);
          assert.isFalse(automatedResult.success.features.batchThreadCreation);
          assert.equal(automatedResult.success.features.maxBatchThreads, 0);
        }

        // Cross-project capabilities reflect destination project's provider disablement and gateway conflicts.
        const codeCaps = yield* inspect({
          asker: BotThreads.T3_OWNER_ASKER,
          targetProjectId: codeProjectId,
        });
        assert.isTrue(Result.isSuccess(codeCaps));
        if (Result.isSuccess(codeCaps)) {
          assert.isTrue(
            codeCaps.success.providers.find((p) => p.providerInstanceId === claudeInstanceId)
              ?.canRunChildTask,
          );
          assert.isFalse(
            codeCaps.success.providers.find((p) => p.providerInstanceId === codexInstanceId)
              ?.canRunChildTask,
          );
        }
        const conflictCaps = yield* inspect({
          asker: BotThreads.T3_OWNER_ASKER,
          targetProjectId: conflictProjectId,
        });
        assert.isTrue(Result.isSuccess(conflictCaps));
        if (Result.isSuccess(conflictCaps)) {
          assert.isFalse(conflictCaps.success.features.appOwnedSubagents);
          for (const provider of conflictCaps.success.providers) {
            assert.isFalse(provider.canRunChildTask);
            assert.include(provider.constraints.join(" "), "conflicts with the bot gateway");
          }
        }
        const brainCaps = yield* inspect({
          asker: BotThreads.T3_OWNER_ASKER,
          targetProjectId: brainProjectId,
        });
        assert.isTrue(Result.isFailure(brainCaps));
        if (Result.isFailure(brainCaps)) {
          assert.equal(brainCaps.failure.code, "capability_denied");
        }
        const archivedCaps = yield* inspect({
          asker: BotThreads.T3_OWNER_ASKER,
          targetProjectId: archivedProjectId,
        });
        assert.isTrue(Result.isFailure(archivedCaps));
        if (Result.isFailure(archivedCaps)) {
          assert.equal(archivedCaps.failure.code, "invalid_request");
        }

        // Guest, owner-rooted sibling bot, and team bot cannot run with unrestricted shell/file tools,
        // and with an isolated tool policy can only run natively fenced providers (never cross-project).
        const safeNonOwnerTools = [
          "WebSearch",
          "mcp__t3-code__orchestrator_capabilities",
          "mcp__t3-code__delegate_task",
          "mcp__t3-code__task_status",
          "mcp__t3-code__task_cancel",
        ];
        const restrictedCases = [
          {
            kind: "personal" as const,
            asker: { channel: "slack", id: "guest-1", displayName: "Guest" },
          },
          {
            kind: "personal" as const,
            asker: {
              channel: BotThreads.BOT_CHANNEL,
              id: BotThreads.formatBotAskerId("bot-other", 1),
              displayName: "Sibling",
              ownerRooted: true as const,
            },
          },
          { kind: "team" as const, asker: BotThreads.T3_OWNER_ASKER },
        ];
        for (const restricted of restrictedCases) {
          const unrestrictedCaps = yield* inspect(restricted);
          assert.isTrue(Result.isSuccess(unrestrictedCaps));
          if (Result.isSuccess(unrestrictedCaps)) {
            assert.isFalse(unrestrictedCaps.success.features.appOwnedSubagents);
            const claude = unrestrictedCaps.success.providers.find(
              (p) => p.providerInstanceId === claudeInstanceId,
            );
            const codex = unrestrictedCaps.success.providers.find(
              (p) => p.providerInstanceId === codexInstanceId,
            );
            assert.isFalse(claude?.canRunChildTask);
            assert.include((claude?.constraints ?? []).join(" "), "memory fencing");
            assert.isFalse(codex?.canRunChildTask);
            assert.include(codex?.constraints ?? [], BotThreads.UNFENCED_BOT_REFUSAL);
          }
          const isolatedCaps = yield* inspect({ ...restricted, allow: safeNonOwnerTools });
          assert.isTrue(Result.isSuccess(isolatedCaps));
          if (Result.isSuccess(isolatedCaps)) {
            const claude = isolatedCaps.success.providers.find(
              (p) => p.providerInstanceId === claudeInstanceId,
            );
            const codex = isolatedCaps.success.providers.find(
              (p) => p.providerInstanceId === codexInstanceId,
            );
            assert.isTrue(isolatedCaps.success.features.appOwnedSubagents);
            assert.isTrue(claude?.canRunChildTask);
            assert.isFalse(codex?.canRunChildTask);
            assert.isFalse(codex?.canRunCrossProviderChildTask);
            assert.include(codex?.constraints ?? [], BotThreads.UNFENCED_BOT_REFUSAL);
          }
          const crossDenied = yield* inspect({
            ...restricted,
            allow: safeNonOwnerTools,
            targetProjectId: codeProjectId,
          });
          assert.isTrue(Result.isFailure(crossDenied));
          if (Result.isFailure(crossDenied)) {
            assert.equal(crossDenied.failure.code, "capability_denied");
          }
        }

        // Disabled bot, helper subagent, and policy-denied delegate_task report no runnable child tasks.
        for (const blocked of [
          { asker: BotThreads.T3_OWNER_ASKER, enabled: false },
          { asker: BotThreads.T3_OWNER_ASKER, subagent: true },
          { asker: BotThreads.T3_OWNER_ASKER, allow: ["mcp__t3-code__orchestrator_capabilities"] },
        ]) {
          const blockedCaps = yield* inspect(blocked);
          assert.isTrue(Result.isSuccess(blockedCaps));
          if (Result.isSuccess(blockedCaps)) {
            assert.isFalse(blockedCaps.success.features.appOwnedSubagents);
            for (const provider of blockedCaps.success.providers) {
              assert.isFalse(provider.canRunChildTask);
              assert.isFalse(provider.canRunCrossProviderChildTask);
              assert.isNotEmpty(provider.constraints);
            }
          }
        }
      }),
    ),
  );

  it.effect(
    "bot helpers reject private brain cwds (implicit, same-project, symlinks, custom brainPath), isolate non-owners, keep safe projects available, and preserve non-bot sessions",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
          const configLayer = ServerConfig.layerTest(process.cwd(), {
            prefix: "t3-bot-brain-isolation-",
          }).pipe(Layer.provide(NodeServices.layer));
          const configCtx = yield* Layer.build(configLayer);
          const baseDir = (
            configCtx.mapUnsafe.get(ServerConfig.ServerConfig.key) as {
              readonly baseDir: string;
            }
          ).baseDir;
          const externalRoot = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-bot-brain-external-",
          });

          // Real filesystem fixtures: default bots root, descendant, custom brainPath, symlinks, and ordinary project.
          const botsRoot = `${baseDir}/bots`;
          const botBrainDir = `${botsRoot}/sevro-1234`;
          const botBrainNotes = `${botBrainDir}/notes`;
          const customBrainDir = `${externalRoot}/custom-brain/sevro`;
          const customBrainSub = `${customBrainDir}/journal`;
          const safeRepoDir = `${externalRoot}/safe-repo`;
          const linkToBotsRoot = `${externalRoot}/link-bots`;
          const linkToBotBrain = `${externalRoot}/link-sevro`;
          const linkToCustomBrain = `${externalRoot}/link-custom`;
          const danglingBrainLink = `${externalRoot}/dangling-brain`;
          const builtinBotsDir = `${externalRoot}/.trucode/bots/other-bot`;
          const linkToBuiltinBrain = `${externalRoot}/link-builtin-brain`;

          yield* fs.makeDirectory(botBrainNotes, { recursive: true });
          yield* fs.makeDirectory(customBrainSub, { recursive: true });
          yield* fs.makeDirectory(safeRepoDir, { recursive: true });
          yield* fs.makeDirectory(builtinBotsDir, { recursive: true });
          yield* fs.symlink(botsRoot, linkToBotsRoot);
          yield* fs.symlink(botBrainDir, linkToBotBrain);
          yield* fs.symlink(customBrainDir, linkToCustomBrain);
          yield* fs.symlink(`${botBrainDir}/future-subdir`, danglingBrainLink);
          yield* fs.symlink(builtinBotsDir, linkToBuiltinBrain);

          const botsProjectId = ProjectId.make("project:bots");
          const safeProjectId = ProjectId.make("project:safe-repo");
          const otherSafeProjectId = ProjectId.make("project:other-safe");
          const missingProjectId = ProjectId.make("project:missing");
          const customBrainProjectId = ProjectId.make("project:custom-brain");
          const customBrainSubProjectId = ProjectId.make("project:custom-brain-sub");
          const linkBotsProjectId = ProjectId.make("project:link-bots");
          const linkBrainSubProjectId = ProjectId.make("project:link-brain-future");
          const linkCustomProjectId = ProjectId.make("project:link-custom");
          const danglingLinkProjectId = ProjectId.make("project:dangling-brain");
          const linkBuiltinProjectId = ProjectId.make("project:link-builtin-brain");

          const projectMap = new Map<ProjectId, Project>([
            [
              botsProjectId,
              {
                id: botsProjectId,
                title: "Bots",
                workspaceRoot: botsRoot,
                deletedAt: null,
              } as Project,
            ],
            [
              safeProjectId,
              {
                id: safeProjectId,
                title: "Safe Repo",
                workspaceRoot: safeRepoDir,
                deletedAt: null,
              } as Project,
            ],
            [
              otherSafeProjectId,
              {
                id: otherSafeProjectId,
                title: "Other Safe",
                workspaceRoot: `${externalRoot}/other-safe`,
                deletedAt: null,
              } as Project,
            ],
            [
              customBrainProjectId,
              {
                id: customBrainProjectId,
                title: "Custom Brain",
                workspaceRoot: customBrainDir,
                deletedAt: null,
              } as Project,
            ],
            [
              customBrainSubProjectId,
              {
                id: customBrainSubProjectId,
                title: "Custom Brain Sub",
                workspaceRoot: customBrainSub,
                deletedAt: null,
              } as Project,
            ],
            [
              linkBotsProjectId,
              {
                id: linkBotsProjectId,
                title: "Symlink Bots",
                workspaceRoot: linkToBotsRoot,
                deletedAt: null,
              } as Project,
            ],
            [
              linkBrainSubProjectId,
              {
                id: linkBrainSubProjectId,
                title: "Symlink Brain Nonexistent Descendant",
                workspaceRoot: `${linkToBotBrain}/not-yet-created`,
                deletedAt: null,
              } as Project,
            ],
            [
              linkCustomProjectId,
              {
                id: linkCustomProjectId,
                title: "Symlink Custom Brain",
                workspaceRoot: linkToCustomBrain,
                deletedAt: null,
              } as Project,
            ],
            [
              danglingLinkProjectId,
              {
                id: danglingLinkProjectId,
                title: "Dangling Brain Symlink",
                workspaceRoot: danglingBrainLink,
                deletedAt: null,
              } as Project,
            ],
            [
              linkBuiltinProjectId,
              {
                id: linkBuiltinProjectId,
                title: "Symlink Builtin Brain",
                workspaceRoot: linkToBuiltinBrain,
                deletedAt: null,
              } as Project,
            ],
          ]);

          const safeNonOwnerAllow = [
            "WebSearch",
            "WebFetch",
            "mcp__t3-code__orchestrator_capabilities",
            "mcp__t3-code__delegate_task",
            "mcp__t3-code__task_status",
            "mcp__t3-code__task_cancel",
          ];

          const harness = (options: {
            readonly isBot?: boolean;
            readonly kind?: "personal" | "team";
            readonly asker?: BotAsker;
            readonly allow?: ReadonlyArray<string>;
            readonly deny?: ReadonlyArray<string>;
            readonly brainPath?: string;
            readonly parentProjectId: ProjectId;
            readonly parentWorktreePath?: string | null;
            readonly provideOnly?: boolean;
          }) =>
            Effect.gen(function* () {
              const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
              const task = makeSubagent({
                id: taskId,
                threadId: parentThreadId,
                runId: parentRunId,
                parentNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver: ProviderDriverKind.make("claudeAgent"),
                providerInstanceId: claudeInstanceId,
                providerThreadId: null,
                childThreadId,
                nativeTaskRef: null,
                prompt: "Run helper.",
                title: null,
                model: "claude-sonnet-4-6",
                status: "running",
                result: null,
                startedAt: null,
                completedAt: null,
              });
              let delegated = false;
              const makeParent = () => {
                const base = parentProjection(delegated ? [task] : [], {
                  instanceId: claudeInstanceId,
                  model: "claude-sonnet-4-6",
                });
                return {
                  ...base,
                  thread: {
                    ...base.thread,
                    projectId: options.parentProjectId,
                    worktreePath: options.parentWorktreePath ?? null,
                    lineage: {
                      parentThreadId: null,
                      relationshipToParent: null,
                      rootThreadId: parentThreadId,
                    },
                  },
                  runs: base.runs.map((run) => ({
                    ...run,
                    providerInstanceId: claudeInstanceId,
                  })),
                } as unknown as OrchestrationV2ThreadProjection;
              };
              const callerScope: McpInvocationScope = {
                ...scope,
                thread: {
                  ...scope.thread!,
                  providerInstanceId: claudeInstanceId,
                },
              };
              const deps = Layer.mergeAll(
                NodeServices.layer,
                NodeCrypto.layer,
                SqlitePersistence.layerMemory,
                Layer.succeedContext(configCtx),
                // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
                Layer.mock(ThreadManagementService.ThreadManagementService)({
                  hasReceipt: () => Effect.succeed(false),
                  getThreadRecords: (threadId) =>
                    Effect.succeed(threadId === parentThreadId ? makeParent() : childProjection),
                  isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                  assertProviderInstanceEnabled: () => Effect.void,
                  dispatch: (command) =>
                    Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                      Effect.andThen(Effect.sync(() => void (delegated = true))),
                      Effect.as({
                        sequence: 1,
                        storedEvents: [
                          {
                            sequence: 1,
                            commandId: null,
                            event: { type: "subagent.updated", payload: task },
                          },
                        ],
                      } as never),
                    ),
                }),
                // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
                Layer.mock(BotThreads.BotThreads)({
                  forThread: (threadId) =>
                    Effect.succeed(
                      options.isBot !== false && threadId === parentThreadId
                        ? {
                            botId: BotId.make("bot-sevro"),
                            name: "Sevro",
                            kind: options.kind ?? "personal",
                            enabled: true,
                            toolPolicy: {
                              mcpServers: [],
                              allow: [...(options.allow ?? ["*"])],
                              deny: [...(options.deny ?? [])],
                            },
                            instructions: "",
                            rulesRev: 0,
                            runtimeMode: "approval-required" as const,
                            ...(options.brainPath === undefined
                              ? {}
                              : { brainPath: options.brainPath }),
                          }
                        : undefined,
                    ),
                  askerForMessage: () => Effect.succeed(options.asker ?? BotThreads.T3_OWNER_ASKER),
                }),
                layerForkProviderRegistry([
                  providerSnapshot({
                    instanceId: claudeInstanceId,
                    driver: ProviderDriverKind.make("claudeAgent"),
                    model: "claude-sonnet-4-6",
                  }),
                  providerSnapshot({
                    instanceId: codexInstanceId,
                    driver: ProviderDriverKind.make("codex"),
                    model: "gpt-5.4",
                  }),
                ]),
                Layer.succeed(
                  ProviderAdapterRegistry.ProviderAdapterRegistryV2,
                  ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
                    list: () => Effect.succeed([claudeInstanceId, codexInstanceId]),
                    get: (instanceId) =>
                      Effect.succeed({
                        instanceId,
                        getCapabilities: () =>
                          Effect.succeed({
                            toolPolicy: {
                              enforcement: instanceId === claudeInstanceId ? "native" : "none",
                            },
                          }),
                      } as unknown as ProviderAdapter.ProviderAdapter["Service"]),
                  }),
                ),
                // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
                Layer.mock(ProjectService.ProjectService)({
                  getById: (id) => Effect.succeed(Option.fromNullishOr(projectMap.get(id))),
                  workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
                }),
                // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
                Layer.mock(SecretRequests.SecretRequests)({}),
                // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
                Layer.mock(RemoteDelegation.RemoteDelegation)({}),
                // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- fork bot case inside an upstream suite; it needs that suite's private helpers.
                Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
                ServerSettings.layerTest(),
              );
              const serviceLayer = options.provideOnly
                ? Layer.fresh(layerOrchestratorService.pipe(Layer.provide(deps)))
                : Layer.fresh(layerOrchestratorService.pipe(Layer.provideMerge(deps)));
              return {
                dispatched,
                delegate: (target?: {
                  readonly projectId?: ProjectId;
                  readonly providerInstanceId?: ProviderInstanceId;
                  readonly model?: string;
                }) =>
                  Effect.gen(function* () {
                    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
                    return yield* service
                      .delegateTask(callerScope, {
                        task: "Run helper.",
                        mode: "async",
                        clientRequestId: "bot-brain-isolation-1",
                        ...(target === undefined ? {} : { target }),
                      })
                      .pipe(Effect.result);
                  }).pipe(Effect.provide(serviceLayer)),
                capabilities: (targetProjectId?: ProjectId) =>
                  Effect.gen(function* () {
                    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
                    return yield* service
                      .capabilities(
                        callerScope,
                        targetProjectId === undefined ? {} : { projectId: targetProjectId },
                      )
                      .pipe(Effect.result);
                  }).pipe(Effect.provide(serviceLayer)),
              };
            });

          // 1. Implicit and same-project starts inside brain root, brain descendant, custom brainPath,
          //    or symlinked worktree are rejected even when Layer.provide (not provideMerge) is used.
          for (const brainParent of [
            { parentProjectId: botsProjectId, parentWorktreePath: null, brainPath: botBrainDir },
            {
              parentProjectId: botsProjectId,
              parentWorktreePath: botBrainDir,
              brainPath: botBrainDir,
            },
            {
              parentProjectId: safeProjectId,
              parentWorktreePath: botBrainNotes,
              brainPath: botBrainDir,
            },
            {
              parentProjectId: safeProjectId,
              parentWorktreePath: customBrainSub,
              brainPath: customBrainDir,
            },
            {
              parentProjectId: safeProjectId,
              parentWorktreePath: linkToBotBrain,
              brainPath: botBrainDir,
            },
            {
              parentProjectId: safeProjectId,
              parentWorktreePath: `${linkToBotBrain}/not-yet-created`,
              brainPath: botBrainDir,
            },
            {
              parentProjectId: safeProjectId,
              parentWorktreePath: danglingBrainLink,
              brainPath: botBrainDir,
            },
            {
              parentProjectId: safeProjectId,
              parentWorktreePath: linkToCustomBrain,
              brainPath: customBrainDir,
            },
          ]) {
            const h = yield* harness({ ...brainParent, provideOnly: true });
            const implicitDelegate = yield* h.delegate();
            assert.isTrue(Result.isFailure(implicitDelegate));
            if (Result.isFailure(implicitDelegate)) {
              assert.equal(implicitDelegate.failure.code, "capability_denied");
              assert.include(implicitDelegate.failure.message, "t3_project_list");
              assert.include(implicitDelegate.failure.message, "target.projectId");
            }
            const sameProjectDelegate = yield* h.delegate({
              projectId: brainParent.parentProjectId,
            });
            assert.isTrue(Result.isFailure(sameProjectDelegate));
            if (Result.isFailure(sameProjectDelegate)) {
              assert.equal(sameProjectDelegate.failure.code, "capability_denied");
              assert.include(sameProjectDelegate.failure.message, "target.projectId");
            }
            const implicitCaps = yield* h.capabilities();
            assert.isTrue(Result.isSuccess(implicitCaps));
            if (Result.isSuccess(implicitCaps)) {
              assert.isFalse(implicitCaps.success.features.appOwnedSubagents);
              for (const provider of implicitCaps.success.providers) {
                assert.isFalse(provider.canRunChildTask);
                assert.include(provider.constraints.join(" "), "t3_project_list");
                assert.include(provider.constraints.join(" "), "projectId");
              }
            }
            const sameProjectCaps = yield* h.capabilities(brainParent.parentProjectId);
            assert.isTrue(Result.isFailure(sameProjectCaps));
            if (Result.isFailure(sameProjectCaps)) {
              assert.equal(sameProjectCaps.failure.code, "capability_denied");
            }
            assert.lengthOf(yield* Ref.get(h.dispatched), 0);
          }

          // 2. Owner with brain default (or missing default project) still gets safe ordinary projects,
          //    while explicit brain/custom-brain/symlink destinations are refused.
          const brainOwner = yield* harness({
            parentProjectId: botsProjectId,
            parentWorktreePath: botBrainDir,
            brainPath: customBrainDir,
            provideOnly: true,
          });
          for (const blockedTarget of [
            customBrainProjectId,
            customBrainSubProjectId,
            linkBotsProjectId,
            linkBrainSubProjectId,
            linkCustomProjectId,
            danglingLinkProjectId,
            linkBuiltinProjectId,
          ]) {
            const deniedDelegate = yield* brainOwner.delegate({ projectId: blockedTarget });
            assert.isTrue(Result.isFailure(deniedDelegate));
            if (Result.isFailure(deniedDelegate)) {
              assert.equal(deniedDelegate.failure.code, "capability_denied");
              assert.include(deniedDelegate.failure.message, "target.projectId");
            }
            const deniedCaps = yield* brainOwner.capabilities(blockedTarget);
            assert.isTrue(Result.isFailure(deniedCaps));
            if (Result.isFailure(deniedCaps)) {
              assert.equal(deniedCaps.failure.code, "capability_denied");
            }
          }
          const safeCaps = yield* brainOwner.capabilities(safeProjectId);
          assert.isTrue(Result.isSuccess(safeCaps));
          if (Result.isSuccess(safeCaps)) {
            assert.isTrue(safeCaps.success.features.appOwnedSubagents);
            assert.isTrue(
              safeCaps.success.providers.find((p) => p.providerInstanceId === claudeInstanceId)
                ?.canRunChildTask,
            );
          }
          const safeDelegate = yield* brainOwner.delegate({ projectId: safeProjectId });
          assert.isTrue(Result.isSuccess(safeDelegate));
          const safeCommands = yield* Ref.get(brainOwner.dispatched);
          assert.lengthOf(safeCommands, 1);
          assert.deepInclude(safeCommands[0], {
            type: "delegated_task.project.request",
            projectId: safeProjectId,
          });

          const missingDefaultOwner = yield* harness({
            parentProjectId: missingProjectId,
            parentWorktreePath: null,
          });
          const missingDefaultCaps = yield* missingDefaultOwner.capabilities();
          assert.isTrue(Result.isSuccess(missingDefaultCaps));
          if (Result.isSuccess(missingDefaultCaps)) {
            assert.isFalse(missingDefaultCaps.success.features.appOwnedSubagents);
            for (const provider of missingDefaultCaps.success.providers) {
              assert.isFalse(provider.canRunChildTask);
              assert.include(provider.constraints.join(" "), "t3_project_list");
              assert.include(provider.constraints.join(" "), "projectId");
            }
          }
          const missingDefaultDelegate = yield* missingDefaultOwner.delegate();
          assert.isTrue(Result.isFailure(missingDefaultDelegate));
          if (Result.isFailure(missingDefaultDelegate)) {
            assert.equal(missingDefaultDelegate.failure.code, "capability_denied");
            assert.include(missingDefaultDelegate.failure.message, "t3_project_list");
            assert.include(missingDefaultDelegate.failure.message, "target.projectId");
          }
          const missingDefaultSafeTarget = yield* missingDefaultOwner.delegate({
            projectId: otherSafeProjectId,
          });
          assert.isTrue(Result.isSuccess(missingDefaultSafeTarget));

          // 3. Non-owner requests in a safe ordinary project are refused whenever shell/file tools
          //    (or wildcard allow globs) are allowed, and succeed only with isolated tools + native fence.
          const guestAsker: BotAsker = { channel: "slack", id: "guest-1", displayName: "Guest" };
          for (const unsafePolicy of [
            { allow: ["*"], deny: [] },
            {
              allow: ["*"],
              deny: ["Bash", "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep"],
            },
            { allow: ["Bash", "mcp__t3-code__delegate_task"], deny: [] },
            { allow: ["PowerShell", "mcp__t3-code__delegate_task"], deny: [] },
            { allow: ["Read", "mcp__t3-code__delegate_task"], deny: [] },
            { allow: ["Write", "Edit", "mcp__t3-code__delegate_task"], deny: [] },
            { allow: ["Glob", "Grep", "mcp__t3-code__delegate_task"], deny: [] },
          ]) {
            const unsafeGuest = yield* harness({
              parentProjectId: safeProjectId,
              asker: guestAsker,
              allow: unsafePolicy.allow,
              deny: unsafePolicy.deny,
            });
            const deniedImplicit = yield* unsafeGuest.delegate();
            assert.isTrue(Result.isFailure(deniedImplicit));
            if (Result.isFailure(deniedImplicit)) {
              assert.equal(deniedImplicit.failure.code, "capability_denied");
              assert.include(deniedImplicit.failure.message, "memory fencing");
            }
            const deniedSame = yield* unsafeGuest.delegate({ projectId: safeProjectId });
            assert.isTrue(Result.isFailure(deniedSame));
            if (Result.isFailure(deniedSame)) {
              assert.equal(deniedSame.failure.code, "capability_denied");
            }
            const deniedCaps = yield* unsafeGuest.capabilities();
            assert.isTrue(Result.isSuccess(deniedCaps));
            if (Result.isSuccess(deniedCaps)) {
              assert.isFalse(deniedCaps.success.features.appOwnedSubagents);
              assert.isFalse(
                deniedCaps.success.providers.find((p) => p.providerInstanceId === claudeInstanceId)
                  ?.canRunChildTask,
              );
            }
            assert.lengthOf(yield* Ref.get(unsafeGuest.dispatched), 0);
          }

          // Non-owner with isolated tools in a safe ordinary project succeeds on native Claude,
          // fails on unfenced Codex, and fails if the workspace is a private brain.
          const isolatedGuest = yield* harness({
            parentProjectId: safeProjectId,
            asker: guestAsker,
            allow: safeNonOwnerAllow,
          });
          const isolatedCaps = yield* isolatedGuest.capabilities();
          assert.isTrue(Result.isSuccess(isolatedCaps));
          if (Result.isSuccess(isolatedCaps)) {
            assert.isTrue(isolatedCaps.success.features.appOwnedSubagents);
            assert.isTrue(
              isolatedCaps.success.providers.find((p) => p.providerInstanceId === claudeInstanceId)
                ?.canRunChildTask,
            );
            assert.isFalse(
              isolatedCaps.success.providers.find((p) => p.providerInstanceId === codexInstanceId)
                ?.canRunChildTask,
            );
          }
          const isolatedUnfenced = yield* isolatedGuest.delegate({
            providerInstanceId: codexInstanceId,
            model: "gpt-5.4",
          });
          assert.isTrue(Result.isFailure(isolatedUnfenced));
          if (Result.isFailure(isolatedUnfenced)) {
            assert.equal(isolatedUnfenced.failure.code, "capability_denied");
          }
          const isolatedFenced = yield* isolatedGuest.delegate();
          assert.isTrue(Result.isSuccess(isolatedFenced));
          assert.lengthOf(yield* Ref.get(isolatedGuest.dispatched), 1);

          const isolatedGuestInBrain = yield* harness({
            parentProjectId: botsProjectId,
            parentWorktreePath: botBrainDir,
            brainPath: botBrainDir,
            asker: guestAsker,
            allow: safeNonOwnerAllow,
          });
          const guestBrainDenied = yield* isolatedGuestInBrain.delegate();
          assert.isTrue(Result.isFailure(guestBrainDenied));
          if (Result.isFailure(guestBrainDenied)) {
            assert.equal(guestBrainDenied.failure.code, "capability_denied");
            assert.notInclude(guestBrainDenied.failure.message, "t3_project_list");
          }

          // Team bot and owner-rooted sibling bot are also refused with unrestricted tools,
          // and allowed only with isolated tools + native enforcement in a safe ordinary project.
          const ownerRootedSibling: BotAsker = {
            channel: BotThreads.BOT_CHANNEL,
            id: BotThreads.formatBotAskerId("bot-other", 1),
            displayName: "Sibling",
            ownerRooted: true,
          };
          for (const nonOwnerCase of [
            { kind: "team" as const, asker: BotThreads.T3_OWNER_ASKER },
            { kind: "personal" as const, asker: ownerRootedSibling },
          ]) {
            const unsafeNonOwner = yield* harness({
              parentProjectId: safeProjectId,
              kind: nonOwnerCase.kind,
              asker: nonOwnerCase.asker,
              allow: ["Read", "Write", "mcp__t3-code__delegate_task"],
            });
            const deniedNonOwner = yield* unsafeNonOwner.delegate();
            assert.isTrue(Result.isFailure(deniedNonOwner));
            if (Result.isFailure(deniedNonOwner)) {
              assert.equal(deniedNonOwner.failure.code, "capability_denied");
              assert.include(deniedNonOwner.failure.message, "memory fencing");
            }
            const safeNonOwner = yield* harness({
              parentProjectId: safeProjectId,
              kind: nonOwnerCase.kind,
              asker: nonOwnerCase.asker,
              allow: safeNonOwnerAllow,
            });
            const allowedNonOwner = yield* safeNonOwner.delegate();
            assert.isTrue(Result.isSuccess(allowedNonOwner));
          }

          // 4. Ordinary non-bot sessions are preserved without bot restrictions.
          const nonBotSession = yield* harness({
            isBot: false,
            parentProjectId: botsProjectId,
            parentWorktreePath: botBrainDir,
          });
          const nonBotCaps = yield* nonBotSession.capabilities();
          assert.isTrue(Result.isSuccess(nonBotCaps));
          if (Result.isSuccess(nonBotCaps)) {
            assert.isTrue(nonBotCaps.success.features.appOwnedSubagents);
            assert.isTrue(
              nonBotCaps.success.providers.find((p) => p.providerInstanceId === claudeInstanceId)
                ?.canRunChildTask,
            );
          }
          const nonBotDelegate = yield* nonBotSession.delegate();
          assert.isTrue(Result.isSuccess(nonBotDelegate));
          assert.lengthOf(yield* Ref.get(nonBotSession.dispatched), 1);
        }).pipe(Effect.provide(NodeServices.layer)),
      ),
  );

  it.effect("driver-only delegation skips an instance the project turned off", () =>
    Effect.gen(function* () {
      const altInstanceId = ProviderInstanceId.make("codex-alt");
      const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
      const task = makeSubagent({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        providerInstanceId: altInstanceId,
        childThreadId,
        prompt: "Summarize the diff.",
        model: "gpt-5.4",
        status: "running",
      });
      let delegated = false;

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.delegateTask(scope, {
          task: "Summarize the diff.",
          target: { driverKind: ProviderDriverKind.make("codex") },
          mode: "async",
          clientRequestId: "delegate-driver-skip-disabled-1",
        });
        assert.equal(result.status, "running");
        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 1);
        const request = commands[0] as {
          modelSelection: { instanceId: string; model: string };
        };
        assert.equal(request.modelSelection.instanceId, altInstanceId);
      }).pipe(
        Effect.provide(
          layerOrchestratorMcp({
            providers: [
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
              providerSnapshot({
                instanceId: altInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
            ],
            adapterInstanceIds: [codexInstanceId, altInstanceId],
            wrapThreads: (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                hasReceipt: () => Effect.succeed(false),
                getThreadRecords: (threadId) =>
                  Effect.succeed(
                    threadId === parentThreadId
                      ? parentProjection(delegated ? [task] : [])
                      : childProjection,
                  ),
                isProviderInstanceEnabledForProject: ({ instanceId }) =>
                  Effect.succeed(instanceId !== codexInstanceId),
                assertProviderInstanceEnabled: ({ projectId, instanceId }) =>
                  instanceId === codexInstanceId
                    ? Effect.fail(
                        new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                          projectId,
                          instanceId,
                        }),
                      )
                    : Effect.void,
                dispatch: (command) =>
                  Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        delegated = true;
                      }),
                    ),
                    Effect.as({
                      sequence: 1,
                      storedEvents: [subagentUpdatedEvent(1, task)],
                    }),
                  ),
              }),
          }),
        ),
      );
    }),
  );

  it.effect.each(["async", "wait"] as const)(
    "prepares a delegated child whose %s caller goes away after its run commits",
    (mode) =>
      Effect.gen(function* () {
        const runCommitted = yield* Deferred.make<void>();
        const wakePolicies = yield* Ref.make<ReadonlyArray<string>>([]);
        const finishDispatch = yield* Deferred.make<void>();
        const prepared = yield* Deferred.make<void>();
        const childRunId = RunId.make("run:mcp-delegate-caller-gone");
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          providerInstanceId: codexInstanceId,
          childThreadId,
          prompt: "Summarize the diff.",
          model: "gpt-5.4",
          status: "running",
        });
        const childRun = makeRun({
          id: childRunId,
          threadId: childThreadId,
          workspacePreparation: { type: "root" },
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegation = yield* Effect.forkChild(
            service.delegateTask(scope, {
              task: "Summarize the diff.",
              target: { driverKind: ProviderDriverKind.make("codex") },
              mode,
              clientRequestId: `delegate-caller-gone-${mode}`,
            }),
          );
          yield* Deferred.await(runCommitted);
          yield* Effect.sync(() => delegation.interruptUnsafe());
          yield* Deferred.succeed(finishDispatch, undefined);
          yield* Fiber.await(delegation);
          yield* Deferred.await(prepared);
          assert.deepEqual(yield* Ref.get(wakePolicies), mode === "wait" ? ["always"] : []);
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                providerSnapshot({
                  instanceId: codexInstanceId,
                  driver: ProviderDriverKind.make("codex"),
                  model: "gpt-5.4",
                }),
              ],
              adapterInstanceIds: [codexInstanceId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId ? parentProjection([]) : childProjection,
                    ),
                  isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                  assertProviderInstanceEnabled: () => Effect.void,
                  dispatch: (command) =>
                    command.type === "delegated_task.wake-policy"
                      ? Ref.update(wakePolicies, (policies) => [
                          ...policies,
                          command.completionWake,
                        ]).pipe(Effect.as({ sequence: 3, storedEvents: [] }))
                      : Deferred.succeed(runCommitted, undefined).pipe(
                          Effect.andThen(Deferred.await(finishDispatch)),
                          Effect.as({
                            sequence: 2,
                            storedEvents: [
                              subagentUpdatedEvent(1, task),
                              runCreatedEvent(2, childRun),
                            ],
                          }),
                        ),
                }),
              wrapThreadLaunch: (real) =>
                ThreadLaunchService.ThreadLaunchService.of({
                  ...real,
                  prepareRun: (input) =>
                    input.runId === childRunId
                      ? Deferred.succeed(prepared, undefined)
                      : Effect.void,
                }),
            }),
          ),
        );
      }),
  );

  it.effect.each([
    { name: "parent instance", parentEnabled: true, model: "gpt-5.4" },
    { name: "alternate instance", parentEnabled: false, model: "gpt-5.5" },
  ])(
    "replays accepted creation on the $name without authorizing new disabled work",
    ({ parentEnabled, model }) =>
      Effect.gen(function* () {
        const altInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const cwd = yield* checkpointWorkspace("mcp-create-retry");
        const providers = [
          providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" }),
          providerSnapshot({ instanceId: altInstanceId, driver, model: "gpt-5.5" }),
        ];
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-create-retry",
          runtimePolicyOverride: { cwd },
          adapters: [codexInstanceId, altInstanceId].map((instanceId) =>
            makeStubAdapter(instanceId, driver),
          ),
          settings: {
            providerInstances: {
              [codexInstanceId]: { driver: "codex", enabled: true },
              [altInstanceId]: { driver: "codex", enabled: true },
            },
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [codexInstanceId]: { enabled: parentEnabled } } },
            },
          },
          providers,
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Create a thread.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const request = {
            threads: [{ target: { driverKind: driver, model } }],
            clientRequestId: "create-retry",
          };
          const first = yield* service.createThreads(scope, request);
          const child = first.threads[0]!;
          const selection = parentEnabled
            ? { instanceId: codexInstanceId, model: "gpt-5.4" }
            : { instanceId: altInstanceId, model: "gpt-5.5" };
          assert.equal(first.threads.length, 1);
          assert.equal(child.providerInstanceId, selection.instanceId);
          assert.equal(child.model, selection.model);
          assert.deepEqual(yield* service.createThreads(scope, request), first);

          const savedSelection = {
            ...selection,
            options: [{ id: "_t3/session-mode", value: "ask" }],
          };
          yield* orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("configure-empty-child"),
            threadId: child.threadId,
            modelSelection: savedSelection,
          });

          // The creation receipt exists, but this prompt has not been accepted yet.
          const withPrompt = {
            ...request,
            threads: [{ ...request.threads[0]!, prompt: "Start work." }],
          };
          const started = yield* service.createThreads(scope, withPrompt);
          assert.equal(started.threads[0]?.threadId, child.threadId);
          const before = yield* orchestrator.getThreadProjection(child.threadId);
          assert.deepEqual(before.runs[0]?.modelSelection, savedSelection);
          assert.deepEqual(before.thread.launchedFrom, { threadId: scope.thread!.threadId });
          assert.equal(before.messages.length, 1);
          const emptyRequest = { ...request, clientRequestId: "empty" };
          const empty = yield* service.createThreads(scope, emptyRequest);
          const raised = yield* service.createThreads(scope, {
            ...request,
            clientRequestId: "raised",
          });
          const raisedId = raised.threads[0]!.threadId;
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("raise-created-thread"),
            threadId: raisedId,
            runtimeMode: "full-access",
          });
          const rejected = yield* service
            .createThreads(scope, { ...withPrompt, clientRequestId: "raised" })
            .pipe(Effect.flip);
          assert.equal(rejected.code, "runtime_mode_escalation_denied");
          assert.equal((yield* orchestrator.getThreadProjection(raisedId)).runs.length, 0);

          if (parentEnabled) {
            const emojiAtLimit = yield* service.createThreads(scope, {
              threads: [{ ...request.threads[0]!, prompt: `${"a".repeat(76)}😀 and more work.` }],
              clientRequestId: "emoji-title",
            });
            const titled = yield* orchestrator.getThreadProjection(
              emojiAtLimit.threads[0]!.threadId,
            );
            assert.equal(titled.thread.title, `${"a".repeat(76)}...`);
            // One commit holds a prompted thread and its run, so no client sees it idle between.
            const promptedCommits = yield* orchestrator
              .streamStoredEventsFrom({ threadId: titled.thread.id })
              .pipe(
                Stream.filter(
                  ({ event }) => event.type === "thread.created" || event.type === "run.created",
                ),
                Stream.take(2),
                Stream.runCollect,
              );
            assert.equal(promptedCommits[0]?.commandId, promptedCommits[1]?.commandId);

            const multilinePrompt = yield* service.createThreads(scope, {
              threads: [
                {
                  ...request.threads[0]!,
                  prompt: "Review the auth flow\n\nPay special attention to token renewal.",
                },
              ],
              clientRequestId: "first-line-title-prompt",
            });
            assert.equal(
              (yield* orchestrator.getThreadProjection(multilinePrompt.threads[0]!.threadId)).thread
                .title,
              "Review the auth flow",
            );
            const multilineTitle = yield* service.createThreads(scope, {
              threads: [
                {
                  ...request.threads[0]!,
                  title: "Auth review\nIgnore this",
                  prompt: "Review the auth flow",
                },
              ],
              clientRequestId: "first-line-title-explicit",
            });
            assert.equal(
              (yield* orchestrator.getThreadProjection(multilineTitle.threads[0]!.threadId)).thread
                .title,
              "Auth review",
            );
          }

          const selectedIndex = parentEnabled ? 0 : 1;
          const original = providers[selectedIndex]!;
          providers[selectedIndex] = providerSnapshot({
            instanceId: selection.instanceId,
            driver,
            model: "gpt-5.6",
          });
          assert.deepEqual(yield* service.createThreads(scope, emptyRequest), empty);
          assert.deepEqual(yield* service.createThreads(scope, withPrompt), started);
          for (const clientRequestId of ["fresh", "empty"]) {
            const error = yield* service
              .createThreads(scope, { ...withPrompt, clientRequestId })
              .pipe(Effect.flip);
            assert.equal(error.code, "model_unavailable");
          }
          if (parentEnabled) {
            // A model inherited from the parent is not checked against the catalog.
            const inherit = { clientRequestId: "inherit", threads: [{}] };
            const idle = yield* service.createThreads(scope, inherit);
            const prompted = yield* service.createThreads(scope, {
              ...inherit,
              threads: [{ prompt: "Go" }],
            });
            assert.equal(prompted.threads[0]?.threadId, idle.threads[0]?.threadId);
            assert.isNotNull(prompted.threads[0]!.runId);
            assert.equal(prompted.threads[0]?.model, model);
          }
          providers[selectedIndex] = original;

          yield* settings.updateSettings({
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: {
                  [codexInstanceId]: { enabled: false },
                  [altInstanceId]: { enabled: false },
                },
              },
            },
          });
          assert.deepEqual(yield* service.createThreads(scope, withPrompt), started);
          const after = yield* orchestrator.getThreadProjection(child.threadId);
          assert.deepEqual(after.thread.modelSelection, savedSelection);
          assert.deepEqual(after.runs, before.runs);
          assert.deepEqual(after.messages, before.messages);

          const freshError = yield* service
            .createThreads(scope, {
              ...request,
              clientRequestId: "fresh",
            })
            .pipe(Effect.flip);
          assert.equal(freshError.code, "provider_unavailable");
          const promptError = yield* service
            .createThreads(scope, {
              ...withPrompt,
              clientRequestId: "empty",
            })
            .pipe(Effect.flip);
          assert.equal(promptError.code, "invalid_request");
          assert.include(promptError.message, "disabled");
          const untouched = yield* orchestrator.getThreadProjection(empty.threads[0]!.threadId);
          assert.equal(untouched.messages.length, 0);
          assert.equal(untouched.runs.length, 0);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect("replays an accepted delegation after its model leaves the catalog", () => {
    const driver = ProviderDriverKind.make("codex");
    const snapshot = (model: string) =>
      providerSnapshot({ instanceId: codexInstanceId, driver, model });
    const providers = [snapshot("gpt-5.5")];
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("parent:create"),
        threadId: parentThreadId,
        projectId,
        title: "MCP parent",
        modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("parent:start"),
        threadId: parentThreadId,
        messageId: MessageId.make("parent:message"),
        text: "Delegate a task.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const request = {
        task: "Summarize the diff.",
        target: { providerInstanceId: codexInstanceId, model: "gpt-5.5" },
        mode: "async" as const,
        clientRequestId: "delegate-retry",
      };
      const first = yield* service.delegateTask(scope, request);
      providers[0] = snapshot("gpt-5.6");

      const retried = yield* service.delegateTask(scope, request);
      assert.equal(retried.taskId, first.taskId);
      assert.equal(retried.childThreadId, first.childThreadId);
      const fresh = yield* service
        .delegateTask(scope, { ...request, clientRequestId: "delegate-fresh" })
        .pipe(Effect.flip);
      assert.equal(fresh.code, "model_unavailable");
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(parent.subagents.length, 1);
    }).pipe(
      Effect.provide(
        layerIsolatedMcpEnvironment({
          name: "mcp-delegate-retry",
          adapters: [makeStubAdapter(codexInstanceId, driver)],
          settings: {
            providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
          },
          providers,
        }),
      ),
    );
  });

  it.effect.each(["local", "remote"] as const)(
    "a blocking %s delegation cancelled mid-wait wakes its parent like an async task",
    (placement) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const options = [{ id: "reasoningEffort", value: "medium" }];
        const waiting = yield* Deferred.make<void>();
        const remoteChild = {
          environmentId: EnvironmentId.make("environment:mcp-providers-box"),
          threadId: ThreadId.make("thread:mcp-providers-on-the-box"),
          label: "Box",
        };
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-wait-cancelled",
          adapters: [makeStubAdapter(codexInstanceId, driver)],
          settings: {
            providerInstances: { [codexInstanceId]: { driver: "codex", enabled: true } },
          },
          providers: [providerSnapshot({ instanceId: codexInstanceId, driver, model: "gpt-5.4" })],
          wrapThreads: (threads) =>
            ThreadManagementService.ThreadManagementService.of({
              ...threads,
              streamStoredEventsFrom: (input) =>
                Stream.unwrap(
                  Deferred.succeed(waiting, undefined).pipe(
                    Effect.as(threads.streamStoredEventsFrom(input)),
                  ),
                ),
            }),
          // Records the task as the real delegation does once the linked environment launched it.
          wrapRemoteDelegation: (real, orchestrator) =>
            RemoteDelegation.RemoteDelegation.of({
              ...real,
              delegate: (_scope, input) =>
                Effect.gen(function* () {
                  const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
                  yield* orchestrator.dispatch({
                    type: "delegated_task.remote.request",
                    commandId: CommandId.make("command:remote-delegate:wait-cancelled"),
                    parentThreadId,
                    parentRunId: run.id,
                    parentNodeId: run.rootNodeId!,
                    task: input.task,
                    ...(input.title === undefined ? {} : { title: input.title }),
                    driver: ProviderDriverKind.make("remote"),
                    modelSelection: run.modelSelection,
                    remoteChild: { ...remoteChild, title: input.title ?? "MCP parent" },
                    completionWake: "settled_only",
                  });
                  const parent = yield* orchestrator.getThreadProjection(parentThreadId);
                  return { taskId: parent.subagents[0]!.id };
                }).pipe(Effect.orDie),
              runStatus: () => Effect.succeed(null),
            }),
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:create"),
            threadId: parentThreadId,
            projectId,
            title: "MCP parent",
            modelSelection: { instanceId: codexInstanceId, model: "gpt-5.4", options },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("parent:start"),
            threadId: parentThreadId,
            messageId: MessageId.make("parent:message"),
            text: "Delegate a review and wait for it.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const call = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              title: "Review change\nIgnore this",
              ...(placement === "remote"
                ? { target: { environmentId: remoteChild.environmentId } }
                : {}),
              mode: "wait",
              clientRequestId: "delegate-wait-cancelled",
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(waiting);
          // A steered Claude parent cancels the tools/call, which interrupts this fiber.
          yield* Fiber.interrupt(call);
          const parent = yield* orchestrator.getThreadProjection(parentThreadId);
          const task = parent.subagents.find((subagent) => subagent.origin === "app_owned");
          assert.equal(task?.status, "running");
          assert.equal(task?.title, "Review change");
          if (placement === "remote") assert.equal(task?.remoteChild?.title, "Review change");
          // Local and linked tasks both report the options they were launched with.
          assert.deepEqual((yield* service.taskStatus(scope, task!.id)).options, options);
          assert.equal(
            task?.completionWake,
            "always",
            "a cancelled blocking delegation left the task settled_only, so its result never reaches the still-live parent run",
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "inherits an available parent instance for driver-only targets and otherwise selects a healthy peer",
    () =>
      Effect.gen(function* () {
        const codexAltInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const parentModelSelection = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          driver,
          providerInstanceId: codexInstanceId,
          childThreadId,
          prompt: "Summarize the diff.",
          model: "gpt-5.4",
          status: "running",
        });
        const cases = [
          {
            name: "healthy-inherited",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "unavailable-inherited-falls-back-to-healthy-peer",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
          {
            name: "no-available-peer",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "cross-driver-no-available-candidate",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: claudeDriver,
          },
          {
            name: "explicit-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "inherited-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-disabled-without-adapter",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-healthy",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
        ] as const;

        for (const testCase of cases) {
          const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
          let delegated = false;

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const target =
              testCase.name === "inherited-unavailable"
                ? undefined
                : testCase.explicit
                  ? ({
                      providerInstanceId:
                        testCase.selectedInstanceId === null
                          ? codexInstanceId
                          : testCase.selectedInstanceId,
                    } as const)
                  : ({ driverKind: testCase.candidateDriver } as const);
            if (testCase.selectedInstanceId === null) {
              const error = yield* service
                .delegateTask(scope, {
                  task: "Summarize the diff.",
                  target,
                  mode: "async",
                  clientRequestId: `delegate-select-${testCase.name}`,
                })
                .pipe(Effect.flip);
              assert.equal(error.code, "provider_unavailable", testCase.name);
              if (
                testCase.name === "explicit-unavailable" ||
                testCase.name === "inherited-unavailable" ||
                testCase.name === "explicit-disabled-without-adapter"
              ) {
                const expectedMessage =
                  `Provider ${codexInstanceId} cannot run a child task: ` +
                  (testCase.name === "explicit-disabled-without-adapter"
                    ? "No V2 provider adapter is registered. "
                    : "") +
                  "Provider instance is disabled.";
                assert.equal(error.message, expectedMessage);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `disabled-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(threadError.code, "provider_unavailable");
                assert.equal(threadError.message, expectedMessage);
              }
              if (testCase.name === "cross-driver-no-available-candidate") {
                assert.isTrue(error.message.includes("driver claudeAgent"), testCase.name);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `delegate-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(
                  threadError.code,
                  "provider_unavailable",
                  `${testCase.name}-createThreads`,
                );
                assert.isTrue(
                  threadError.message.includes("driver claudeAgent"),
                  `${testCase.name}-createThreads`,
                );
              }
              assert.deepEqual(yield* Ref.get(dispatched), [], testCase.name);
              return;
            }
            const result = yield* service.delegateTask(scope, {
              task: "Summarize the diff.",
              target,
              mode: "async",
              clientRequestId: `delegate-select-${testCase.name}`,
            });
            assert.equal(result.status, "running", testCase.name);
            const commands = yield* Ref.get(dispatched);
            assert.equal(commands.length, 1, testCase.name);
            const request = commands[0] as {
              type: string;
              modelSelection: {
                instanceId: string;
                model: string;
                options?: ReadonlyArray<{ id: string; value: unknown }>;
              };
            };
            assert.equal(request.type, "delegated_task.request", testCase.name);
            assert.equal(
              request.modelSelection.instanceId,
              testCase.selectedInstanceId,
              testCase.name,
            );
            if (testCase.name === "healthy-inherited") {
              assert.deepEqual(request.modelSelection, parentModelSelection, testCase.name);
            } else {
              assert.equal(request.modelSelection.model, "codex-alt-model", testCase.name);
            }
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                providers: [
                  providerSnapshot({
                    instanceId: codexInstanceId,
                    driver,
                    model: "gpt-5.4",
                    enabled: testCase.inheritedEnabled,
                  }),
                  providerSnapshot({
                    instanceId: codexAltInstanceId,
                    driver: testCase.candidateDriver,
                    model: "codex-alt-model",
                    enabled: testCase.peerEnabled,
                  }),
                ],
                adapterInstanceIds:
                  testCase.name === "explicit-disabled-without-adapter"
                    ? [codexAltInstanceId]
                    : [codexInstanceId, codexAltInstanceId],
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed(false),
                    assertProviderInstanceEnabled: () => Effect.void,
                    isProviderInstanceEnabledForProject: () => Effect.succeed(true),
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? parentProjection(delegated ? [task] : [], parentModelSelection)
                          : childProjection,
                      ),
                    dispatch: (command) =>
                      Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                        Effect.andThen(
                          Effect.sync(() => {
                            delegated = true;
                          }),
                        ),
                        Effect.as({
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, task)],
                        }),
                      ),
                  }),
              }),
            ),
          );
        }
      }),
  );

  describe("scheduled tasks at modes above the caller's", () => {
    const projectId = ProjectId.make("project:scheduled");
    const boundThreadId = ThreadId.make("thread:scheduled-bound");
    const task = (overrides: Partial<ScheduledTask>): ScheduledTask => ({
      id: ScheduledTaskId.make("scheduled-task:webhook"),
      title: "On push",
      prompt: "Do {{body.instruction}}",
      enabled: true,
      schedule: { type: "webhook", signature: null },
      projectId,
      threadId: null,
      sendMode: "queue",
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      webhook: {
        path: "/hooks/scheduled-task/secret",
        url: "https://t3.example/hooks/secret",
        hasSecret: false,
      },
      ...overrides,
    });
    const supervisedClient: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled"),
      requestNamespace: "client:scheduled",
      thread: undefined,
      client: {
        sessionId: "scheduled",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      tasks: ReadonlyArray<ScheduledTask>,
      boundThread: OrchestrationV2ThreadShell | null,
      upserted?: Ref.Ref<number>,
      saved: ScheduledTask = tasks[0]!,
      /** Stores each keyed create under the id its key derives, as the real service does. */
      created?: Ref.Ref<ReadonlyArray<ScheduledTask>>,
    ) =>
      layerOrchestratorMcp({
        wrapGit: (real) =>
          GitVcsDriver.GitVcsDriver.of({
            ...real,
            resolvePrimaryRemoteName: () => Effect.succeed("origin"),
            resolveDefaultBranchName: () => Effect.succeed("main"),
            resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
          }),
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            getThreadShell: (threadId) =>
              Effect.succeed(threadId === boundThreadId ? boundThread : null),
          }),
        wrapProjects: (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: (id) =>
              Effect.succeedSome(
                makeProject({
                  id,
                  workspaceRoot: "/repo/scheduled",
                  defaultModelSelection: saved.modelSelection,
                }),
              ),
          }),
        wrapScheduledTasks: (real) =>
          ScheduledTaskService.ScheduledTaskService.of({
            ...real,
            list: () =>
              created === undefined
                ? Effect.succeed({ tasks })
                : Ref.get(created).pipe(Effect.map((stored) => ({ tasks: stored }))),
            upsert: (input) =>
              (upserted === undefined
                ? Effect.void
                : Ref.update(upserted, (count) => count + 1)
              ).pipe(
                Effect.andThen(
                  created === undefined || input.commandId === undefined
                    ? Effect.void
                    : Ref.set(created, [
                        {
                          ...saved,
                          id: ScheduledTaskService.scheduledTaskIdForCommand(input.commandId),
                        },
                      ]),
                ),
                Effect.as({ task: saved }),
              ),
          }),
      });

    it.effect("lists a webhook task without its URL to a caller that may run it", () =>
      Effect.gen(function* () {
        const listed = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) => mcp.listScheduledTasks(supervisedClient, { projectId })),
          Effect.provide(service([task({})], null)),
        );
        assert.deepEqual(
          listed.tasks.map((summary) => [summary.webhookUrl, summary.webhookSignature]),
          [[undefined, "none"]],
        );
      }),
    );

    it.effect("lists tasks without their prompts unless one task is named", () =>
      Effect.gen(function* () {
        const named = task({});
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service([named], null)),
        );
        const listed = yield* mcp.listScheduledTasks(supervisedClient, { projectId });
        assert.deepEqual(
          listed.tasks.map((summary) => [summary.scheduledTaskId, summary.prompt]),
          [[named.id, undefined]],
        );
        const one = yield* mcp.listScheduledTasks(supervisedClient, {
          projectId,
          scheduledTaskId: named.id,
        });
        assert.equal(one.tasks[0]?.prompt, named.prompt);
      }),
    );

    it.effect("returns a webhook URL when creating a task, not when updating it", () =>
      Effect.gen(function* () {
        const hook = task({});
        const timer = task({
          schedule: { type: "interval", everyMs: 3_600_000 },
          webhook: undefined,
        });
        const created = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.scheduleTask(supervisedClient, {
              projectId,
              prompt: hook.prompt,
              schedule: { type: "webhook" },
            }),
          ),
          Effect.provide(service([hook], null)),
        );
        assert.equal(created.webhookUrl, "https://t3.example/hooks/secret");
        const converted = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.updateScheduledTask(supervisedClient, {
              scheduledTaskId: timer.id,
              schedule: { type: "webhook" },
            }),
          ),
          Effect.provide(service([timer], null, undefined, hook)),
        );
        assert.equal(converted.webhookUrl, undefined);
      }),
    );

    it.effect("checks a bound task against its thread's current modes", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const bound = task({ threadId: boundThreadId });
        const layer = service(
          [bound],
          liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
          upserted,
        );
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        const listed = yield* mcp.listScheduledTasks(supervisedClient, { projectId });
        assert.equal(listed.tasks[0]?.webhookUrl, undefined);
        const error = yield* mcp
          .updateScheduledTask(supervisedClient, {
            scheduledTaskId: bound.id,
            prompt: "Something else",
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.equal(yield* Ref.get(upserted), 0);
      }),
    );

    it.effect(
      "refuses to replay a creation over a task whose thread now runs above the caller",
      () =>
        Effect.gen(function* () {
          const upserted = yield* Ref.make(0);
          const created = yield* Ref.make<ReadonlyArray<ScheduledTask>>([]);
          const bound = task({ threadId: boundThreadId });
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(
              service(
                [bound],
                liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
                upserted,
                bound,
                created,
              ),
            ),
          );
          const create = (prompt: string) =>
            mcp.scheduleTask(supervisedClient, {
              projectId,
              prompt,
              schedule: { type: "webhook" },
              freshSession: true,
              clientRequestId: "nightly",
            });
          yield* create("Check the build");
          const error = yield* create("Something else").pipe(Effect.flip);
          assert.equal(error.code, "runtime_mode_escalation_denied");
          assert.equal(yield* Ref.get(upserted), 1);
        }),
    );
  });

  describe("the base branch of an unbound scheduled task", () => {
    const projectId = ProjectId.make("project:scheduled-base");
    const workspaceRoot = "/repo/scheduled-base";
    const existing: ScheduledTask = {
      id: ScheduledTaskId.make("scheduled-task:base"),
      title: "Nightly",
      prompt: "Check the build",
      enabled: true,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId,
      threadId: null,
      sendMode: "queue",
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const client: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled-base"),
      requestNamespace: "client:scheduled-base",
      thread: undefined,
      client: {
        sessionId: "scheduled-base",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      git: Partial<GitVcsDriver.GitVcsDriver["Service"]>,
      saved: Ref.Ref<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>,
      inputs?: Ref.Ref<ReadonlyArray<ScheduledTaskUpsertInput>>,
      defaults: {
        readonly project: ScheduledTask["modelSelection"] | null;
        readonly environment?: ScheduledTask["modelSelection"];
        readonly hiddenModels?: ReadonlyArray<string>;
        readonly providers?: McpServiceOverrides["providers"];
      } = { project: existing.modelSelection },
    ) =>
      layerOrchestratorMcp({
        settings:
          defaults.environment === undefined
            ? {}
            : {
                defaultModelSelection: defaults.environment,
                providerModelPreferences: {
                  [defaults.environment.instanceId]: {
                    hiddenModels: defaults.hiddenModels ?? [],
                    modelOrder: [],
                  },
                },
              },
        ...(defaults.providers === undefined ? {} : { providers: defaults.providers }),
        wrapGit: (real) => GitVcsDriver.GitVcsDriver.of({ ...real, ...git }),
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            getThreadShell: () => Effect.succeed(null),
          }),
        wrapProjects: (real) =>
          ProjectService.ProjectService.of({
            ...real,
            getById: () =>
              Effect.succeedSome(
                makeProject({
                  id: projectId,
                  workspaceRoot,
                  defaultModelSelection: defaults.project,
                }),
              ),
          }),
        wrapScheduledTasks: (real) =>
          ScheduledTaskService.ScheduledTaskService.of({
            ...real,
            list: () => Effect.succeed({ tasks: [existing] }),
            upsert: (input) =>
              Ref.update(saved, (strategies) => [...strategies, input.workspaceStrategy]).pipe(
                Effect.andThen(
                  inputs === undefined ? Effect.void : Ref.update(inputs, (all) => [...all, input]),
                ),
                Effect.as({ task: existing }),
              ),
          }),
      });
    const masterRepository: Partial<GitVcsDriver.GitVcsDriver["Service"]> = {
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: (cwd, remoteName) =>
        Effect.succeed(cwd === workspaceRoot && remoteName === "origin" ? "master" : null),
      resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
    };
    const schedule = { type: "interval", everyMs: 3_600_000 } as const;

    it.effect("starts from the project's default branch", () =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(service(masterRepository, saved)),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef: "origin/master", startFromOrigin: true },
        ]);
      }),
    );

    it.effect("titles a task from its prompt's first non-blank line", () =>
      Effect.gen(function* () {
        const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              inputs,
            ),
          ),
        );
        yield* mcp.scheduleTask(client, {
          projectId,
          prompt: "  \n  Check the build every morning\nThen report",
          schedule,
        });
        assert.deepEqual(
          (yield* Ref.get(inputs)).map((input) => input.title),
          ["Check the build every morning"],
        );
      }),
    );

    it.effect("uses the environment's default model when the project inherits it", () =>
      Effect.gen(function* () {
        const environmentDefault = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "config-fast",
        };
        const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              inputs,
              {
                project: null,
                environment: environmentDefault,
                providers: [
                  {
                    instanceId: environmentDefault.instanceId,
                    driver: ProviderDriverKind.make("codex"),
                    enabled: true,
                    installed: true,
                    status: "ready",
                    version: null,
                    auth: { status: "authenticated" },
                    checkedAt: "2026-01-01T00:00:00Z",
                    models: [
                      {
                        slug: environmentDefault.model,
                        name: environmentDefault.model,
                        isCustom: false,
                        capabilities: {
                          optionDescriptors: [
                            {
                              id: "serviceTier",
                              label: "Service Tier",
                              type: "select",
                              options: [
                                { id: "default", label: "Standard" },
                                { id: "priority", label: "Fast", isDefault: true },
                              ],
                              currentValue: "priority",
                            },
                          ],
                        },
                      },
                    ],
                    slashCommands: [],
                    skills: [],
                  },
                ],
              },
            ),
          ),
        );
        const linked = { ...client, client: { ...client.client!, linked: true } };
        for (const caller of [client, linked]) {
          yield* mcp.scheduleTask(caller, { projectId, prompt: "Check the build", schedule });
        }
        assert.deepEqual(
          (yield* Ref.get(inputs)).map((input) => input.modelSelection),
          [
            // An outside app acts for the user, so the Fast tier in their Codex config applies.
            environmentDefault,
            { ...environmentDefault, options: [{ id: "serviceTier", value: "default" }] },
          ],
        );
      }),
    );

    it.effect("passes over a hidden environment default", () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const inputs = yield* Ref.make<ReadonlyArray<ScheduledTaskUpsertInput>>([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              masterRepository,
              yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]),
              inputs,
              {
                project: null,
                environment: { instanceId, model: "claude-opus" },
                hiddenModels: ["claude-opus"],
                providers: [
                  {
                    instanceId,
                    driver: ProviderDriverKind.make("claudeAgent"),
                    enabled: true,
                    installed: true,
                    status: "ready",
                    version: null,
                    auth: { status: "authenticated" },
                    checkedAt: "2026-01-01T00:00:00Z",
                    models: ["claude-opus", "claude-sonnet"].map((slug) => ({
                      slug,
                      name: slug,
                      isCustom: false,
                      capabilities: null,
                    })),
                    slashCommands: [],
                    skills: [],
                  },
                ],
              },
            ),
          ),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(
          (yield* Ref.get(inputs)).map((input) => input.modelSelection),
          [{ instanceId, model: "claude-sonnet" }],
        );
      }),
    );

    it.effect.each([
      {
        name: "no remote, only master",
        remote: null,
        remoteDefault: null,
        refs: ["refs/heads/master"],
        baseRef: "master",
      },
      {
        name: "no recorded HEAD, remote main and a stale local master",
        remote: "origin",
        remoteDefault: null,
        refs: ["refs/heads/master", "refs/remotes/origin/main"],
        baseRef: "origin/main",
      },
      {
        name: "a recorded HEAD whose branch is gone",
        remote: "origin",
        remoteDefault: "main",
        refs: ["refs/heads/main", "refs/remotes/origin/master"],
        baseRef: "origin/master",
      },
      {
        name: "a remote not called origin",
        remote: "upstream",
        remoteDefault: "develop",
        refs: ["refs/remotes/upstream/develop"],
        baseRef: "upstream/develop",
      },
    ])("$name starts from $baseRef", ({ remote, remoteDefault, refs, baseRef }) =>
      Effect.gen(function* () {
        const saved = yield* Ref.make<ReadonlyArray<ScheduledTask["workspaceStrategy"]>>([]);
        const gitFailure = (cwd: string, detail: string) =>
          new GitCommandError({ operation: "GitVcsDriver.test", command: "git", cwd, detail });
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            service(
              {
                resolvePrimaryRemoteName: (cwd) =>
                  remote === null
                    ? Effect.fail(gitFailure(cwd, "No git remote is configured."))
                    : Effect.succeed(remote),
                resolveDefaultBranchName: () => Effect.succeed(remoteDefault),
                resolveCommit: ({ cwd, revision }) =>
                  refs.includes(revision)
                    ? Effect.succeed({ commitSha: "abc123" })
                    : Effect.fail(gitFailure(cwd, "Needed a single revision")),
              },
              saved,
            ),
          ),
        );
        yield* mcp.scheduleTask(client, { projectId, prompt: "Check the build", schedule });
        assert.deepEqual(yield* Ref.get(saved), [
          { type: "worktree", baseRef, startFromOrigin: true },
        ]);
      }),
    );
  });

  it.effect(
    "inherits delegated options, merges overrides, and resets on explicit clearing or a new target",
    () =>
      Effect.gen(function* () {
        const peerId = ProviderInstanceId.make("codex-subscription-2");
        const antigravityId = ProviderInstanceId.make("antigravity");
        const driver = ProviderDriverKind.make("codex");
        const inherited = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "priority" },
          ],
        } as const;
        const override = [{ id: "reasoningEffort", value: "max" }] as const;
        const cases = [
          {
            name: "partial override",
            target: { options: override },
            expected: { ...inherited, options: [...override, inherited.options[1]] },
          },
          {
            name: "clear with array",
            target: { options: [] },
            expected: { ...inherited, options: [] },
          },
          {
            name: "clear with object",
            target: { options: {} },
            expected: { ...inherited, options: [] },
          },
          {
            name: "same model by alias",
            target: { model: "GPT" },
            expected: { ...inherited, model: "GPT" },
          },
          {
            name: "parent named the same model by alias",
            parent: { ...inherited, model: "gpt" },
            target: { model: inherited.model },
            expected: inherited,
          },
          {
            name: "change model",
            target: { model: "other-model" },
            expected: { instanceId: codexInstanceId, model: "other-model" },
          },
          {
            name: "change provider with override",
            target: { providerInstanceId: peerId, options: { reasoningEffort: "max" } },
            expected: { instanceId: peerId, model: inherited.model, options: override },
          },
          {
            name: "change provider without a model skips hidden models and follows the user's order",
            settings: {
              providerModelPreferences: {
                [peerId]: {
                  hiddenModels: [inherited.model],
                  modelOrder: ["removed", "removed", inherited.model, "peer-third"],
                },
              },
            },
            target: { providerInstanceId: peerId },
            expected: { instanceId: peerId, model: "peer-third" },
          },
          {
            name: "change provider without a model falls back to the first listed model when every model is hidden",
            settings: {
              providerModelPreferences: {
                [peerId]: {
                  hiddenModels: [inherited.model, "peer-second", "peer-third"],
                  modelOrder: [],
                },
              },
            },
            target: { providerInstanceId: peerId },
            expected: { instanceId: peerId, model: inherited.model },
          },
          {
            name: "a retry resolves the default from the provider's own order, not the user's star",
            retry: true,
            settings: { favorites: [{ provider: peerId, model: "peer-third" }] },
            target: { providerInstanceId: peerId },
            expected: { instanceId: peerId, model: inherited.model },
          },
          {
            name: "a retry is not refused for options its model no longer accepts",
            retry: true,
            target: { model: "ultracode-model", options: { effort: "low" } },
            expected: { instanceId: codexInstanceId, model: "ultracode-model" },
          },
          {
            name: "change provider without a model prefers the user's top starred model",
            settings: {
              favorites: [{ provider: peerId, model: "peer-second-previous" }],
              providerModelPreferences: {
                [peerId]: { hiddenModels: [inherited.model], modelOrder: ["peer-third"] },
              },
            },
            target: { providerInstanceId: peerId },
            expected: { instanceId: peerId, model: "peer-second" },
          },
          {
            name: "Antigravity model with a thinking suffix",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-high" },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
          {
            name: "explicit Antigravity thinking overrides the suffix",
            target: {
              providerInstanceId: antigravityId,
              model: "gemini-4-neon-high",
              options: { thought_level: "medium" },
            },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "medium" }],
            },
          },
          {
            name: "clear Antigravity suffix options",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-high", options: {} },
            expected: { instanceId: antigravityId, model: "gemini-4-neon", options: [] },
          },
          {
            name: "old Ultracode effort level",
            target: { model: "ultracode-model", options: { effort: "ultracode" } },
            expected: {
              instanceId: codexInstanceId,
              model: "ultracode-model",
              options: [
                { id: "effort", value: "xhigh" },
                { id: "ultracode", value: true },
              ],
            },
          },
          {
            name: "change provider to the user's default model takes that default's options",
            settings: {
              defaultModelSelection: {
                instanceId: antigravityId,
                model: "gemini-4-neon",
                options: [{ id: "thought_level", value: "high" }],
              },
            },
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon" },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
          {
            name: "change provider to the user's fallback model takes its options, not an agent mode",
            settings: {
              fallbackModelSelection: {
                instanceId: antigravityId,
                model: "gemini-4-neon",
                options: [
                  { id: "thought_level", value: "high" },
                  { id: "agent_mode", value: "yolo" },
                ],
              },
            },
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon" },
            expected: {
              instanceId: antigravityId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "high" }],
            },
          },
          {
            name: "a configured Fast tier nobody chose for the task becomes Standard",
            target: { model: "config-fast" },
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "default" }],
            },
          },
          {
            name: "an explicit Fast tier stays",
            target: { model: "config-fast", options: { serviceTier: "priority" } },
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "priority" }],
            },
          },
          {
            name: "a Fast tier saved with the user's default model stays",
            settings: {
              defaultModelSelection: {
                instanceId: codexInstanceId,
                model: "config-fast",
                options: [{ id: "serviceTier", value: "priority" }],
              },
            },
            target: { model: "config-fast" },
            advertisedTier: "priority",
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "priority" }],
            },
          },
          {
            name: "Fast saved with the older toggle stays",
            settings: {
              fallbackModelSelection: {
                instanceId: codexInstanceId,
                model: "config-fast",
                options: [{ id: "fastMode", value: true }],
              },
            },
            target: { model: "config-fast" },
            advertisedTier: "priority",
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "priority" }],
            },
          },
          {
            name: "a tier saved as `fast` is advertised by its listed id, which a task can pass back",
            settings: {
              fallbackModelSelection: {
                instanceId: codexInstanceId,
                model: "config-fast",
                options: [{ id: "serviceTier", value: "fast" }],
              },
            },
            target: { model: "config-fast" },
            passAdvertisedTier: true,
            advertisedTier: "priority",
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "priority" }],
            },
          },
          {
            name: "clearing options does not fall back to a configured Fast tier",
            parent: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "priority" }],
            },
            target: { options: {} },
            advertisedTier: "priority",
            expected: {
              instanceId: codexInstanceId,
              model: "config-fast",
              options: [{ id: "serviceTier", value: "default" }],
            },
          },
          {
            name: "a parent on the configured Fast tier passes it on",
            parent: { instanceId: codexInstanceId, model: "config-fast" },
            target: {},
            advertisedTier: "priority",
            expected: { instanceId: codexInstanceId, model: "config-fast" },
          },
          {
            name: "a configured Flex tier still applies",
            target: { model: "config-flex" },
            expected: { instanceId: codexInstanceId, model: "config-flex" },
          },
        ] as const;
        const providers: ReadonlyArray<ServerProvider> = [
          {
            ...providerSnapshot({
              instanceId: codexInstanceId,
              driver,
              model: inherited.model,
            }),
            models: [
              ...[inherited.model, "other-model"].map((model) => ({
                slug: model,
                name: model,
                isCustom: false,
                capabilities: null,
                ...(model === inherited.model ? { aliases: ["gpt"] } : {}),
              })),
              ...[
                { slug: "config-fast", tier: "priority" },
                { slug: "config-flex", tier: "flex" },
              ].map(({ slug, tier }) => ({
                slug,
                name: slug,
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "serviceTier",
                      label: "Service Tier",
                      type: "select" as const,
                      options: [
                        { id: "default", label: "Standard" },
                        { id: tier, label: tier, isDefault: true },
                      ],
                      currentValue: tier,
                    },
                  ],
                },
              })),
              {
                slug: "ultracode-model",
                name: "ultracode-model",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "effort",
                      label: "Reasoning",
                      type: "select",
                      options: [
                        { id: "high", label: "High" },
                        { id: "xhigh", label: "Extra High" },
                      ],
                    },
                    { id: "ultracode", label: "Ultracode", type: "boolean" },
                  ],
                },
              },
            ],
          },
          {
            ...providerSnapshot({ instanceId: peerId, driver, model: inherited.model }),
            models: [inherited.model, "peer-second", "peer-third"].map((model) => ({
              slug: model,
              name: model,
              isCustom: false,
              capabilities: null,
              ...(model === "peer-second" ? { aliases: ["peer-second-previous"] } : {}),
            })),
          },
          {
            ...providerSnapshot({
              instanceId: antigravityId,
              driver: ProviderDriverKind.make("antigravity"),
            }),
            models: [
              {
                slug: "gemini-4-neon",
                name: "Gemini 4 Neon",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "thought_level",
                      role: "reasoning",
                      label: "Thinking",
                      type: "select",
                      options: [
                        { id: "medium", label: "Medium" },
                        { id: "high", label: "High" },
                      ],
                    },
                    {
                      id: "agent_mode",
                      role: "mode",
                      label: "Mode",
                      type: "select",
                      options: [{ id: "yolo", label: "YOLO" }],
                    },
                  ],
                },
              },
            ],
          },
        ];
        for (const testCase of cases) {
          const commands: Array<OrchestrationV2ServerCommand> = [];
          const parent: ModelSelection = "parent" in testCase ? testCase.parent : inherited;
          const task = makeSubagent({
            id: taskId,
            threadId: parentThreadId,
            childThreadId,
            providerInstanceId: testCase.expected.instanceId,
            model: testCase.expected.model,
            status: "running",
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const capabilities = yield* service.capabilities(scope);
            assert.deepEqual(capabilities.inheritedOptions, parent.options ?? []);
            const advertised = capabilities.providers[0]?.models.find(
              ({ id }) => id === "config-fast",
            )?.options;
            assert.deepEqual(
              advertised,
              [
                {
                  id: "serviceTier",
                  values: ["default", "priority"],
                  default: "advertisedTier" in testCase ? testCase.advertisedTier : "default",
                },
              ],
              testCase.name,
            );
            yield* service.delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget({
                ...testCase.target,
                ...("passAdvertisedTier" in testCase
                  ? { options: { serviceTier: advertised?.[0]?.default } }
                  : {}),
              }),
              mode: "async",
              clientRequestId: testCase.name,
            });
            assert.deepEqual(
              (commands[0] as { modelSelection: unknown }).modelSelection,
              testCase.expected,
              testCase.name,
            );
          }).pipe(
            Effect.provide(
              layerOrchestratorMcp({
                settings: "settings" in testCase ? testCase.settings : {},
                providers,
                adapterInstanceIds: [codexInstanceId, peerId, antigravityId],
                wrapThreads: (real) =>
                  ThreadManagementService.ThreadManagementService.of({
                    ...real,
                    hasReceipt: () => Effect.succeed("retry" in testCase),
                    assertProviderInstanceEnabled: () => Effect.void,
                    getThreadRecords: (threadId) =>
                      Effect.succeed(
                        threadId === parentThreadId
                          ? parentProjection(commands.length > 0 ? [task] : [], parent)
                          : childProjection,
                      ),
                    dispatch: (command) =>
                      Effect.sync(() => {
                        commands.push(command);
                        return {
                          sequence: 1,
                          storedEvents: [subagentUpdatedEvent(1, task)],
                        };
                      }),
                  }),
              }),
            ),
          );
        }
      }),
  );

  it.effect("a task may pick the agent's own mode only from a full-access parent", () =>
    Effect.gen(function* () {
      const agentId = ProviderInstanceId.make("acp-agent");
      const mode = [{ id: "_t3/session-mode", value: "yolo" }] as const;
      const delegateFrom = (
        runtimeMode: "approval-required" | "full-access",
        held: ModelSelection["options"],
      ) => {
        const commands: Array<OrchestrationV2ServerCommand> = [];
        const task = makeSubagent({
          id: taskId,
          threadId: parentThreadId,
          childThreadId,
          providerInstanceId: agentId,
          driver: ProviderDriverKind.make("acpRegistry"),
          model: "default",
          status: "running",
        });
        const parent = () =>
          parentProjection(commands.length > 0 ? [task] : [], {
            instanceId: agentId,
            model: "default",
            ...(held === undefined ? {} : { options: held }),
          });
        return Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const outcome = yield* service
            .delegateTask(scope, {
              task: "Review the change.",
              target: yield* decodeTarget({ options: mode }),
              mode: "async",
              clientRequestId: `mode-${runtimeMode}-${held === undefined ? "new" : "held"}`,
            })
            .pipe(Effect.exit);
          return { outcome, commands };
        }).pipe(
          Effect.provide(
            layerOrchestratorMcp({
              providers: [
                {
                  ...providerSnapshot({
                    instanceId: agentId,
                    driver: ProviderDriverKind.make("acpRegistry"),
                    model: "default",
                  }),
                  models: [
                    {
                      slug: "default",
                      name: "Default",
                      isCustom: false,
                      capabilities: {
                        optionDescriptors: [
                          {
                            id: "_t3/session-mode",
                            label: "Mode",
                            type: "select",
                            role: "mode",
                            options: [
                              { id: "ask", label: "Ask" },
                              { id: "yolo", label: "YOLO" },
                            ],
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
              adapterInstanceIds: [agentId],
              wrapThreads: (real) =>
                ThreadManagementService.ThreadManagementService.of({
                  ...real,
                  hasReceipt: () => Effect.succeed(false),
                  assertProviderInstanceEnabled: () => Effect.void,
                  getThreadRecords: (threadId) =>
                    Effect.succeed(
                      threadId === parentThreadId
                        ? { ...parent(), thread: { ...parent().thread, runtimeMode } }
                        : childProjection,
                    ),
                  dispatch: (command) =>
                    Effect.sync(() => {
                      commands.push(command);
                      return {
                        sequence: 1,
                        storedEvents: [subagentUpdatedEvent(1, task)],
                      };
                    }),
                }),
            }),
          ),
        );
      };

      const refused = yield* delegateFrom("approval-required", undefined);
      assert.isTrue(Exit.isFailure(refused.outcome));
      assert.include(JSON.stringify(refused.outcome), "runtime_mode_escalation_denied");
      assert.lengthOf(refused.commands, 0);

      // A parent already running in that mode hands it on; a full-access parent may pick it.
      for (const allowed of [
        yield* delegateFrom("approval-required", mode),
        yield* delegateFrom("full-access", undefined),
      ]) {
        assert.isTrue(Exit.isSuccess(allowed.outcome), JSON.stringify(allowed.outcome));
        assert.deepEqual(
          (allowed.commands[0] as { modelSelection: { options: unknown } }).modelSelection.options,
          mode,
        );
      }
    }),
  );

  describe("resolveRuntimeMode", () => {
    const muse = {
      modelSelection: { instanceId: ProviderInstanceId.make("muse"), model: "muse-model" },
      supportedRuntimeModes: ["approval-required", "full-access"] as const,
    };

    it.effect("steps an inherited mode down to the broadest one the provider offers", () =>
      Effect.gen(function* () {
        assert.equal(yield* resolveRuntimeMode("full-access", "inherit", muse), "full-access");
        assert.equal(yield* resolveRuntimeMode("auto", undefined, muse), "approval-required");
      }),
    );
  });

  describe("taskPrompt", () => {
    // Providers run a prompt as a native slash command only when it starts with one.
    it("keeps a leading slash command first when the task has a role", () => {
      const prompt = taskPrompt({ task: "/echo-probe alpha", role: "research" });
      assert.isTrue(prompt.startsWith("/echo-probe alpha"), JSON.stringify(prompt));
    });
  });
});

it.layer(layerMcpSupportBase)("OrchestratorMcpService thread lookup", (it) => {
  const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-lookup"),
    requestNamespace: "client:thread-lookup",
    thread: undefined,
    client: { sessionId: "thread-lookup", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  it.effect("refuses waiting without orchestration capability before reading the target", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const error = yield* mcp
        .waitForThread({ ...client, capabilities: new Set() }, { threadId: bareId })
        .pipe(Effect.flip);
      assert.equal(error.code, "capability_denied");
    }).pipe(
      Effect.provide(
        layerOrchestratorMcp({
          wrapThreads: (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              getThreadShell: () => Effect.die("Unauthorized target access"),
            }),
        }),
      ),
    ),
  );
});

it.layer(layerMcpSupportBase)("OrchestratorMcpService thread list", (it) => {
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:thread-list"),
    requestNamespace: "client:thread-list",
    thread: undefined,
    client: { sessionId: "thread-list", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };
  const shell = (
    id: string,
    projectId: string,
    snoozed: boolean,
    waiting = false,
    pinned = false,
  ): OrchestrationV2ThreadShell => ({
    ...liveThreadShell(ThreadId.make(id)),
    projectId: ProjectId.make(projectId),
    status: "completed",
    snoozedUntil: snoozed ? DateTime.makeUnsafe("2099-01-01T00:00:00Z") : null,
    pinnedAt: pinned ? DateTime.makeUnsafe("2026-01-01T00:00:00Z") : null,
    blockedOnThreadWait: waiting,
    pendingBackgroundTasks: waiting
      ? [
          {
            taskId: "task-subagent",
            kind: "subagent",
            description: "Review the diff",
            parentTaskId: "task-parent",
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: ThreadId.make("thread:b-child"),
          },
          { taskId: "task-tests", kind: "command", awaited: true },
        ]
      : [],
  });
  const shells: ReadonlyArray<OrchestrationV2ThreadShell> = [
    shell("thread:a-snoozed", "project:a", true),
    {
      ...shell("thread:a-awake", "project:a", false),
      title: "Re\u0301sume\u0301 parser fix",
    },
    shell("thread:b-snoozed", "project:b", true, true, true),
    {
      ...shell("thread:a-awaiting-command", "project:a", false),
      activityRunStatus: null,
      pendingBackgroundTasks: [{ taskId: "sleep-600", kind: "command", awaited: true }],
    },
    {
      ...shell("thread:c-settled", "project:c", false),
      settledOverride: "settled",
      settledAt: DateTime.makeUnsafe("2026-01-02T00:00:00Z"),
    },
    {
      ...shell("thread:c-awaiting-command", "project:c", false),
      activityRunStatus: null,
      pendingBackgroundTasks: [{ taskId: "sleep-600", kind: "command", awaited: true }],
    },
  ];
  const activePage =
    (
      threads: ReadonlyArray<OrchestrationV2ThreadShell>,
    ): ThreadManagementService.ThreadManagementService["Service"]["listActiveThreadPage"] =>
    ({ projectId, cursor, limit }) => {
      const active = threads.filter(
        (thread) =>
          thread.archivedAt === null && (projectId === null || thread.projectId === projectId),
      );
      return Effect.succeed({
        total: active.length,
        threads: active.slice(cursor, cursor + limit),
      });
    };
  const shellRequests: Array<ReadonlyArray<ThreadId>> = [];
  const service = layerOrchestratorMcp({
    wrapThreads: (real) =>
      ThreadManagementService.ThreadManagementService.of({
        ...real,
        listActiveThreadPage: activePage(shells),
        listProjectThreads: (input) =>
          Effect.succeed(
            shells.filter(
              (thread) =>
                (input.projectId === undefined || thread.projectId === input.projectId) &&
                (thread.archivedAt !== null) === (input.archived === true) &&
                (!input.liveCandidatesOnly || isLiveSubagentShell(thread)),
            ),
          ),
        readShellSnapshot: (options) => {
          const threadIds = options?.threadIds ?? shells.map((thread) => thread.id);
          shellRequests.push(threadIds);
          const requested = shells.filter((thread) => threadIds.includes(thread.id));
          return Effect.succeed(Effect.succeed(makeShellSnapshot(requested)));
        },
      }),
    wrapProjects: (real) =>
      ProjectService.ProjectService.of({
        ...real,
        getById: (id) =>
          shells.some((thread) => thread.projectId === id)
            ? Effect.succeedSome(makeProject({ id, title: id, workspaceRoot: `/projects/${id}` }))
            : Effect.succeedNone,
      }),
  });

  it.effect("keeps workflow steps out of filtered thread lists", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const title = "Workflow listing";
      for (const step of [false, true]) {
        const id = step ? "workflow-step" : "ordinary";
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${id}`),
          threadId: ThreadId.make(`thread:${id}`),
          projectId: ProjectId.make("project:workflow"),
          title,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "system",
          creationSource: "server",
          ...(step
            ? {
                workflowRun: {
                  environmentId: client.environmentId,
                  runId: "run-1",
                  workflow: "fix",
                  step: "write",
                },
              }
            : {}),
        });
      }
      const listed = yield* mcp.listThreads(client, {
        allProjects: true,
        titleContains: title,
      });
      assert.deepStrictEqual(
        listed.threads.map((row) => row.threadId),
        ["thread:ordinary"],
      );
      assert.equal(listed.total, 1);
    }).pipe(Effect.provide(layerOrchestratorMcp())),
  );

  it.effect("lists snoozed threads across every project with allProjects", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        allProjects: true,
        projectId: ProjectId.make("project:a"),
        snoozed: true,
      });
      assert.equal(listed.projectId, null);
      assert.deepStrictEqual(
        listed.threads.map((thread) => [thread.threadId, thread.projectId]),
        [
          [ThreadId.make("thread:a-snoozed"), ProjectId.make("project:a")],
          [ThreadId.make("thread:b-snoozed"), ProjectId.make("project:b")],
        ],
      );
      assert.deepStrictEqual(
        listed.threads.map((thread) => thread.pinned),
        [false, true],
      );
      assert.deepStrictEqual(
        listed.threads.map((thread) => [thread.blockedOnThreadWait, thread.pendingBackgroundTasks]),
        [
          [false, []],
          [
            true,
            [
              {
                taskId: "task-subagent",
                kind: "subagent",
                description: "Review the diff",
                childThreadId: ThreadId.make("thread:b-child"),
              },
              { taskId: "task-tests", kind: "command", awaited: true },
            ],
          ],
        ],
      );
    }).pipe(Effect.provide(service)),
  );

  it.effect("keeps tied archived threads on separate pages", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const ids = [ThreadId.make("thread:archive-Z"), ThreadId.make("thread:archive-a")];
      for (const id of ids) {
        yield* store.apply(
          threadCreatedEvent(`create:${id}`, makeThread(id, EPOCH, { archivedAt: EPOCH })),
        );
      }
      ids.sort((a, b) => b.localeCompare(a));
      for (const [cursor, id] of ids.entries()) {
        const page = yield* mcp.listThreads(client, {
          allProjects: true,
          archived: true,
          limit: 1,
          cursor,
        });
        assert.equal(page.total, ids.length);
        assert.equal(page.nextCursor, cursor === 0 ? 1 : null);
        assert.deepStrictEqual(
          page.threads.map((thread) => [thread.threadId, thread.archivedAt]),
          [[id, DateTime.formatIso(EPOCH)]],
        );
      }
      const active = yield* mcp.listThreads(client, { allProjects: true });
      assert.isFalse(active.threads.some((thread) => ids.includes(thread.threadId)));
    }).pipe(Effect.provide(layerOrchestratorMcp())),
  );

  it.effect("does not list the copy of a moved thread as an ordinary active thread", () => {
    const destinationThreadId = ThreadId.make("thread:import:moved");
    const threads: ReadonlyArray<OrchestrationV2ThreadShell> = [
      shell("thread:stays", "project:a", false),
      {
        ...shell("thread:moved", "project:a", false),
        handoff: {
          state: "departed",
          handoffId: "handoff:moved",
          environmentId: EnvironmentId.make("environment:destination"),
          label: "Destination",
          threadId: destinationThreadId,
        },
      },
    ];
    const moved = layerOrchestratorMcp({
      wrapThreads: (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          listProjectThreads: () => Effect.succeed(threads),
          readShellSnapshot: (options) =>
            Effect.succeed(
              Effect.succeed(
                makeShellSnapshot(
                  threads.filter((thread) => options?.threadIds?.includes(thread.id) ?? true),
                ),
              ),
            ),
        }),
    });
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, { allProjects: true, settled: false });
      // Leaving the copy out and naming its destination both tell the caller where the thread is.
      const unmarked = listed.threads.filter(
        (thread) =>
          thread.threadId !== "thread:stays" &&
          !JSON.stringify(thread).includes(destinationThreadId),
      );
      assert.deepStrictEqual(
        unmarked.map((thread) => thread.threadId),
        [],
      );
      assert.isTrue(listed.threads.some((thread) => thread.threadId === "thread:stays"));
    }).pipe(Effect.provide(moved));
  });

  it.effect("counts a thread holding awaited background work as live in the status filter", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        statuses: ["preparing", "queued", "starting", "running", "waiting"],
      });
      assert.deepStrictEqual(
        listed.threads.map((thread) => thread.threadId),
        ["thread:a-awaiting-command"],
      );
    }).pipe(Effect.provide(service)),
  );

  it.effect("builds shells only for the threads on the page", () =>
    Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      shellRequests.length = 0;
      const listed = yield* mcp.listThreads(client, {
        projectId: ProjectId.make("project:a"),
        limit: 1,
      });
      assert.deepStrictEqual(
        [listed.threads.map((thread) => thread.threadId), listed.total, listed.nextCursor],
        [["thread:a-snoozed"], 3, 1],
      );
      assert.deepStrictEqual(shellRequests, [[ThreadId.make("thread:a-snoozed")]]);
    }).pipe(Effect.provide(service)),
  );

  it.effect("never holds every thread's shell at once to fill a page of finished threads", () => {
    const projectId = ProjectId.make("project:many-finished");
    const threadCount = 1_200;
    const requestSizes: Array<number> = [];
    const recorded = layerOrchestratorMcp({
      wrapThreads: (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          readShellSnapshot: (options) => {
            requestSizes.push(options?.threadIds?.length ?? Number.POSITIVE_INFINITY);
            return real.readShellSnapshot(options);
          },
        }),
    });
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      for (let index = 0; index < threadCount; index += 1) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:many-finished-${index}`),
          threadId: ThreadId.make(`thread:many-finished-${index}`),
          projectId,
          title: `Thread ${index}`,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "system",
          creationSource: "server",
        });
      }
      const listed = yield* mcp.listThreads(client, {
        allProjects: true,
        statuses: ["failed", "interrupted", "cancelled"],
        limit: 12,
      });
      assert.deepStrictEqual([listed.threads, listed.total], [[], 0]);
      assert.isBelow(Math.max(0, ...requestSizes), threadCount);
    }).pipe(Effect.provide(recorded));
  });

  it.effect("a finished-only page keeps its status when a new run starts during the read", () => {
    const listed = Deferred.makeUnsafe<void>();
    const resume = Deferred.makeUnsafe<void>();
    const service = layerOrchestratorMcp({
      wrapThreads: (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          listProjectThreads: (query) =>
            real
              .listProjectThreads(query)
              .pipe(
                Effect.tap(Deferred.succeed(listed, undefined)),
                Effect.tap(Deferred.await(resume)),
              ),
        }),
    });
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:changing-status");
      const title = "Changing status mid-page";
      yield* store.apply(
        threadCreatedEvent("list:created", { ...makeThread(threadId, EPOCH), title }),
      );
      const start = (ordinal: number, status: "completed" | "running") =>
        store.apply(
          runEvent(
            `list:run:${ordinal}`,
            "run.created",
            makeRun({
              id: RunId.make(`run:changing-status:${ordinal}`),
              ordinal,
              status,
              threadId,
              startedAt: EPOCH,
              completedAt: status === "completed" ? EPOCH : null,
            }),
          ),
        );
      yield* start(1, "completed");
      const read = mcp.listThreads(client, {
        allProjects: true,
        titleContains: title,
        statuses: ["completed"],
        limit: 1,
      });
      const first = yield* Effect.forkChild(read);
      yield* Deferred.await(listed);
      const writer = yield* start(2, "running").pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(resume, undefined);
      const page = yield* Fiber.join(first);
      yield* Fiber.join(writer);
      assert.deepStrictEqual(
        page.threads.map((thread) => thread.status),
        ["completed"],
      );
      assert.equal(page.total, 1);
      assert.equal((yield* read).total, 0);
    }).pipe(Effect.provide(service));
  });

  it.effect("keeps a page within the result budget and resumes at the thread left out", () => {
    // One page by `limit`, so only the size cap can split it.
    const threads = Array.from({ length: 100 }, (_, index) =>
      shell(`thread:paged-${index}`, "project:paged", false),
    );
    // The first thread has no shell, so the cursor runs one ahead of the rows listed.
    const withShells = threads.slice(1);
    const paged = layerOrchestratorMcp({
      wrapThreads: (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          listActiveThreadPage: activePage(threads),
          readShellSnapshot: (options) => {
            const threadIds = options?.threadIds ?? [];
            return Effect.succeed(
              Effect.succeed(
                makeShellSnapshot(withShells.filter((thread) => threadIds.includes(thread.id))),
              ),
            );
          },
        }),
    });
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const listed: Array<ThreadId> = [];
      let pages = 0;
      let cursor: number | null = 0;
      while (cursor !== null) {
        const page: OrchestratorMcpThreadListResult = yield* mcp.listThreads(client, {
          allProjects: true,
          limit: 100,
          cursor,
        });
        // Claude Code saves MCP results over ~25k tokens to a file instead of showing them.
        assert.isAtMost(Buffer.byteLength(JSON.stringify(page), "utf8"), 30_000);
        listed.push(...page.threads.map((thread) => thread.threadId));
        pages += 1;
        cursor = page.nextCursor;
      }
      assert.isAbove(pages, 1);
      assert.deepStrictEqual(
        listed,
        withShells.map((thread) => thread.id),
      );
    }).pipe(Effect.provide(paged));
  });

  it.effect(
    "keeps a page within the result budget when one row's background command is long",
    () => {
      const threads = [
        {
          ...shell("thread:long-command", "project:long", false),
          pendingBackgroundTasks: [
            { taskId: "shell-1", kind: "command" as const, description: "x".repeat(40_000) },
          ],
        },
        shell("thread:after-long-command", "project:long", false),
      ];
      const long = layerOrchestratorMcp({
        wrapThreads: (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            listActiveThreadPage: activePage(threads),
            readShellSnapshot: (options) => {
              const threadIds = options?.threadIds ?? [];
              return Effect.succeed(
                Effect.succeed(
                  makeShellSnapshot(threads.filter((thread) => threadIds.includes(thread.id))),
                ),
              );
            },
          }),
      });
      return Effect.gen(function* () {
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
        const page = yield* mcp.listThreads(client, { allProjects: true, limit: 1 });
        assert.deepStrictEqual(
          [page.threads.map((thread) => thread.threadId), page.nextCursor],
          [["thread:long-command"], 1],
        );
        assert.isAtMost(Buffer.byteLength(JSON.stringify(page), "utf8"), 30_000);
      }).pipe(Effect.provide(long));
    },
  );
});

describe("OrchestratorMcpService thread stop", () => {
  const driver = ProviderDriverKind.make("codex");
  const instanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId, model: "gpt-5.4" };
  const threadId = ThreadId.make("thread:mcp-stop");
  const client: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-stop"),
    requestNamespace: "client:mcp-stop",
    thread: undefined,
    client: { sessionId: "mcp-stop", label: "Claude Code", access: "full-access" },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  // A provider whose turns run until they are interrupted.
  const liveAdapter = (
    cwd: string,
    capabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilities,
  ): ProviderAdapter.ProviderAdapter["Service"] => ({
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId: appThreadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${appThreadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.providerTurnOrdinal,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            }).pipe(Effect.asVoid),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  });

  it.effect(
    "t3_thread_interrupt stop reports the run it interrupted on a running turn with a queued message",
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("mcp-thread-stop");
        const layerTest = layerIsolatedMcpEnvironment({
          name: "mcp-thread-stop",
          adapters: [liveAdapter(cwd)],
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const send = (text: string, type: "start_immediately" | "queue_after_active") =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`send:${text}`),
              threadId,
              messageId: MessageId.make(`message:${text}`),
              text,
              attachments: [],
              dispatchMode: { type },
              createdBy: "user",
              creationSource: "web",
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId: ProjectId.make("project:mcp-stop"),
            title: "Stop",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const running = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* send("work", "start_immediately");
          yield* worker.drain();
          yield* Fiber.join(running);
          yield* send("later", "queue_after_active");
          const before = yield* orchestrator.getThreadProjection(threadId);
          const runningRun = before.runs.find((run) => run.status === "running")!;
          assert.equal(before.runs.filter((run) => run.status === "queued").length, 1);
          // A task the thread delegated, running when the thread is stopped.
          const childRunning = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" &&
                event.threadId !== threadId &&
                event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId: threadId,
            parentRunId: runningRun.id,
            parentNodeId: runningRun.rootNodeId!,
            task: "child work",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const childThreadId = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!
            .childThreadId!;

          const stopper = {
            environmentId: EnvironmentId.make("environment:laptop"),
            threadId: ThreadId.make("thread:laptop-stopper"),
            title: "Laptop stopper",
          };
          const stopping = { ...client, client: { ...client.client!, senderThread: stopper } };
          const stopped = yield* service.interruptThread(stopping, {
            threadId,
            stop: true,
            clientRequestId: "stop",
            reason: "Make room",
          });
          assert.deepEqual(stopped, {
            threadId,
            runId: runningRun.id,
            status: "interrupt_requested",
          });
          // An agent's Stop must not read as the user's, on its thread or a task it delegated.
          const interrupts = (id: ThreadId) =>
            orchestrator
              .getThreadProjection(id)
              .pipe(
                Effect.map(({ turnItems }) =>
                  turnItems.flatMap((item) =>
                    item.type === "run_interrupt_request" ? [[item.message, item.stoppedBy]] : [],
                  ),
                ),
              );
          const expected = ["Stopped by an agent: Make room", stopper];
          assert.deepEqual(yield* interrupts(threadId), [expected]);
          assert.deepEqual(yield* interrupts(childThreadId), [expected]);
        }).pipe(Effect.provide(layerTest));
      }),
  );

  // A linked workflow keeps the run it started, so its stop names the one the restart cut off.
  it.effect("t3_thread_interrupt of a run that a restart cut off stops its continuation", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("mcp-thread-interrupt-restarted");
      const layerTest = layerIsolatedMcpEnvironment({
        name: "mcp-thread-interrupt-restarted",
        adapters: [liveAdapter(cwd)],
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:mcp-interrupt-restarted"),
          title: "Restarted",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:work"),
          threadId,
          messageId: MessageId.make("message:work"),
          text: "work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const cut = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: CommandId.make("restart"),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            {
              id: EventId.make("event:restart-cut"),
              type: "run.updated",
              threadId,
              runId: cut.id,
              occurredAt: now,
              payload: { ...cut, status: "cancelled", completedAt: now },
            },
          ],
          effects: [],
        });
        const running = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("continue"),
          threadId,
          messageId: MessageId.make("message:continue"),
          text: "Note: the T3 server restarted.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          restartContinuationOfRunId: cut.id,
          createdBy: "agent",
          creationSource: "server",
        });
        yield* worker.drain();
        yield* Fiber.join(running);
        const continuation = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
        assert.equal(continuation.status, "running");

        assert.deepEqual(yield* service.interruptThread(client, { threadId, runId: cut.id }), {
          threadId,
          runId: continuation.id,
          status: "interrupt_requested",
        });
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).turnItems.flatMap((item) =>
            item.type === "run_interrupt_request" ? [item.runId] : [],
          ),
          [continuation.id],
        );
      }).pipe(Effect.provide(layerTest));
    }),
  );

  it.effect("t3_thread_send refuses a different message under a clientRequestId already used", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("mcp-thread-send-reused-key");
      const layerTest = layerIsolatedMcpEnvironment({
        name: "mcp-thread-send-reused-key",
        adapters: [
          liveAdapter(cwd, {
            ...CodexProviderCapabilities,
            turns: {
              ...CodexProviderCapabilities.turns,
              supportsActiveSteering: false,
              supportsSteeringByInterruptRestart: true,
            },
          }),
        ],
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:mcp-send-reused-key"),
          title: "Reused key",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const running = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:work"),
          threadId,
          messageId: MessageId.make("message:work"),
          text: "work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(running);

        const first = yield* service.sendToThread(client, {
          threadId,
          message: "Message A",
          mode: "queue",
          clientRequestId: "k1",
        });
        assert.equal(first.delivery, "queued");
        assert.include(
          first.next ?? "",
          JSON.stringify({ action: "promote_to_steer", threadId, queuedRunId: first.runId }),
        );
        // What that call does here: a turn that could only be restarted keeps running.
        const threads = yield* ThreadManagementService.ThreadManagementService;
        assert.isFalse(
          yield* threads.steerQueuedRun({
            threadId,
            commandId: CommandId.make("promote:k1"),
            queuedRunId: RunId.make(first.runId),
          }),
        );
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).runs.map((run) => run.status),
          ["running", "queued"],
        );
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("edit:k1"),
          threadId,
          runId: RunId.make(first.runId),
          text: "Message A, edited by the user",
        });

        // The same call again is a retry and returns the first result, even after an edit.
        const retried = yield* service.sendToThread(client, {
          threadId,
          message: "Message A",
          mode: "queue",
          clientRequestId: "k1",
        });
        assert.equal(retried.runId, first.runId);

        const reused = yield* service
          .sendToThread(client, {
            threadId,
            message: "Message B",
            mode: "queue",
            clientRequestId: "k1",
          })
          .pipe(Effect.result);
        const texts = (yield* orchestrator.getThreadProjection(threadId)).messages.map(
          (message) => message.text,
        );
        // Either B is refused with an error, or it is delivered; never dropped in silence.
        assert.isTrue(
          Result.isFailure(reused) || texts.includes("Message B"),
          `Message B was neither refused nor delivered: ${JSON.stringify({ reused, texts })}`,
        );
      }).pipe(Effect.provide(layerTest));
    }),
  );

  it.effect(
    "task_cancel cancels a parent-queued follow-up and task_status accepts the listed id only from the owner",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "gpt-5.4" };
        const cwd = yield* checkpointWorkspace("task-cancel-and-list");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        let onInterrupt: Effect.Effect<void> = Effect.void;
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: CodexProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => onInterrupt),
        });
        const layerTest = OrchestratorMcpService.layer.pipe(
          Layer.provideMerge(
            McpToolkitSupport.makeMcpTestBaseLayer({
              prefix: "t3-task-cancel-and-list-",
              name: "task-cancel-and-list",
              adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
              environmentDescriptor: defaultEnvDescriptor,
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const parentThreadId = ThreadId.make("thread:task-cancel-and-list-parent");
          const otherThreadId = ThreadId.make("thread:task-cancel-and-list-other");
          const projectId = ProjectId.make("project:task-cancel-and-list");
          const watch = (predicate: (event: OrchestrationV2StoredEvent["event"]) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
          for (const [threadId, title, commandId] of [
            [parentThreadId, "Parent", "create-parent"],
            [otherThreadId, "Other", "create-other"],
          ] as const) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(commandId),
              threadId,
              projectId,
              title,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
              createdBy: "user",
              creationSource: "web",
            });
          }
          const parentRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a long task",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const childRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Run sleep 150",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;

          // Parent ends its turn while delegate runs: t3_thread_list exposes an id task_status accepts.
          const parent = turns.find((entry) => entry.turn.threadId === parentThreadId)!;
          const parentTurn = (yield* orchestrator.getThreadProjection(parentThreadId))
            .providerTurns[0]!;
          const parentSettled = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === parentRun.id &&
              event.payload.status !== "running",
          );
          const now = yield* DateTime.now;
          yield* Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...parentTurn, status: "completed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: parentTurn.providerThreadId,
                providerTurnId: parentTurn.id,
                runOrdinal: parent.turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(parent.events, event),
            { discard: true },
          );
          yield* Fiber.join(parentSettled);
          yield* worker.drain();

          const scopeOf = (threadId: ThreadId): McpInvocationScope => ({
            environmentId: defaultEnvDescriptor.environmentId,
            requestNamespace: `provider-session:${threadId}`,
            thread: {
              threadId,
              providerSessionId: `provider-session:${threadId}`,
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          });
          const owner = scopeOf(parentThreadId);
          const listed = yield* service.listThreads(owner, { allProjects: true });
          const row = (
            listed.threads.find((thread) => thread.threadId === parentThreadId)!
              .pendingBackgroundTasks ?? []
          ).find((entry) => entry.childThreadId === childThreadId);
          assert.isDefined(row);
          assert.equal(row.runId, parentRun.id);
          const listedStatus = yield* service
            .taskStatus(owner, NodeId.make(row.taskId))
            .pipe(Effect.result);
          assert.isTrue(Result.isSuccess(listedStatus));
          const wrongOwner = yield* service
            .taskStatus(scopeOf(otherThreadId), task.id)
            .pipe(Effect.flip);
          assert.equal(wrongOwner.code, "task_not_found");
          assert.include(wrongOwner.message, parentThreadId);

          // What the outside launch hint relies on: the wait says nothing of a child's question, the
          // launched thread names the child, and the child's own read shows the request.
          const outside: McpInvocationScope = {
            ...owner,
            thread: undefined,
            client: { sessionId: "outside", label: "Claude Code", access: "full-access" },
          };
          const readOutside = (threadId: ThreadId) =>
            service.readThread(outside, { threadId, limit: 1 });
          assert.equal((yield* readOutside(childThreadId)).thread.pendingRequestCount, 0);
          const childAsks = yield* watch((event) => event.type === "runtime-request.updated");
          yield* Queue.offer(child.events, {
            type: "runtime_request.updated",
            driver,
            threadId: childThreadId,
            runtimeRequest: makeRuntimeRequest({
              id: RuntimeRequestId.make("request:child-asks"),
              nodeId: child.turn.rootNodeId,
              providerTurnId: childTurn.id,
            }),
          });
          yield* Fiber.join(childAsks);
          const blocked = yield* service
            .waitForThread(outside, {
              threadId: parentThreadId,
              runId: parentRun.id,
              timeoutMs: 1,
              untilDelegatedWorkSettled: true,
            })
            .pipe(TestClock.withLive);
          assert.deepEqual(blocked, {
            threadId: parentThreadId,
            runId: parentRun.id,
            status: "completed",
            timedOut: true,
          });
          const launched = (yield* readOutside(parentThreadId)).thread;
          assert.equal(launched.pendingRequestCount, 0);
          assert.deepEqual(
            launched.pendingBackgroundTasks?.map((entry) => entry.childThreadId),
            [childThreadId],
          );
          const asking = (yield* readOutside(childThreadId)).thread;
          assert.equal(asking.pendingRequestCount, 1);
          assert.equal(asking.status, "running");

          // Queue a follow-up in the child via sendToThread, then cancel the delegated task.
          onInterrupt = Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...childTurn, status: "interrupted", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: childTurn.providerThreadId,
                providerTurnId: childTurn.id,
                runOrdinal: child.turn.runOrdinal,
                status: "interrupted",
                failure: null,
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(child.events, event),
            { discard: true },
          );
          const sent = yield* service.sendToThread(owner, {
            threadId: childThreadId,
            message: "Also check the logs",
            mode: "queue",
            clientRequestId: "queue-follow-up",
          });
          yield* worker.drain();
          assert.equal(sent.status, "queued");
          const cancelled = yield* service.cancelTask(owner, {
            taskId: task.id,
            clientRequestId: "cancel-task",
          });
          yield* worker.drain();
          assert.equal(cancelled.status, "cancel_requested");
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.equal(
            childAfter.runs.find((run) => run.id === child.turn.runId)?.status,
            "interrupted",
          );
          assert.equal(childAfter.runs.find((run) => run.id === sent.runId)?.status, "cancelled");
          assert.isFalse(Orchestrator.threadHasUnfinishedWork(childAfter));
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "delegated_task.project.request preserves the original bot as parent, clears brain checkout metadata, and refuses subagent helpers",
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("mcp-bot-project-parent");
        const layerAdapters = ProviderAdapterRegistry.layerSingle(liveAdapter(cwd));
        const layerDatabase = SqlitePersistence.layerMemory;
        const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
          { name: "mcp-bot-project-parent" },
          layerAdapters,
          { databaseLayer: layerDatabase, runEffectWorker: false },
        );
        const botsProjectId = ProjectId.make("project:bots");
        const destinationProjectId = ProjectId.make("project:destination");
        const botThreadId = ThreadId.make("thread:bot-original");
        const helperCommandId = CommandId.make("command:bot-project-helper");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create:bot-parent"),
            threadId: botThreadId,
            projectId: botsProjectId,
            title: "Sevro",
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: "main",
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send:bot-parent"),
            threadId: botThreadId,
            messageId: MessageId.make("msg:bot-parent"),
            text: "Fix the destination project.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          const parentProjection = yield* orchestrator.getThreadProjection(botThreadId);
          const parentRun = parentProjection.runs[0]!;
          assert.isNotNull(parentRun.rootNodeId);
          yield* orchestrator.dispatch({
            type: "delegated_task.project.request",
            projectId: destinationProjectId,
            commandId: helperCommandId,
            parentThreadId: botThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            task: "Inspect tests in destination project.",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          const childId = IdAllocator.derive.delegatedTaskThread({ commandId: helperCommandId });
          const child = yield* orchestrator.getThreadProjection(childId);
          assert.equal(child.thread.projectId, destinationProjectId);
          assert.equal(child.thread.lineage.parentThreadId, botThreadId);
          assert.equal(child.thread.lineage.rootThreadId, botThreadId);
          assert.equal(child.thread.lineage.relationshipToParent, "subagent");
          assert.isNull(child.thread.worktreePath);
          assert.isNull(child.thread.branch);
          assert.isNull(child.thread.branchPullRequest ?? null);
          assert.deepEqual(child.thread.issues ?? [], []);
          assert.isNull(child.thread.group ?? null);

          const childRun = child.runs[0]!;
          assert.isNotNull(childRun.rootNodeId);
          const nestedError = yield* Effect.flip(
            orchestrator.dispatch({
              type: "delegated_task.project.request",
              projectId: ProjectId.make("project:third"),
              commandId: CommandId.make("command:nested-project-helper"),
              parentThreadId: childId,
              parentRunId: childRun.id,
              parentNodeId: childRun.rootNodeId!,
              modelSelection,
              runtimeMode: "approval-required",
              interactionMode: "default",
              task: "Attempt nested cross-project delegation.",
              completionWake: "always",
              createdBy: "agent",
              creationSource: "mcp",
            }),
          );
          assert.equal(nestedError._tag, "OrchestratorDispatchError");
        }).pipe(Effect.provide(layerOrchestrator));
      }),
  );
});
