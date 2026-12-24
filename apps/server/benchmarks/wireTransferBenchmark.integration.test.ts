// oxlint-disable effecttsgo/node-builtin-import -- Measures real local HTTP, SSE, and WebSocket sockets.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthOrchestrationReadScope } from "@t2code/contracts/auth";
import { AuthSessionId, CheckpointId, CheckpointScopeId, CommandId, EnvironmentId, EventId, MessageId, NodeId, ProjectId, ProviderThreadId, ProviderTurnId, RunId, ThreadId, TurnItemId, type IsoDateTime } from "@t2code/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_HEADER, ORCHESTRATION_PROTOCOL_QUERY_PARAM, ORCHESTRATION_PROTOCOL_VERSION } from "@t2code/contracts/environment";
import { EnvironmentAuthenticatedAuth, EnvironmentAuthenticatedPrincipal, EnvironmentHttpApi, type EnvironmentOrchestrationShellSnapshotQuery, type EnvironmentOrchestrationThreadBoundedSnapshotQuery, type EnvironmentOrchestrationThreadHistoryQuery } from "@t2code/contracts/environmentHttp";
import type { VcsStatusLocalResult, VcsStatusRemoteResult, VcsStatusStreamEvent } from "@t2code/contracts/git";
import type { ModelCapabilities } from "@t2code/contracts/model";
import { ORCHESTRATION_V2_WS_METHODS, OrchestrationV2ShellHttpSnapshot, OrchestrationV2ShellResumable, OrchestrationV2ThreadBoundedSnapshot, OrchestrationV2ThreadHistoryPage, type OrchestrationV2DomainEvent, type OrchestrationV2ShellStreamItem, type OrchestrationV2SubscribeShellInput, type OrchestrationV2SubscribeThreadInput, type OrchestrationV2ThreadStreamItem } from "@t2code/contracts/orchestrationV2";
import type { ProjectEntry } from "@t2code/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t2code/contracts/providerInstance";
import { PullRequestDiffResult, type PullRequestDiffInput } from "@t2code/contracts/pullRequest";
import type { ResourceMonitorProcessSample, ResourceMonitorSnapshotEvent } from "@t2code/contracts/resourceTelemetry";
import type { ReviewDiffPreviewResult } from "@t2code/contracts/review";
import { WS_METHODS, type WsSubscribeServerConfigRpc } from "@t2code/contracts/rpc";
import { expandCompactServerConfig, serverConfigSnapshotDigest, type ServerConfig as ServerConfigType, type ServerConfigStreamEvent, type ServerProvider } from "@t2code/contracts/server";
import { SERVER_SETTINGS_DEFAULTS_DIGEST } from "@t2code/contracts/settings";
import { SourceControlProviderKind } from "@t2code/contracts/sourceControl";
import type { TerminalAttachStreamEvent } from "@t2code/contracts/terminal";
import { AuthEnvironmentScope, VcsProcessSpawnError } from "@t2code/contracts";
import { KEYBINDINGS_DEFAULTS_DIGEST, mergeWithDefaultKeybindings } from "@t2code/shared/keybindings";
import * as AcpRegistryRuntimeCoordinator from "@t2code/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t2code/provider-acp-registry/server/AcpRegistrySupport";
import * as ProviderLatestVersions from "@t2code/provider-core/server/ProviderLatestVersions";
import * as SecretResolver from "@t2code/secret-provider-core/server/SecretResolver";
import * as FeatureFlags from "@t2code/shared/FeatureFlags";
import * as PtyAdapter from "@t2code/shared/PtyAdapter";
import * as RelayClient from "@t2code/shared/relayClient";
import { SpawnExecutableResolution } from "@t2code/shared/shell";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as AssetSigner from "../src/assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "../src/assets/WorkspacePreviewRevisions.ts";
import * as EnvironmentAuth from "../src/auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../src/auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as SessionStore from "../src/auth/SessionStore.ts";
import * as BackgroundPolicy from "../src/background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../src/background/HostPowerMonitor.ts";
import * as CheckpointDiffQuery from "../src/checkpointing/CheckpointDiffQuery.ts";
import * as NpmRelease from "../src/cloud/npmRelease.ts";
import * as ServerSelfUpdate from "../src/cloud/selfUpdate.ts";
import * as ServerConfigModule from "../src/config.ts";
import * as DeviceService from "../src/device/DeviceService.ts";
import * as ProcessDiagnostics from "../src/diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "../src/diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "../src/diagnostics/TraceDiagnostics.ts";
import * as DirectEndpoints from "../src/environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "../src/environment/RemoteOpenTargets.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as EnvironmentTheme from "../src/environmentTheme.ts";
import { eventStreamResponse } from "../src/eventStreamResponse.ts";
import * as FeedbackStore from "../src/feedback/FeedbackStore.ts";
import * as GitWorkflowService from "../src/git/GitWorkflowService.ts";
import * as GuestShareService from "../src/guest/GuestShareService.ts";
import * as HomeWidgets from "../src/homeWidgets.ts";
import * as ServerHttp from "../src/http.ts";
import * as IssueService from "../src/issue/IssueService.ts";
import * as IssueTrackerConnections from "../src/issue/IssueTrackerConnections.ts";
import * as Keybindings from "../src/keybindings.ts";
import * as AgentMcpServers from "../src/mcp/AgentMcpServers.ts";
import * as McpAppRequests from "../src/mcpApps/McpAppRequests.ts";
import * as McpProviderSessions from "@t2code/provider-core/server/McpProviderSessions";
import * as McpSignIn from "../src/mcpApps/McpSignIn.ts";
import * as OtlpEndpointCheck from "../src/observability/OtlpEndpointCheck.ts";
import * as CommandOutputHub from "../src/orchestration-v2/CommandOutputHub.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as OrchestrationHttp from "../src/orchestration-v2/http.ts";
import * as NativeChildWorkQuery from "../src/orchestration-v2/NativeChildWorkQuery.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../src/orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestSyncReactor from "../src/orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadIssueService from "../src/orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "../src/orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../src/orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as PeerClientPairing from "../src/peer/PeerClientPairing.ts";
import * as PeerLinkRequests from "../src/peer/PeerLinkRequests.ts";
import * as PeerLinks from "../src/peer/PeerLinks.ts";
import * as PeerThreadRelay from "../src/peer/PeerThreadRelay.ts";
import * as ThreadHandoff from "../src/peer/handoff/ThreadHandoff.ts";
import * as DatabaseStorage from "../src/persistence/DatabaseStorage.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as PreviewManager from "../src/preview/Manager.ts";
import * as PortScanner from "../src/preview/PortScanner.ts";
import * as CheckpointStore from "../src/checkpointing/CheckpointStore.ts";
import * as ServerBrowser from "../src/preview/ServerBrowser.ts";
import * as ExternalLauncher from "../src/process/externalLauncher.ts";
import * as ProcessRunner from "../src/processRunner.ts";
import * as AgentSessionImporter from "../src/project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "../src/project/AgentSessionScanner.ts";
import * as ManagedProjectFolders from "../src/project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../src/project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../src/project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../src/project/ProjectFaviconResolver.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../src/project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../src/project/RepositoryIdentityResolver.ts";
import * as ThreadWorkspaceService from "../src/project/ThreadWorkspaceService.ts";
import * as WorktreeSetupTracker from "../src/project/WorktreeSetupTracker.ts";
import * as AcpRegistrySessions from "../src/provider/AcpRegistrySessions.ts";
import * as AntigravityInstallation from "../src/provider/AntigravityInstallation.ts";
import * as CodexInstallation from "../src/provider/CodexInstallation.ts";
import * as DocumentText from "../src/provider/DocumentText.ts";
import * as ModelManifest from "../src/provider/ModelManifest.ts";
import * as ProviderAuthService from "../src/provider/ProviderAuthService.ts";
import * as ProviderInstallation from "../src/provider/providerInstallation.ts";
import * as ProviderInstallationGate from "../src/provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../src/provider/ProviderInstanceRegistry.ts";
import * as ProviderMaintenanceRunner from "../src/provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "../src/provider/ProviderRegistry.ts";
import * as PullRequestHttp from "../src/pullRequest/http.ts";
import * as PullRequestReviewGuideService from "../src/pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../src/pullRequest/PullRequestService.ts";
import * as DesktopTelemetryReceiver from "../src/resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as HostResources from "../src/resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../src/resourceTelemetry/NativeTelemetryClient.ts";
import * as ResourceAttribution from "../src/resourceTelemetry/ResourceAttribution.ts";
import * as ResourceTelemetry from "../src/resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "../src/review/ReviewService.ts";
import * as ScheduledTasks from "../src/scheduledTasks/ScheduledTaskService.ts";
import * as SecretCheck from "../src/secrets/SecretCheck.ts";
import * as SecretRequests from "../src/secrets/SecretRequests.ts";
import * as ServerLifecycleEvents from "../src/serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "../src/serverRuntimeStartup.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as BuiltInDrivers from "../src/sourceControl/builtInDrivers.ts";
import * as SourceControlDiscovery from "../src/sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "../src/sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "../src/sourceControl/SourceControlSignIn.ts";
import * as CommentDispatchService from "../src/spaces/CommentDispatchService.ts";
import * as SpaceAgentService from "../src/spaces/agent/SpaceAgentService.ts";
import * as SpaceBookmarkService from "../src/spaces/bookmarks/SpaceBookmarkService.ts";
import * as PageSharingMock from "../src/spaces/PageSharing.testkit.ts";
import * as SpacesService from "../src/spaces/SpacesService.ts";
import * as StorageCleanup from "../src/storageCleanup.ts";
import * as AnalyticsService from "../src/telemetry/AnalyticsService.ts";
import * as TerminalManager from "../src/terminal/Manager.ts";
import * as TextGenerators from "../src/textGeneration/TextGenerators.ts";
import * as TriageService from "../src/triage/TriageService.ts";
import * as UsageLimitSources from "../src/usage/UsageLimitSources.ts";
import * as UsageService from "../src/usage/UsageService.ts";
import * as VcsAutomaticFetchInterval from "../src/vcs/VcsAutomaticFetchInterval.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import * as VcsProvisioningService from "../src/vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "../src/vcs/VcsStatusBroadcaster.ts";
import * as WorkflowRuntime from "../src/workflows/WorkflowRuntime.ts";
import * as Workflows from "../src/workflows/Workflows.ts";
// oxlint-disable-next-line t2code/no-layout-command-approval-writes -- Test harness mounts Ws.layer which requires LayoutCommandApprovalWrites.
import * as LayoutCommandApprovalWrites from "../src/workspace/LayoutCommandApprovalWrites.ts";
import { ThreadWorktreeRestore } from "../src/workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../src/workspace/TaskFolders.ts";
import * as WorkspaceEntries from "../src/workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../src/workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "../src/workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";
import * as Ws from "../src/ws.ts";
import { diffWebSocketTransferTotals, measureHttpGet, measureHttpPost, openMeasuredWsClient, type HttpTransferMeasurement, type MeasuredWsClient } from "./NetworkTransferMeasurement.integration.ts";
import { FLEET_PROJECT_IDENTITY, fleetProjectCreated, shellFleetEvents, threadCreated, turnEvents } from "./TransferBudgetV2Fixture.integration.ts";
import { WIRE_BENCHMARK_BUCKETS, buildWireTransferBenchmarkReport, formatWireBenchmarkJson, formatWireBenchmarkMarkdown, httpScenarioInput, wireTransferBenchmarkViolations, wsScenarioInput, type WireModeRun, type WireScenarioInput, type WireTransportMode } from "./WireTransferBenchmarkReport.integration.ts";

// Keep client opt-ins exhaustive against contracts so newly added wire optimizations fail
// typecheck here until the benchmark exercises them.
const CLIENT_BOUNDED_OPT_INS = {
  compactTurnItems: "1",
  compactItemBodies: "1",
  dedupeBodies: "1",
  compactIds: "1",
  deferWork: "1",
  deferTurns: "1",
  pruneOffWindowMessages: "1",
  historyGap: "1",
} satisfies Required<typeof EnvironmentOrchestrationThreadBoundedSnapshotQuery.Type>;
const CLIENT_HISTORY_OPT_INS = {
  dedupeBodies: "1",
  compactIds: "1",
  compactItemBodies: "1",
  deferWork: "1",
  deferTurns: "1",
} satisfies Required<
  Omit<
    typeof EnvironmentOrchestrationThreadHistoryQuery.Type,
    "cursor" | "throughEntryId" | "throughStart" | "view" | "detach"
  >
>;
const CLIENT_SHELL_OPT_INS = {
  omitIdleSubagents: "1",
  omitOlderSettled: "1",
  compactShell: "1",
  compactIds: "1",
} satisfies Required<
  Omit<typeof EnvironmentOrchestrationShellSnapshotQuery.Type, "resumeFrom" | "eventLogId">
>;
const CLIENT_THREAD_SUBSCRIPTION = {
  requestCompletionMarker: true,
  acceptBoundedSnapshot: true,
  acceptDeferredWork: true,
  acceptDeferredTurns: true,
  acceptCompactTurnItems: true,
  acceptCompactItemBodies: true,
  acceptCompactIds: true,
  acceptDedupedBodies: true,
  acceptTextDeltas: true,
  acceptPrunedOffWindowMessages: true,
  acceptHistoryGap: true,
} satisfies Required<
  Omit<OrchestrationV2SubscribeThreadInput, "threadId" | "afterSequence" | "eventLogId">
>;
const CLIENT_SHELL_SUBSCRIPTION = {
  requestCompletionMarker: true,
  omitIdleSubagents: true,
  omitOlderSettled: true,
  compactShell: true,
  compactIds: true,
  acceptShellDeltas: true,
} satisfies Required<
  Omit<
    OrchestrationV2SubscribeShellInput,
    "afterSequence" | "eventLogId" | "httpSnapshotFallback" | "knownProjectIdentities"
  >
>;
const CLIENT_SERVER_CONFIG_OPT_INS = {
  omitKeybindings: false,
  keybindingsOverridesOnly: true,
  keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
  sparseSettings: true,
  settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
  environmentThemes: true,
  usageLimitSources: true,
  hostPressure: true,
  usageLimitsCommand: true,
  workspaceSnapshotsOnDemand: true,
  providerCatalogsOnDemand: true,
  providerCatalogDigests: true,
  providerStatusDeltas: true,
  modelCapabilityProfiles: true,
  discoveryDeltas: true,
  checkStampDeltas: true,
} satisfies Required<
  Omit<typeof WsSubscribeServerConfigRpc.payloadSchema.Type, "knownConfigDigest">
>;

const query = (optIns: Readonly<Record<string, string>>) => new URLSearchParams(optIns).toString();
const CLIENT_BOUNDED_QUERY = query(CLIENT_BOUNDED_OPT_INS);
const CLIENT_HISTORY_QUERY = query(CLIENT_HISTORY_OPT_INS);
const CLIENT_SHELL_QUERY = query(CLIENT_SHELL_OPT_INS);

const decodeBoundedSnapshot = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot)),
);
const decodeHistoryPage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage)),
);
const decodeShellSnapshot = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot)),
);
const decodeShellResumable = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ShellResumable)),
);
const decodePullRequestDiff = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.toCodecJson(PullRequestDiffResult)),
);

const BENCH_ENV_ID = EnvironmentId.make("wire-benchmark-env");
const BENCH_PROJECT_ID = ProjectId.make("transfer-project");
const FOLDED_THREAD_ID = ThreadId.make("bench-folded-thread");
const RUNNING_THREAD_ID = ThreadId.make("bench-running-thread");
const STREAM_THREAD_ID = ThreadId.make("bench-stream-thread");
const TERMINAL_THREAD_ID = ThreadId.make("bench-terminal-thread");
const BENCH_WORKSPACE_ROOT = "/workspace/t3code-bench";
const FIXED_ISO: IsoDateTime = "2026-06-01T12:00:00.000Z";
const FIXED_TIME = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");
const REFRESHED_ISO_A: IsoDateTime = "2026-06-01T12:01:00.000Z";
const CODEX_PROVIDER = ProviderDriverKind.make("codex");
const CLAUDE_PROVIDER = ProviderDriverKind.make("claudeAgent");

const SHARED_MODEL_CAPABILITIES: ModelCapabilities = {
  optionDescriptors: [
    {
      id: "reasoningEffort",
      label: "Reasoning effort",
      description: "Controls how much thinking budget the model spends before answering.",
      type: "select",
      role: "reasoning",
      currentValue: "high",
      options: [
        { id: "low", label: "Low", description: "Fast responses for simple edits" },
        { id: "medium", label: "Medium", description: "Balanced reasoning and speed" },
        { id: "high", label: "High", description: "Deep multi-file reasoning", isDefault: true },
        { id: "xhigh", label: "Extra high", description: "Maximum deliberation for hard bugs" },
      ],
    },
    {
      id: "fastMode",
      label: "Fast mode",
      description: "Prefer lower latency decoding when available on this provider.",
      type: "boolean",
      currentValue: false,
    },
  ],
};

function makeBenchmarkProviders(
  checkedAt: IsoDateTime,
  overrides?: { readonly cursorDegraded?: boolean },
): ReadonlyArray<ServerProvider> {
  const drivers = [
    { driver: "codex", displayName: "Codex", version: "0.98.0", modelPrefix: "gpt-5" },
    { driver: "claudeAgent", displayName: "Claude", version: "2.1.40", modelPrefix: "claude-4" },
    { driver: "cursor", displayName: "Cursor", version: "1.5.3", modelPrefix: "composer" },
    { driver: "opencode", displayName: "OpenCode", version: "1.3.15", modelPrefix: "opencode" },
    {
      driver: "antigravity",
      displayName: "Antigravity",
      version: "2.0.1",
      modelPrefix: "gemini-3",
    },
  ] as const;

  return drivers.map(({ driver, displayName, version, modelPrefix }) => {
    const degraded = driver === "cursor" && overrides?.cursorDegraded === true;
    return {
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      displayName,
      enabled: true,
      installed: true,
      version,
      status: degraded ? "warning" : "ready",
      ...(degraded ? { message: "Rate limit approaching on secondary endpoint." } : {}),
      auth: { status: "authenticated", label: `${displayName} account` },
      checkedAt,
      models: Array.from({ length: 8 }, (_, index) => ({
        slug: `${modelPrefix}-variant-${index + 1}`,
        name: `${displayName} Model ${index + 1}`,
        shortName: `M${index + 1}`,
        isCustom: false,
        ...(index === 0 ? { isDefault: true } : {}),
        capabilities: SHARED_MODEL_CAPABILITIES,
      })),
      slashCommands: Array.from({ length: 6 }, (_, index) => ({
        name: `/${driver}-cmd-${index + 1}`,
        description: `Run ${displayName} workflow command ${index + 1}`,
      })),
      skills: Array.from({ length: 6 }, (_, index) => ({
        name: `${driver}-skill-${index + 1}`,
        description: `Workspace helper skill ${index + 1} for ${displayName}`,
        path: `${BENCH_WORKSPACE_ROOT}/.agents/skills/${driver}-${index + 1}/SKILL.md`,
        enabled: true,
      })),
    } satisfies ServerProvider;
  });
}

function makeRichMultiTurnThreadBatches(input: {
  readonly threadId: ThreadId;
  readonly completedTurns: number;
  readonly leaveLastTurnRunning: boolean;
}): ReadonlyArray<ReadonlyArray<OrchestrationV2DomainEvent>> {
  const providerInstanceId = ProviderInstanceId.make("claudeAgent");
  const modelSelection = {
    instanceId: providerInstanceId,
    model: "claude-sonnet-4-6",
  };
  const batches: Array<ReadonlyArray<OrchestrationV2DomainEvent>> = [
    [
      threadCreated(CLAUDE_PROVIDER, input.threadId, {
        projectId: BENCH_PROJECT_ID,
        title: input.leaveLastTurnRunning ? "Long running audit" : "Folded multi-turn audit",
      }),
    ],
  ];
  let ordinal = 1;
  let eventIndex = 0;
  const nextEventId = () => EventId.make(`${input.threadId}:ev:${++eventIndex}`);
  const at = (seconds: number) =>
    DateTime.makeUnsafe(DateTime.toEpochMillis(FIXED_TIME) + seconds * 1_000);

  const totalTurns = input.completedTurns + (input.leaveLastTurnRunning ? 1 : 0);
  for (let turn = 0; turn < totalTurns; turn++) {
    const isRunningTurn = input.leaveLastTurnRunning && turn === totalTurns - 1;
    const runId = RunId.make(`run:thread:${input.threadId}:ordinal:${turn + 1}`);
    const nodeId = NodeId.make(`node:run:${encodeURIComponent(runId)}:root`);
    const providerThreadId = ProviderThreadId.make(
      `provider-thread:provider:claudeAgent:native-thread:${encodeURIComponent(`pending:${runId}`)}`,
    );
    const providerTurnId = ProviderTurnId.make(
      `provider-turn:provider:claudeAgent:native-turn:${encodeURIComponent(`turn:run-attempt:${encodeURIComponent(runId)}:attempt:1`)}`,
    );
    const userMessageId = MessageId.make(`${input.threadId}:u:${turn}`);
    const events: OrchestrationV2DomainEvent[] = [];
    const baseSec = turn * 180;
    const runStartAt = at(baseSec);
    const common = (occurredAt: DateTime.Utc) => ({
      threadId: input.threadId,
      runId,
      nodeId,
      driver: CLAUDE_PROVIDER,
      providerInstanceId,
      occurredAt,
    });
    const runRecord = {
      id: runId,
      threadId: input.threadId,
      ordinal: turn + 1,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId,
      rootNodeId: nodeId,
      activeAttemptId: null,
      status: "running" as const,
      requestedAt: runStartAt,
      startedAt: runStartAt,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    const itemBase = (idSuffix: string, title: string | null, timestamp: DateTime.Utc) => ({
      id: TurnItemId.make(
        `turn-item:provider:claudeAgent:native-item:${input.threadId}_${turn}_${idSuffix}`,
      ),
      threadId: input.threadId,
      runId,
      nodeId,
      providerThreadId,
      providerTurnId,
      nativeItemRef: {
        driver: CLAUDE_PROVIDER,
        nativeId: `${input.threadId}_${turn}_${idSuffix}`,
        strength: "strong" as const,
      },
      parentItemId: null,
      ordinal: ordinal++,
      status: "completed" as const,
      title,
      startedAt: timestamp,
      completedAt: timestamp,
      updatedAt: timestamp,
    });

    const userText = `Turn ${turn + 1}: inspect the transport layer, isolate repeated serialization work, and verify compression ratios across routes.`;
    events.push(
      { ...common(runStartAt), id: nextEventId(), type: "run.created", payload: runRecord },
      {
        ...common(at(baseSec + 2)),
        id: nextEventId(),
        type: "message.updated",
        payload: {
          id: userMessageId,
          threadId: input.threadId,
          runId,
          nodeId,
          role: "user",
          text: userText,
          attachments: [],
          streaming: false,
          createdAt: at(baseSec + 2),
          updatedAt: at(baseSec + 2),
          createdBy: "user",
          creationSource: "web",
        },
      },
      {
        ...common(at(baseSec + 2)),
        id: nextEventId(),
        type: "turn-item.updated",
        payload: {
          ...itemBase("prompt", null, at(baseSec + 2)),
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          messageId: userMessageId,
          inputIntent: "turn_start",
          text: userText,
          attachments: [],
        },
      },
    );

    const isFinalTurn = turn === totalTurns - 1;
    const stepCount = isRunningTurn ? 175 : isFinalTurn ? 90 : 16;
    for (let step = 0; step < stepCount; step++) {
      const sec = baseSec + 5 + step * 6;
      const reasoningBody = [
        `## Step ${step + 1} analysis for turn ${turn + 1}`,
        `Inspecting socket payload framing, schema defaults, and projection joins for segment ${step + 1}.`,
        ...Array.from(
          { length: 10 },
          (_, line) =>
            `- Observation ${turn}.${step}.${line}: field repetition across turn items and snapshots contributes measurable serialized overhead on both compressed and raw transports.`,
        ),
      ].join("\n");

      events.push(
        {
          ...common(at(sec)),
          id: nextEventId(),
          type: "turn-item.updated",
          payload: {
            ...itemBase(`r_${step}`, "Reasoning", at(sec)),
            type: "reasoning",
            text: reasoningBody,
            streaming: false,
          },
        },
        {
          ...common(at(sec + 1)),
          id: nextEventId(),
          type: "turn-item.updated",
          payload: {
            ...itemBase(`cmd_${step}`, `Inspect module ${step + 1}`, at(sec + 1)),
            type: "command_execution",
            input: `rg -n "serialize|encode" apps/server/src/module-${step + 1}.ts`,
            output: `apps/server/src/module-${step + 1}.ts:42: encodeWirePayload\n`.repeat(30),
            exitCode: 0,
          },
        },
      );

      if (step % 2 === 0) {
        const subagentResult = [
          `Subagent audit ${turn + 1}.${step + 1} completed across 14 source modules.`,
          ...Array.from(
            { length: 12 },
            (_, row) =>
              `Finding ${turn}.${step}.${row}: apps/server/src/area-${row}.ts emits verbose default properties and repeated object metadata.`,
          ),
        ].join("\n");
        events.push({
          ...common(at(sec + 2)),
          id: nextEventId(),
          type: "turn-item.updated",
          payload: {
            ...itemBase(`sub_${step}`, `Wire auditor ${turn + 1}.${step + 1}`, at(sec + 2)),
            type: "subagent",
            subagentId: NodeId.make(`${input.threadId}:subnode:${turn}:${step}`),
            origin: "app_owned",
            driver: CLAUDE_PROVIDER,
            providerInstanceId,
            childThreadId: null,
            prompt: `Audit wire serialization overhead in package slice ${step + 1}.`,
            result: subagentResult,
          },
        });
      }

      if (step % 2 === 1) {
        const midMsgId = MessageId.make(`${input.threadId}:am:${turn}:${step}`);
        const progressText = [
          `Intermediate progress update ${turn + 1}.${step + 1}: completed pass over batch ${step + 1}.`,
          `Found duplicated fields across projection snapshots, message lists, and turn item payloads that can be omitted or compacted.`,
          `Continuing to the next subsystem before finalizing the turn summary.`,
        ].join(" ");
        events.push(
          {
            ...common(at(sec + 3)),
            id: nextEventId(),
            type: "message.updated",
            payload: {
              id: midMsgId,
              threadId: input.threadId,
              runId,
              nodeId,
              role: "assistant",
              text: progressText,
              attachments: [],
              streaming: false,
              createdAt: at(sec + 3),
              updatedAt: at(sec + 3),
              createdBy: "agent",
              creationSource: "web",
            },
          },
          {
            ...common(at(sec + 3)),
            id: nextEventId(),
            type: "turn-item.updated",
            payload: {
              ...itemBase(`ami_${step}`, null, at(sec + 3)),
              type: "assistant_message",
              messageId: midMsgId,
              text: progressText,
              streaming: false,
            },
          },
        );
      }

      if (step === 2 || step === stepCount - 1) {
        const cpId = CheckpointId.make(`${input.threadId}:cp:${turn}:${step}`);
        const files = Array.from({ length: 12 }, (_, fileIndex) => ({
          path: `apps/server/src/subsystem-${turn}/file-${step}-${fileIndex}.ts`,
          kind: "modified" as const,
          additions: 14 + fileIndex,
          deletions: 6 + (fileIndex % 5),
        }));
        events.push({
          ...common(at(sec + 4)),
          id: nextEventId(),
          type: "turn-item.updated",
          payload: {
            ...itemBase(`cpi_${step}`, "Checkpoint", at(sec + 4)),
            type: "checkpoint",
            checkpointId: cpId,
            scopeId: CheckpointScopeId.make(`${input.threadId}:scope`),
            files,
          },
        });
      }
    }

    if (!isRunningTurn) {
      const finalAt = at(baseSec + 170);
      const finalMsgId = MessageId.make(`${input.threadId}:final:${turn}`);
      const finalText = `Completed turn ${turn + 1}: audited ${stepCount} slices, recorded checkpoints, and verified wire invariants across HTTP and WebSocket routes.`;
      events.push(
        {
          ...common(finalAt),
          id: nextEventId(),
          type: "message.updated",
          payload: {
            id: finalMsgId,
            threadId: input.threadId,
            runId,
            nodeId,
            role: "assistant",
            text: finalText,
            attachments: [],
            streaming: false,
            createdAt: finalAt,
            updatedAt: finalAt,
            createdBy: "agent",
            creationSource: "web",
          },
        },
        {
          ...common(finalAt),
          id: nextEventId(),
          type: "turn-item.updated",
          payload: {
            ...itemBase("final", null, finalAt),
            type: "assistant_message",
            messageId: finalMsgId,
            text: finalText,
            streaming: false,
          },
        },
        {
          ...common(at(baseSec + 173)),
          id: nextEventId(),
          type: "run.updated",
          payload: { ...runRecord, status: "completed", completedAt: at(baseSec + 173) },
        },
      );
    }
    batches.push(events);
  }
  return batches;
}

function makeUnifiedPrDiff(fileCount: number, hunksPerFile = 3): string {
  return Array.from({ length: fileCount }, (_, fileIndex) => {
    const file = `apps/server/src/subsystem/handler-${String(fileIndex + 1).padStart(2, "0")}.ts`;
    const hunks = Array.from({ length: hunksPerFile }, (_, hunk) => {
      const start = 20 + hunk * 35;
      return [
        `@@ -${start},5 +${start},6 @@ export function handleRequest${fileIndex}_${hunk}(payload: WirePayload) {`,
        `   const cursor = payload.cursor ?? null;`,
        `-  const serialized = encodeLegacyEnvelope(payload, cursor);`,
        `-  return emitRawResponse(serialized);`,
        `+  const compacted = compactWireEnvelope(payload, { cursor, omitDefaults: true });`,
        `+  const encoded = encodeNegotiatedPayload(compacted);`,
        `+  return emitCompressedResponse(encoded);`,
        `   // preserve backwards-compatible framing for older clients`,
        ` }`,
      ].join("\n");
    }).join("\n");
    return `diff --git a/${file} b/${file}\nindex 1111111..2222222 100644\n--- a/${file}\n+++ b/${file}\n${hunks}`;
  }).join("\n");
}

function makeReviewDiffPreviewFixture(cwd: string): ReviewDiffPreviewResult {
  // 12 files x 10 hunks (~64 KiB) exceeds SOCKET_FRAME_PART_BYTES (48 KiB) to exercise splitLargeSocketFrames.
  const fileCount = 12;
  const diff = makeUnifiedPrDiff(fileCount, 10);
  const files = Array.from({ length: fileCount }, (_, fileIndex) => ({
    path: `apps/server/src/subsystem/handler-${String(fileIndex + 1).padStart(2, "0")}.ts`,
    previousPath: null,
    changeType: "change" as const,
    additions: 30,
    deletions: 20,
  }));
  return {
    cwd,
    generatedAt: FIXED_TIME,
    sources: [
      {
        id: "working-tree",
        kind: "working-tree",
        title: "Working Tree",
        baseRef: null,
        headRef: null,
        diff,
        diffHash: "bench-review-diff-hash-v1",
        truncated: false,
        files,
      },
    ],
  };
}

const WORKSPACE_ENTRIES_FIXTURE: ReadonlyArray<ProjectEntry> = Array.from(
  { length: 80 },
  (_, index) => ({
    path:
      index % 8 === 0
        ? `packages/client-runtime/src/module-${String(index + 1).padStart(2, "0")}`
        : `packages/client-runtime/src/module-${String(Math.floor(index / 8) + 1).padStart(2, "0")}/file-${String(index + 1).padStart(2, "0")}.ts`,
    kind: index % 8 === 0 ? "directory" : "file",
  }),
);

const TERMINAL_KEYSTROKES: ReadonlyArray<string> = [
  "g",
  "i",
  "t",
  " ",
  "s",
  "t",
  "a",
  "t",
  "u",
  "s\r",
];

function makeVcsLocalStatus(fileCount: number, editRevision: number): VcsStatusLocalResult {
  const files = Array.from({ length: fileCount }, (_, index) => ({
    path: `apps/server/src/module-${String(index + 1).padStart(2, "0")}/service.ts`,
    insertions: 12 + index + (index === 0 ? editRevision * 3 : 0),
    deletions: 4 + (index % 7),
  }));
  const insertions = files.reduce((total, file) => total + file.insertions, 0);
  const deletions = files.reduce((total, file) => total + file.deletions, 0);
  return {
    isRepo: true,
    sourceControlProvider: {
      kind: SourceControlProviderKind.make("github"),
      name: "GitHub",
      baseUrl: "https://github.com",
    },
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feat/wire-transfer-benchmarks",
    hasWorkingTreeChanges: true,
    workingTree: { files, insertions, deletions },
    branchChanges: { baseRef: "main", insertions, deletions },
  };
}

const VCS_REMOTE_STATUS: VcsStatusRemoteResult = {
  hasUpstream: true,
  aheadCount: 4,
  behindCount: 0,
  pr: {
    number: 48500,
    title: "perf(wire): benchmark bidirectional RX+TX transfer across real handlers",
    url: "https://github.com/pingdotgg/t3code/pull/48500",
    baseRef: "main",
    headRef: "feat/wire-transfer-benchmarks",
    state: "open",
  },
};

function makeResourceTelemetrySnapshots(
  nowMs: number,
): ReadonlyArray<ResourceMonitorSnapshotEvent> {
  // Fixed 6-digit PIDs anchored via externalProcesses keep decoded bytes identical across runs.
  const rootPid = 420_000;
  const sampleCount = 60;
  return Array.from({ length: sampleCount }, (_, sampleIndex) => {
    const sampledAtUnixMs = nowMs - (sampleCount - sampleIndex) * 5_000;
    const processes: ResourceMonitorProcessSample[] = [
      {
        pid: rootPid,
        ppid: 1,
        startTimeMs: 100,
        runTimeMs: (sampleIndex + 1) * 5_000,
        name: "node",
        command: "node apps/server/dist/bin.mjs",
        status: "Running",
        cpuPercent: 4.5 + (sampleIndex % 5),
        cpuTimeMs: (sampleIndex + 1) * 120,
        residentBytes: 180 * 1024 * 1024 + sampleIndex * 4096,
        virtualBytes: 512 * 1024 * 1024,
        ioReadBytes: (sampleIndex + 1) * 4096,
        ioWriteBytes: (sampleIndex + 1) * 8192,
        ioSemantics: "storage",
      },
      ...Array.from({ length: 14 }, (_, workerIndex): ResourceMonitorProcessSample => ({
        pid: rootPid + 10 + workerIndex,
        ppid: rootPid,
        startTimeMs: 200 + workerIndex * 10,
        runTimeMs: (sampleIndex + 1) * 5_000,
        name: workerIndex % 2 === 0 ? "claude" : "codex",
        command:
          workerIndex % 2 === 0
            ? `claude --session bench-${workerIndex} --workspace ${BENCH_WORKSPACE_ROOT}`
            : `codex app-server --thread bench-${workerIndex}`,
        status: "Running",
        cpuPercent: 1.2 + ((sampleIndex + workerIndex) % 7),
        cpuTimeMs: (sampleIndex + 1) * (40 + workerIndex * 5),
        residentBytes: (48 + workerIndex * 6) * 1024 * 1024,
        virtualBytes: (160 + workerIndex * 12) * 1024 * 1024,
        ioReadBytes: (sampleIndex + 1) * (2048 + workerIndex * 256),
        ioWriteBytes: (sampleIndex + 1) * (1024 + workerIndex * 128),
        ioSemantics: "storage",
      })),
    ];
    return {
      version: 3,
      type: "snapshot",
      sequence: sampleIndex + 1,
      sampledAtUnixMs,
      collectionDurationMicros: 420,
      scannedProcessCount: 120,
      retainedProcessCount: processes.length,
      inaccessibleProcessCount: 0,
      externalProcesses: [{ pid: rootPid, startTimeMs: 100 }],
      processes,
    };
  });
}

const SseBenchmarkEventSchema = Schema.Struct({
  sequence: Schema.Int,
  type: Schema.String,
  threadId: Schema.String,
  summary: Schema.String,
  payload: Schema.String,
});
const encodeSseBenchmarkEvent = Schema.encodeEffect(Schema.fromJsonString(SseBenchmarkEventSchema));
const SSE_BENCHMARK_EVENTS = Array.from({ length: 25 }, (_, index) => ({
  sequence: index + 1,
  type: index % 3 === 0 ? "thread.turn.progress" : "thread.item.updated",
  threadId: String(STREAM_THREAD_ID),
  summary: `Peer relay status update ${index + 1} for shared coding session`,
  payload:
    `Streaming delta chunk ${index + 1}: verifying peer and guest SSE compression over remote transport links. `.repeat(
      6,
    ),
}));

class InMemoryPtyProcess implements PtyAdapter.PtyProcess {
  readonly pid: number;
  readonly writes: Array<string | Buffer> = [];
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();

  constructor(pid: number) {
    this.pid = pid;
  }

  write(data: string | Buffer): void {
    this.writes.push(data);
  }

  resize(): void {}

  kill(): void {
    for (const listener of this.exitListeners) listener({ exitCode: 0, signal: null });
  }

  onData(callback: (data: string) => void): () => void {
    this.dataListeners.add(callback);
    return () => {
      this.dataListeners.delete(callback);
    };
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    this.exitListeners.add(callback);
    return () => {
      this.exitListeners.delete(callback);
    };
  }

  emitData(chunk: string): void {
    for (const listener of this.dataListeners) listener(chunk);
  }
}

class InMemoryPtyAdapter {
  private nextPid = 91_000;
  readonly processes: InMemoryPtyProcess[] = [];

  readonly spawn = (_input: PtyAdapter.PtySpawnInput) =>
    Effect.sync(() => {
      const pty = new InMemoryPtyProcess(this.nextPid++);
      this.processes.push(pty);
      return pty;
    });
}

const collectUntil = Effect.fn("wireBench.collectUntil")(function* <T>(
  queue: Queue.Queue<T>,
  done: (item: T) => boolean,
) {
  const items: T[] = [];
  while (true) {
    const item = yield* Queue.take(queue);
    items.push(item);
    if (done(item)) return items;
  }
});

const runModeBenchmark = Effect.fn("wireBench.runModeBenchmark")(function* (
  mode: WireTransportMode,
) {
  const remote = mode === "remote";
  const acceptEncoding = remote ? "zstd, gzip" : "identity";
  const sessionSubject = remote ? "cloud-connect" : "desktop-bootstrap";

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: `t2-wire-bench-${mode}-` });
      const terminalCwd = path.join(tempDir, "workspace");
      const terminalLogsDir = path.join(tempDir, "terminal-logs");
      yield* fs.makeDirectory(terminalCwd, { recursive: true });
      yield* fs.makeDirectory(terminalLogsDir, { recursive: true });

      const lateEditorsGate = yield* Deferred.make<void>();
      const lateRemoteTargetsGate = yield* Deferred.make<void>();
      const lateDirectEndpointsGate = yield* Deferred.make<void>();
      const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
      const initialProviders = makeBenchmarkProviders(FIXED_ISO);
      let currentVcsLocalStatus = makeVcsLocalStatus(40, 0);
      let vcsRefStamp = "refs-rev-0";

      const ptyAdapter = new InMemoryPtyAdapter();
      const terminalManager = yield* TerminalManager.makeWithOptions({
        logsDir: terminalLogsDir,
        historyLineLimit: 2_000,
        ptyAdapter,
        foregroundProcessGroup: (pid) => Effect.succeed(pid),
        processKillGraceMs: 1,
      }).pipe(
        Effect.provideService(SpawnExecutableResolution, (command) => command),
        Effect.provide(ProcessRunner.layer),
      );

      const telemetryNowMs = DateTime.toEpochMillis(FIXED_TIME);
      const telemetrySnapshots = makeResourceTelemetrySnapshots(telemetryNowMs);
      const realClock = yield* Clock.Clock;
      const fixedTelemetryClock: Clock.Clock = {
        ...realClock,
        currentTimeMillis: Effect.succeed(telemetryNowMs),
        currentTimeMillisUnsafe: () => telemetryNowMs,
        currentTimeNanos: Effect.succeed(BigInt(telemetryNowMs) * 1_000_000n),
        currentTimeNanosUnsafe: () => BigInt(telemetryNowMs) * 1_000_000n,
      };
      const prDiffFixture = {
        patch: makeUnifiedPrDiff(15),
        truncated: false,
        nextCursor: null,
      } satisfies PullRequestDiffResult;

      const layerPersistence = EventSink.layer.pipe(
        Layer.provideMerge(EventStore.layerFromOrchestrationEventStore),
        Layer.provideMerge(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
        Layer.provideMerge(OrchestrationEventStore.layer),
        Layer.provideMerge(SqlitePersistence.layerMemory),
      );

      const layerCoreServices = Layer.mergeAll(
        layerPersistence,
        ProjectStore.layer.pipe(Layer.provide(layerPersistence)),
        ServerConfigModule.layerTest(terminalCwd, { prefix: `t2-wire-bench-cfg-${mode}-` }),
        NodeCrypto.layer,
      ).pipe(Layer.provideMerge(NodeServices.layer));

      const layerDesktopTelemetry = DesktopTelemetryReceiver.layerTest();
      const layerSettingsAndPower = Layer.mergeAll(
        ServerSettings.layer.pipe(
          Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
        ),
        HostPowerMonitor.layer.pipe(Layer.provide(layerDesktopTelemetry)),
        layerDesktopTelemetry,
      ).pipe(Layer.provideMerge(layerCoreServices));

      const layerConfigAndAuth = Layer.mergeAll(
        Keybindings.layer,
        AssetSigner.layer.pipe(Layer.provide(ServerSecretStore.layer)),
        WorkspacePreviewRevisions.layer,
        ServerLifecycleEvents.layer,
        BackgroundPolicy.layer,
        CommandOutputHub.layer,
        ThreadViewers.layer,
      ).pipe(Layer.provideMerge(layerSettingsAndPower));

      const reviewDiffFixture = makeReviewDiffPreviewFixture(BENCH_WORKSPACE_ROOT);
      const dispatchRunId = RunId.make("bench-dispatch-run-1");
      const dispatchNodeId = NodeId.make("bench-dispatch-node-1");
      const dispatchUserItemId = TurnItemId.make("bench-dispatch-user-item-1");

      const layerThreadManagement = Layer.unwrap(
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const sink = yield* EventSink.EventSinkV2;
          return Layer.mock(ThreadManagementService.ThreadManagementService)({
            ensureLegacyTranscript: () => Effect.void,
            dispatch: (command) => {
              if (command.type === "message.dispatch") {
                const providerInstanceId = ProviderInstanceId.make(CODEX_PROVIDER);
                const modelSelection = command.modelSelection ?? {
                  instanceId: providerInstanceId,
                  model: "gpt-5.4",
                };
                const common = {
                  threadId: command.threadId,
                  runId: dispatchRunId,
                  nodeId: dispatchNodeId,
                  driver: CODEX_PROVIDER,
                  providerInstanceId,
                  occurredAt: FIXED_TIME,
                };
                return sink
                  .write({
                    events: [
                      {
                        ...common,
                        id: EventId.make(`bench-dispatch-run:${command.commandId}`),
                        type: "run.created",
                        payload: {
                          id: dispatchRunId,
                          threadId: command.threadId,
                          ordinal: 2,
                          providerInstanceId,
                          modelSelection,
                          providerThreadId: null,
                          userMessageId: command.messageId,
                          rootNodeId: dispatchNodeId,
                          activeAttemptId: null,
                          status: "running",
                          requestedAt: FIXED_TIME,
                          startedAt: FIXED_TIME,
                          completedAt: null,
                          checkpointId: null,
                          contextHandoffId: null,
                        },
                      },
                      {
                        ...common,
                        id: EventId.make(`bench-dispatch-msg:${command.commandId}`),
                        type: "message.updated",
                        payload: {
                          id: command.messageId,
                          threadId: command.threadId,
                          runId: dispatchRunId,
                          nodeId: dispatchNodeId,
                          role: "user",
                          text: command.text,
                          attachments: [],
                          streaming: false,
                          createdAt: FIXED_TIME,
                          updatedAt: FIXED_TIME,
                          createdBy: "user",
                          creationSource: "web",
                        },
                      },
                      {
                        ...common,
                        id: EventId.make(`bench-dispatch-item:${command.commandId}`),
                        type: "turn-item.updated",
                        payload: {
                          id: dispatchUserItemId,
                          type: "user_message",
                          createdBy: "user",
                          creationSource: "web",
                          inputIntent: "turn_start",
                          threadId: command.threadId,
                          runId: dispatchRunId,
                          nodeId: dispatchNodeId,
                          providerThreadId: null,
                          providerTurnId: null,
                          nativeItemRef: null,
                          parentItemId: null,
                          ordinal: 1,
                          status: "completed",
                          title: null,
                          messageId: command.messageId,
                          text: command.text,
                          attachments: [],
                          startedAt: FIXED_TIME,
                          completedAt: FIXED_TIME,
                          updatedAt: FIXED_TIME,
                        },
                      },
                    ],
                  })
                  .pipe(
                    Effect.map((stored) => ({
                      sequence: stored.at(-1)?.sequence ?? 1,
                      storedEvents: stored,
                    })),
                    Effect.orDie,
                  );
              }
              return Effect.succeed({ sequence: 1, storedEvents: [] });
            },
            getThreadSnapshot: (id) => projections.getThreadSnapshot(id).pipe(Effect.orDie),
            getThreadSnapshotWindow: (id, options) =>
              projections.getThreadSnapshotWindow(id, options).pipe(Effect.orDie),
            getThreadHistoryPage: (id, cursor, throughEntryId, conversationOnly, workMode) =>
              projections
                .getThreadHistoryPage(id, cursor, throughEntryId, conversationOnly, workMode)
                .pipe(Effect.orDie),
            getThreadShell: (id) => projections.getThreadShell(id).pipe(Effect.orDie),
            getShellSnapshot: (options) => projections.getShellSnapshot(options).pipe(Effect.orDie),
            listActiveShellIndex: () => projections.listActiveShellIndex().pipe(Effect.orDie),
            listActiveSubagentThreadIds: () =>
              projections.listActiveSubagentThreadIds().pipe(Effect.orDie),
            readShellSnapshot: (options) =>
              projections.readShellSnapshot(options).pipe(Effect.map(Effect.orDie), Effect.orDie),
            streamStoredEventsFrom: (input) =>
              sink.stream({ ...input, bounded: true }).pipe(Stream.orDie),
          });
        }),
      );

      const layerGitWorkflow = Layer.mock(GitWorkflowService.GitWorkflowService)({
        localStatus: () => Effect.sync(() => currentVcsLocalStatus),
        repositoryRoot: () => Effect.succeed(BENCH_WORKSPACE_ROOT),
        currentBranch: () => Effect.sync(() => currentVcsLocalStatus.refName),
        readStatusRefreshRefs: () => Effect.sync(() => vcsRefStamp),
        readStatusPoll: (_cwd, branch) =>
          Effect.sync(() => ({
            inputStamp: vcsRefStamp,
            inputStampAfterLookup: Effect.succeed(vcsRefStamp),
            refsGeneration: 1,
            details: {
              isRepo: true,
              branch,
              hasPrimaryRemote: true,
              defaultBranch: "main",
              isDefaultBranch: false,
              upstreamRef: "origin/feat/wire-transfer-benchmarks",
              hasUpstream: true,
              aheadCount: 4,
              behindCount: 0,
              aheadOfDefaultCount: 4,
            },
          })),
        readRefSnapshot: () => Effect.sync(() => `${vcsRefStamp}\0wt`),
        upstreamDivergence: () =>
          Effect.succeed({
            refName: "feat/wire-transfer-benchmarks",
            aheadCount: 4,
            behindCount: 0,
            details: {
              isRepo: true,
              hasPrimaryRemote: true,
              defaultBranch: "main",
              isDefaultBranch: false,
              branch: "feat/wire-transfer-benchmarks",
              upstreamRef: "origin/feat/wire-transfer-benchmarks",
              hasUpstream: true,
              aheadCount: 4,
              behindCount: 0,
              aheadOfDefaultCount: 4,
            },
          }),
        remoteStatus: () => Effect.succeed(VCS_REMOTE_STATUS),
        invalidateLocalStatus: () => Effect.void,
        invalidateRemoteStatus: () => Effect.void,
        invalidateStatus: () => Effect.void,
        headPath: () => Effect.succeed(null),
      });

      const layerAutoFetch = Layer.succeed(
        VcsAutomaticFetchInterval.VcsAutomaticFetchInterval,
        Effect.succeed(Duration.hours(1)),
      );
      const layerVcs = VcsStatusBroadcaster.layer.pipe(
        Layer.provide(layerAutoFetch),
        Layer.provide(layerGitWorkflow),
      );

      const layerTelemetry = Layer.effect(
        ResourceTelemetry.ResourceTelemetry,
        Effect.map(ResourceTelemetry.ResourceTelemetry, (service) => ({
          ...service,
          readHistory: (input) =>
            service
              .readHistory(input)
              .pipe(Effect.provideService(Clock.Clock, fixedTelemetryClock)),
        })),
      ).pipe(
        Layer.provide(
          ResourceTelemetry.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                NativeTelemetryClient.layerTest({
                  readHistory: () => Effect.succeed(telemetrySnapshots),
                }),
                layerDesktopTelemetry,
                ResourceAttribution.layer,
              ),
            ),
          ),
        ),
      );

      const layerEnrichment = Layer.unwrap(
        Effect.gen(function* () {
          const changes = yield* PubSub.unbounded<never>();
          return Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
            getAvailable: () =>
              Effect.succeed({
                repositoryIdentity: FLEET_PROJECT_IDENTITY,
                faviconPath: null,
                repositoryIdentityResolved: true,
              }),
            subscribeChanges: PubSub.subscribe(changes),
          });
        }),
      );

      const layerUnusedServices = Layer.mergeAll(
        Layer.mock(BuiltInDrivers.SourceControlDrivers)({ kinds: [], loaded: () => [] }),
        Layer.mock(DocumentText.DocumentText)({}),
        Layer.mock(ServerSecretStore.ServerSecretStore)({}),
        Layer.mock(SecretCheck.SecretCheck)({}),
        Layer.mock(WorkspacePaths.WorkspacePaths)({}),
        Layer.mock(TraceDiagnostics.TraceDiagnostics)({}),
        Layer.mock(TriageService.TriageService)({}),
        Layer.mock(TextGenerators.TextGenerators)({}),
        Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
        Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
        Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
        Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({}),
        Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
        Layer.mock(AgentSessionScanner.AgentSessionScanner)({}),
        Layer.mock(AnalyticsService.AnalyticsService)({
          record: () => Effect.succeed(false),
          recordOwners: () => Effect.void,
        }),
        Layer.mock(AntigravityInstallation.AntigravityInstallation)({
          managedDirectory: "/unused",
          supported: true,
        }),
        Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
        Layer.mock(NativeChildWorkQuery.NativeChildWorkQuery)({}),
        Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "/unused" }),
        Layer.mock(DeviceService.DeviceService)({}),
        Layer.mock(EnvironmentTheme.EnvironmentThemeService)({ streamChanges: Stream.never }),
        Layer.mock(HomeWidgets.HomeWidgetService)({}),
        Layer.mock(HostResources.HostResources)({ pressure: Stream.never }),
        Layer.mock(McpAppRequests.McpAppRequests)({}),
        Layer.mock(McpSignIn.McpSignIn)({}),
        McpProviderSessions.layer,
        Layer.mock(ModelManifest.ModelManifest)({}),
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
        Layer.mock(ProjectService.ProjectService)({ getShell: () => Effect.succeedNone }),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
        Layer.mock(ProviderAuthService.ProviderAuthService)({}),
        Layer.mock(ProviderInstallation.ProviderInstallation)({}),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          listInstances: Effect.succeed([
            { instanceId: CODEX_PROVIDER, snapshotForCwd: () => Effect.die("unused") } as never,
            { instanceId: CLAUDE_PROVIDER, snapshotForCwd: () => Effect.die("unused") } as never,
          ]),
        }),
        Layer.mock(ProviderLatestVersions.ProviderLatestVersions)({}),
        Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
        Layer.mock(IssueService.IssueService)({}),
        Layer.mock(AgentMcpServers.AgentMcpServers)({}),
        Layer.mock(ThreadIssueService.ThreadIssueService)({}),
        Layer.mock(IssueTrackerConnections.IssueTrackerConnections)({}),
        Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
        Layer.mock(RelayClient.RelayClient)({}),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
        Layer.mock(ReviewService.ReviewService)({
          getDiffPreview: () => Effect.succeed(reviewDiffFixture),
        }),
        Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
        Workflows.layerDisabled,
        Layer.mock(WorkflowRuntime.WorkflowDefinitions)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(FeedbackStore.FeedbackStore)({}),
        Layer.mock(SecretResolver.SecretResolver)({}),
        Layer.mock(GuestShareService.GuestShareService)({}),
        Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
          enqueueCommand: (effect) => effect,
        }),
        Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
        Layer.mock(NpmRelease.NpmRelease)({}),
        Layer.mock(SourceControlDiscovery.SourceControlDiscovery)({}),
        Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
        Layer.mock(SourceControlSignIn.SourceControlSignIn)({}),
        Layer.mock(SpacesService.SpacesService)({ getCapability: () => Effect.succeed(null) }),
        PageSharingMock.layer,
        Layer.mock(CommentDispatchService.CommentDispatchService)({}),
        Layer.mock(SpaceAgentService.SpaceAgentService)({}),
        Layer.mock(SpaceBookmarkService.SpaceBookmarkService)({}),
        Layer.mock(StorageCleanup.StorageCleanup)({}),
        Layer.mock(DatabaseStorage.DatabaseStorage)({}),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(ThreadSearch.ThreadSearch)({}),
        Layer.mock(UsageService.UsageService)({}),
        Layer.mock(VcsProvisioningService.VcsProvisioningService)({}),
        Layer.mock(WorkspaceEntries.WorkspaceEntries)({
          list: () => Effect.succeed({ entries: WORKSPACE_ENTRIES_FIXTURE, truncated: false }),
        }),
        Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
        Layer.mock(TaskFolders.TaskFolders)({}),
        Layer.mock(ThreadWorktreeRestore)({}),
        Layer.mock(LayoutCommandApprovalWrites.LayoutCommandApprovalWrites)({}),
        Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
        Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(VcsProcess.VcsProcess)({
          run: (input) =>
            Effect.fail(
              new VcsProcessSpawnError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                cause: "No VCS subprocesses in wire benchmark",
              }),
            ),
        }),
        ProviderInstallationGate.layer,
        FetchHttpClient.layer,
        FeatureFlags.layerTest(),
      );

      const layerAllServices = Layer.mergeAll(
        layerUnusedServices,
        layerThreadManagement,
        layerGitWorkflow,
        layerVcs,
        layerDesktopTelemetry,
        layerTelemetry,
        layerEnrichment,
        Layer.succeed(TerminalManager.TerminalManager, terminalManager),
        Layer.mock(Orchestrator.OrchestratorV2)({}),
        Layer.mock(PullRequestService.PullRequestService)({
          diff: () => Effect.succeed(prDiffFixture),
          pollsChecks: () => false,
        }),
        Layer.mock(CheckpointStore.CheckpointStore)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({
          profileReporter: Effect.succeed(() => Effect.void),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: terminalCwd,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(initialProviders),
          streamChanges: Stream.fromQueue(providerChanges),
          preloadAdapter: () => Effect.void,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({
          current: Effect.succeed([]),
          streamChanges: Stream.make([]),
        }),
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () =>
            Deferred.await(lateEditorsGate).pipe(
              Effect.as(["cursor", "vscode", "zed", "file-manager"] as const),
            ),
          resolveSettledAvailableEditors: () =>
            Deferred.await(lateEditorsGate).pipe(
              Effect.as(["cursor", "vscode", "zed", "file-manager"] as const),
            ),
          resolveFileManagerRevealKind: () => Effect.succeed("file-explorer" as const),
          resolveSettledFileManagerRevealKind: () => Effect.succeed("file-explorer" as const),
        }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () =>
            Deferred.await(lateRemoteTargetsGate).pipe(
              Effect.as([{ kind: "mdns" as const, host: "bench.local" }]),
            ),
          resolveSettledTargets: () =>
            Deferred.await(lateRemoteTargetsGate).pipe(
              Effect.as([{ kind: "mdns" as const, host: "bench.local" }]),
            ),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () =>
            Effect.succeed([{ kind: "lan" as const, httpBaseUrl: "http://127.0.0.1:3772/" }]),
          resolve: () =>
            Deferred.await(lateDirectEndpointsGate).pipe(
              Effect.as([
                { kind: "lan" as const, httpBaseUrl: "http://127.0.0.1:3772/" },
                { kind: "tailnet" as const, httpBaseUrl: "https://bench.ts.net/" },
              ]),
            ),
        }),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(BENCH_ENV_ID),
        }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: BENCH_ENV_ID,
            label: "Wire Benchmark Host",
            platform: { os: "linux", arch: "x64", machine: "server" },
            serverVersion: "0.1.14",
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            capabilities: {
              repositoryIdentity: true,
              connectionProbe: true,
              pullRequests: true,
              commandOutputStreaming: true,
              shellThreadFamilies: true,
              shellOlderSettled: true,
              providerWorkspaceSnapshotsOnDemand: true,
              environmentThemes: true,
            },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "wire-bench-session",
            }),
          authenticateWebSocketUpgrade: () =>
            Effect.succeed({
              sessionId: AuthSessionId.make(`wire-bench-${mode}`),
              subject: sessionSubject,
              method: "bearer-access-token",
              scopes: [...AuthEnvironmentScope.literals],
            }),
        }),
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "wire-bench-session",
          legacyCookieName: undefined,
          markConnected: () => Effect.void,
          markDisconnected: () => Effect.void,
          awaitInvalidation: () => Effect.never,
        }),
      ).pipe(Layer.provideMerge(layerConfigAndAuth));

      class BenchmarkHttpApi extends HttpApi.make("environment")
        .add(EnvironmentHttpApi.groups.orchestration)
        .add(EnvironmentHttpApi.groups.pullRequests) {}

      const layerHttpAuth = Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
        effect.pipe(
          Effect.provideService(EnvironmentAuthenticatedPrincipal, {
            sessionId: AuthSessionId.make(`wire-bench-http-${mode}`),
            subject: sessionSubject,
            method: "browser-session-cookie",
            scopes: new Set([AuthOrchestrationReadScope]),
          }),
        ),
      );

      const layerSseRoute = HttpRouter.add(
        "GET",
        "/api/benchmark/sse",
        Effect.succeed(
          eventStreamResponse(Stream.fromIterable(SSE_BENCHMARK_EVENTS), encodeSseBenchmarkEvent),
        ),
      );

      const layerRoutes = Layer.mergeAll(
        HttpApiBuilder.layer(BenchmarkHttpApi).pipe(
          Layer.provide(OrchestrationHttp.layer),
          Layer.provide(PullRequestHttp.layer),
          Layer.provide(layerHttpAuth),
        ),
        layerSseRoute,
        Ws.layer,
      ).pipe(Layer.provide(ServerHttp.layerHttpCompression), Layer.provide(NodeHttpPlatform.layer));

      const serviceContext = yield* Layer.build(layerAllServices);
      const sink = Context.get(serviceContext, EventSink.EventSinkV2);
      const projectStore = Context.get(serviceContext, ProjectStore.ProjectStoreV2);
      const projectionStore = Context.get(serviceContext, ProjectionStore.ProjectionStoreV2);
      const commandOutputHub = Context.get(serviceContext, CommandOutputHub.CommandOutputHub);
      const vcsBroadcaster = Context.get(serviceContext, VcsStatusBroadcaster.VcsStatusBroadcaster);
      const lifecycleEvents = Context.get(
        serviceContext,
        ServerLifecycleEvents.ServerLifecycleEvents,
      );

      const lifecycleEnvironment = {
        environmentId: BENCH_ENV_ID,
        label: "wire-benchmark-env",
        platform: { os: "linux" as const, arch: "x64" as const },
        serverVersion: "0.0.0-benchmark",
        capabilities: { repositoryIdentity: true },
      };
      yield* lifecycleEvents.publish({
        version: 1,
        type: "welcome",
        payload: {
          environment: lifecycleEnvironment,
          cwd: BENCH_WORKSPACE_ROOT,
          projectName: "t3code",
          bootstrapStatus: "complete",
          bootstrapProjectId: BENCH_PROJECT_ID,
          bootstrapThreadId: STREAM_THREAD_ID,
        },
      });
      yield* lifecycleEvents.publish({
        version: 1,
        type: "ready",
        payload: {
          at: REFRESHED_ISO_A,
          environment: lifecycleEnvironment,
        },
      });

      // Seed realistic threads and shell fleet before serving requests.
      yield* projectStore.apply(fleetProjectCreated);
      for (const batch of makeRichMultiTurnThreadBatches({
        threadId: FOLDED_THREAD_ID,
        completedTurns: 4,
        leaveLastTurnRunning: false,
      })) {
        yield* sink.write({ events: batch });
      }
      for (const batch of makeRichMultiTurnThreadBatches({
        threadId: RUNNING_THREAD_ID,
        completedTurns: 3,
        leaveLastTurnRunning: true,
      })) {
        yield* sink.write({ events: batch });
      }
      yield* sink.write({
        events: [
          threadCreated(CODEX_PROVIDER, STREAM_THREAD_ID, {
            projectId: BENCH_PROJECT_ID,
            title: "Streaming turn benchmark",
          }),
          threadCreated(CODEX_PROVIDER, TERMINAL_THREAD_ID, {
            projectId: BENCH_PROJECT_ID,
            title: "Terminal session benchmark",
            worktreePath: terminalCwd,
          }),
        ],
      });
      yield* sink.write({
        events: turnEvents(CODEX_PROVIDER, 0, false).map((event) => ({
          ...event,
          threadId: STREAM_THREAD_ID,
          payload:
            "threadId" in event.payload
              ? { ...event.payload, threadId: STREAM_THREAD_ID }
              : event.payload,
        })) as ReadonlyArray<OrchestrationV2DomainEvent>,
      });
      yield* sink.write({ events: shellFleetEvents(CODEX_PROVIDER) });

      const server = yield* Layer.build(
        HttpRouter.serve(layerRoutes, { disableListenLog: true }).pipe(
          Layer.provide(Layer.succeedContext(serviceContext)),
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, {
              host: "127.0.0.1",
              port: 0,
              websocket: { perMessageDeflate: true },
            }),
          ),
        ),
      );
      const address = Context.get(server, HttpServer.HttpServer).address;
      if (!("port" in address)) return yield* Effect.die("Expected TCP server");
      const base = `http://127.0.0.1:${address.port}`;
      const wsUrl = `${base.replace("http:", "ws:")}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`;

      const httpGet = (
        route: string,
        headers?: Readonly<Record<string, string>>,
      ): Effect.Effect<HttpTransferMeasurement> =>
        measureHttpGet({
          url: `${base}${route}`,
          acceptEncoding,
          headers: {
            [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION),
            ...headers,
          },
        }).pipe(Effect.orDie);

      const openWs = () =>
        openMeasuredWsClient({
          url: wsUrl,
          cookie: "",
          perMessageDeflate: remote,
          frameParts: true,
        }).pipe(
          Effect.tap((socket) =>
            Effect.sync(() => {
              if (remote) {
                assert.include(socket.recorder.negotiatedExtensions(), "permessage-deflate");
              } else {
                assert.equal(socket.recorder.negotiatedExtensions(), "");
              }
            }),
          ),
        );

      const subscribeThread = Effect.fn("wireBench.subscribeThread")(function* (
        client: MeasuredWsClient,
        input: { readonly threadId: ThreadId; readonly afterSequence?: number },
      ) {
        const queue = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        yield* client.client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
          ...CLIENT_THREAD_SUBSCRIPTION,
          ...input,
        }).pipe(
          Stream.runForEach((item) => Queue.offer(queue, item)),
          Scope.provide(client.scope),
          Effect.forkIn(client.scope),
        );
        return queue;
      });

      const scenarios: WireScenarioInput[] = [];

      // ── Bucket 1: Cold Connect & Config ───────────────────────────────────────────────────
      const wsConfig = yield* openWs();
      const configQueue = yield* Queue.unbounded<ServerConfigStreamEvent>();
      yield* wsConfig.client[WS_METHODS.subscribeServerConfig](CLIENT_SERVER_CONFIG_OPT_INS).pipe(
        Stream.runForEach((event) => Queue.offer(configQueue, event)),
        Scope.provide(wsConfig.scope),
        Effect.forkIn(wsConfig.scope),
      );
      const isCompactSnapshotEvent = (
        event: ServerConfigStreamEvent,
      ): event is Extract<ServerConfigStreamEvent, { type: "compactSnapshot" }> =>
        event.type === "compactSnapshot";

      let sawConfigSnapshot = false;
      let sawUsageSources = false;
      let latestHeldConfig: ServerConfigType | undefined;
      const coldConfigEvents = yield* collectUntil(configQueue, (event) => {
        if (isCompactSnapshotEvent(event)) {
          sawConfigSnapshot = true;
          const expanded = expandCompactServerConfig(event.config);
          latestHeldConfig =
            event.config.keybindingsOverridesOnly === true
              ? { ...expanded, keybindings: mergeWithDefaultKeybindings(expanded.keybindings) }
              : expanded;
        }
        if (event.type === "usageLimitSourcesUpdated") sawUsageSources = true;
        return sawConfigSnapshot && sawUsageSources;
      });
      assert.isAbove(coldConfigEvents.length, 0);
      if (latestHeldConfig === undefined) {
        return yield* Effect.die("Expected expanded config from cold open");
      }
      let heldConfig: ServerConfigType = latestHeldConfig;
      const applyDiscoveryToHeld = (events: ReadonlyArray<ServerConfigStreamEvent>) => {
        const next: Record<string, unknown> = { ...heldConfig };
        for (const event of events) {
          if (event.type !== "discoveryUpdated") continue;
          if (event.payload.availableEditors !== undefined) {
            next.availableEditors = event.payload.availableEditors;
          }
          if (event.payload.shellRevealInFileManager !== undefined) {
            next.shellRevealInFileManager = event.payload.shellRevealInFileManager;
          }
          if (event.payload.shellRevealInFileManagerKind !== undefined) {
            next.shellRevealInFileManagerKind = event.payload.shellRevealInFileManagerKind;
          }
          if (event.payload.remoteOpenTargets !== undefined) {
            next.remoteOpenTargets = event.payload.remoteOpenTargets;
          }
          if (event.payload.directEndpoints !== undefined) {
            next.directEndpoints = event.payload.directEndpoints;
          }
        }
        heldConfig = next as ServerConfigType;
      };
      yield* wsConfig.recorder.awaitFlushed;
      const afterConfigColdOpen = wsConfig.recorder.totals();
      scenarios.push(
        wsScenarioInput({
          bucket: "cold-connect-config",
          id: "config-cold-open",
          label: "WS subscribeServerConfig cold open",
          totals: afterConfigColdOpen,
        }),
      );

      // Late discovery: editors, remote targets, and direct endpoints resolve after snapshot.
      yield* Deferred.succeed(lateEditorsGate, undefined);
      applyDiscoveryToHeld(
        yield* collectUntil(
          configQueue,
          (event) =>
            (isCompactSnapshotEvent(event) && event.config.availableEditors.includes("cursor")) ||
            (event.type === "discoveryUpdated" &&
              (event.payload.availableEditors?.includes("cursor") ?? false)),
        ),
      );
      yield* Deferred.succeed(lateRemoteTargetsGate, undefined);
      applyDiscoveryToHeld(
        yield* collectUntil(
          configQueue,
          (event) =>
            (isCompactSnapshotEvent(event) && (event.config.remoteOpenTargets?.length ?? 0) > 0) ||
            (event.type === "discoveryUpdated" &&
              (event.payload.remoteOpenTargets?.length ?? 0) > 0),
        ),
      );
      yield* Deferred.succeed(lateDirectEndpointsGate, undefined);
      applyDiscoveryToHeld(
        yield* collectUntil(
          configQueue,
          (event) =>
            (isCompactSnapshotEvent(event) && (event.config.directEndpoints?.length ?? 0) >= 2) ||
            (event.type === "discoveryUpdated" &&
              (event.payload.directEndpoints?.length ?? 0) >= 2),
        ),
      );
      yield* wsConfig.recorder.awaitFlushed;
      const afterLateDiscovery = wsConfig.recorder.totals();
      scenarios.push(
        wsScenarioInput({
          bucket: "cold-connect-config",
          id: "config-late-discovery",
          label: "WS ServerConfig late discovery updates",
          totals: diffWebSocketTransferTotals(afterLateDiscovery, afterConfigColdOpen),
        }),
      );

      // Provider refresh: all 5 providers bump checkedAt while only 1 provider changes status.
      yield* Queue.offer(
        providerChanges,
        makeBenchmarkProviders(REFRESHED_ISO_A, { cursorDegraded: true }),
      );
      const providerEvents = yield* collectUntil(configQueue, (event) => {
        if (event.type === "providerStatuses") {
          return event.payload.providers.some(
            (provider) => provider.driver === "cursor" && provider.status === "warning",
          );
        }
        if (event.type === "providerStatusDeltas") {
          return event.payload.providers.some(
            (provider) => provider.driver === "cursor" && provider.status === "warning",
          );
        }
        return false;
      });
      assert.isAbove(providerEvents.length, 0);
      yield* wsConfig.recorder.awaitFlushed;
      const afterProviderRefresh = wsConfig.recorder.totals();
      scenarios.push(
        wsScenarioInput({
          bucket: "cold-connect-config",
          id: "config-provider-refresh",
          label: "WS provider refresh tick and delta",
          totals: diffWebSocketTransferTotals(afterProviderRefresh, afterLateDiscovery),
        }),
      );

      // Single-field settings edit + subscribed client settingsPatched broadcast.
      const updatedSettings = yield* wsConfig.client[WS_METHODS.serverUpdateSettings]({
        patch: { sidebarAutoSettleOnMerge: false },
        sparseResult: true,
        settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
      }).pipe(Effect.orDie);
      assert.isFalse(updatedSettings.sidebarAutoSettleOnMerge);
      heldConfig = { ...heldConfig, settings: updatedSettings };
      const settingsEvent = yield* collectUntil(
        configQueue,
        (event) =>
          event.type === "settingsPatched" && event.payload.set.sidebarAutoSettleOnMerge === false,
      );
      assert.isAbove(settingsEvent.length, 0);
      yield* wsConfig.recorder.awaitFlushed;
      const afterSettingsEdit = wsConfig.recorder.totals();
      scenarios.push(
        wsScenarioInput({
          bucket: "cold-connect-config",
          id: "settings-single-field-edit",
          label: "WS single-field updateSettings and broadcast",
          totals: diffWebSocketTransferTotals(afterSettingsEdit, afterProviderRefresh),
        }),
      );
      yield* wsConfig.close;

      // Server lifecycle bootstrap stream (welcome + ready).
      const wsLifecycle = yield* openWs();
      const lifecycleItems = yield* wsLifecycle.client[WS_METHODS.subscribeServerLifecycle](
        {},
      ).pipe(Stream.take(2), Stream.runCollect, Scope.provide(wsLifecycle.scope), Effect.orDie);
      assert.deepEqual(
        lifecycleItems.map((item) => item.type),
        ["welcome", "ready"],
      );
      yield* wsLifecycle.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioInput({
          bucket: "cold-connect-config",
          id: "server-lifecycle-subscribe",
          label: "WS subscribeServerLifecycle welcome and ready",
          totals: wsLifecycle.recorder.totals(),
        }),
      );
      yield* wsLifecycle.close;

      // Shell snapshot cold + conditional re-fetch (tests ETag/304 automatically when added).
      const shellColdHttp = yield* httpGet(`/api/orchestration/shell?${CLIENT_SHELL_QUERY}`);
      assert.equal(shellColdHttp.status, 200);
      const decodedShell = yield* decodeShellSnapshot(
        Buffer.from(shellColdHttp.decodedBody).toString(),
      );
      assert.isAbove(decodedShell.threads.length, 20);
      scenarios.push(
        httpScenarioInput({
          bucket: "cold-connect-config",
          id: "shell-snapshot-cold",
          label: "HTTP fleet shell snapshot",
          transport: "http-get",
          measurement: shellColdHttp,
        }),
      );

      const shellConditionalHttp = yield* httpGet(
        `/api/orchestration/shell?${CLIENT_SHELL_QUERY}`,
        shellColdHttp.etag !== null ? { "if-none-match": shellColdHttp.etag } : undefined,
      );
      assert.include([200, 304], shellConditionalHttp.status);
      scenarios.push(
        httpScenarioInput({
          bucket: "cold-connect-config",
          id: "shell-snapshot-conditional",
          label: "HTTP fleet shell refetch with If-None-Match",
          transport: "http-get",
          measurement: shellConditionalHttp,
        }),
      );

      // Shell live updates: 5 sequential active-thread updates over subscribeShell.
      const wsShell = yield* openWs();
      const shellQueue = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      yield* wsShell.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({
        ...CLIENT_SHELL_SUBSCRIPTION,
        afterSequence: decodedShell.snapshotSequence,
        ...(decodedShell.projectIdentities !== undefined
          ? { knownProjectIdentities: decodedShell.projectIdentities }
          : {}),
      }).pipe(
        Stream.runForEach((item) => Queue.offer(shellQueue, item)),
        Scope.provide(wsShell.scope),
        Effect.forkIn(wsShell.scope),
      );
      yield* collectUntil(shellQueue, (item) => item.kind === "synchronized");
      yield* wsShell.recorder.awaitFlushed;
      const beforeShellUpdates = wsShell.recorder.totals();
      const streamThreadBase = threadCreated(CODEX_PROVIDER, STREAM_THREAD_ID, {
        projectId: BENCH_PROJECT_ID,
        title: "Streaming turn benchmark",
      }).payload;
      for (let index = 0; index < 5; index++) {
        const title = `Streaming turn benchmark step ${index + 1}`;
        const updatedAt = DateTime.makeUnsafe(
          DateTime.toEpochMillis(FIXED_TIME) + (index + 1) * 2_000,
        );
        yield* sink.write({
          events: [
            {
              id: EventId.make(`bench-shell-update-${mode}-${index}`),
              type: "thread.metadata-updated",
              threadId: STREAM_THREAD_ID,
              occurredAt: updatedAt,
              payload: {
                ...streamThreadBase,
                title,
                updatedAt,
              },
            },
          ],
        });
        yield* collectUntil(
          shellQueue,
          (item) =>
            (item.kind === "thread.updated" &&
              item.thread.id === STREAM_THREAD_ID &&
              item.thread.title === title) ||
            (item.kind === "thread.patched" &&
              item.threadId === STREAM_THREAD_ID &&
              item.patch.title === title),
        );
      }
      const finalStreamShell = yield* projectionStore.getThreadShell(STREAM_THREAD_ID);
      assert.equal(finalStreamShell?.title, "Streaming turn benchmark step 5");
      yield* wsShell.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioInput({
          bucket: "cold-connect-config",
          id: "shell-live-updates",
          label: "WS subscribeShell 5 live updates",
          totals: diffWebSocketTransferTotals(wsShell.recorder.totals(), beforeShellUpdates),
        }),
      );
      yield* wsShell.close;

      // ── Bucket 2: Thread Open & Paging ────────────────────────────────────────────────────
      const foldedColdHttp = yield* httpGet(
        `/api/orchestration/threads/${FOLDED_THREAD_ID}/bounded?${CLIENT_BOUNDED_QUERY}`,
      );
      assert.equal(foldedColdHttp.status, 200);
      const foldedSnapshot = yield* decodeBoundedSnapshot(
        Buffer.from(foldedColdHttp.decodedBody).toString(),
      );
      assert.isAbove(foldedSnapshot.projection.visibleTurnItems.length, 0);
      scenarios.push(
        httpScenarioInput({
          bucket: "thread-open-paging",
          id: "thread-folded-cold-open",
          label: "HTTP folded finished thread cold open",
          transport: "http-get",
          measurement: foldedColdHttp,
        }),
      );

      // Mobile path: socket cold open of the same folded finished thread.
      const wsFolded = yield* openWs();
      const foldedSocketItems = yield* wsFolded.client[ORCHESTRATION_V2_WS_METHODS.subscribeThread](
        {
          ...CLIENT_THREAD_SUBSCRIPTION,
          threadId: FOLDED_THREAD_ID,
        },
      ).pipe(
        Stream.takeUntil((item) => item.kind === "synchronized"),
        Stream.runCollect,
        Scope.provide(wsFolded.scope),
        Effect.orDie,
      );
      assert.isTrue(foldedSocketItems.some((item) => item.kind === "snapshot"));
      yield* wsFolded.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioInput({
          bucket: "thread-open-paging",
          id: "thread-folded-socket-open",
          label: "WS folded finished thread cold open",
          totals: wsFolded.recorder.totals(),
        }),
      );
      yield* wsFolded.close;

      // Running long-turn thread cold open + older history page.
      const runningColdHttp = yield* httpGet(
        `/api/orchestration/threads/${RUNNING_THREAD_ID}/bounded?${CLIENT_BOUNDED_QUERY}`,
      );
      assert.equal(runningColdHttp.status, 200);
      const runningSnapshot = yield* decodeBoundedSnapshot(
        Buffer.from(runningColdHttp.decodedBody).toString(),
      );
      if (runningSnapshot.historyCursor === null) {
        return yield* Effect.die("Expected running thread to have older history cursor");
      }
      scenarios.push(
        httpScenarioInput({
          bucket: "thread-open-paging",
          id: "thread-running-cold-open",
          label: "HTTP running long thread cold open",
          transport: "http-get",
          measurement: runningColdHttp,
        }),
      );

      const historyPageHttp = yield* httpGet(
        `/api/orchestration/threads/${RUNNING_THREAD_ID}/history?cursor=${encodeURIComponent(runningSnapshot.historyCursor)}&${CLIENT_HISTORY_QUERY}`,
      );
      assert.equal(historyPageHttp.status, 200);
      const decodedHistoryPage = yield* decodeHistoryPage(
        Buffer.from(historyPageHttp.decodedBody).toString(),
      );
      assert.isAbove(decodedHistoryPage.items.length, 0);
      scenarios.push(
        httpScenarioInput({
          bucket: "thread-open-paging",
          id: "thread-history-page",
          label: "HTTP older thread history page",
          transport: "http-get",
          measurement: historyPageHttp,
        }),
      );

      const workAnchor = foldedSnapshot.projection.visibleTurnItems.find(
        (row) => row.item.deferredWork !== undefined,
      );
      if (workAnchor?.item.deferredWork === undefined) {
        return yield* Effect.die("Expected folded thread to expose a deferred work anchor");
      }
      const workPageHttp = yield* httpGet(
        `/api/orchestration/threads/${FOLDED_THREAD_ID}/history?cursor=${encodeURIComponent(workAnchor.item.deferredWork.cursor)}&view=work&throughEntryId=${encodeURIComponent(workAnchor.sourceItemId)}&dedupeBodies=1&compactIds=1&compactItemBodies=1`,
      );
      assert.equal(workPageHttp.status, 200);
      const decodedWorkPage = yield* decodeHistoryPage(
        Buffer.from(workPageHttp.decodedBody).toString(),
      );
      assert.isAbove(decodedWorkPage.items.length, 0);
      scenarios.push(
        httpScenarioInput({
          bucket: "thread-open-paging",
          id: "thread-work-page",
          label: "HTTP expanded work group page",
          transport: "http-get",
          measurement: workPageHttp,
        }),
      );

      // ── Bucket 3: Active Streaming Turn & WS Framing ──────────────────────────────────────
      const wsStream = yield* openWs();
      const streamAfterSequence = (yield* projectionStore.getThreadSnapshot(STREAM_THREAD_ID))
        .snapshotSequence;
      const streamQueue = yield* subscribeThread(wsStream, {
        threadId: STREAM_THREAD_ID,
        afterSequence: streamAfterSequence,
      });
      yield* collectUntil(streamQueue, (item) => item.kind === "synchronized");
      yield* wsStream.recorder.awaitFlushed;
      const beforeDispatch = wsStream.recorder.totals();
      const dispatchMessageId = MessageId.make("bench-dispatch-user-msg-1");
      const dispatchResult = yield* wsStream.client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "message.dispatch",
        commandId: CommandId.make("bench-dispatch-cmd-1"),
        threadId: STREAM_THREAD_ID,
        messageId: dispatchMessageId,
        text: "Audit WebSocket RX/TX wire overhead across config, thread paging, active streaming, diff previews, and terminal bursts.",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
        modelSelection: {
          instanceId: ProviderInstanceId.make(CODEX_PROVIDER),
          model: "gpt-5.4",
        },
      }).pipe(Effect.orDie);
      yield* collectUntil(
        streamQueue,
        (item) => "sequence" in item && item.sequence >= dispatchResult.sequence,
      );
      yield* wsStream.recorder.awaitFlushed;
      const afterDispatch = wsStream.recorder.totals();
      scenarios.push(
        wsScenarioInput({
          bucket: "active-streaming-ws",
          id: "message-dispatch-tx",
          label: "WS message dispatch TX and run start",
          totals: diffWebSocketTransferTotals(afterDispatch, beforeDispatch),
        }),
      );
      const beforeStreaming = afterDispatch;

      const liveRunId = RunId.make(`bench-live-run-${mode}`);
      const liveNodeId = NodeId.make(`bench-live-node-${mode}`);
      const liveProviderInstanceId = ProviderInstanceId.make("codex");
      const liveProviderThreadId = ProviderThreadId.make(`bench-live-pt-${mode}`);
      const liveProviderTurnId = ProviderTurnId.make(`bench-live-pturn-${mode}`);
      const liveUserMsgId = MessageId.make(`bench-live-user-${mode}`);
      const liveReasoningId = TurnItemId.make(`bench-live-reasoning-${mode}`);
      const liveMessageId = MessageId.make(`bench-live-msg-${mode}`);
      const liveAssistantId = TurnItemId.make(`bench-live-assistant-${mode}`);
      const liveCommandId = TurnItemId.make(`bench-live-cmd-${mode}`);
      const liveRunRecord = {
        id: liveRunId,
        threadId: STREAM_THREAD_ID,
        ordinal: 3,
        providerInstanceId: liveProviderInstanceId,
        modelSelection: { instanceId: liveProviderInstanceId, model: "gpt-5.4" },
        providerThreadId: null,
        userMessageId: liveUserMsgId,
        rootNodeId: liveNodeId,
        activeAttemptId: null,
        status: "running" as const,
        requestedAt: FIXED_TIME,
        startedAt: FIXED_TIME,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      const liveCommon = (occurredAt: DateTime.Utc) => ({
        threadId: STREAM_THREAD_ID,
        runId: liveRunId,
        nodeId: liveNodeId,
        driver: CODEX_PROVIDER,
        providerInstanceId: liveProviderInstanceId,
        occurredAt,
      });

      yield* sink.write({
        events: [
          {
            ...liveCommon(FIXED_TIME),
            id: EventId.make(`bench-stream-start-${mode}`),
            type: "run.created",
            payload: liveRunRecord,
          },
          {
            ...liveCommon(FIXED_TIME),
            id: EventId.make(`bench-stream-r-create-${mode}`),
            type: "turn-item.updated",
            payload: {
              id: liveReasoningId,
              type: "reasoning",
              threadId: STREAM_THREAD_ID,
              runId: liveRunId,
              nodeId: liveNodeId,
              providerThreadId: liveProviderThreadId,
              providerTurnId: liveProviderTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 100,
              status: "running",
              title: "Reasoning",
              text: "Analyzing transport framing and compression headroom.",
              streaming: true,
              startedAt: FIXED_TIME,
              completedAt: null,
              updatedAt: FIXED_TIME,
            },
          },
        ],
      });

      // Await each chunk's stream frame so frame counts stay deterministic without timer-dependent coalescing.
      let reasoningText = "Analyzing transport framing and compression headroom.";
      let streamedChunks = 0;
      for (let chunk = 0; chunk < 25; chunk++) {
        reasoningText += ` Chunk ${chunk + 1}: checking repeated schema fields, RPC ack frames, and progressive delta growth across streaming items.`;
        const chunkAt = DateTime.makeUnsafe(DateTime.toEpochMillis(FIXED_TIME) + (chunk + 1) * 100);
        const written = yield* sink.write({
          events: [
            {
              ...liveCommon(chunkAt),
              id: EventId.make(`bench-stream-r-up-${mode}-${chunk}`),
              type: "turn-item.updated",
              payload: {
                id: liveReasoningId,
                type: "reasoning",
                threadId: STREAM_THREAD_ID,
                runId: liveRunId,
                nodeId: liveNodeId,
                providerThreadId: liveProviderThreadId,
                providerTurnId: liveProviderTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 100,
                status: chunk === 24 ? "completed" : "running",
                title: "Reasoning",
                text: reasoningText,
                streaming: chunk !== 24,
                startedAt: FIXED_TIME,
                completedAt: chunk === 24 ? chunkAt : null,
                updatedAt: chunkAt,
              },
            },
          ],
        });
        const seq = written.at(-1)!.sequence;
        yield* collectUntil(streamQueue, (item) => "sequence" in item && item.sequence >= seq);
        streamedChunks += 1;
      }

      let assistantText = "Summary of measured wire bottlenecks:";
      const assistantCreated = yield* sink.write({
        events: [
          {
            ...liveCommon(FIXED_TIME),
            id: EventId.make(`bench-stream-a-msg-${mode}`),
            type: "message.updated",
            payload: {
              id: liveMessageId,
              threadId: STREAM_THREAD_ID,
              runId: liveRunId,
              nodeId: liveNodeId,
              role: "assistant",
              text: assistantText,
              attachments: [],
              streaming: true,
              createdAt: FIXED_TIME,
              updatedAt: FIXED_TIME,
              createdBy: "agent",
              creationSource: "web",
            },
          },
          {
            ...liveCommon(FIXED_TIME),
            id: EventId.make(`bench-stream-a-create-${mode}`),
            type: "turn-item.updated",
            payload: {
              id: liveAssistantId,
              type: "assistant_message",
              threadId: STREAM_THREAD_ID,
              runId: liveRunId,
              nodeId: liveNodeId,
              providerThreadId: liveProviderThreadId,
              providerTurnId: liveProviderTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 101,
              status: "running",
              title: null,
              messageId: liveMessageId,
              text: assistantText,
              streaming: true,
              startedAt: FIXED_TIME,
              completedAt: null,
              updatedAt: FIXED_TIME,
            },
          },
        ],
      });
      yield* collectUntil(
        streamQueue,
        (item) => "sequence" in item && item.sequence >= assistantCreated.at(-1)!.sequence,
      );

      for (let chunk = 0; chunk < 25; chunk++) {
        assistantText += ` Detail ${chunk + 1}: sending full accumulated text on every token update causes quadratic growth across long assistant turns.`;
        const chunkAt = DateTime.makeUnsafe(
          DateTime.toEpochMillis(FIXED_TIME) + 3_000 + (chunk + 1) * 100,
        );
        const written = yield* sink.write({
          events: [
            {
              ...liveCommon(chunkAt),
              id: EventId.make(`bench-stream-a-up-${mode}-${chunk}`),
              type: "turn-item.updated",
              payload: {
                id: liveAssistantId,
                type: "assistant_message",
                threadId: STREAM_THREAD_ID,
                runId: liveRunId,
                nodeId: liveNodeId,
                providerThreadId: liveProviderThreadId,
                providerTurnId: liveProviderTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 101,
                status: chunk === 24 ? "completed" : "running",
                title: null,
                messageId: liveMessageId,
                text: assistantText,
                streaming: chunk !== 24,
                startedAt: FIXED_TIME,
                completedAt: chunk === 24 ? chunkAt : null,
                updatedAt: chunkAt,
              },
            },
          ],
        });
        const seq = written.at(-1)!.sequence;
        yield* collectUntil(streamQueue, (item) => "sequence" in item && item.sequence >= seq);
        streamedChunks += 1;
      }

      assert.equal(streamedChunks, 50);
      yield* wsStream.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioInput({
          bucket: "active-streaming-ws",
          id: "turn-streaming-chunks",
          label: "WS active turn 50 streaming chunks",
          totals: diffWebSocketTransferTotals(wsStream.recorder.totals(), beforeStreaming),
        }),
      );
      yield* wsStream.close;

      // CommandOutputHub streaming on a dedicated socket so thread-stream events never bleed in.
      yield* sink.write({
        events: [
          {
            ...liveCommon(FIXED_TIME),
            id: EventId.make(`bench-cmd-create-${mode}`),
            type: "turn-item.updated",
            payload: {
              id: liveCommandId,
              type: "command_execution",
              threadId: STREAM_THREAD_ID,
              runId: liveRunId,
              nodeId: liveNodeId,
              providerThreadId: liveProviderThreadId,
              providerTurnId: liveProviderTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 102,
              status: "running",
              title: "Run test suite",
              input: "vp test run apps/server/integration",
              output: "",
              startedAt: FIXED_TIME,
              completedAt: null,
              updatedAt: FIXED_TIME,
            },
          },
        ],
      });
      const wsCommand = yield* openWs();
      const cmdFramesQueue = yield* Queue.unbounded<{
        readonly kind: string;
        readonly text: string;
        readonly running: boolean;
      }>();
      yield* wsCommand.client[ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput]({
        threadId: STREAM_THREAD_ID,
        itemId: liveCommandId,
      }).pipe(
        Stream.runForEach((frame) => Queue.offer(cmdFramesQueue, frame)),
        Scope.provide(wsCommand.scope),
        Effect.forkIn(wsCommand.scope),
      );
      const initialCmdFrame = yield* Queue.take(cmdFramesQueue);
      assert.equal(initialCmdFrame.kind, "replace");
      assert.isTrue(initialCmdFrame.running);
      let liveCmdText = initialCmdFrame.text;
      let liveCmdFrames = 0;
      const expectedBurstLines: string[] = [];
      for (let burst = 0; burst < 20; burst++) {
        const line = `PASS apps/server/src/suite-${String(burst + 1).padStart(2, "0")}.test.ts (12 tests) 142ms\n`;
        expectedBurstLines.push(line);
        yield* commandOutputHub.append({
          threadId: STREAM_THREAD_ID,
          itemId: liveCommandId,
          chunk: line,
        });
        const frame = yield* Queue.take(cmdFramesQueue);
        assert.isTrue(frame.running);
        liveCmdText = frame.kind === "append" ? liveCmdText + frame.text : frame.text;
        liveCmdFrames += 1;
      }
      assert.equal(liveCmdFrames, 20);
      assert.equal(liveCmdText, expectedBurstLines.join(""));
      yield* commandOutputHub.finish({ threadId: STREAM_THREAD_ID, itemId: liveCommandId });
      yield* sink.write({
        events: [
          {
            ...liveCommon(FIXED_TIME),
            id: EventId.make(`bench-cmd-finish-${mode}`),
            type: "turn-item.updated",
            payload: {
              id: liveCommandId,
              type: "command_execution",
              threadId: STREAM_THREAD_ID,
              runId: liveRunId,
              nodeId: liveNodeId,
              providerThreadId: liveProviderThreadId,
              providerTurnId: liveProviderTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 102,
              status: "completed",
              title: "Run test suite",
              input: "vp test run apps/server/integration",
              output: expectedBurstLines.join(""),
              exitCode: 0,
              startedAt: FIXED_TIME,
              completedAt: FIXED_TIME,
              updatedAt: FIXED_TIME,
            },
          },
          {
            ...liveCommon(FIXED_TIME),
            id: EventId.make(`bench-stream-run-done-${mode}`),
            type: "run.updated",
            payload: { ...liveRunRecord, status: "completed", completedAt: FIXED_TIME },
          },
        ],
      });
      const finalCmdFrames = yield* collectUntil(cmdFramesQueue, (frame) => !frame.running);
      assert.isAbove(finalCmdFrames.length, 0);
      yield* wsCommand.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioInput({
          bucket: "active-streaming-ws",
          id: "command-output-stream",
          label: "WS subscribeCommandOutput 20 bursts",
          totals: wsCommand.recorder.totals(),
        }),
      );
      yield* wsCommand.close;

      // Client->server interactive TX: probes, client activity reports, and thread.visit.
      const wsControl = yield* openWs();
      const beforeControl = wsControl.recorder.totals();
      for (let index = 0; index < 5; index++) {
        const probe = yield* wsControl.client[WS_METHODS.serverProbe]({}).pipe(Effect.orDie);
        assert.isString(probe.serverTime);
      }
      for (let index = 0; index < 4; index++) {
        yield* wsControl.client[WS_METHODS.serverReportClientActivity]({
          environmentId: BENCH_ENV_ID,
          clientId: "wire-bench-web",
          clientKind: "web",
          visible: true,
          focused: true,
          recentlyInteracted: true,
          appState: "active",
          scopes: [
            { type: "server-config" },
            { type: "provider-status" },
            { type: "vcs-status", cwd: BENCH_WORKSPACE_ROOT },
            { type: "thread", threadId: STREAM_THREAD_ID },
          ],
          ttlMs: 45_000,
          observedAt: FIXED_TIME,
        }).pipe(Effect.orDie);
      }
      yield* wsControl.client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
        type: "thread.visit",
        commandId: CommandId.make(`bench-visit-${mode}`),
        threadId: STREAM_THREAD_ID,
        visitedAt: REFRESHED_ISO_A,
        opened: true,
      }).pipe(Effect.orDie);
      yield* wsControl.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioInput({
          bucket: "active-streaming-ws",
          id: "ws-control-and-activity-tx",
          label: "WS probes, activity reports and visit TX",
          totals: diffWebSocketTransferTotals(wsControl.recorder.totals(), beforeControl),
        }),
      );
      yield* wsControl.close;

      // ── Bucket 4: Reconnect & Resume ──────────────────────────────────────────────────────
      const latestShellSnapshot = yield* projectionStore.getShellSnapshot();
      const shellResumeHttp = yield* httpGet(
        `/api/orchestration/shell?${CLIENT_SHELL_QUERY}&resumeFrom=${latestShellSnapshot.snapshotSequence}`,
      );
      assert.equal(shellResumeHttp.status, 200);
      const decodedShellResume = yield* decodeShellResumable(
        Buffer.from(shellResumeHttp.decodedBody).toString(),
      );
      assert.isTrue(decodedShellResume.resumable);
      scenarios.push(
        httpScenarioInput({
          bucket: "reconnect-resume",
          id: "shell-resume-check",
          label: "HTTP fleet shell resumeFrom check",
          transport: "http-get",
          measurement: shellResumeHttp,
        }),
      );

      const wsConfigReconnect = yield* openWs();
      const configReconnectQueue = yield* Queue.unbounded<ServerConfigStreamEvent>();
      yield* wsConfigReconnect.client[WS_METHODS.subscribeServerConfig]({
        ...CLIENT_SERVER_CONFIG_OPT_INS,
        knownConfigDigest: serverConfigSnapshotDigest(heldConfig),
      }).pipe(
        Stream.runForEach((event) => Queue.offer(configReconnectQueue, event)),
        Scope.provide(wsConfigReconnect.scope),
        Effect.forkIn(wsConfigReconnect.scope),
      );
      let sawConfigInitial = false;
      let sawConfigUnchanged = false;
      let sawReconnectUsageSources = false;
      const reconnectConfigEvents = yield* collectUntil(configReconnectQueue, (event) => {
        if (event.type === "snapshotUnchanged") {
          sawConfigUnchanged = true;
          sawConfigInitial = true;
        } else if (event.type === "snapshot" || event.type === "compactSnapshot") {
          sawConfigInitial = true;
        }
        if (event.type === "usageLimitSourcesUpdated") sawReconnectUsageSources = true;
        return sawConfigInitial && sawReconnectUsageSources;
      });
      assert.isTrue(sawConfigUnchanged);
      assert.isFalse(
        reconnectConfigEvents.some(
          (event) => event.type === "snapshot" || event.type === "compactSnapshot",
        ),
      );
      yield* wsConfigReconnect.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioInput({
          bucket: "reconnect-resume",
          id: "config-reconnect-unchanged",
          label: "WS subscribeServerConfig reconnect unchanged",
          totals: wsConfigReconnect.recorder.totals(),
        }),
      );
      yield* wsConfigReconnect.close;

      const { eventLogId } = Context.get(
        serviceContext,
        OrchestrationEventStore.OrchestrationEventStore,
      );
      const wsIdleResume = yield* openWs();
      const idleItems = yield* wsIdleResume.client[ORCHESTRATION_V2_WS_METHODS.subscribeThread]({
        ...CLIENT_THREAD_SUBSCRIPTION,
        threadId: FOLDED_THREAD_ID,
        afterSequence: foldedSnapshot.snapshotSequence,
        eventLogId,
      }).pipe(
        Stream.takeUntil((item) => item.kind === "synchronized"),
        Stream.runCollect,
        Scope.provide(wsIdleResume.scope),
        Effect.orDie,
      );
      assert.deepEqual(
        idleItems.map((item) => item.kind),
        ["synchronized"],
      );
      yield* wsIdleResume.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioInput({
          bucket: "reconnect-resume",
          id: "resume-idle-thread",
          label: "WS idle thread resume",
          totals: wsIdleResume.recorder.totals(),
        }),
      );
      yield* wsIdleResume.close;

      const latestBeforeShortTurn = (yield* projectionStore.getThreadSnapshot(STREAM_THREAD_ID))
        .snapshotSequence;
      const shortTurnStored = yield* sink.write({
        events: turnEvents(CODEX_PROVIDER, 3, false).map((event) => ({
          ...event,
          id: EventId.make(`${event.id}-${mode}`),
          threadId: STREAM_THREAD_ID,
          payload:
            "threadId" in event.payload
              ? { ...event.payload, threadId: STREAM_THREAD_ID }
              : event.payload,
        })) as ReadonlyArray<OrchestrationV2DomainEvent>,
      });
      const wsShortResume = yield* openWs();
      const shortResumeItems = yield* wsShortResume.client[
        ORCHESTRATION_V2_WS_METHODS.subscribeThread
      ]({
        ...CLIENT_THREAD_SUBSCRIPTION,
        threadId: STREAM_THREAD_ID,
        afterSequence: latestBeforeShortTurn,
        eventLogId,
      }).pipe(
        Stream.takeUntil((item) => item.kind === "synchronized"),
        Stream.runCollect,
        Scope.provide(wsShortResume.scope),
        Effect.orDie,
      );
      assert.isTrue(
        shortResumeItems.some(
          (item) => "sequence" in item && item.sequence === shortTurnStored.at(-1)!.sequence,
        ),
      );
      yield* wsShortResume.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioInput({
          bucket: "reconnect-resume",
          id: "resume-short-turn",
          label: "WS short turn replay resume",
          totals: wsShortResume.recorder.totals(),
        }),
      );
      yield* wsShortResume.close;

      // ── Bucket 5: Terminal, VCS, Diff & SSE ───────────────────────────────────────────────
      // Real TerminalManager + OutputProtocol + Ws.layer terminalAttach burst + detach + re-attach.
      const wsTerm1 = yield* openWs();
      const termQueue1 = yield* Queue.unbounded<TerminalAttachStreamEvent>();
      yield* wsTerm1.client[WS_METHODS.terminalAttach]({
        threadId: TERMINAL_THREAD_ID,
        terminalId: "default",
        cwd: terminalCwd,
        cols: 120,
        rows: 36,
      }).pipe(
        Stream.runForEach((event) => Queue.offer(termQueue1, event)),
        Scope.provide(wsTerm1.scope),
        Effect.forkIn(wsTerm1.scope),
      );
      yield* collectUntil(termQueue1, (event) => event.type === "snapshot");
      const pty = ptyAdapter.processes[0];
      if (!pty) return yield* Effect.die("Expected in-memory PTY process");
      for (const data of TERMINAL_KEYSTROKES) {
        yield* wsTerm1.client[WS_METHODS.terminalWrite]({
          threadId: TERMINAL_THREAD_ID,
          terminalId: "default",
          data,
        }).pipe(Effect.orDie);
      }
      assert.deepEqual(pty.writes, [...TERMINAL_KEYSTROKES]);
      const marker = `__BENCH_TERM_END_${mode}__`;
      // Await each 5-line burst so OutputProtocol's 2ms coalescer never produces variable frame counts.
      for (let group = 0; group < 16; group++) {
        const lines: string[] = [];
        for (let offset = 0; offset < 5; offset++) {
          const lineNumber = group * 5 + offset + 1;
          lines.push(
            `\x1b[32m[${String(lineNumber).padStart(3, "0")}]\x1b[0m compiled packages/contracts/src/module-${String(lineNumber).padStart(2, "0")}.ts -> dist/module-${String(lineNumber).padStart(2, "0")}.mjs in 18ms\r\n`,
          );
        }
        const burstToken = group === 15 ? `${marker}\r\n` : "";
        const expectedTail =
          group === 15 ? marker : `module-${String((group + 1) * 5).padStart(2, "0")}.mjs`;
        pty.emitData(`${lines.join("")}${burstToken}`);
        yield* collectUntil(
          termQueue1,
          (event) => event.type === "output" && event.data.includes(expectedTail),
        );
      }
      yield* wsTerm1.recorder.awaitFlushed;
      const firstTermTotals = wsTerm1.recorder.totals();
      yield* wsTerm1.close;

      // Re-attach on a fresh socket (measures full scrollback resend vs incremental attach).
      const wsTerm2 = yield* openWs();
      const reattachEvents = yield* wsTerm2.client[WS_METHODS.terminalAttach]({
        threadId: TERMINAL_THREAD_ID,
        terminalId: "default",
        cwd: terminalCwd,
        cols: 120,
        rows: 36,
        resume: true,
      }).pipe(
        Stream.takeUntil((event) => event.type === "snapshot"),
        Stream.runCollect,
        Scope.provide(wsTerm2.scope),
        Effect.orDie,
      );
      const reattachSnap = reattachEvents.find((event) => event.type === "snapshot");
      assert.isDefined(reattachSnap);
      if (reattachSnap?.type === "snapshot") {
        assert.include(reattachSnap.snapshot.history, marker);
      }
      yield* wsTerm2.recorder.awaitFlushed;
      const reattachTotals = wsTerm2.recorder.totals();
      yield* wsTerm2.close;
      scenarios.push(
        wsScenarioInput({
          bucket: "terminal-vcs-diff-sse",
          id: "terminal-burst-and-reattach",
          label: "WS terminal 80 lines and reattach",
          totals: {
            wireBytes: firstTermTotals.rxWireBytes + reattachTotals.rxWireBytes,
            decodedBytes: firstTermTotals.rxDecodedBytes + reattachTotals.rxDecodedBytes,
            messages: firstTermTotals.rxMessages + reattachTotals.rxMessages,
            rxWireBytes: firstTermTotals.rxWireBytes + reattachTotals.rxWireBytes,
            txWireBytes: firstTermTotals.txWireBytes + reattachTotals.txWireBytes,
            totalWireBytes: firstTermTotals.totalWireBytes + reattachTotals.totalWireBytes,
            rxDecodedBytes: firstTermTotals.rxDecodedBytes + reattachTotals.rxDecodedBytes,
            txDecodedBytes: firstTermTotals.txDecodedBytes + reattachTotals.txDecodedBytes,
            rxMessages: firstTermTotals.rxMessages + reattachTotals.rxMessages,
            txMessages: firstTermTotals.txMessages + reattachTotals.txMessages,
            upgradeRxBytes: 0,
            upgradeTxBytes: 0,
          },
        }),
      );

      // Real VcsStatusBroadcaster over real Ws.layer subscribeVcsStatus.
      const wsVcs = yield* openWs();
      const vcsQueue = yield* Queue.unbounded<VcsStatusStreamEvent>();
      yield* wsVcs.client[WS_METHODS.subscribeVcsStatus]({
        cwd: BENCH_WORKSPACE_ROOT,
        includeRemote: true,
      }).pipe(
        Stream.runForEach((event) => Queue.offer(vcsQueue, event)),
        Scope.provide(wsVcs.scope),
        Effect.forkIn(wsVcs.scope),
      );
      let sawLocal = false;
      let sawRemote = false;
      yield* collectUntil(vcsQueue, (event) => {
        if (event._tag === "snapshot") {
          sawLocal = true;
          if (event.remote !== null) sawRemote = true;
        }
        if (event._tag === "localUpdated") sawLocal = true;
        if (event._tag === "remoteUpdated") sawRemote = true;
        return sawLocal && sawRemote;
      });
      for (const revision of [1, 2]) {
        currentVcsLocalStatus = makeVcsLocalStatus(40, revision);
        vcsRefStamp = `refs-rev-${revision}`;
        yield* vcsBroadcaster.refreshLocalStatus(BENCH_WORKSPACE_ROOT);
        yield* collectUntil(
          vcsQueue,
          (event) =>
            event._tag === "localUpdated" &&
            event.local.workingTree.insertions === currentVcsLocalStatus.workingTree.insertions,
        );
      }
      yield* wsVcs.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioInput({
          bucket: "terminal-vcs-diff-sse",
          id: "vcs-status-stream",
          label: "WS subscribeVcsStatus initial and 2 edits",
          totals: wsVcs.recorder.totals(),
        }),
      );
      yield* wsVcs.close;

      // Multi-file review diff preview (exercises splitLargeSocketFrames + joinSocketFrameParts) and workspace entries.
      const wsWorkspace = yield* openWs();
      const beforeReviewDiff = wsWorkspace.recorder.totals();
      const diffPreview = yield* wsWorkspace.client[WS_METHODS.reviewGetDiffPreview]({
        cwd: BENCH_WORKSPACE_ROOT,
        sourceKind: "working-tree",
      }).pipe(Effect.orDie);
      assert.equal(diffPreview.sources.length, 1);
      assert.equal(diffPreview.sources[0]?.files?.length, 12);
      yield* wsWorkspace.recorder.awaitFlushed;
      const reviewDiffTotals = diffWebSocketTransferTotals(
        wsWorkspace.recorder.totals(),
        beforeReviewDiff,
      );
      assert.isAtLeast(reviewDiffTotals.rxMessages, 2);
      scenarios.push(
        wsScenarioInput({
          bucket: "terminal-vcs-diff-sse",
          id: "review-diff-preview",
          label: "WS review diff preview 12 files split-frame",
          totals: reviewDiffTotals,
        }),
      );

      const beforeEntries = wsWorkspace.recorder.totals();
      const entriesResult = yield* wsWorkspace.client[WS_METHODS.projectsListEntries]({
        cwd: BENCH_WORKSPACE_ROOT,
      }).pipe(Effect.orDie);
      assert.equal(entriesResult.entries.length, 80);
      yield* wsWorkspace.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioInput({
          bucket: "terminal-vcs-diff-sse",
          id: "projects-list-entries",
          label: "WS projects list entries 80 entries",
          totals: diffWebSocketTransferTotals(wsWorkspace.recorder.totals(), beforeEntries),
        }),
      );
      yield* wsWorkspace.close;

      // Real PullRequestHttp.layer POST /api/pull-requests/diff.
      const prDiffPayload: PullRequestDiffInput = {
        projectId: BENCH_PROJECT_ID,
        repository: "pingdotgg/t3code",
        number: 48500,
      };
      const prDiffHttp = yield* measureHttpPost({
        url: `${base}/api/pull-requests/diff`,
        body: JSON.stringify(prDiffPayload),
        acceptEncoding,
        headers: { [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION) },
      }).pipe(Effect.orDie);
      assert.equal(prDiffHttp.status, 200);
      const decodedPrDiff = yield* decodePullRequestDiff(
        Buffer.from(prDiffHttp.decodedBody).toString(),
      );
      assert.include(decodedPrDiff.patch, "compactWireEnvelope");
      scenarios.push(
        httpScenarioInput({
          bucket: "terminal-vcs-diff-sse",
          id: "pr-diff-http",
          label: "HTTP POST pull-requests diff 15 files",
          transport: "http-post",
          measurement: prDiffHttp,
        }),
      );

      // Real eventStreamResponse SSE route (peer & guest SSE compression visibility).
      const sseHttp = yield* httpGet("/api/benchmark/sse");
      assert.equal(sseHttp.status, 200);
      const sseBody = Buffer.from(sseHttp.decodedBody).toString();
      assert.include(sseBody, "Peer relay status update 25");
      scenarios.push(
        httpScenarioInput({
          bucket: "terminal-vcs-diff-sse",
          id: "sse-event-stream",
          label: "HTTP SSE eventStreamResponse helper 25 events",
          transport: "http-sse",
          measurement: sseHttp,
        }),
      );

      // ── Bucket 6: Telemetry & Diagnostics ─────────────────────────────────────────────────
      const wsTelemetry = yield* openWs();
      const poll1 = yield* wsTelemetry.client[WS_METHODS.serverGetResourceTelemetryHistory]({
        windowMs: 300_000,
        bucketMs: 5_000,
      }).pipe(Effect.orDie);
      assert.isAbove(poll1.buckets.length, 0);
      const poll2 = yield* wsTelemetry.client[WS_METHODS.serverGetResourceTelemetryHistory]({
        windowMs: 300_000,
        bucketMs: 5_000,
      }).pipe(Effect.orDie);
      assert.equal(poll2.buckets.length, poll1.buckets.length);
      yield* wsTelemetry.recorder.awaitFlushed;
      scenarios.push(
        wsScenarioInput({
          bucket: "telemetry-diagnostics",
          id: "telemetry-history-poll",
          label: "WS resourceTelemetryHistory 2x poll",
          totals: wsTelemetry.recorder.totals(),
        }),
      );
      yield* wsTelemetry.close;

      return { mode, scenarios } satisfies WireModeRun;
    }),
  );
});

it.live("enforces bidirectional RX+TX wire transfer benchmarks across real server handlers", () =>
  Effect.gen(function* () {
    // Run modes sequentially so Effect's process-global RPC request ID counter stays deterministic across runs.
    const remote = yield* runModeBenchmark("remote");
    const uncompressed = yield* runModeBenchmark("uncompressed");

    const report = buildWireTransferBenchmarkReport({ remote, uncompressed });
    const markdown = formatWireBenchmarkMarkdown(report);
    const json = formatWireBenchmarkJson(report);

    assert.equal(report.modes.remote.buckets.length, WIRE_BENCHMARK_BUCKETS.length);
    assert.equal(report.modes.uncompressed.buckets.length, WIRE_BENCHMARK_BUCKETS.length);

    for (const modeSummary of [report.modes.remote, report.modes.uncompressed]) {
      assert.isAbove(modeSummary.composite.rxWireBytes, 0);
      assert.isAbove(modeSummary.composite.txWireBytes, 0);
      assert.equal(
        modeSummary.composite.totalWireBytes,
        modeSummary.composite.rxWireBytes + modeSummary.composite.txWireBytes,
      );
      for (const bucket of modeSummary.buckets) {
        assert.isAbove(bucket.scenarios.length, 0);
        for (const scenario of bucket.scenarios) {
          assert.isAbove(scenario.rxWireBytes, 0, `${modeSummary.mode}:${scenario.id} rx`);
          assert.isAbove(scenario.txWireBytes, 0, `${modeSummary.mode}:${scenario.id} tx`);
        }
      }
    }

    assert.isBelow(
      report.modes.remote.composite.totalWireBytes,
      report.modes.uncompressed.composite.totalWireBytes,
    );

    const fs = yield* FileSystem.FileSystem;
    const outputPaths = yield* Config.all({
      report: Config.String("T2CODE_WIRE_BENCHMARK_REPORT_PATH").pipe(Config.withDefault("")),
      result: Config.String("T2CODE_WIRE_BENCHMARK_RESULT_PATH").pipe(Config.withDefault("")),
    });
    if (outputPaths.report !== "") {
      yield* fs.writeFileString(outputPaths.report, markdown);
    }
    if (outputPaths.result !== "") {
      yield* fs.writeFileString(outputPaths.result, json);
    }

    yield* Effect.log(markdown);
    assert.deepEqual(wireTransferBenchmarkViolations(report), []);
  }).pipe(Effect.provide(NodeServices.layer)),
);
