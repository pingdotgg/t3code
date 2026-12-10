// @effect-diagnostics nodeBuiltinImport:off -- Bind an isolated WebSocket server fixture.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import * as FileSystem from "effect/FileSystem";
import { Command } from "effect/cli";
import { HttpRouter, HttpServer } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { vi } from "vite-plus/test";

import * as AssetSigner from "../assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "../assets/WorkspacePreviewRevisions.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as CheckpointDiffQuery from "../checkpointing/CheckpointDiffQuery.ts";
import * as ServerConfigModule from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ProcessDiagnostics from "../diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "../diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "../diagnostics/TraceDiagnostics.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "../environment/RemoteOpenTargets.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EnvironmentTheme from "../environmentTheme.ts";
import * as FeedbackStore from "../feedback/FeedbackStore.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as GuestShareService from "../guest/GuestShareService.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerConnections from "../issue/IssueTrackerConnections.ts";
import * as Keybindings from "../keybindings.ts";
import * as AgentMcpServers from "../mcp/AgentMcpServers.ts";
import * as McpAppRequests from "../mcpApps/McpAppRequests.ts";
import * as McpSignIn from "../mcpApps/McpSignIn.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as NativeChildWorkQuery from "../orchestration-v2/NativeChildWorkQuery.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as OtlpEndpointCheck from "../observability/OtlpEndpointCheck.ts";
import * as PeerClientPairing from "../peer/PeerClientPairing.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerThreadRelay from "../peer/PeerThreadRelay.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as DatabaseStorage from "../persistence/DatabaseStorage.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../project/AgentSessionScanner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectEnrichment from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ThreadWorkspaceService from "../project/ThreadWorkspaceService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as AcpRegistrySessions from "../provider/AcpRegistrySessions.ts";
import * as AntigravityInstallation from "../provider/AntigravityInstallation.ts";
import * as CodexInstallation from "../provider/CodexInstallation.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstallation from "../provider/providerInstallation.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderMaintenanceRunner from "../provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ResourceTelemetry from "../resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "../review/ReviewService.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretCheck from "../secrets/SecretCheck.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as NpmRelease from "../cloud/npmRelease.ts";
import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import * as ServerLifecycleEvents from "../serverLifecycleEvents.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as SourceControlDiscovery from "../sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "../sourceControl/SourceControlSignIn.ts";
import * as StorageCleanup from "../storageCleanup.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as TriageService from "../triage/TriageService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as VcsProvisioningService from "../vcs/VcsProvisioningService.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as Workflows from "../workflows/Workflows.ts";
import * as WorkflowRuntime from "../workflows/WorkflowRuntime.ts";
// oxlint-disable-next-line t3code/no-layout-command-approval-writes -- Test harness mounts Ws.layer which requires LayoutCommandApprovalWrites.
import * as LayoutCommandApprovalWrites from "../workspace/LayoutCommandApprovalWrites.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as Ws from "../ws.ts";
import { threadCommand } from "./thread.ts";
import {
  makeThreadWatchReducer,
  resumingThreadStream,
  type ThreadWatchEvent,
} from "./threadWatch.ts";

const authHooks = vi.hoisted(() => ({
  issuedRequests: [] as Array<unknown>,
  revokedSessionIds: [] as Array<string>,
  nextToken: "synthetic-watch-token",
}));

const setupAuthHooks = () => {
  authHooks.issuedRequests.length = 0;
  authHooks.revokedSessionIds.length = 0;
  authHooks.nextToken = "synthetic-watch-token";
};

vi.mock("../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueSession: (input) =>
        Effect.map(DateTime.now, (expiresAt) => {
          authHooks.issuedRequests.push(input);
          const sessionId = AuthSessionId.make("watch-test-session");
          return {
            sessionId,
            token: authHooks.nextToken,
            method: "bearer-access-token" as const,
            scopes: [...(input?.scopes ?? [])],
            subject: input?.subject ?? "cli",
            client: {
              ...(input?.label === undefined ? {} : { label: input.label }),
              deviceType: "bot" as const,
            },
            expiresAt,
          };
        }),
      revokeSession: (sessionId) =>
        Effect.sync(() => {
          authHooks.revokedSessionIds.push(sessionId);
          return true;
        }),
    }),
  };
});

const threadId = ThreadId.make("thread-watch-1");
const projectId = ProjectId.make("project-watch-1");
const providerInstanceId = ProviderInstanceId.make("codex");
const t0 = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const t1 = DateTime.makeUnsafe("2026-01-01T00:00:01.000Z");
const t2 = DateTime.makeUnsafe("2026-01-01T00:00:02.000Z");
const t3 = DateTime.makeUnsafe("2026-01-01T00:00:03.000Z");

const makeThread = (id: ThreadId = threadId): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id,
  projectId,
  title: "Watch test thread",
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  createdAt: t0,
  updatedAt: t0,
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
});

const makeRun = (overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run => ({
  id: RunId.make("run-1"),
  threadId,
  ordinal: 1,
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make("msg-user-1"),
  rootNodeId: NodeId.make("node-1"),
  activeAttemptId: null,
  status: "starting",
  queuePosition: null,
  requestedAt: t0,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const makeNode = (
  overrides: Partial<OrchestrationV2ExecutionNode> = {},
): OrchestrationV2ExecutionNode => ({
  id: NodeId.make("node-1"),
  threadId,
  runId: RunId.make("run-1"),
  parentNodeId: null,
  rootNodeId: NodeId.make("node-1"),
  kind: "root_turn",
  status: "running",
  countsForRun: true,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  runtimeRequestId: null,
  checkpointScopeId: null,
  startedAt: t0,
  completedAt: null,
  ...overrides,
});

const makeMessage = (
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage => ({
  createdBy: "agent",
  creationSource: "provider",
  id: MessageId.make("msg-1"),
  threadId,
  runId: RunId.make("run-1"),
  nodeId: NodeId.make("node-1"),
  role: "assistant",
  text: "Done.",
  attachments: [],
  streaming: false,
  createdAt: t1,
  updatedAt: t1,
  ...overrides,
});

const makeRequest = (
  overrides: Partial<OrchestrationV2RuntimeRequest> = {},
): OrchestrationV2RuntimeRequest => ({
  id: RuntimeRequestId.make("req-1"),
  nodeId: NodeId.make("node-1"),
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input",
  status: "pending",
  responseCapability: { type: "message" },
  createdAt: t1,
  resolvedAt: null,
  ...overrides,
});

const makeProjection = (
  overrides: Partial<OrchestrationV2ThreadProjection> = {},
): OrchestrationV2ThreadProjection => ({
  thread: makeThread(),
  runs: [],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [],
  plans: [],
  turnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [],
  updatedAt: t0,
  ...overrides,
});

const makeSnapshotItem = (
  snapshotSequence: number,
  projection: OrchestrationV2ThreadProjection = makeProjection(),
): OrchestrationV2ThreadStreamItem => ({
  kind: "snapshot",
  snapshotSequence,
  projection,
});

const makeStoredEvent = (
  sequence: number,
  event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">,
  targetThreadId: ThreadId = threadId,
): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`evt-${sequence}`),
    threadId: targetThreadId,
    ...event,
  } as OrchestrationV2DomainEvent,
});

const makeStreamEventItem = (
  sequence: number,
  event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">,
  targetThreadId: ThreadId = threadId,
): OrchestrationV2ThreadStreamItem => ({
  kind: "event",
  sequence,
  event: makeStoredEvent(sequence, event, targetThreadId).event,
});

it("emits run_started, message_added, and run_finished once across a live turn lifecycle", () => {
  const reduce = makeThreadWatchReducer(threadId);
  const completedRun = makeRun({
    id: RunId.make("run-0"),
    ordinal: 1,
    status: "completed",
    startedAt: t0,
    completedAt: t0,
  });
  const priorMessage = makeMessage({
    id: MessageId.make("msg-0"),
    runId: completedRun.id,
    text: "Old",
  });

  assert.deepStrictEqual(
    reduce(
      makeSnapshotItem(10, makeProjection({ runs: [completedRun], messages: [priorMessage] })),
    ),
    { events: [], done: false },
  );

  // Overlapping sequence <= snapshotSequence must be ignored.
  const run2 = makeRun({ id: RunId.make("run-2"), ordinal: 2, status: "starting" });
  assert.deepStrictEqual(
    reduce(makeStreamEventItem(10, { type: "run.created", occurredAt: t1, payload: run2 })),
    { events: [], done: false },
  );

  assert.deepStrictEqual(
    reduce(makeStreamEventItem(11, { type: "run.created", occurredAt: t1, payload: run2 })),
    {
      events: [
        {
          type: "run_started",
          threadId,
          runId: run2.id,
          status: "starting",
          providerInstanceId,
          model: "gpt-5.4",
          occurredAt: DateTime.formatIso(t1),
        },
      ],
      done: false,
    },
  );

  // Subsequent active status transitions must not duplicate run_started.
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(12, {
        type: "run.updated",
        occurredAt: t1,
        payload: { ...run2, status: "running", startedAt: t1 },
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(13, {
        type: "run.updated",
        occurredAt: t1,
        payload: { ...run2, status: "waiting", startedAt: t1 },
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(14, {
        type: "run.updated",
        occurredAt: t2,
        payload: { ...run2, status: "running", startedAt: t1 },
      }),
    ),
    { events: [], done: false },
  );

  // Queued runs wait until they actually become active.
  const queuedRun = makeRun({ id: RunId.make("run-queued"), ordinal: 3, status: "queued" });
  assert.deepStrictEqual(
    reduce(makeStreamEventItem(15, { type: "run.created", occurredAt: t2, payload: queuedRun })),
    { events: [], done: false },
  );

  // Streaming assistant messages emit only once settled, and ignore subsequent non-streaming updates.
  const msg2 = makeMessage({
    id: MessageId.make("msg-2"),
    runId: run2.id,
    text: "Partial",
    streaming: true,
  });
  assert.deepStrictEqual(
    reduce(makeStreamEventItem(16, { type: "message.updated", occurredAt: t2, payload: msg2 })),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(17, {
        type: "message.updated",
        occurredAt: t2,
        payload: { ...msg2, text: "Final reply", streaming: false, updatedAt: t2 },
      }),
    ),
    {
      events: [
        {
          type: "message_added",
          threadId,
          runId: run2.id,
          messageId: msg2.id,
          role: "assistant",
          text: "Final reply",
          occurredAt: DateTime.formatIso(t2),
        },
      ],
      done: false,
    },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(18, {
        type: "message.updated",
        occurredAt: t3,
        payload: { ...msg2, text: "Final reply", streaming: false, updatedAt: t3 },
      }),
    ),
    { events: [], done: false },
  );

  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(19, {
        type: "run.output-submitted",
        occurredAt: t3,
        payload: {
          runId: run2.id,
          output: { value: { ok: true }, submittedAt: DateTime.formatIso(t3) },
        },
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(20, {
        type: "run.updated",
        occurredAt: t3,
        payload: { ...run2, status: "completed", startedAt: t1, completedAt: t3 },
      }),
    ),
    {
      events: [
        {
          type: "run_finished",
          threadId,
          runId: run2.id,
          status: "completed",
          error: null,
          output: { ok: true },
          occurredAt: DateTime.formatIso(t3),
        },
      ],
      done: false,
    },
  );

  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(21, {
        type: "thread.deleted",
        occurredAt: t3,
        payload: makeThread(),
      }),
    ),
    { events: [], done: true },
  );
});

it("emits active snapshot state once and skips stale historical interactive cards", () => {
  const reduce = makeThreadWatchReducer(threadId);
  const activeRun = makeRun({ id: RunId.make("run-active"), status: "waiting", startedAt: t1 });
  const node = makeNode({ id: NodeId.make("node-active"), runId: activeRun.id });
  const pendingReq = makeRequest({
    id: RuntimeRequestId.make("req-pending"),
    nodeId: node.id,
    kind: "permission",
    status: "pending",
    createdAt: t1,
  });
  const resolvedReq = makeRequest({
    id: RuntimeRequestId.make("req-resolved"),
    nodeId: node.id,
    kind: "user_input",
    status: "resolved",
    createdAt: t0,
    resolvedAt: t1,
  });
  const activeSecretCard: OrchestrationV2TurnItem = {
    id: TurnItemId.make("item-secret"),
    threadId,
    runId: activeRun.id,
    nodeId: node.id,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "waiting",
    title: null,
    startedAt: t2,
    completedAt: null,
    updatedAt: t2,
    type: "secret_request",
    label: "API key",
    reason: "Needed for API call",
    secretStatus: "pending",
  };
  const activeLinkCard: OrchestrationV2TurnItem = {
    id: TurnItemId.make("item-link-active"),
    threadId,
    runId: activeRun.id,
    nodeId: node.id,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "waiting",
    title: null,
    startedAt: t3,
    completedAt: null,
    updatedAt: t3,
    type: "link_request",
    reason: "Link workstation",
    linkStatus: "pending",
  };
  const staleLinkCard: OrchestrationV2TurnItem = {
    id: TurnItemId.make("item-link-stale"),
    threadId,
    runId: RunId.make("run-old"),
    nodeId: NodeId.make("node-old"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "waiting",
    title: null,
    startedAt: t0,
    completedAt: null,
    updatedAt: t0,
    type: "link_request",
    reason: "Link VPS",
    linkStatus: "pending",
  };

  const laterUserMsg = makeMessage({
    id: MessageId.make("msg-user-later"),
    runId: activeRun.id,
    createdBy: "user",
    creationSource: "web",
    role: "user",
    text: "Continue",
    createdAt: t1,
    updatedAt: t1,
  });

  const snap = reduce(
    makeSnapshotItem(
      5,
      makeProjection({
        runs: [activeRun],
        nodes: [node],
        messages: [laterUserMsg],
        runtimeRequests: [resolvedReq, pendingReq],
        turnItems: [staleLinkCard, activeSecretCard, activeLinkCard],
      }),
    ),
  );
  assert.deepStrictEqual(snap, {
    events: [
      {
        type: "run_started",
        threadId,
        runId: activeRun.id,
        status: "waiting",
        providerInstanceId,
        model: "gpt-5.4",
        occurredAt: DateTime.formatIso(t1),
      },
      {
        type: "waiting_for_input",
        threadId,
        runId: activeRun.id,
        requestId: "req-pending",
        kind: "approval",
        requestKind: "permission",
        occurredAt: DateTime.formatIso(t1),
      },
      {
        type: "waiting_for_input",
        threadId,
        runId: activeRun.id,
        requestId: "item-secret",
        kind: "user_input",
        requestKind: "secret_request",
        occurredAt: DateTime.formatIso(t2),
      },
      {
        type: "waiting_for_input",
        threadId,
        runId: activeRun.id,
        requestId: "item-link-active",
        kind: "user_input",
        requestKind: "link_request",
        occurredAt: DateTime.formatIso(t3),
      },
    ],
    done: false,
  });

  // Live re-delivery of the same pending request or resolved card does not duplicate.
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(6, {
        type: "runtime-request.updated",
        occurredAt: t2,
        payload: pendingReq,
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(7, {
        type: "turn-item.updated",
        occurredAt: t3,
        payload: activeSecretCard,
      }),
    ),
    { events: [], done: false },
  );

  // Pending link requests stay active after their own run completes until a later turn supersedes them.
  const finishedRun = makeRun({
    id: RunId.make("run-finished"),
    status: "completed",
    requestedAt: t0,
    startedAt: t0,
    completedAt: t1,
  });
  const initialUserMsg = makeMessage({
    id: MessageId.make("msg-user-initial"),
    runId: finishedRun.id,
    createdBy: "user",
    creationSource: "web",
    role: "user",
    text: "Link my VPS",
    createdAt: t0,
    updatedAt: t0,
  });
  const postRunLinkCard: OrchestrationV2TurnItem = {
    ...activeLinkCard,
    id: TurnItemId.make("item-link-post-run"),
    runId: finishedRun.id,
    startedAt: t1,
    updatedAt: t1,
  };
  assert.deepStrictEqual(
    makeThreadWatchReducer(threadId)(
      makeSnapshotItem(
        8,
        makeProjection({
          runs: [finishedRun],
          messages: [initialUserMsg],
          turnItems: [postRunLinkCard],
        }),
      ),
    ),
    {
      events: [
        {
          type: "waiting_for_input",
          threadId,
          runId: finishedRun.id,
          requestId: "item-link-post-run",
          kind: "user_input",
          requestKind: "link_request",
          occurredAt: DateTime.formatIso(t1),
        },
      ],
      done: false,
    },
  );

  const laterCompletedRun = makeRun({
    id: RunId.make("run-later"),
    ordinal: 2,
    status: "completed",
    requestedAt: t2,
    startedAt: t2,
    completedAt: t3,
  });
  assert.deepStrictEqual(
    makeThreadWatchReducer(threadId)(
      makeSnapshotItem(
        9,
        makeProjection({
          runs: [finishedRun, laterCompletedRun],
          turnItems: [{ ...staleLinkCard, runId: finishedRun.id }],
        }),
      ),
    ),
    { events: [], done: false },
  );
});

it("handles error attachment, role mapping, node runId lookup, and interactive cards", () => {
  const reduce = makeThreadWatchReducer(threadId);
  const failRun = makeRun({ id: RunId.make("run-fail"), status: "running", startedAt: t1 });
  const dynamicNode = makeNode({ id: NodeId.make("node-dyn"), runId: failRun.id });
  assert.deepStrictEqual(
    reduce(makeSnapshotItem(0, makeProjection({ runs: [failRun] }))).events.map(
      (event) => event.type,
    ),
    ["run_started"],
  );

  assert.deepStrictEqual(
    reduce(makeStreamEventItem(1, { type: "node.updated", occurredAt: t1, payload: dynamicNode })),
    { events: [], done: false },
  );
  // auth_refresh and dynamic_tool_call are ignored; mcp-elicitation maps to user_input.
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(2, {
        type: "runtime-request.updated",
        occurredAt: t1,
        payload: makeRequest({ id: RuntimeRequestId.make("req-auth"), kind: "auth_refresh" }),
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(3, {
        type: "runtime-request.updated",
        occurredAt: t1,
        payload: makeRequest({ id: RuntimeRequestId.make("req-dyn"), kind: "dynamic_tool_call" }),
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(4, {
        type: "runtime-request.updated",
        occurredAt: t1,
        payload: makeRequest({
          id: RuntimeRequestId.make("req-mcp"),
          nodeId: dynamicNode.id,
          kind: "mcp-elicitation",
        }),
      }),
    ),
    {
      events: [
        {
          type: "waiting_for_input",
          threadId,
          runId: failRun.id,
          requestId: "req-mcp",
          kind: "user_input",
          requestKind: "mcp-elicitation",
          occurredAt: DateTime.formatIso(t1),
        },
      ],
      done: false,
    },
  );

  // The root node's failed error item attaches to run_finished; a later subagent error does not.
  const failErrorItem: OrchestrationV2TurnItem = {
    id: TurnItemId.make("item-err"),
    threadId,
    runId: failRun.id,
    nodeId: failRun.rootNodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "failed",
    title: "Error",
    startedAt: t2,
    completedAt: t2,
    updatedAt: t2,
    type: "error",
    failure: {
      class: "provider_error",
      message: "Rate limit\nreached",
      code: "429",
      retryable: false,
    },
  };
  const subagentErrorItem: OrchestrationV2TurnItem = {
    ...failErrorItem,
    id: TurnItemId.make("item-err-subagent"),
    nodeId: dynamicNode.id,
    ordinal: 3,
    updatedAt: t3,
    failure: { ...failErrorItem.failure, message: "Subagent failed" },
  };
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(5, {
        type: "turn-item.updated",
        occurredAt: t2,
        payload: failErrorItem,
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(6, {
        type: "turn-item.updated",
        occurredAt: t2,
        payload: subagentErrorItem,
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(7, {
        type: "run.updated",
        occurredAt: t2,
        payload: { ...failRun, status: "failed", completedAt: t2 },
      }),
    ),
    {
      events: [
        {
          type: "run_finished",
          threadId,
          runId: failRun.id,
          status: "failed",
          error: "Rate limit\nreached",
          occurredAt: DateTime.formatIso(t2),
        },
      ],
      done: false,
    },
  );

  // Message role mapping: user, system, idleCompaction -> system, empty skipped, attachment-only kept.
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(8, {
        type: "message.updated",
        occurredAt: t2,
        payload: makeMessage({ id: MessageId.make("msg-empty"), role: "assistant", text: "" }),
      }),
    ),
    { events: [], done: false },
  );
  const attachmentUserMsg = makeMessage({
    id: MessageId.make("msg-attach"),
    createdBy: "user",
    creationSource: "web",
    role: "user",
    text: "",
    attachments: [
      { type: "image", id: "att-1", name: "shot.png", mimeType: "image/png", sizeBytes: 12 },
    ],
  });
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(9, {
        type: "message.updated",
        occurredAt: t2,
        payload: attachmentUserMsg,
      }),
    ).events.map((event) => (event.type === "message_added" ? event.role : null)),
    ["user"],
  );
  const idleCompactionMsg = makeMessage({
    id: MessageId.make("msg-compact"),
    createdBy: "agent",
    creationSource: "server",
    role: "user",
    text: "/compact",
    idleCompaction: "beforeCacheExpires",
  });
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(10, {
        type: "message.updated",
        occurredAt: t3,
        payload: idleCompactionMsg,
      }),
    ).events.map((event) => (event.type === "message_added" ? event.role : null)),
    ["system"],
  );

  // A retried run that reuses the same run.id clears prior error/dedup state and emits again.
  const cancelledErrorItem: OrchestrationV2TurnItem = { ...failErrorItem, status: "cancelled" };
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(11, {
        type: "turn-item.updated",
        occurredAt: t3,
        payload: cancelledErrorItem,
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(12, {
        type: "run.updated",
        occurredAt: t3,
        payload: { ...failRun, status: "preparing", completedAt: null },
      }),
    ),
    {
      events: [
        {
          type: "run_started",
          threadId,
          runId: failRun.id,
          status: "preparing",
          providerInstanceId,
          model: "gpt-5.4",
          occurredAt: DateTime.formatIso(t3),
        },
      ],
      done: false,
    },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(13, {
        type: "run.updated",
        occurredAt: t3,
        payload: { ...failRun, status: "running", completedAt: null },
      }),
    ),
    { events: [], done: false },
  );
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(14, {
        type: "run.updated",
        occurredAt: t3,
        payload: { ...failRun, status: "interrupted", completedAt: t3 },
      }),
    ),
    {
      events: [
        {
          type: "run_finished",
          threadId,
          runId: failRun.id,
          status: "interrupted",
          error: null,
          occurredAt: DateTime.formatIso(t3),
        },
      ],
      done: false,
    },
  );
  assert.deepStrictEqual(
    reduce(
      makeSnapshotItem(
        15,
        makeProjection({
          runs: [{ ...failRun, status: "preparing", startedAt: t3, completedAt: null }],
          turnItems: [cancelledErrorItem],
        }),
      ),
    ),
    {
      events: [
        {
          type: "run_started",
          threadId,
          runId: failRun.id,
          status: "preparing",
          providerInstanceId,
          model: "gpt-5.4",
          occurredAt: DateTime.formatIso(t3),
        },
      ],
      done: false,
    },
  );
});

it("finishes announced runs on a resnapshot and asks for background work that needs the user", () => {
  const reduce = makeThreadWatchReducer(threadId);
  const historyRun = makeRun({
    id: RunId.make("run-history"),
    status: "failed",
    startedAt: t0,
    completedAt: t0,
  });
  const activeRun = makeRun({
    id: RunId.make("run-active"),
    ordinal: 2,
    status: "running",
    startedAt: t1,
  });
  const queuedRun = makeRun({ id: RunId.make("run-queued"), ordinal: 3, status: "queued" });
  const historyMessage = makeMessage({
    id: MessageId.make("msg-history"),
    runId: historyRun.id,
    createdAt: t0,
    updatedAt: t0,
  });
  const activeReply = makeMessage({
    id: MessageId.make("msg-active-reply"),
    runId: activeRun.id,
    text: "Partial",
    streaming: true,
    createdAt: t0,
    updatedAt: t1,
  });
  const signInTask = {
    taskId: "task-sign-in",
    kind: "command" as const,
    runId: activeRun.id,
    awaited: true as const,
    needsUserAction: true as const,
    needsUserActionAt: DateTime.formatIso(t1),
  };
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread-1"),
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: 1,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [signInTask, { taskId: "task-dev-server", kind: "command" }],
    createdAt: t0,
    updatedAt: t1,
  };

  assert.deepStrictEqual(
    reduce(
      makeSnapshotItem(
        5,
        makeProjection({
          runs: [historyRun, activeRun, queuedRun],
          messages: [historyMessage, activeReply],
          providerThreads: [providerThread],
        }),
      ),
    ).events.map((event) => [event.type, "runId" in event ? event.runId : null]),
    [
      ["run_started", activeRun.id],
      ["waiting_for_input", activeRun.id],
    ],
  );

  // A queued run cancelled before it started was never announced, so it never finishes.
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(6, {
        type: "run.updated",
        occurredAt: t2,
        payload: { ...queuedRun, status: "cancelled", completedAt: t2 },
      }),
    ),
    { events: [], done: false },
  );

  const rootError: OrchestrationV2TurnItem = {
    id: TurnItemId.make("item-root-error"),
    threadId,
    runId: activeRun.id,
    nodeId: activeRun.rootNodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 4,
    status: "failed",
    title: "Error",
    startedAt: t3,
    completedAt: t3,
    updatedAt: t3,
    type: "error",
    failure: { class: "provider_error", message: "Provider crashed", code: null, retryable: false },
  };
  // A run that started and ended while the stream was down, with its prompt.
  const outageRun = makeRun({
    id: RunId.make("run-outage"),
    ordinal: 4,
    status: "completed",
    userMessageId: MessageId.make("msg-outage-prompt"),
    requestedAt: t2,
    startedAt: t2,
    completedAt: t3,
  });
  const outagePrompt = makeMessage({
    id: MessageId.make("msg-outage-prompt"),
    runId: outageRun.id,
    createdBy: "user",
    creationSource: "web",
    role: "user",
    text: "Next step",
    createdAt: t2,
    updatedAt: t2,
  });
  // An older message outside the first snapshot's window is history, not outage activity.
  const offWindowHistory = makeMessage({
    id: MessageId.make("msg-off-window"),
    runId: historyRun.id,
    text: "Old",
    createdAt: t0,
    updatedAt: t0,
  });
  // After a reconnect the server may answer with a fresh snapshot instead of a replay.
  assert.deepStrictEqual(
    reduce(
      makeSnapshotItem(
        9,
        makeProjection({
          runs: [
            historyRun,
            { ...activeRun, status: "failed", completedAt: t3 },
            { ...queuedRun, status: "cancelled", completedAt: t2 },
            outageRun,
          ],
          messages: [
            offWindowHistory,
            historyMessage,
            { ...activeReply, text: "Finished reply", streaming: false, updatedAt: t3 },
            outagePrompt,
          ],
          turnItems: [rootError],
          providerThreads: [providerThread],
        }),
      ),
    ),
    {
      events: [
        {
          type: "run_started",
          threadId,
          runId: outageRun.id,
          status: "running",
          providerInstanceId,
          model: "gpt-5.4",
          occurredAt: DateTime.formatIso(t2),
        },
        {
          type: "message_added",
          threadId,
          runId: activeRun.id,
          messageId: activeReply.id,
          role: "assistant",
          text: "Finished reply",
          occurredAt: DateTime.formatIso(t3),
        },
        {
          type: "message_added",
          threadId,
          runId: outageRun.id,
          messageId: outagePrompt.id,
          role: "user",
          text: "Next step",
          occurredAt: DateTime.formatIso(t2),
        },
        {
          type: "run_finished",
          threadId,
          runId: activeRun.id,
          status: "failed",
          error: "Provider crashed",
          occurredAt: DateTime.formatIso(t3),
        },
        {
          type: "run_finished",
          threadId,
          runId: outageRun.id,
          status: "completed",
          error: null,
          occurredAt: DateTime.formatIso(t3),
        },
      ],
      done: false,
    },
  );

  // The same task asking again later is a new wait.
  assert.deepStrictEqual(
    reduce(
      makeStreamEventItem(10, {
        type: "provider-thread.updated",
        occurredAt: t3,
        payload: {
          ...providerThread,
          pendingBackgroundTasks: [{ ...signInTask, needsUserActionAt: DateTime.formatIso(t3) }],
        },
      }),
    ),
    {
      events: [
        {
          type: "waiting_for_input",
          threadId,
          runId: activeRun.id,
          requestId: "task-sign-in",
          kind: "user_input",
          requestKind: "background_task",
          occurredAt: DateTime.formatIso(t3),
        },
      ],
      done: false,
    },
  );
});

it.effect("resumes a dropped stream from its last sequence and gives up after three tries", () =>
  Effect.gen(function* () {
    const dropped = { _tag: "Dropped" } as const;
    const refused = { _tag: "Refused" } as const;
    type TestStream = Stream.Stream<
      OrchestrationV2ThreadStreamItem,
      typeof dropped | typeof refused
    >;
    const opened: Array<number | undefined> = [];
    const attempts: ReadonlyArray<TestStream> = [
      Stream.concat(Stream.make(makeSnapshotItem(4)), Stream.fail(dropped)),
      Stream.fail(dropped),
      Stream.concat(
        Stream.make(
          makeStreamEventItem(7, {
            type: "thread.deleted",
            occurredAt: t1,
            payload: makeThread(),
          }),
        ),
        Stream.fail(dropped),
      ),
      Stream.fail(dropped),
      Stream.fail(dropped),
      Stream.fail(dropped),
    ];
    const fiber = yield* resumingThreadStream(
      (afterSequence) => {
        opened.push(afterSequence);
        return attempts[opened.length - 1] ?? Stream.fail(refused);
      },
      (error) => error._tag === "Dropped",
    ).pipe(
      Stream.map((item) => item.kind),
      Stream.runCollect,
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    );
    // A newer sequence resets the backoff, so the delays run 250ms, 500ms, then 250ms, 500ms, 1s.
    for (const millis of [250, 500, 250, 500, 1000]) {
      yield* TestClock.adjust(Duration.millis(millis));
    }
    assert.deepStrictEqual(yield* Fiber.join(fiber), dropped);
    assert.deepStrictEqual(opened, [undefined, 4, 4, 7, 7, 7]);

    const neverDelivered: Array<number | undefined> = [];
    const initialFailure = yield* resumingThreadStream(
      (afterSequence) => {
        neverDelivered.push(afterSequence);
        return Stream.fail(dropped);
      },
      () => true,
    ).pipe(Stream.runCollect, Effect.flip);
    assert.deepStrictEqual(initialFailure, dropped);
    assert.deepStrictEqual(neverDelivered, [undefined]);

    const notResumable: Array<number | undefined> = [];
    yield* resumingThreadStream(
      (afterSequence): TestStream => {
        notResumable.push(afterSequence);
        return Stream.concat(Stream.make(makeSnapshotItem(4)), Stream.fail(refused));
      },
      (error) => error._tag === "Dropped",
    ).pipe(Stream.runCollect, Effect.flip);
    assert.deepStrictEqual(notResumable, [undefined]);
  }),
);

const layerUnusedWsRpcServices = Layer.mergeAll(
  Layer.mock(BuiltInDrivers.SourceControlDrivers)({ kinds: [], loaded: () => [] }),
  Layer.mock(DocumentText.DocumentText)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(SecretCheck.SecretCheck)({}),
  Layer.mock(WorkspacePaths.WorkspacePaths)({}),
  Layer.mock(TraceDiagnostics.TraceDiagnostics)({}),
  Layer.mock(TriageService.TriageService)({}),
  Layer.mock(TextGenerators.TextGenerators)({}),
  Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
  Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
  Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
  Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
  Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({}),
  Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
  Layer.mock(AgentSessionScanner.AgentSessionScanner)({}),
  Layer.mock(AnalyticsService.AnalyticsService)({ recordOwners: () => Effect.void }),
  Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: "/unused",
    supported: true,
  }),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
  Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
  Layer.mock(NativeChildWorkQuery.NativeChildWorkQuery)({}),
  Layer.mock(CommandOutputHub.CommandOutputHub)({}),
  ThreadViewers.layer,
  Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "/unused" }),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(EnvironmentTheme.EnvironmentThemeService)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(HostResources.HostResources)({}),
  Layer.mock(McpAppRequests.McpAppRequests)({}),
  Layer.mock(McpSignIn.McpSignIn)({}),
  Layer.mock(AgentMcpServers.AgentMcpServers)({}),
  Layer.mock(ModelManifest.ModelManifest)({}),
  // A resumed subscription sees its cursor behind pruned events, so it gets a fresh snapshot.
  Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
    latestAgentSequence: () => Effect.succeed(1),
    prunedThroughSequence: Effect.succeed(1),
  }),
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(OtlpEndpointCheck.OtlpEndpointCheck)({}),
  Layer.mock(PairingGrantStore.PairingGrantStore)({}),
  Layer.mock(PeerLinks.PeerLinks)({}),
  Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
  Layer.mock(PeerThreadRelay.PeerThreadRelay)({}),
  Layer.mock(PeerClientPairing.PeerClientPairing)({}),
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({}),
  Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({}),
  Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(ProjectStore.ProjectStoreV2)({}),
  Layer.mock(ProviderAuthService.ProviderAuthService)({}),
  Layer.mock(ProviderInstallation.ProviderInstallation)({}),
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
  Layer.mock(ProviderLatestVersions.ProviderLatestVersions)({}),
  Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
  Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService.PullRequestService)({}),
  Layer.mock(IssueService.IssueService)({}),
  Layer.mock(ThreadIssueService.ThreadIssueService)({}),
  Layer.mock(IssueTrackerConnections.IssueTrackerConnections)({}),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
  Layer.mock(RelayClient.RelayClient)({}),
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
  Layer.mock(ResourceTelemetry.ResourceTelemetry)({}),
  Layer.mock(ReviewService.ReviewService)({}),
  Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
  Workflows.layerDisabled,
  Layer.mock(WorkflowRuntime.WorkflowDefinitions)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(FeedbackStore.FeedbackStore)({}),
  Layer.mock(SecretResolver.SecretResolver)({}),
  Layer.mock(GuestShareService.GuestShareService)({}),
  Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({}),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
  Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
  Layer.mock(NpmRelease.NpmRelease)({}),
  Layer.mock(SourceControlDiscovery.SourceControlDiscovery)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(SourceControlSignIn.SourceControlSignIn)({}),
  Layer.mock(StorageCleanup.StorageCleanup)({}),
  Layer.mock(DatabaseStorage.DatabaseStorage)({}),
  Layer.mock(TerminalManager.TerminalManager)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(UsageService.UsageService)({}),
  Layer.mock(VcsProvisioningService.VcsProvisioningService)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
  Layer.mock(TaskFolders.TaskFolders)({}),
  Layer.mock(ThreadWorktreeRestore)({}),
  Layer.mock(LayoutCommandApprovalWrites.LayoutCommandApprovalWrites)({}),
  Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
  Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: process.cwd() }),
  Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
  Layer.mock(ProviderRegistry.ProviderRegistry)({}),
  Layer.mock(UsageLimitSources.UsageLimitSources)({}),
  Layer.mock(ExternalLauncher.ExternalLauncher)({}),
  Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
  Layer.mock(DirectEndpoints.DirectEndpoints)({}),
  Layer.mock(ServerEnvironment.ServerEnvironment)({}),
  Layer.mock(VcsProcess.VcsProcess)({}),
  Layer.mock(ServerBrowser.ServerBrowser)({ profileReporter: Effect.succeed(() => Effect.void) }),
  ProviderInstallationGate.layer,
  FetchHttpClient.layer,
  FeatureFlags.layerTest(),
);

const startWatchTestServer = (input: {
  readonly storedEventsByThread: ReadonlyMap<ThreadId, ReadonlyArray<OrchestrationV2StoredEvent>>;
  readonly receivedAuthHeaders: Array<string | undefined>;
  readonly unauthorizedToken?: string;
  readonly failingStreamThreadIds?: ReadonlySet<ThreadId>;
  readonly interruptOnceThreadIds?: ReadonlySet<ThreadId>;
  readonly endlessThreadIds?: ReadonlyMap<ThreadId, Deferred.Deferred<void>>;
}) =>
  Effect.gen(function* () {
    const interruptedThreadIds = new Set<ThreadId>();
    const configSources = Layer.mergeAll(
      Keybindings.layer,
      AssetSigner.layer.pipe(Layer.provide(ServerSecretStore.layer)),
      WorkspacePreviewRevisions.layer,
      ServerSettings.layer.pipe(
        Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
      ),
    ).pipe(
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(
        Layer.fresh(ServerConfigModule.layerTest(process.cwd(), { prefix: "t3-watch-ws-" })),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    const services = Layer.mergeAll(
      layerUnusedWsRpcServices,
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        authenticateWebSocketUpgrade: (request) => {
          const authHeader = request.headers.authorization;
          input.receivedAuthHeaders.push(authHeader);
          const scopes =
            input.unauthorizedToken !== undefined &&
            authHeader === `Bearer ${input.unauthorizedToken}`
              ? []
              : [AuthOrchestrationReadScope];
          return Effect.succeed({
            sessionId: AuthSessionId.make("ws-test-session"),
            subject: "cli",
            method: "bearer-access-token" as const,
            scopes,
          });
        },
      }),
      Layer.mock(SessionStore.SessionStore)({
        cookieName: "watch-test",
        legacyCookieName: undefined,
        markConnected: () => Effect.void,
        markDisconnected: () => Effect.void,
        awaitInvalidation: () => Effect.never,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        ensureLegacyTranscript: () => Effect.void,
        getThreadSnapshotWindow: (requestedThreadId) => {
          if (!input.storedEventsByThread.has(requestedThreadId)) {
            return Effect.fail(
              new Orchestrator.OrchestratorProjectionError({
                threadId: requestedThreadId,
                cause: new Error(`Unknown thread ${requestedThreadId}`),
              }),
            );
          }
          return Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 0,
            projection: makeProjection({ thread: makeThread(requestedThreadId) }),
          });
        },
        streamStoredEventsFrom: (params) => {
          const requestedThreadId = params?.threadId;
          if (requestedThreadId === undefined) return Stream.empty;
          const events = Stream.fromIterable(
            input.storedEventsByThread.get(requestedThreadId) ?? [],
          );
          if (
            input.interruptOnceThreadIds?.has(requestedThreadId) === true &&
            !interruptedThreadIds.has(requestedThreadId)
          ) {
            interruptedThreadIds.add(requestedThreadId);
            return Stream.fromEffect(Effect.interrupt);
          }
          const liveTailOpened = input.endlessThreadIds?.get(requestedThreadId);
          if (liveTailOpened !== undefined) {
            return events.pipe(
              Stream.concat(
                Stream.drain(Stream.fromEffect(Deferred.succeed(liveTailOpened, undefined))),
              ),
              Stream.concat(Stream.never),
            );
          }
          return input.failingStreamThreadIds?.has(requestedThreadId) === true
            ? Stream.concat(
                events,
                Stream.fail(
                  new Orchestrator.OrchestratorProjectionError({
                    threadId: requestedThreadId,
                    cause: new Error("Event store closed"),
                  }),
                ),
              )
            : events;
        },
      }),
    );

    const serverContext = yield* Layer.build(
      HttpRouter.serve(Ws.layer, { disableListenLog: true }).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(NodeHttp.createServer, {
            host: "127.0.0.1",
            port: 0,
          }),
        ),
        Layer.provide(services),
        Layer.provide(configSources),
      ),
    );
    const server = Context.get(serverContext, HttpServer.HttpServer);
    return HttpServer.formatAddress(server.address);
  });

it.live(
  "streams NDJSON and plain-text events over WebSocket RPC, revokes sessions, and reports missing or unauthorized threads",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-watch-cli-" });

      setupAuthHooks();
      const missingThreadId = ThreadId.make("thread-missing");
      const failingThreadId = ThreadId.make("thread-stream-fails");
      const interruptedThreadId = ThreadId.make("thread-server-interrupts");
      const endlessThreadId = ThreadId.make("thread-endless");
      const endlessTailOpened = yield* Deferred.make<void>();
      const notRunningError = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "watch",
        threadId,
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip);
      assert.strictEqual(notRunningError._tag, "ThreadServerNotRunningError");

      const run = makeRun({ id: RunId.make("run-live"), status: "starting" });
      const largeBody = `Line 1\n${"A".repeat(60_000 - 7)}`;
      const events: ReadonlyArray<OrchestrationV2StoredEvent> = [
        makeStoredEvent(1, { type: "run.created", occurredAt: t1, payload: run }),
        makeStoredEvent(2, {
          type: "runtime-request.updated",
          occurredAt: t1,
          payload: makeRequest({ id: RuntimeRequestId.make("req-live"), kind: "user_input" }),
        }),
        makeStoredEvent(3, {
          type: "message.updated",
          occurredAt: t2,
          payload: makeMessage({ id: MessageId.make("msg-live"), runId: run.id, text: largeBody }),
        }),
        makeStoredEvent(4, {
          type: "run.updated",
          occurredAt: t3,
          payload: { ...run, status: "completed", startedAt: t1, completedAt: t3 },
        }),
        makeStoredEvent(5, {
          type: "thread.deleted",
          occurredAt: t3,
          payload: makeThread(),
        }),
      ];

      const receivedAuthHeaders: Array<string | undefined> = [];
      const origin = yield* startWatchTestServer({
        storedEventsByThread: new Map([
          [threadId, events],
          [failingThreadId, []],
          [
            interruptedThreadId,
            [
              makeStoredEvent(
                1,
                {
                  type: "message.updated",
                  occurredAt: t2,
                  payload: makeMessage({
                    id: MessageId.make("msg-after-interrupt"),
                    threadId: interruptedThreadId,
                    runId: null,
                    text: "Back again",
                  }),
                },
                interruptedThreadId,
              ),
              makeStoredEvent(
                2,
                {
                  type: "thread.deleted",
                  occurredAt: t3,
                  payload: makeThread(interruptedThreadId),
                },
                interruptedThreadId,
              ),
            ],
          ],
          [endlessThreadId, []],
        ]),
        receivedAuthHeaders,
        unauthorizedToken: "unauthorized-watch-token",
        failingStreamThreadIds: new Set([failingThreadId]),
        interruptOnceThreadIds: new Set([interruptedThreadId]),
        endlessThreadIds: new Map([[endlessThreadId, endlessTailOpened]]),
      });
      const parsedOrigin = new URL(origin);
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: Number(parsedOrigin.port),
        }),
      });

      const runCli = (args: ReadonlyArray<string>) =>
        Command.runWith(threadCommand, { version: "0.0.0" })(args).pipe(
          Effect.provideService(HostProcess.WorkingDirectory, baseDir),
        );

      yield* runCli(["watch", threadId, "--json", "--base-dir", baseDir]);
      assert.strictEqual(receivedAuthHeaders[0], "Bearer synthetic-watch-token");
      assert.deepStrictEqual(authHooks.issuedRequests[0], {
        scopes: [AuthOrchestrationReadScope],
        subject: "cli",
        label: "t3 thread watch",
      });
      assert.deepStrictEqual(authHooks.revokedSessionIds, ["watch-test-session"]);

      const jsonLines = (yield* TestConsole.logLines)
        .slice(-4)
        .map((line) => JSON.parse(String(line)) as ThreadWatchEvent);
      assert.deepStrictEqual(
        jsonLines.map((event) => event.type),
        ["run_started", "waiting_for_input", "message_added", "run_finished"],
      );
      assert.strictEqual(
        jsonLines[2]?.type === "message_added" ? jsonLines[2].text.length : 0,
        60_000,
      );

      yield* runCli(["watch", threadId, "--base-dir", baseDir]);
      const textLines = (yield* TestConsole.logLines).slice(-4).map(String);
      assert.include(textLines[0]!, "run_started  run-live  codex/gpt-5.4");
      assert.include(textLines[1]!, "waiting_for_input  user_input  user_input  req-live");
      assert.include(textLines[2]!, "message_added  assistant  Line 1 AAA");
      assert.include(textLines[3]!, "run_finished  run-live  completed");

      const missingError = yield* runCli([
        "watch",
        missingThreadId,
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip);
      assert.strictEqual(missingError._tag, "ThreadWatchError");
      if (missingError._tag === "ThreadWatchError") {
        assert.strictEqual(missingError.reason, "load_failed");
      }
      assert.include(
        String((yield* TestConsole.errorLines).at(-1)),
        `Could not watch thread ${missingThreadId}`,
      );

      // A failure after the snapshot names the stream, not a missing thread, after three resumes.
      const connectionsBeforeStreamFailure = receivedAuthHeaders.length;
      const streamError = yield* runCli([
        "watch",
        failingThreadId,
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip);
      assert.strictEqual(streamError._tag, "ThreadWatchError");
      if (streamError._tag === "ThreadWatchError") {
        assert.strictEqual(streamError.reason, "stream_failed");
      }
      assert.include(
        String((yield* TestConsole.errorLines).at(-1)),
        `The watch stream for thread ${failingThreadId} failed: Failed while streaming`,
      );
      assert.strictEqual(receivedAuthHeaders.length - connectionsBeforeStreamFailure, 4);

      // A server-side interrupt after delivery is a dropped stream, so the watch resumes.
      const connectionsBeforeInterrupt = receivedAuthHeaders.length;
      yield* runCli(["watch", interruptedThreadId, "--json", "--base-dir", baseDir]);
      assert.strictEqual(receivedAuthHeaders.length - connectionsBeforeInterrupt, 2);
      const resumedLine = JSON.parse(
        String((yield* TestConsole.logLines).at(-1)),
      ) as ThreadWatchEvent;
      assert.strictEqual(
        resumedLine.type === "message_added" ? resumedLine.text : null,
        "Back again",
      );

      // A local interrupt (Ctrl-C) stops the watch at once instead of resuming or reporting.
      const connectionsBeforeLocalInterrupt = receivedAuthHeaders.length;
      const errorLinesBeforeLocalInterrupt = (yield* TestConsole.errorLines).length;
      const endlessWatch = yield* runCli([
        "watch",
        endlessThreadId,
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(endlessTailOpened);
      const localExit = yield* Fiber.interrupt(endlessWatch).pipe(
        Effect.andThen(Fiber.await(endlessWatch)),
      );
      assert.isTrue(Exit.isFailure(localExit) && Cause.hasInterruptsOnly(localExit.cause));
      assert.strictEqual(receivedAuthHeaders.length - connectionsBeforeLocalInterrupt, 1);
      assert.lengthOf(yield* TestConsole.errorLines, errorLinesBeforeLocalInterrupt);

      authHooks.nextToken = "unauthorized-watch-token";
      const unauthorizedError = yield* runCli([
        "watch",
        threadId,
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip);
      assert.strictEqual(unauthorizedError._tag, "ThreadWatchError");
      if (unauthorizedError._tag === "ThreadWatchError") {
        assert.strictEqual(unauthorizedError.reason, "unauthorized");
      }
      assert.lengthOf(authHooks.revokedSessionIds, 7);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          TestConsole.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
        ),
      ),
    ),
);
