import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bind an isolated WebSocket negotiation fixture.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthAccessReadScope,
  AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSessionId,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EnvironmentId,
  EventId,
  GitManagerError,
  MessageId,
  NodeId,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2WorktreeThreadIds,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  ServerConfigStreamEvent,
  ServerSettingsUpdateResult,
  ThreadId,
  TurnItemId,
  UsageLimitSourceId,
  VcsProcessSpawnError,
  WS_METHODS,
  WsRpcGroup,
  WsServerRefreshProvidersRpc,
  WsSubscribeServerConfigRpc,
  applyServerProviderDeltas,
  applyServerSettingsWirePatch,
  expandCompactServerConfig,
  expandProviderModelCapabilities,
  isListedThreadLineage,
  mcpClientScopes,
  type AuthAccessStreamEvent,
  type ManagedPolicySummary,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2SearchThreadInput,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ProviderOptionDescriptor,
  type ServerProvider,
  type UsageLimitSourceSnapshot,
  type WorkflowRun,
  type WorkflowStep,
} from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  KEYBINDINGS_DEFAULTS_DIGEST,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import { SOCKET_FRAME_PARTS_QUERY_PARAM } from "@t3tools/shared/socketFrameParts";
import { USAGE_LIMITS_COMMAND } from "@t3tools/shared/usageLimits";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Headers, HttpRouter, HttpServer } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { type Rpc, RpcGroup, RpcMessage, RpcSerialization, RpcServer } from "effect/rpc";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { vi } from "vite-plus/test";
import {
  applyShellStreamEvents,
  mergeShellSnapshotProjects,
} from "../../../packages/client-runtime/src/state/shellReducer.ts";
import {
  applyThreadStreamItem,
  initialThreadStreamState,
} from "../../../packages/client-runtime/src/state/threadStream.ts";

import * as AssetSigner from "./assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as NpmRelease from "./cloud/npmRelease.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as ServerConfigModule from "./config.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as FeedbackStore from "./feedback/FeedbackStore.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as GuestShareService from "./guest/GuestShareService.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as Keybindings from "./keybindings.ts";
import * as AgentMcpServers from "./mcp/AgentMcpServers.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as McpAppRequests from "./mcpApps/McpAppRequests.ts";
import * as McpSignIn from "./mcpApps/McpSignIn.ts";
import * as OtlpEndpointCheck from "./observability/OtlpEndpointCheck.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as EventStore from "./orchestration-v2/EventStore.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import { projectIdentitiesDigest } from "./orchestration-v2/ShellStream.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as PeerLinkRequests from "./peer/PeerLinkRequests.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as ThreadHandoff from "./peer/handoff/ThreadHandoff.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as AgentSessionImporter from "./project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "./project/AgentSessionScanner.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as ProjectEnrichment from "./project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as ProjectService from "./project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as ThreadWorkspaceService from "./project/ThreadWorkspaceService.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as AcpRegistrySessions from "./provider/AcpRegistrySessions.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as ProviderAuthService from "./provider/ProviderAuthService.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as ProviderInstallationGate from "./provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as SecretRequests from "./secrets/SecretRequests.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as BuiltInDrivers from "./sourceControl/builtInDrivers.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as TextGenerators from "./textGeneration/TextGenerators.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as UsageService from "./usage/UsageService.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as WorkflowRuntime from "./workflows/WorkflowRuntime.ts";
import * as Workflows from "./workflows/Workflows.ts";
import * as LayoutCommandApprovals from "./workspace/LayoutCommandApprovals.ts";
import * as LayoutCommandApprovalWrites from "./workspace/LayoutCommandApprovalWrites.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import * as TaskFolderStore from "./workspace/TaskFolderStore.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import { ThreadWorktreeRestore } from "./workspace/restoreMissingWorktree.ts";
import * as Ws from "./ws.ts";
import {
  layerWsRpc,
  sameProvidersIgnoringCheckedAt,
  subscribeOrchestrationV2Shell,
  subscribeOrchestrationV2Thread,
  WS_RPC_SERVER_OPTIONS,
} from "./ws.ts";

const makeBoundaryDouble = <S extends object>(label: string, impl: Partial<S> = {}): S =>
  new Proxy(impl, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
      if (typeof prop === "symbol") return undefined;
      return () => Effect.die(`WS test harness: unexpected call to ${label}.${String(prop)}`);
    },
  }) as S;

const boundaryLayer = <I, S extends object>(
  tag: Context.Key<I, S>,
  impl: Partial<S> = {},
): Layer.Layer<I> => Layer.succeed(tag, makeBoundaryDouble(tag.key, impl));

const makeTestProviderInstance = (
  partial: Omit<Partial<ProviderInstance>, "snapshot" | "acpSessionManagement"> & {
    readonly snapshot?: { readonly getSnapshot: Effect.Effect<unknown> };
    readonly acpSessionManagement?: Partial<NonNullable<ProviderInstance["acpSessionManagement"]>>;
  },
): ProviderInstance => partial as ProviderInstance;

const pickWsRpcs = <const Tags extends ReadonlyArray<RpcGroup.Rpcs<typeof WsRpcGroup>["_tag"]>>(
  ...tags: Tags
) => {
  const keep = new Set<string>(tags);
  return WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<RpcGroup.Rpcs<typeof WsRpcGroup>["_tag"], Tags[number]> =>
        !keep.has(tag),
    ),
  );
};

// Real lightweight in-memory stores, config, keybindings, and settings shared across WS tests.
const layerWsPlatform = Layer.mergeAll(
  Layer.fresh(SqlitePersistence.layerMemory),
  Layer.fresh(ServerConfigModule.layerTest(process.cwd(), { prefix: "t3-ws-test-" })),
).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

const layerWsCoreStores = Layer.mergeAll(
  ServerSecretStore.layer,
  ManagedPolicy.layerTest(),
  Keybindings.layer,
  WorkspacePreviewRevisions.layer,
  OrchestrationEventStore.layer,
  EventStore.layer,
  ProjectionStore.layer,
  ProjectStore.layer,
  LayoutCommandApprovalWrites.layer,
  ServerLifecycleEvents.layer,
  PreviewAutomationBroker.layer,
  ThreadViewers.layer,
  McpProviderSessions.layer,
  ProviderInstallationGate.layer,
  ModelManifest.layerTest,
  Workflows.layerDisabled,
  FeatureFlags.layerTest(),
  ProviderRegistry.layerEmpty,
  ProviderInstanceRegistry.layerEmpty,
).pipe(Layer.provideMerge(layerWsPlatform));

const layerWsTestEnvironment = Layer.mergeAll(
  CommandOutputHub.layer,
  OtlpEndpointCheck.layer,
  boundaryLayer(ServerBrowser.ServerBrowser, {
    profileReporter: Effect.succeed(() => Effect.void),
  }),
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(AssetSigner.layer, ServerSettings.layer, EventSink.layer).pipe(
      Layer.provideMerge(layerWsCoreStores),
    ),
  ),
);

// Default typed boundary doubles for external/host services required by layerWsRpc and Ws.layer.
const layerWsBoundaryDefaults = Layer.mergeAll(
  boundaryLayer(BuiltInDrivers.SourceControlDrivers, { kinds: [], loaded: () => [] }),
  boundaryLayer(AntigravityInstallation.AntigravityInstallation, {
    managedDirectory: "/unused",
    supported: true,
  }),
  boundaryLayer(CodexInstallation.CodexInstallation, { managedDirectory: "/unused" }),
  boundaryLayer(PortScanner.PortDiscovery, {
    trackAgent: () => () => undefined,
    watchAgentCommandStops: () => Effect.void,
    hasAgentServerForThreads: () => Effect.succeed(false),
  }),
  boundaryLayer(ExternalLauncher.ExternalLauncher, {
    resolveAvailableEditors: () => Effect.succeed([]),
    resolveSettledAvailableEditors: () => Effect.succeed([]),
    resolveFileManagerRevealKind: () => Effect.undefined,
    resolveSettledFileManagerRevealKind: () => Effect.undefined,
  }),
  boundaryLayer(RemoteOpenTargets.RemoteOpenTargets, {
    resolveTargets: () => Effect.succeed([]),
    resolveSettledTargets: () => Effect.succeed([]),
  }),
  boundaryLayer(DirectEndpoints.DirectEndpoints, {
    resolve: () => Effect.succeed([]),
    resolveAvailable: () => Effect.succeed([]),
  }),
  boundaryLayer(UsageLimitSources.UsageLimitSources, {
    current: Effect.succeed([]),
    streamChanges: Stream.make([]),
    refresh: Effect.void,
  }),
  boundaryLayer(ManagedProjectFolders.ManagedProjectFolders, {
    scratchRoot: Effect.succeedNone,
    settledScratchRoot: Effect.succeedNone,
    namedProjectsRoot: process.cwd(),
  }),
  boundaryLayer(ServerEnvironment.ServerEnvironment, {
    getDescriptor: Effect.succeed({
      environmentId: EnvironmentId.make("ws-test"),
      label: "WS test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    }),
  }),
  boundaryLayer(EnvironmentAuth.EnvironmentAuth, {
    getDescriptor: () =>
      Effect.succeed({
        policy: "loopback-browser",
        bootstrapMethods: [],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "ws-test-session",
      }),
    listPairingLinks: () => Effect.succeed([]),
    listConnectDevices: () => Effect.succeed([]),
    listClientSessions: () => Effect.succeed([]),
  }),
  boundaryLayer(SessionStore.SessionStore, {
    cookieName: "ws-test",
    legacyCookieName: undefined,
    markConnected: () => Effect.void,
    markDisconnected: () => Effect.void,
    awaitInvalidation: () => Effect.never,
  }),
  boundaryLayer(AnalyticsService.AnalyticsService, {
    recordOwners: () => Effect.void,
    record: () => Effect.succeed(false),
  }),
  boundaryLayer(VcsProcess.VcsProcess, {
    run: (input) =>
      Effect.fail(
        new VcsProcessSpawnError({
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          cause: "No VCS commands in the WS test harness",
        }),
      ),
  }),
  boundaryLayer(DocumentText.DocumentText),
  boundaryLayer(WorkspacePaths.WorkspacePaths),
  boundaryLayer(TraceDiagnostics.TraceDiagnostics),
  boundaryLayer(TriageService.TriageService),
  boundaryLayer(TextGenerators.TextGenerators),
  boundaryLayer(ProjectFaviconResolver.ProjectFaviconResolver),
  boundaryLayer(ProjectEnrichment.ProjectEnrichmentService),
  boundaryLayer(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator),
  boundaryLayer(AcpRegistrySupport.AcpRegistryCatalog),
  boundaryLayer(AcpRegistrySessions.AcpRegistrySessions),
  boundaryLayer(AgentSessionImporter.AgentSessionImporter),
  boundaryLayer(AgentSessionScanner.AgentSessionScanner),
  boundaryLayer(BackgroundPolicy.BackgroundPolicy),
  boundaryLayer(CheckpointDiffQuery.CheckpointDiffQuery),
  boundaryLayer(NativeChildWorkQuery.NativeChildWorkQuery),
  boundaryLayer(DeviceService.DeviceService),
  boundaryLayer(EnvironmentTheme.EnvironmentThemeService),
  boundaryLayer(GitWorkflowService.GitWorkflowService),
  boundaryLayer(HostResources.HostResources),
  boundaryLayer(McpAppRequests.McpAppRequests),
  boundaryLayer(McpSignIn.McpSignIn),
  boundaryLayer(AgentMcpServers.AgentMcpServers),
  boundaryLayer(Orchestrator.OrchestratorV2),
  boundaryLayer(PairingGrantStore.PairingGrantStore),
  boundaryLayer(PeerLinks.PeerLinks),
  boundaryLayer(PeerLinkRequests.PeerLinkRequests),
  boundaryLayer(PeerThreadRelay.PeerThreadRelay),
  boundaryLayer(PeerClientPairing.PeerClientPairing),
  boundaryLayer(ThreadHandoff.ThreadHandoff),
  boundaryLayer(PreviewManager.PreviewManager),
  boundaryLayer(ProcessDiagnostics.ProcessDiagnostics),
  boundaryLayer(ProcessResourceMonitor.ProcessResourceMonitor),
  boundaryLayer(ProjectCloneTracker.ProjectCloneTracker),
  boundaryLayer(ProjectService.ProjectService),
  boundaryLayer(ProjectSetupScriptRunner.ProjectSetupScriptRunner),
  boundaryLayer(ProviderAuthService.ProviderAuthService),
  boundaryLayer(ProviderInstallation.ProviderInstallation),
  boundaryLayer(ProviderLatestVersions.ProviderLatestVersions),
  boundaryLayer(ProviderMaintenanceRunner.ProviderMaintenanceRunner),
  boundaryLayer(ProviderSessionManager.ProviderSessionManagerV2),
  boundaryLayer(PullRequestReviewGuideService.PullRequestReviewGuideService),
  boundaryLayer(PullRequestService.PullRequestService),
  boundaryLayer(IssueService.IssueService),
  boundaryLayer(ThreadIssueService.ThreadIssueService),
  boundaryLayer(IssueTrackerConnections.IssueTrackerConnections),
  boundaryLayer(PullRequestSyncReactor.PullRequestSyncReactor),
  boundaryLayer(RelayClient.RelayClient),
  boundaryLayer(RepositoryIdentityResolver.RepositoryIdentityResolver),
  boundaryLayer(ResourceTelemetry.ResourceTelemetry),
  boundaryLayer(ReviewService.ReviewService),
  boundaryLayer(ScheduledTasks.ScheduledTaskService),
  boundaryLayer(WorkflowRuntime.WorkflowDefinitions),
  boundaryLayer(SecretCheck.SecretCheck),
  boundaryLayer(SecretRequests.SecretRequests),
  boundaryLayer(FeedbackStore.FeedbackStore),
  boundaryLayer(SecretResolver.SecretResolver),
  boundaryLayer(GuestShareService.GuestShareService),
  boundaryLayer(ServerRuntimeStartup.ServerRuntimeStartup),
  boundaryLayer(ServerSelfUpdate.ServerSelfUpdate),
  boundaryLayer(NpmRelease.NpmRelease),
  boundaryLayer(SourceControlDiscovery.SourceControlDiscovery),
  boundaryLayer(SourceControlRepositoryService.SourceControlRepositoryService),
  boundaryLayer(SourceControlSignIn.SourceControlSignIn),
  boundaryLayer(StorageCleanup.StorageCleanup),
  boundaryLayer(DatabaseStorage.DatabaseStorage),
  boundaryLayer(TerminalManager.TerminalManager),
  boundaryLayer(ThreadLaunchService.ThreadLaunchService),
  boundaryLayer(ThreadManagement.ThreadManagementService),
  boundaryLayer(ThreadSearch.ThreadSearch),
  boundaryLayer(ThreadWorkspaceService.ThreadWorkspaceService),
  boundaryLayer(UsageService.UsageService),
  boundaryLayer(VcsProvisioningService.VcsProvisioningService),
  boundaryLayer(VcsStatusBroadcaster.VcsStatusBroadcaster),
  boundaryLayer(WorkspaceEntries.WorkspaceEntries),
  boundaryLayer(WorkspaceFolders.WorkspaceFolders),
  boundaryLayer(TaskFolders.TaskFolders),
  boundaryLayer(ThreadWorktreeRestore),
  boundaryLayer(WorkspaceFileSystem.WorkspaceFileSystem),
  boundaryLayer(WorktreeSetupTracker.WorktreeSetupTracker),
);

type WsHarnessOptions<ROut = never, EOut = never, RIn = never> = {
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly overrides?: Layer.Layer<ROut, EOut, RIn>;
};

const makeWsRpcLayer = <ROut = never, EOut = never, RIn = never>(
  browser: ServerBrowser.ServerBrowser["Service"],
  options: WsHarnessOptions<ROut, EOut, RIn> = {},
) => {
  const scopes = options.scopes ?? [];
  const services = options.overrides
    ? Layer.merge(layerWsBoundaryDefaults, options.overrides)
    : layerWsBoundaryDefaults;
  return layerWsRpc(
    {
      sessionId: AuthSessionId.make("ws-test"),
      subject: "ws-test",
      method: "browser-session-cookie",
      scopes: [...scopes],
    },
    {},
    browser,
    () => Effect.void,
    { secretReferences: true },
  ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes)));
};

const openWsTestServer = Effect.fn("test.openWsTestServer")(function* <
  Rpcs extends Rpc.Any,
  ROut = never,
  EOut = never,
  RIn = never,
>(rpcs: RpcGroup.RpcGroup<Rpcs>, options: WsHarnessOptions<ROut, EOut, RIn> = {}) {
  type ServerError = Rpc.ErrorExit<Rpcs>;
  const streamQueues = new Map<RpcMessage.RequestId, Queue.Queue<unknown, ServerError>>();
  const unaryReplies = new Map<RpcMessage.RequestId, Deferred.Deferred<unknown, ServerError>>();
  const server = yield* RpcServer.makeNoSerialization(rpcs, {
    ...WS_RPC_SERVER_OPTIONS,
    onFromServer: (response) => {
      if (response._tag === "Chunk") {
        const target = streamQueues.get(response.requestId);
        return target
          ? Effect.forEach(response.values, (v) => Queue.offer(target, v), { discard: true })
          : Effect.void;
      }
      if (response._tag === "Exit") {
        const streamTarget = streamQueues.get(response.requestId);
        if (streamTarget) {
          return Queue.failCause(
            streamTarget,
            response.exit._tag === "Failure"
              ? response.exit.cause
              : Cause.die(`Subscription ${String(response.requestId)} ended unexpectedly`),
          ).pipe(Effect.asVoid);
        }
        const replyTarget = unaryReplies.get(response.requestId);
        if (!replyTarget) return Effect.void;
        unaryReplies.delete(response.requestId);
        return (
          response.exit._tag === "Success"
            ? Deferred.succeed(replyTarget, response.exit.value)
            : Deferred.failCause(replyTarget, response.exit.cause)
        ).pipe(Effect.asVoid);
      }
      if (response._tag === "Defect") {
        const cause = Cause.die(response.defect);
        return Effect.forEach(streamQueues.values(), (q) => Queue.failCause(q, cause), {
          discard: true,
        }).pipe(
          Effect.andThen(
            Effect.forEach(unaryReplies.values(), (r) => Deferred.failCause(r, cause), {
              discard: true,
            }),
          ),
        );
      }
      return Effect.void;
    },
  }).pipe(Effect.provide(makeWsRpcLayer(yield* ServerBrowser.ServerBrowser, options)));

  let nextId = 1;
  const subscribe = Effect.fn("test.wsSubscribe")(function* <T extends { readonly type: string }>(
    tag: Rpc.Tag<Rpcs>,
    payload: unknown,
    id?: string,
  ) {
    let requestId = RpcMessage.RequestId(id ?? `stream-${nextId++}`);
    if (id === undefined) {
      while (streamQueues.has(requestId)) {
        requestId = RpcMessage.RequestId(`stream-${nextId++}`);
      }
    }
    const queue = yield* Queue.unbounded<unknown, ServerError>();
    streamQueues.set(requestId, queue);
    yield* server.write(0, {
      _tag: "Request",
      id: requestId,
      tag,
      payload: payload as never,
      headers: Headers.empty,
    });
    const take = Queue.take(queue) as Effect.Effect<T, ServerError>;
    const ack = server.write(0, { _tag: "Ack", requestId });
    const expectEvent = Effect.fn("test.expectEvent")(function* <K extends T["type"]>(
      expectedType: K,
      shouldAck = false,
    ) {
      const event = yield* take;
      assert.equal(event.type, expectedType);
      if (event.type !== expectedType) return yield* Effect.die(`Expected ${expectedType}`);
      if (shouldAck) yield* ack;
      return event as Extract<T, { readonly type: K }>;
    });
    return {
      requestId,
      take,
      ack,
      expectEvent,
      interrupt: server.write(0, { _tag: "Interrupt", requestId, interruptors: [] }),
    };
  });

  const call = Effect.fn("test.wsCall")(function* <T>(
    tag: Rpc.Tag<Rpcs>,
    payload: unknown,
    id?: string,
  ) {
    const requestId = RpcMessage.RequestId(id ?? `call-${nextId++}`);
    const reply = yield* Deferred.make<unknown, ServerError>();
    unaryReplies.set(requestId, reply);
    yield* server.write(0, {
      _tag: "Request",
      id: requestId,
      tag,
      payload: payload as never,
      headers: Headers.empty,
    });
    return (yield* Deferred.await(reply)) as T;
  });

  return { server, subscribe, call };
});

const openWsRpcClient = Effect.fn("test.openWsRpcClient")(function* <
  Rpcs extends Rpc.Any,
  ROut = never,
  EOut = never,
  RIn = never,
>(rpcs: RpcGroup.RpcGroup<Rpcs>, options: WsHarnessOptions<ROut, EOut, RIn> = {}) {
  return yield* RpcTest.makeClient(rpcs).pipe(
    Effect.provide(makeWsRpcLayer(yield* ServerBrowser.ServerBrowser, options)),
  );
});

const openWsWireCaller = Effect.fn("test.openWsWireCaller")(function* <
  Rpcs extends Rpc.Any,
  ROut = never,
  EOut = never,
  RIn = never,
>(rpcs: RpcGroup.RpcGroup<Rpcs>, options: WsHarnessOptions<ROut, EOut, RIn> = {}) {
  const responses = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
  const receive = yield* Deferred.make<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>();
  const protocol = yield* RpcServer.Protocol.make((write) =>
    Effect.gen(function* () {
      yield* Deferred.succeed(receive, write);
      const serialization = yield* RpcSerialization.RpcSerialization;
      return {
        disconnects: yield* Queue.unbounded<number>(),
        send: (_clientId, response) => Queue.offer(responses, response),
        end: () => Effect.void,
        clientIds: Effect.succeed(new Set([0])),
        initialMessage: Effect.succeedNone,
        supportsAck: true,
        supportsTransferables: false,
        supportsSpanPropagation: false,
        supportsNotifications: true,
        codecFor: serialization.codecFor,
      };
    }),
  ).pipe(Effect.provide(RpcSerialization.layerJson));

  yield* RpcServer.make(rpcs, WS_RPC_SERVER_OPTIONS).pipe(
    Effect.provide(makeWsRpcLayer(yield* ServerBrowser.ServerBrowser, options)),
    Effect.provideService(RpcServer.Protocol, protocol),
    Effect.forkScoped,
  );
  const write = yield* Deferred.await(receive);
  let nextRequestId = 1;
  return Effect.fn("test.callWsWire")(function* (tag: Rpcs["_tag"], payload: unknown) {
    yield* write(0, { _tag: "Request", id: String(nextRequestId++), tag, payload, headers: [] });
    const response = yield* Queue.take(responses);
    assert.strictEqual(response._tag, "Exit");
    if (response._tag !== "Exit" || response.exit._tag !== "Success") {
      throw new Error(`Unexpected RPC ${tag} response: ${JSON.stringify(response)}`);
    }
    return response.exit.value;
  });
});

const openWsHttpOrigin = Effect.fn("test.openWsHttpOrigin")(function* <ROut = never, RIn = never>(
  overrides?: Layer.Layer<ROut, never, RIn>,
) {
  const context = yield* Layer.build(
    HttpRouter.serve(Ws.layer, { disableListenLog: true }).pipe(
      Layer.provideMerge(
        NodeHttpServer.layer(NodeHttp.createServer, {
          host: "127.0.0.1",
          port: 0,
          websocket: { perMessageDeflate: true },
        }),
      ),
      Layer.provide(
        overrides ? Layer.merge(layerWsBoundaryDefaults, overrides) : layerWsBoundaryDefaults,
      ),
      Layer.provide(Layer.fresh(layerWsTestEnvironment)),
    ),
  );
  return HttpServer.formatAddress(Context.get(context, HttpServer.HttpServer).address).replace(
    /^http/,
    "ws",
  );
});

const withWsEnv = <A, E, R extends Layer.Success<typeof layerWsTestEnvironment> | Scope.Scope>(
  effect: Effect.Effect<A, E, R>,
) => effect.pipe(Effect.scoped, Effect.provide(Layer.fresh(layerWsTestEnvironment)));

const ReplayTestLayer = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
);

const insertOrchestrationEvent = Effect.fn("test.insertOrchestrationEvent")(function* (input: {
  readonly eventId: string;
  readonly aggregateKind: "thread" | "project";
  readonly streamId: string;
  readonly version: number;
  readonly eventType: string;
  readonly occurredAt: string;
  readonly payload: object;
  readonly sequence?: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ sequence: number }>`
    INSERT INTO orchestration_events (
      sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
      occurred_at, actor_kind, payload_json, metadata_json, application_event_version
    ) VALUES (
      ${input.sequence ?? null}, ${input.eventId}, ${input.aggregateKind}, ${input.streamId},
      ${input.version}, ${input.eventType}, ${input.occurredAt}, 'server',
      ${JSON.stringify(input.payload)}, '{}', 2
    ) RETURNING sequence
  `;
  return row!.sequence;
});

const insertPrunedThrough = Effect.fn("test.insertPrunedThrough")(function* (
  sequence: number,
  updatedAt: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_metadata (
      projection_name, schema_version, last_sequence, updated_at
    ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${sequence}, ${updatedAt})
  `;
});

const publishCommittedRange = Effect.fn("test.publishCommittedRange")(function* (
  afterSequence: number,
  throughSequence?: number,
) {
  const store = yield* OrchestrationEventStore.OrchestrationEventStore;
  const through = throughSequence ?? (yield* store.latestApplicationSequence);
  const events = yield* store
    .readApplicationEvents({ afterSequence, throughSequence: through })
    .pipe(Stream.runCollect);
  yield* store.publishCommitted(events);
});

const provideReplayServices = (
  overrides: {
    readonly threadManagement?: Partial<ThreadManagement.ThreadManagementService["Service"]>;
    readonly projectStore?: Partial<ProjectStore.ProjectStoreV2["Service"]>;
    readonly projectService?: Partial<ProjectService.ProjectService["Service"]>;
    readonly projectEnrichment?: Partial<ProjectEnrichment.ProjectEnrichmentService["Service"]>;
    readonly closeEnrichment?: boolean;
  } = {},
) =>
  Layer.mergeAll(
    boundaryLayer(ThreadManagement.ThreadManagementService, {
      ensureLegacyTranscript: () => Effect.void,
      listActiveSubagentThreadIds: () => Effect.succeed([]),
      streamStoredEventsFrom: () => Stream.empty,
      ...overrides.threadManagement,
    }),
    boundaryLayer(ProjectStore.ProjectStoreV2, {
      listShells: () => Effect.succeed([]),
      ...overrides.projectStore,
    }),
    boundaryLayer(ProjectService.ProjectService, {
      getShell: () => Effect.succeedNone,
      ...overrides.projectService,
    }),
    Layer.effect(
      ProjectEnrichment.ProjectEnrichmentService,
      PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>().pipe(
        Effect.tap((changes) =>
          overrides.closeEnrichment ? PubSub.shutdown(changes) : Effect.void,
        ),
        Effect.map((changes) =>
          makeBoundaryDouble<ProjectEnrichment.ProjectEnrichmentService["Service"]>(
            "ProjectEnrichmentService",
            { subscribeChanges: PubSub.subscribe(changes), ...overrides.projectEnrichment },
          ),
        ),
      ),
    ),
  );

const makeTestProvider = (overrides: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-25T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const makeProjectShell = (
  id: string,
  overrides: Partial<OrchestrationProjectShell> = {},
): OrchestrationProjectShell => ({
  id: ProjectId.make(id),
  title: id,
  workspaceRoot: `/tmp/${id}`,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-27T00:00:00.000Z",
  updatedAt: "2026-10-27T00:00:00.000Z",
  ...overrides,
});

const makeThreadShell = (
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => {
  const threadId = ThreadId.make(id);
  const now = DateTime.makeUnsafe("2026-10-27T00:00:00.000Z");
  const instanceId = ProviderInstanceId.make("codex");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:default"),
    title: id,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    activityRunStatus: null,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    pinnedAt: null,
    snoozedUntil: null,
    ...overrides,
  };
};

const makeAppThread = (
  overrides: Partial<OrchestrationV2AppThread> & {
    readonly id: ThreadId;
    readonly projectId: ProjectId;
  },
): OrchestrationV2AppThread => {
  const now = DateTime.makeUnsafe("2026-10-23T00:00:00.000Z");
  const instanceId = overrides.providerInstanceId ?? ProviderInstanceId.make("codex");
  return {
    createdBy: "user",
    creationSource: "web",
    title: `Thread ${overrides.id}`,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: overrides.id },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    ...overrides,
  };
};

const makeMessagePayload = (
  threadId: ThreadId,
  id: string,
  text: string,
  streaming: boolean,
  at: string,
) => ({
  createdBy: "agent",
  creationSource: "web",
  id,
  threadId,
  runId: null,
  nodeId: null,
  role: "assistant",
  text,
  attachments: [],
  streaming,
  createdAt: at,
  updatedAt: at,
});

const baseTurnItem = (
  threadId: ThreadId,
  id: TurnItemId,
  ordinal: number,
  startedAt: DateTime.Utc,
  updatedAt = startedAt,
  streaming = false,
) => ({
  id,
  threadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: streaming ? ("running" as const) : ("completed" as const),
  title: null,
  startedAt,
  completedAt: streaming ? null : updatedAt,
  updatedAt,
});

const makeAssistantMessage = (
  threadId: ThreadId,
  id: MessageId,
  text: string,
  streaming: boolean,
  createdAt: DateTime.Utc,
  updatedAt = createdAt,
) => ({
  id,
  threadId,
  runId: null,
  nodeId: null,
  role: "assistant" as const,
  text,
  attachments: [],
  streaming,
  createdBy: "agent" as const,
  creationSource: "provider" as const,
  createdAt,
  updatedAt,
});

const makeReplyTurnItem = (
  threadId: ThreadId,
  id: TurnItemId,
  messageId: MessageId,
  text: string,
  streaming: boolean,
  startedAt: DateTime.Utc,
  updatedAt = startedAt,
) => ({
  ...baseTurnItem(threadId, id, 1, startedAt, updatedAt, streaming),
  type: "assistant_message" as const,
  messageId,
  text,
  streaming,
});

const makeCommandTurnItem = (
  threadId: ThreadId,
  id: string,
  ordinal: number,
  at: DateTime.Utc,
  title = `Check ${ordinal}`,
) => ({
  ...baseTurnItem(threadId, TurnItemId.make(id), ordinal, at),
  type: "command_execution" as const,
  title,
  input: "pwd",
  exitCode: 0,
});

const makeEmptyProjection = (
  thread: OrchestrationV2AppThread,
  overrides: Partial<OrchestrationV2ThreadProjection> = {},
): OrchestrationV2ThreadProjection => ({
  thread,
  runs: [],
  attempts: [],
  nodes: [],
  messages: [],
  turnItems: [],
  visibleTurnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  plans: [],
  subagents: [],
  runtimeRequests: [],
  contextHandoffs: [],
  contextTransfers: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  updatedAt: thread.updatedAt,
  ...overrides,
});

const allFalse = <const Keys extends ReadonlyArray<string>>(keys: Keys) =>
  Object.fromEntries(keys.map((key) => [key, false])) as Record<Keys[number], false>;

const emptyProviderCapabilities: OrchestrationV2ProviderSession["capabilities"] = {
  sessions: allFalse([
    "supportsMultipleProviderThreadsPerSession",
    "supportsModelSwitchInSession",
    "supportsProviderSwitchingViaHandoff",
    "supportsRuntimeModeSwitchInSession",
    "pendingRequestsSurviveRestart",
  ]),
  threads: allFalse([
    "canCreateEmptyThread",
    "canReadThreadSnapshot",
    "canRollbackThread",
    "canForkThread",
    "canForkFromTurn",
    "canForkFromSubagentThread",
    "exposesNativeThreadId",
  ]),
  turns: {
    ...allFalse([
      "exposesNativeTurnId",
      "emitsTurnStarted",
      "emitsTurnCompleted",
      "supportsInterrupt",
      "supportsActiveSteering",
      "supportsSteeringByInterruptRestart",
      "supportsQueuedMessages",
    ]),
    terminalStatusQuality: "none",
  },
  streaming: allFalse([
    "streamsAssistantText",
    "streamsReasoning",
    "streamsToolOutput",
    "streamsPlanText",
    "emitsMessageCompleted",
  ]),
  tools: allFalse([
    "exposesToolItemIds",
    "emitsToolStarted",
    "emitsToolCompleted",
    "emitsToolOutput",
    "supportsMcpTools",
    "supportsDynamicToolCallbacks",
  ]),
  approvals: allFalse([
    "supportsCommandApproval",
    "supportsFileReadApproval",
    "supportsFileChangeApproval",
    "supportsApplyPatchApproval",
    "approvalsHaveNativeRequestIds",
    "approvalCallbacksAreLiveOnly",
    "approvalsCanOriginateFromSubagents",
  ]),
  planning: allFalse([
    "emitsPlanUpdated",
    "emitsTodoList",
    "emitsProposedPlan",
    "supportsStructuredQuestions",
    "planDeltasHaveItemIds",
  ]),
  subagents: allFalse([
    "supportsSubagents",
    "exposesSubagentThreadIds",
    "emitsSubagentLifecycle",
    "canWaitForSubagents",
    "canCloseSubagents",
    "canForkSubagentThread",
  ]),
  context: {
    ...allFalse([
      "acceptsSystemContext",
      "acceptsDeveloperContext",
      "acceptsSyntheticUserContext",
      "canGenerateSummaries",
      "canConsumeHandoffSummaries",
      "supportsDeltaHandoff",
      "supportsFullThreadHandoff",
    ]),
    maxRecommendedHandoffChars: null,
  },
  checkpointing: allFalse([
    "appCanCheckpointFilesystem",
    "supportsNestedCheckpointScopes",
    "providerCanRollbackConversation",
    "providerRollbackReturnsSnapshot",
    "providerCanReadConversationSnapshot",
  ]),
  identity: {
    nativeThreadIds: "none",
    nativeTurnIds: "none",
    nativeItemIds: "none",
    nativeRequestIds: "none",
  },
  runtimePolicy: { enforcement: "client-boundary" },
};

it("sameProvidersIgnoringCheckedAt ignores volatile check stamps but catches real and legacy snapshot changes", () => {
  const base = makeTestProvider({
    models: [{ slug: "gpt", name: "GPT", isCustom: false, capabilities: null }],
    usageLimits: {
      checkedAt: "2026-10-25T00:00:00.000Z",
      windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 25 }],
    },
    versionAdvisory: {
      status: "current",
      currentVersion: "1.0.0",
      latestVersion: "1.0.0",
      updateCommand: null,
      canUpdate: false,
      checkedAt: null,
      message: null,
    },
    workspaceSnapshots: [
      { cwd: "/repo", checkedAt: "2026-10-25T00:00:00.000Z", slashCommands: [], skills: [] },
    ],
  });
  const later = "2026-10-25T00:05:00.000Z";
  assert.isTrue(
    sameProvidersIgnoringCheckedAt(
      [base],
      [
        {
          ...base,
          checkedAt: later,
          usageLimits: { ...base.usageLimits!, checkedAt: later },
          versionAdvisory: { ...base.versionAdvisory!, checkedAt: later },
        },
      ],
    ),
  );
  assert.isFalse(sameProvidersIgnoringCheckedAt([base], [{ ...base, status: "warning" }]));
  assert.isFalse(
    sameProvidersIgnoringCheckedAt(
      [base],
      [
        {
          ...base,
          usageLimits: {
            ...base.usageLimits!,
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 30 }],
          },
        },
      ],
    ),
  );
  assert.isFalse(
    sameProvidersIgnoringCheckedAt(
      [base],
      [{ ...base, versionAdvisory: { ...base.versionAdvisory!, latestVersion: "1.1.0" } }],
    ),
  );
  assert.isFalse(
    sameProvidersIgnoringCheckedAt(
      [base],
      [
        {
          ...base,
          workspaceSnapshots: [{ cwd: "/repo", checkedAt: later, slashCommands: [], skills: [] }],
        },
      ],
    ),
  );
});

const resumeSkipsUnknownTypes = Effect.fn("test.resumeSkipsUnknownTypes")(function* (
  scope: "thread" | "shell",
) {
  const store = yield* OrchestrationEventStore.OrchestrationEventStore;
  const now = "2026-01-05T00:00:00.000Z";
  const threadId = ThreadId.make("thread:replay");
  const project = makeProjectShell("project:replay", {
    title: "Replay",
    workspaceRoot: "/tmp/replay",
    createdAt: now,
    updatedAt: now,
  });
  const insert = (version: number, unknown = false) =>
    insertOrchestrationEvent({
      eventId: `replay:${version}`,
      aggregateKind: scope === "thread" ? "thread" : "project",
      streamId: scope === "thread" ? threadId : project.id,
      version,
      eventType: unknown
        ? "future.event"
        : scope === "thread"
          ? "provider-session.detached"
          : "project.meta-updated",
      occurredAt: now,
      payload:
        scope === "thread"
          ? { providerSessionId: "session:replay", detachedAt: now }
          : { projectId: project.id, updatedAt: now },
    });
  const before = yield* insert(0);
  yield* insert(1, true);
  const after = yield* insert(2);
  const highWater = yield* insert(3, true);
  let liveSequence = 0;
  const liveEmitted = yield* Deferred.make<void>();
  const consume = <A extends { readonly kind: string; readonly sequence?: number }, E, R>(
    stream: Stream.Stream<A, E, R>,
  ) =>
    stream.pipe(
      Stream.tap((item) =>
        item.kind === "synchronized"
          ? insert(4).pipe(
              Effect.tap((live) => {
                liveSequence = live;
                return publishCommittedRange(highWater, live);
              }),
            )
          : Effect.void,
      ),
      Stream.takeUntil((item) => item.sequence === liveSequence),
      Stream.map((item) => ({
        kind: item.kind as string,
        sequence: item.sequence,
        throughSequence: "throughSequence" in item ? item.throughSequence : undefined,
      })),
      Stream.runCollect,
    );
  const items = yield* Effect.gen(function* () {
    if (scope === "thread") {
      return yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: before,
        requestCompletionMarker: true,
      }).pipe(Effect.flatMap(consume));
    }
    const collect = yield* subscribeOrchestrationV2Shell({
      afterSequence: before,
      requestCompletionMarker: true,
    }).pipe(
      Effect.flatMap(consume),
      Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, {
        ...store,
        streamProjectedApplicationEvents: (input) =>
          store
            .streamProjectedApplicationEvents(input)
            .pipe(
              Stream.tap((event) =>
                event.sequence === liveSequence
                  ? Deferred.succeed(liveEmitted, undefined)
                  : Effect.void,
              ),
            ),
      }),
      Effect.forkScoped,
    );
    yield* Deferred.await(liveEmitted);
    yield* Effect.yieldNow;
    yield* TestClock.adjust("50 millis");
    return yield* Fiber.join(collect);
  }).pipe(
    Effect.provide(
      provideReplayServices({
        threadManagement: {
          getShellSnapshot: () => Effect.die("shell resume must not load a full snapshot"),
          streamStoredEventsFrom: (input) => {
            assert.equal(input?.afterSequence, highWater);
            return store.streamApplicationEvents({ afterSequence: input?.afterSequence ?? 0 }).pipe(
              Stream.filter((event): event is OrchestrationV2StoredEvent => "event" in event),
              Stream.orDie,
            );
          },
        },
        projectService: { getShell: () => Effect.succeedSome(project) },
      }),
    ),
  );
  assert.deepEqual(
    items.map((item) => item.kind),
    scope === "thread"
      ? ["event", "synchronized", "event"]
      : ["project.updated", "synchronized", "project.updated"],
  );
  assert.deepEqual(
    items.flatMap((item) => (item.sequence === undefined ? [] : [item.sequence])),
    [after, liveSequence],
  );
  assert.equal(
    items.find((item) => item.kind === "synchronized")?.throughSequence,
    scope === "shell" ? highWater : undefined,
  );
});

it.effect("thread resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("thread").pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("shell").pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("coalesces streaming replay before synchronization and the live tail", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:streaming-replay");
    const now = "2026-10-27T00:00:00.000Z";
    const insert = (version: number, text: string, streaming: boolean) =>
      insertOrchestrationEvent({
        eventId: `streaming-replay:${version}`,
        aggregateKind: "thread",
        streamId: threadId,
        version,
        eventType: "message.updated",
        occurredAt: now,
        payload: makeMessagePayload(threadId, "message:streaming-replay", text, streaming, now),
      });
    yield* insert(0, "H", true);
    yield* insert(1, "He", true);
    const latest = yield* insert(2, "Hello", true);
    const completed = yield* insert(3, "Hello!", false);
    const items = yield* subscribeOrchestrationV2Thread({
      threadId,
      afterSequence: 0,
      requestCompletionMarker: true,
    }).pipe(
      Effect.flatMap(Stream.runCollect),
      Effect.provide(
        provideReplayServices({
          threadManagement: {
            streamStoredEventsFrom: () =>
              Stream.unwrap(
                insert(4, "Next", false).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                  Effect.orDie,
                  Effect.map(() =>
                    store
                      .readAgentEvents({ threadId, afterSequence: completed })
                      .pipe(Stream.orDie),
                  ),
                ),
              ),
          },
        }),
      ),
    );
    assert.deepEqual(
      items.map((item) =>
        item.kind === "event"
          ? [item.sequence, item.event.type === "message.updated" ? item.event.payload.text : null]
          : [item.kind],
      ),
      [[latest, "Hello"], [completed, "Hello!"], ["synchronized"], [completed + 1, "Next"]],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell groups read distinct threads once and keep each event's own sequence", () =>
  Effect.gen(function* () {
    const now = "2026-10-27T00:00:00.000Z";
    const nowUtc = DateTime.makeUnsafe(now);
    const insert = (aggregateKind: "thread" | "project", streamId: string, version: number) =>
      insertOrchestrationEvent({
        eventId: `shell-group:${streamId}:${version}`,
        aggregateKind,
        streamId,
        version,
        eventType:
          aggregateKind === "thread" ? "provider-session.detached" : "project.meta-updated",
        occurredAt: now,
        payload:
          aggregateKind === "thread"
            ? { providerSessionId: "session:shell-group", detachedAt: now }
            : { projectId: streamId, updatedAt: now },
      });
    const project = makeProjectShell("project:group");
    const after = yield* insert("project", "project:before", 0);
    yield* insert("thread", "thread:active", 0);
    const archived = yield* insert("thread", "thread:archived", 0);
    const projectUpdated = yield* insert("project", project.id, 0);
    const active = yield* insert("thread", "thread:active", 1);
    const missing = yield* insert("thread", "thread:missing", 0);

    const shellReads: Array<ReadonlyArray<string> | undefined> = [];
    let batchFails = false;
    const collect = (afterSequence: number) =>
      subscribeOrchestrationV2Shell({ afterSequence, requestCompletionMarker: true }).pipe(
        Effect.flatMap((stream) =>
          stream.pipe(
            Stream.takeUntil((item) => item.kind === "synchronized"),
            Stream.runCollect,
          ),
        ),
        Effect.provide(
          provideReplayServices({
            threadManagement: {
              getShellSnapshot: (options) =>
                Effect.suspend(() => {
                  shellReads.push(options?.threadIds);
                  return batchFails
                    ? Effect.fail(
                        new Orchestrator.OrchestratorProjectionError({
                          threadId: ThreadId.make("thread:active"),
                          cause: "batch failed",
                        }),
                      )
                    : Effect.succeed({
                        schemaVersion: 1,
                        snapshotSequence: Number.MAX_SAFE_INTEGER,
                        threads: [makeThreadShell("thread:active")],
                        archivedThreads: [
                          makeThreadShell("thread:archived", { archivedAt: nowUtc }),
                        ],
                      });
                }),
              getThreadShell: (threadId) =>
                Effect.sync(() => {
                  shellReads.push([`scalar:${threadId}`]);
                  return threadId === "thread:missing"
                    ? null
                    : makeThreadShell(threadId, {
                        archivedAt: threadId === "thread:archived" ? nowUtc : null,
                      });
                }),
            },
            projectService: { getShell: () => Effect.succeedSome(project) },
          }),
        ),
      );
    const summarize = (items: ReadonlyArray<Effect.Success<ReturnType<typeof collect>>[number]>) =>
      items.flatMap((item): ReadonlyArray<ReadonlyArray<string | number>> =>
        item.kind === "thread.updated"
          ? [[item.kind, item.sequence, item.thread.id]]
          : item.kind === "thread.removed"
            ? [[item.kind, item.sequence, item.threadId]]
            : item.kind === "project.updated"
              ? [[item.kind, item.sequence, item.project.id]]
              : [],
      );
    const expectedGroup = [
      ["thread.removed", archived, "thread:archived"],
      ["project.updated", projectUpdated, project.id],
      ["thread.updated", active, "thread:active"],
      ["thread.removed", missing, "thread:missing"],
    ];

    assert.deepEqual(summarize(yield* collect(after)), expectedGroup);
    assert.deepEqual(shellReads, [["thread:archived", "thread:active", "thread:missing"]]);

    shellReads.length = 0;
    assert.deepEqual(summarize(yield* collect(active)), [
      ["thread.removed", missing, "thread:missing"],
    ]);
    assert.deepEqual(shellReads, [["scalar:thread:missing"]]);

    shellReads.length = 0;
    batchFails = true;
    assert.deepEqual(summarize(yield* collect(after)), expectedGroup);
    assert.deepEqual(shellReads, [
      ["thread:archived", "thread:active", "thread:missing"],
      ["scalar:thread:archived"],
      ["scalar:thread:active"],
      ["scalar:thread:missing"],
    ]);

    // Past the event replay's cap, the published-event log replays one row per changed key.
    let longGapHead = 0;
    for (let version = 2; version < 1_200; version++) {
      longGapHead = yield* insert("thread", "thread:active", version);
    }
    yield* publishCommittedRange(0, longGapHead);
    shellReads.length = 0;
    batchFails = false;
    const longGapItems = Array.from(yield* collect(after));
    assert.deepEqual(summarize(longGapItems), [
      ["thread.removed", archived, "thread:archived"],
      ["project.updated", projectUpdated, project.id],
      ["thread.removed", missing, "thread:missing"],
      ["thread.updated", longGapHead, "thread:active"],
    ]);
    assert.deepEqual(longGapItems.at(-1), { kind: "synchronized", throughSequence: longGapHead });
    assert.deepEqual(shellReads, [["thread:archived", "thread:missing", "thread:active"]]);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "shell replay certifies highWater on synchronized so filtered gaps do not force a reload",
  () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-27T00:00:00.000Z";
      const subagentId = ThreadId.make("thread:filtered-subagent");
      const project = makeProjectShell("project:filtered-replay", {
        title: "Filtered",
        workspaceRoot: "/tmp/filtered",
        createdAt: now,
        updatedAt: now,
      });
      let nextVersion = 0;
      const insertProject = (sequence?: number) =>
        insertOrchestrationEvent({
          eventId: `filtered-replay:project:${nextVersion}`,
          aggregateKind: "project",
          streamId: project.id,
          version: nextVersion++,
          eventType: "project.meta-updated",
          occurredAt: now,
          payload: { projectId: project.id, updatedAt: now },
          ...(sequence === undefined ? {} : { sequence }),
        });
      const insertFilteredSubagentMessages = (count: number) =>
        sql.withTransaction(
          Effect.gen(function* () {
            let last = 0;
            for (let index = 0; index < count; index++) {
              const version = nextVersion++;
              last = yield* insertOrchestrationEvent({
                eventId: `filtered-replay:subagent:${version}`,
                aggregateKind: "thread",
                streamId: subagentId,
                version,
                eventType: "message.updated",
                occurredAt: now,
                payload: makeMessagePayload(
                  subagentId,
                  `message:filtered:${version}`,
                  "delta",
                  true,
                  now,
                ),
              });
            }
            return last;
          }),
        );

      const baseline = yield* insertProject(10_000);
      const afterFiltered = yield* insertFilteredSubagentMessages(900);
      assert.deepEqual([baseline, afterFiltered], [10_000, 10_900]);

      const noLiveStore: OrchestrationEventStore.OrchestrationEventStore["Service"] = {
        ...store,
        streamProjectedApplicationEvents: () => Stream.empty,
      };
      const runShell = (
        input: Parameters<typeof subscribeOrchestrationV2Shell>[0],
        eventStore = noLiveStore,
      ) =>
        subscribeOrchestrationV2Shell(input).pipe(
          Effect.flatMap(Stream.runCollect),
          Effect.map((items) => Array.from(items)),
          Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, eventStore),
          Effect.provide(
            provideReplayServices({
              closeEnrichment: true,
              threadManagement: {
                listActiveSubagentThreadIds: () => Effect.succeed([subagentId]),
                listActiveShellIndex: () => Effect.succeed([]),
                readShellSnapshot: () =>
                  Effect.succeed(
                    Effect.succeed({
                      schemaVersion: 2,
                      snapshotSequence: afterFiltered,
                      threads: [],
                      archivedThreads: [],
                    }),
                  ),
              },
              projectService: { getShell: () => Effect.succeedSome(project) },
            }),
          ),
        );
      const resume = (afterSequence: number, eventStore = noLiveStore) =>
        runShell(
          { afterSequence, httpSnapshotFallback: true, requestCompletionMarker: true },
          eventStore,
        );
      const projectItems = (
        items: ReadonlyArray<Effect.Success<ReturnType<typeof runShell>>[number]>,
      ) =>
        items.map((item) =>
          item.kind === "project.updated" ? { kind: item.kind, sequence: item.sequence } : item,
        );
      const kindOnly = (
        items: ReadonlyArray<Effect.Success<ReturnType<typeof runShell>>[number]>,
      ) => items.map((item) => (item.kind === "synchronized" ? item : { kind: item.kind }));

      assert.deepEqual(yield* resume(baseline), [
        { kind: "synchronized", throughSequence: 10_900 },
      ]);
      assert.deepEqual(yield* resume(afterFiltered), [{ kind: "synchronized" }]);
      assert.deepEqual(kindOnly(yield* runShell({ requestCompletionMarker: true })), [
        { kind: "snapshot" },
        { kind: "synchronized" },
      ]);
      assert.deepEqual(
        yield* runShell({ afterSequence: baseline, httpSnapshotFallback: true }),
        [],
      );

      const visible = yield* insertProject();
      const afterSecondGap = yield* insertFilteredSubagentMessages(100);
      assert.equal(afterSecondGap, 11_001);
      assert.deepEqual(projectItems(yield* resume(afterFiltered)), [
        { kind: "project.updated", sequence: visible },
        { kind: "synchronized", throughSequence: 11_001 },
      ]);
      assert.deepEqual(yield* resume(baseline), [{ kind: "snapshot-required" }]);

      // A mid-replay projection failure fails the stream and never emits synchronized.
      const runFailingReplay = Effect.fn("test.runFailingReplay")(function* (
        afterSequence: number,
      ) {
        const emitted: Array<unknown> = [];
        const exit = yield* subscribeOrchestrationV2Shell({
          afterSequence,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }).pipe(
          Effect.flatMap(Stream.runForEach((item) => Effect.sync(() => void emitted.push(item)))),
          Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, noLiveStore),
          Effect.provide(
            provideReplayServices({
              threadManagement: { listActiveSubagentThreadIds: () => Effect.succeed([subagentId]) },
              projectService: {
                getShell: () =>
                  Effect.fail(
                    new ProjectService.ProjectOperationError({
                      operation: "read-project",
                      cause: "project read failed",
                    }),
                  ),
              },
            }),
          ),
          Effect.exit,
        );
        assert.isTrue(Exit.isFailure(exit));
        assert.deepEqual(emitted, []);
      });
      yield* runFailingReplay(afterFiltered);

      yield* publishCommittedRange(baseline - 1, afterSecondGap);
      assert.deepEqual(projectItems(yield* resume(baseline)), [
        { kind: "project.updated", sequence: visible },
        { kind: "synchronized", throughSequence: afterSecondGap },
      ]);
      yield* runFailingReplay(baseline);

      const afterLongFiltered = yield* insertFilteredSubagentMessages(1_050);
      yield* publishCommittedRange(afterSecondGap, afterLongFiltered);
      assert.deepEqual(yield* resume(afterSecondGap), [
        { kind: "synchronized", throughSequence: afterLongFiltered },
      ]);

      const oversizeStore: OrchestrationEventStore.OrchestrationEventStore["Service"] = {
        ...noLiveStore,
        getReplayStats: () => Effect.succeed({ eventCount: 1, rawPayloadBytes: 9 * 1024 * 1024 }),
      };
      assert.deepEqual(yield* resume(afterSecondGap, oversizeStore), [
        { kind: "synchronized", throughSequence: afterLongFiltered },
      ]);

      // Evicting the cursor from ShellChangeLog (> 50 distinct keys) forces a snapshot reload.
      const evictedHead = yield* sql.withTransaction(
        Effect.gen(function* () {
          let last = afterLongFiltered;
          for (let index = 0; index < 51; index++) {
            const evictProjectId = ProjectId.make(`project:evict:${index}`);
            last = yield* insertOrchestrationEvent({
              eventId: `filtered-replay:evict:${nextVersion++}`,
              aggregateKind: "project",
              streamId: evictProjectId,
              version: 0,
              eventType: "project.meta-updated",
              occurredAt: now,
              payload: { projectId: evictProjectId, updatedAt: now },
            });
          }
          return last;
        }),
      );
      yield* publishCommittedRange(afterLongFiltered, evictedHead);
      assert.deepEqual(yield* resume(baseline), [{ kind: "snapshot-required" }]);
      assert.deepEqual(
        kindOnly(yield* runShell({ afterSequence: baseline, requestCompletionMarker: true })),
        [{ kind: "snapshot" }, { kind: "synchronized" }],
      );
      assert.deepEqual(yield* resume(afterLongFiltered, oversizeStore), [
        { kind: "snapshot-required" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// Shell updates batch through `Stream.groupedWithin`, whose window needs real time to close.
it.live.each(["events", "changes", "live", "live-compact-deltas"] as const)(
  "a nested child that wakes after filtered events reaches its root on the client (%s)",
  (mode) =>
    Effect.gen(function* () {
      const compactDeltas = mode === "live-compact-deltas";
      const isLiveWake = mode === "live" || compactDeltas;
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const now = "2026-12-05T00:00:00.000Z";
      const versions = new Map<string, number>();
      const insert = (threadId: ThreadId, transcript = false) => {
        const version = versions.get(threadId) ?? 0;
        versions.set(threadId, version + 1);
        return insertOrchestrationEvent({
          eventId: `wake:${threadId}:${version}`,
          aggregateKind: "thread",
          streamId: threadId,
          version,
          eventType: transcript ? "message.updated" : "provider-session.detached",
          occurredAt: now,
          payload: transcript
            ? makeMessagePayload(threadId, `message:wake:${version}`, "Working", true, now)
            : { providerSessionId: "session:wake", detachedAt: now },
        });
      };
      const wakeShell = (id: string, parent: string | null, title: string | null = null) =>
        makeThreadShell(id, {
          projectId: ProjectId.make("project:wake"),
          title: title ?? id,
          lineage: {
            parentThreadId: parent === null ? null : ThreadId.make(parent),
            relationshipToParent: parent === null ? null : "subagent",
            rootThreadId: ThreadId.make("thread:root"),
          },
          activityRunStatus: title === null ? null : "running",
        });
      const root = wakeShell("thread:root", null);
      const middle = wakeShell("thread:middle", "thread:root");
      let child = wakeShell("thread:child", "thread:middle");
      const rows = () => [root, middle, child];
      const work = (title: string) =>
        Effect.suspend(() => {
          child = wakeShell("thread:child", "thread:middle", title);
          return insert(child.id);
        });

      const cursor = yield* insert(root.id);
      const filtered = mode === "changes" ? 1_100 : 10;
      for (let index = 0; index < filtered; index++) yield* insert(child.id, true);
      let wake = isLiveWake ? 0 : yield* work("Working");
      const highWater = yield* store.latestApplicationSequence;
      if (mode !== "events") yield* publishCommittedRange(0);

      let again = 0;
      const snapshotFor = (threadIds?: ReadonlyArray<string>) => ({
        schemaVersion: 1,
        snapshotSequence: 0,
        threads: rows().filter((row) => threadIds?.includes(row.id) ?? true),
        archivedThreads: [],
      });
      const items = yield* subscribeOrchestrationV2Shell({
        afterSequence: cursor,
        requestCompletionMarker: true,
        omitIdleSubagents: true,
        omitOlderSettled: true,
        ...(compactDeltas ? { compactShell: true, compactIds: true, acceptShellDeltas: true } : {}),
      }).pipe(
        Effect.flatMap((stream) =>
          stream.pipe(
            Stream.tap((item) =>
              Effect.gen(function* () {
                if (isLiveWake && item.kind === "synchronized") {
                  wake = yield* work("Working");
                  yield* publishCommittedRange(highWater);
                } else if (
                  again === 0 &&
                  wake > 0 &&
                  (item.kind === "snapshot" || ("sequence" in item && item.sequence >= wake))
                ) {
                  const before = yield* store.latestApplicationSequence;
                  again = yield* work("Still working");
                  yield* publishCommittedRange(before);
                }
              }),
            ),
            Stream.takeUntil((item) => "sequence" in item && item.sequence === again),
            Stream.runCollect,
          ),
        ),
        Effect.provide(
          provideReplayServices({
            threadManagement: {
              listActiveSubagentThreadIds: () => Effect.succeed([middle.id, child.id]),
              getThreadShell: (threadId) =>
                Effect.sync(() => rows().find((row) => row.id === threadId) ?? null),
              getShellSnapshot: (options) => Effect.sync(() => snapshotFor(options?.threadIds)),
              listActiveShellIndex: () =>
                Effect.sync(() =>
                  rows().map((row) => ({
                    ...row,
                    mayBeLive: row.activityRunStatus !== null,
                    hasRemoteTasks: false,
                  })),
                ),
              readShellSnapshot: (options) =>
                Effect.succeed(Effect.sync(() => snapshotFor(options?.threadIds))),
            },
          }),
        ),
      );

      let held: OrchestrationV2ShellSnapshot = {
        schemaVersion: 1,
        snapshotSequence: cursor,
        projects: [],
        threads: [root],
        archivedThreads: [],
      };
      for (const item of items) {
        if (item.kind === "snapshot") held = mergeShellSnapshotProjects(held, item.snapshot);
        else if (item.kind === "synchronized" && item.throughSequence !== undefined) {
          held = {
            ...held,
            snapshotSequence: Math.max(held.snapshotSequence, item.throughSequence),
          };
        } else if ("sequence" in item) held = applyShellStreamEvents(held, [item]);
      }
      const byId = new Map(held.threads.map((thread) => [thread.id, thread] as const));
      let listed = byId.get(child.id);
      while (listed?.lineage.parentThreadId != null && !isListedThreadLineage(listed.lineage)) {
        listed = byId.get(listed.lineage.parentThreadId);
      }
      assert.equal(listed?.id, root.id);
      assert.equal(byId.get(child.id)?.title, "Still working");
      assert.deepEqual(
        items.map((item) =>
          item.kind === "thread.updated"
            ? `${item.thread.id}@${item.sequence}`
            : item.kind === "thread.patched"
              ? `patch:${item.threadId}@${item.sequence}`
              : item.kind,
        ),
        compactDeltas
          ? ["synchronized", "snapshot", `patch:${child.id}@${again}`]
          : isLiveWake
            ? ["synchronized", "snapshot", `${child.id}@${again}`]
            : ["snapshot", "synchronized", `${child.id}@${again}`],
      );
      if (compactDeltas) {
        const [syncItem, snapItem, patchItem] = items;
        assert.deepEqual(syncItem, { kind: "synchronized", throughSequence: highWater });
        assert.isTrue(
          snapItem?.kind === "snapshot" &&
            snapItem.compactShell === true &&
            snapItem.idTable === true,
        );
        assert.deepEqual(patchItem, {
          kind: "thread.patched",
          sequence: again,
          location: "active",
          threadId: child.id,
          patch: { title: "Still working" },
        });
      }
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shares each live event item across subscribers and dedupes bodies per subscriber", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:shared-live");
    const messageId = MessageId.make("message:shared-live");
    const at = DateTime.makeUnsafe("2026-10-31T00:00:00.000Z");
    // DateTime memoizes its formatted parts, so only the plain records are frozen.
    const freeze = <A>(value: A): A => {
      if (typeof value === "object" && value !== null && !DateTime.isDateTime(value)) {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
      return value;
    };
    const live: ReadonlyArray<OrchestrationV2StoredEvent> = freeze([
      {
        sequence: 1,
        commandId: null,
        event: {
          id: EventId.make("event:shared-live:message"),
          type: "message.updated" as const,
          threadId,
          occurredAt: at,
          payload: makeAssistantMessage(threadId, messageId, "Done", false, at),
        },
      },
      {
        sequence: 2,
        commandId: null,
        event: {
          id: EventId.make("event:shared-live:reply"),
          type: "turn-item.updated" as const,
          threadId,
          occurredAt: at,
          payload: makeReplyTurnItem(
            threadId,
            TurnItemId.make("item:shared-live:reply"),
            messageId,
            "Done",
            false,
            at,
          ),
        },
      },
    ]);
    const stringify = yield* Effect.acquireRelease(
      Effect.sync(() => vi.spyOn(JSON, "stringify")),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    const subscribe = (acceptDedupedBodies: boolean) =>
      subscribeOrchestrationV2Thread({ threadId, afterSequence: 0, acceptDedupedBodies }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        Effect.provide(
          provideReplayServices({
            threadManagement: { streamStoredEventsFrom: () => Stream.fromIterable(live) },
          }),
        ),
      );
    const [deduped, first, second] = yield* Effect.forEach([true, false, false], subscribe);

    assert.lengthOf(first!, live.length);
    first!.forEach((item, index) => {
      assert.strictEqual(item, second![index]);
      assert.strictEqual(item.kind === "event" && item.event, live[index]!.event);
    });
    assert.strictEqual(deduped![0], first![0]);
    const reply = deduped![1];
    assert.deepInclude(reply?.kind === "event" ? reply.event.payload : undefined, {
      text: "",
      textOmitted: true,
    });
    assert.lengthOf(
      stringify.mock.calls.filter(([value]) => value?.kind === "event"),
      live.length,
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell enrichment loads only projects at refreshed workspace roots", () =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.make;
    const changes = yield* PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>();
    const at = "2026-10-27T00:00:00.000Z";
    const workspaceRoot = "/tmp/enrichment-refresh";
    const ids = Array.from({ length: 64 }, (_, index) =>
      ProjectId.make(`project:enrichment:${index}`),
    );
    for (const [index, projectId] of ids.entries()) {
      yield* projects.apply({
        sequence: index + 1,
        eventId: EventId.make(`event:${projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: at,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: projectId,
          workspaceRoot: index < 2 ? workspaceRoot : `${workspaceRoot}/${index}`,
          defaultModelSelection: null,
          scripts: [],
          createdAt: at,
          updatedAt: at,
        },
      });
    }

    const rowsRead: Array<number> = [];
    const unresolved = {
      repositoryIdentity: null,
      faviconPath: null,
      repositoryIdentityResolved: false,
    };
    const stream = yield* subscribeOrchestrationV2Shell({
      afterSequence: 0,
      requestCompletionMarker: true,
    }).pipe(
      Effect.provide(
        provideReplayServices({
          projectStore: {
            ...projects,
            listShells: (options) =>
              projects
                .listShells(options)
                .pipe(Effect.tap((rows) => Effect.sync(() => rowsRead.push(rows.length)))),
          },
          projectEnrichment: {
            subscribeChanges: PubSub.subscribe(changes),
            getAvailable: () => Effect.succeed(unresolved),
          },
        }),
      ),
    );
    const [refresh] = yield* stream.pipe(
      Stream.tap((item) =>
        item.kind === "synchronized"
          ? PubSub.publish(changes, {
              workspaceRoot,
              repositoryIdentityResolved: true,
              enrichment: { ...unresolved, repositoryIdentityResolved: true },
            }).pipe(Effect.andThen(TestClock.adjust("25 millis")))
          : Effect.void,
      ),
      Stream.filter((item) => item.kind === "snapshot"),
      Stream.take(1),
      Stream.runCollect,
    );
    assert.isDefined(refresh);
    assert.deepEqual(
      refresh.snapshot.projects.map((project) => project.id),
      ids.slice(0, 2),
    );
    assert.deepEqual(refresh.resolvedRepositoryIdentityRoots, [workspaceRoot]);
    assert.deepEqual(rowsRead, [64, 2], "startup and refresh project rows read");
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell snapshots omit idle children and older settled threads only on request", () =>
  Effect.gen(function* () {
    const shell = (
      id: string,
      parent: string | null,
      activityRunStatus: "running" | null,
      settledDaysAgo: number | null = null,
      root = parent ?? id,
    ) =>
      makeThreadShell(id, {
        projectId: ProjectId.make("project"),
        status: activityRunStatus ?? "completed",
        activityRunStatus,
        settledOverride: settledDaysAgo === null ? null : "settled",
        settledAt:
          settledDaysAgo === null ? null : DateTime.makeUnsafe(-settledDaysAgo * 86_400_000),
        lineage: {
          parentThreadId: parent === null ? null : ThreadId.make(parent),
          relationshipToParent: parent === null ? null : "subagent",
          rootThreadId: ThreadId.make(root),
        },
      });
    const threads = [
      shell("parent", null, null),
      shell("idle", "parent", null),
      shell("live", "parent", "running"),
      ...Array.from({ length: 25 }, (_, index) => shell(`recent-${index}`, null, null, 1)),
      shell("old", null, null, 30),
      shell("remote-parent", null, null, 40),
      shell("remote-child-parent", "parent", null),
      shell("chain-middle", "parent", null),
      shell("chain-leaf", "chain-middle", "running", null, "parent"),
      shell("nested-root", null, null, 50),
      shell("nested-middle", "nested-root", null),
      shell("nested-leaf", "nested-middle", null, null, "nested-root"),
    ];
    const firstSnapshot = (input: {
      readonly omitIdleSubagents?: boolean;
      readonly omitOlderSettled?: boolean;
    }) =>
      subscribeOrchestrationV2Shell(input).pipe(
        Effect.flatMap((stream) => stream.pipe(Stream.take(1), Stream.runCollect)),
        Effect.map(([item]) => (item?.kind === "snapshot" ? item.snapshot : null)),
        Effect.provide(
          provideReplayServices({
            threadManagement: {
              listActiveShellIndex: () =>
                Effect.succeed(
                  threads.map((thread) => ({
                    ...thread,
                    pinnedAt: null,
                    snoozedUntil: null,
                    mayBeLive: thread.activityRunStatus !== null,
                    hasRemoteTasks: thread.id.startsWith("remote-"),
                  })),
                ),
              readShellSnapshot: (options) =>
                Effect.succeed(
                  Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: 0,
                    threads: threads.filter(
                      (thread) => options?.threadIds?.includes(thread.id) ?? true,
                    ),
                    archivedThreads: [],
                  }),
                ),
            },
          }),
        ),
      );

    const recent = threads.slice(3, 28).map((thread) => thread.id);
    const full = yield* firstSnapshot({});
    assert.deepEqual(
      full?.threads.map((thread) => thread.id),
      threads.map((thread) => thread.id),
    );
    assert.isUndefined(full?.olderSettled);
    const withoutChildren = yield* firstSnapshot({ omitIdleSubagents: true });
    assert.deepEqual(
      withoutChildren?.threads.map((thread) => thread.id),
      [
        "parent",
        "live",
        ...recent,
        "old",
        "remote-parent",
        "remote-child-parent",
        "chain-middle",
        "chain-leaf",
        "nested-root",
      ],
    );
    const withoutOld = yield* firstSnapshot({ omitIdleSubagents: true, omitOlderSettled: true });
    assert.deepEqual(
      withoutOld?.threads.map((thread) => thread.id),
      [
        "parent",
        "live",
        ...recent,
        "remote-parent",
        "remote-child-parent",
        "chain-middle",
        "chain-leaf",
        "nested-root",
      ],
    );
    assert.deepEqual(withoutOld?.olderSettled?.counts, [
      { projectId: ProjectId.make("project"), count: 3 },
    ]);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// Pruned history cannot be replayed: a cursor below the boundary must resync from a snapshot.
it.effect.each([
  { scope: "thread", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: true },
] as const)(
  "$scope resume from a cursor below the pruned boundary (HTTP fallback: $httpSnapshotFallback)",
  ({ scope, httpSnapshotFallback }) =>
    Effect.gen(function* () {
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:pruned");
      const insert = (version: number) =>
        insertOrchestrationEvent({
          eventId: `pruned:${version}`,
          aggregateKind: "thread",
          streamId: threadId,
          version,
          eventType: "provider-session.detached",
          occurredAt: now,
          payload: { providerSessionId: "session:pruned", detachedAt: now },
        });
      const first = yield* insert(0);
      const second = yield* insert(1);
      yield* insert(2);
      yield* insertPrunedThrough(second, now);

      const exit = yield* Effect.gen(function* () {
        const items: ReadonlyArray<unknown> =
          scope === "thread"
            ? yield* Stream.runCollect(
                yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first }),
              )
            : yield* Stream.runCollect(
                yield* subscribeOrchestrationV2Shell({
                  afterSequence: first,
                  ...(httpSnapshotFallback ? { httpSnapshotFallback: true as const } : {}),
                }),
              );
        return items;
      }).pipe(
        Effect.provide(
          provideReplayServices({
            threadManagement: {
              getThreadSnapshot: () => Effect.die("snapshot"),
              listActiveShellIndex: () => Effect.die("snapshot"),
              readShellSnapshot: () => Effect.die("snapshot"),
              listActiveSubagentThreadIds: () => Effect.die("replay"),
            },
          }),
        ),
        Effect.exit,
      );
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : Array.from(exit.value),
        httpSnapshotFallback ? [{ kind: "snapshot-required" }] : "snapshot",
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("thread resume replays a deleted thread's deletion and nothing recorded before it", () =>
  Effect.gen(function* () {
    const now = "2026-10-13T00:00:00.000Z";
    const threadId = ThreadId.make("thread:deleted-resume");
    const insert = (version: number, eventType: string, payload: object) =>
      insertOrchestrationEvent({
        eventId: `deleted-resume:${version}`,
        aggregateKind: "thread",
        streamId: threadId,
        version,
        eventType,
        occurredAt: now,
        payload,
      });
    const detached = { providerSessionId: "session:deleted-resume", detachedAt: now };
    yield* insert(0, "provider-session.detached", detached);
    yield* insert(1, "provider-session.detached", detached);
    yield* insert(2, "thread.deleted", {
      ...makeAppThread({
        id: threadId,
        projectId: ProjectId.make("project:deleted-resume"),
        title: "Deleted",
      }),
      createdAt: now,
      updatedAt: now,
      deletedAt: now,
    });

    const items = yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: 0 }).pipe(
      Effect.flatMap(Stream.runCollect),
      Effect.provide(provideReplayServices()),
    );
    assert.deepEqual(
      Array.from(items).map((item) => item.kind === "event" && item.event.type),
      ["thread.deleted"],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

const makeStoredReplyPair = (
  prefix: string,
  startSeq: number,
  threadId: ThreadId,
  messageId: MessageId,
  itemId: TurnItemId,
  text: string,
  streaming: boolean,
  createdAt: DateTime.Utc,
  updatedAt = createdAt,
): ReadonlyArray<OrchestrationV2StoredEvent> => [
  {
    sequence: startSeq,
    commandId: null,
    event: {
      id: EventId.make(`${prefix}:${startSeq}`),
      threadId,
      type: "message.updated",
      occurredAt: updatedAt,
      payload: makeAssistantMessage(threadId, messageId, text, streaming, createdAt, updatedAt),
    },
  },
  {
    sequence: startSeq + 1,
    commandId: null,
    event: {
      id: EventId.make(`${prefix}:${startSeq + 1}`),
      threadId,
      type: "turn-item.updated",
      occurredAt: updatedAt,
      payload: makeReplyTurnItem(
        threadId,
        itemId,
        messageId,
        text,
        streaming,
        createdAt,
        updatedAt,
      ),
    },
  },
];

it.effect("subscribeOrchestrationV2Thread emits text-deltas only when opted in", () =>
  Effect.gen(function* () {
    const now = DateTime.makeUnsafe("2026-10-13T00:00:00.000Z");
    const later = DateTime.makeUnsafe("2026-10-13T00:00:01.000Z");
    const threadId = ThreadId.make("thread:text-deltas-opt-in");
    const messageId = MessageId.make("message:text-deltas");
    const itemId = TurnItemId.make("item:text-deltas");
    const toolEvent = (
      sequence: number,
      id: string,
      ordinal: number,
      occurredAt: DateTime.Utc,
    ): OrchestrationV2StoredEvent => ({
      sequence,
      commandId: null,
      event: {
        id: EventId.make(`delta:${sequence}`),
        threadId,
        type: "turn-item.updated",
        occurredAt,
        payload: makeCommandTurnItem(threadId, id, ordinal, now, "Check"),
      },
    });
    // Non-coalescible completed tools flush each streaming pair immediately without timers.
    const liveEvents: ReadonlyArray<OrchestrationV2StoredEvent> = [
      ...makeStoredReplyPair("delta", 1, threadId, messageId, itemId, "Hel", true, now),
      toolEvent(3, "item:tool-1", 2, now),
      ...makeStoredReplyPair("delta", 4, threadId, messageId, itemId, "Hello", true, now, later),
      toolEvent(6, "item:tool-2", 3, later),
      ...makeStoredReplyPair("delta", 7, threadId, messageId, itemId, "Hello!", false, now, later),
    ];
    const collect = (acceptTextDeltas: boolean) =>
      subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: 0,
        acceptDedupedBodies: true,
        ...(acceptTextDeltas ? { acceptTextDeltas: true } : {}),
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        Effect.provide(
          provideReplayServices({
            threadManagement: { streamStoredEventsFrom: () => Stream.fromIterable(liveEvents) },
          }),
        ),
      );

    const legacyItems = yield* collect(false);
    const deltaItems = yield* collect(true);
    assert.deepEqual(
      legacyItems.map((item) => [item.kind, "sequence" in item ? item.sequence : null]),
      liveEvents.map((event) => ["event" as const, event.sequence]),
    );
    assert.deepEqual(
      deltaItems.map((item) => [item.kind, "sequence" in item ? item.sequence : null]),
      [
        ["event", 1],
        ["event", 2],
        ["event", 3],
        ["text-delta", 5],
        ["event", 6],
        ["text-delta", 8],
      ],
    );
    assert.deepEqual(deltaItems[3], {
      kind: "text-delta",
      sequence: 5,
      target: "message",
      id: messageId,
      mirrorItemId: itemId,
      offset: 3,
      chunk: "lo",
      occurredAt: later,
    });
    assert.deepEqual(deltaItems[5], {
      kind: "text-delta",
      sequence: 8,
      target: "message",
      id: messageId,
      mirrorItemId: itemId,
      offset: 5,
      chunk: "!",
      occurredAt: later,
      done: true,
    });
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "settled reasoning keeps its final chunk as a delta before compaction, live and on replay",
  () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-10-13T00:00:00.000Z");
      const later = DateTime.makeUnsafe("2026-10-13T00:00:01.000Z");
      const threadId = ThreadId.make("thread:reasoning-compact-delta");
      const itemId = TurnItemId.make("item:reasoning-compact-delta");
      const streamedText = "Reasoning step that keeps going. ".repeat(10);
      const reasoning = (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
        ...baseTurnItem(threadId, itemId, 1, now, updatedAt, streaming),
        type: "reasoning" as const,
        text,
        streaming,
      });
      const events = [
        { occurredAt: now, payload: reasoning(streamedText, true, now) },
        { occurredAt: later, payload: reasoning(`${streamedText}Final tail.`, false, later) },
      ];
      const subscribe = (live: ReadonlyArray<OrchestrationV2StoredEvent>) =>
        subscribeOrchestrationV2Thread({
          threadId,
          afterSequence: 0,
          acceptDedupedBodies: true,
          acceptTextDeltas: true,
          acceptCompactItemBodies: true,
        }).pipe(
          Effect.flatMap(Stream.runCollect),
          Effect.map((items) => Array.from(items)),
          Effect.provide(
            provideReplayServices({
              threadManagement: { streamStoredEventsFrom: () => Stream.fromIterable(live) },
            }),
          ),
        );
      const finalDelta = (sequence: number) => ({
        kind: "text-delta" as const,
        sequence,
        target: "turn-item" as const,
        id: itemId,
        offset: streamedText.length,
        chunk: "Final tail.",
        occurredAt: later,
        done: true as const,
      });

      const liveItems = yield* subscribe(
        events.map((event, index) => ({
          sequence: index + 1,
          commandId: null,
          event: {
            id: EventId.make(`reasoning-delta:${index}`),
            threadId,
            type: "turn-item.updated" as const,
            ...event,
          },
        })),
      );
      assert.deepEqual(liveItems.at(-1), finalDelta(2));

      let lastSequence = 0;
      for (const [version, event] of events.entries()) {
        lastSequence = yield* insertOrchestrationEvent({
          eventId: `reasoning-replay:${version}`,
          aggregateKind: "thread",
          streamId: threadId,
          version,
          eventType: "turn-item.updated",
          occurredAt: DateTime.formatIso(event.occurredAt),
          payload: event.payload,
        });
      }
      assert.deepEqual((yield* subscribe([])).at(-1), finalDelta(lastSequence));
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "mid-turn socket drop and afterSequence resume with text-deltas matches legacy projection",
  () =>
    Effect.gen(function* () {
      const [t0, t1, t2, t3, t4] = [0, 1, 2, 3, 4].map((s) =>
        DateTime.makeUnsafe(`2026-10-13T00:00:0${s}.000Z`),
      ) as [DateTime.Utc, DateTime.Utc, DateTime.Utc, DateTime.Utc, DateTime.Utc];
      const threadId = ThreadId.make("thread:text-deltas-resume");
      const projectId = ProjectId.make("project:text-deltas-resume");
      const messageId = MessageId.make("message:text-deltas-resume");
      const itemId = TurnItemId.make("item:text-deltas-resume");
      let streamVersion = 0;
      const persist = (eventType: string, occurredAt: DateTime.Utc, payload: object) =>
        insertOrchestrationEvent({
          eventId: `resume-delta:${streamVersion}`,
          aggregateKind: "thread",
          streamId: threadId,
          version: streamVersion++,
          eventType,
          occurredAt: DateTime.formatIso(occurredAt),
          payload,
        });
      const persistReply = Effect.fn("test.persistReply")(function* (
        at: DateTime.Utc,
        text: string,
        streaming: boolean,
      ) {
        yield* persist(
          "message.updated",
          at,
          makeAssistantMessage(threadId, messageId, text, streaming, t0, at),
        );
        return yield* persist(
          "turn-item.updated",
          at,
          makeReplyTurnItem(threadId, itemId, messageId, text, streaming, t0, at),
        );
      });
      const collectWithLiveTail = (
        input: Parameters<typeof subscribeOrchestrationV2Thread>[0],
        events: ReadonlyArray<OrchestrationV2StoredEvent>,
        onAfterSequence: (seq: number | undefined) => void,
      ) =>
        subscribeOrchestrationV2Thread(input).pipe(
          Effect.flatMap(Stream.runCollect),
          Effect.map((items) => Array.from(items)),
          Effect.provide(
            provideReplayServices({
              threadManagement: {
                streamStoredEventsFrom: (req) => {
                  onAfterSequence(req?.afterSequence);
                  const after = req?.afterSequence ?? 0;
                  return Stream.fromIterable(events.filter((event) => event.sequence > after));
                },
              },
            }),
          ),
        );

      yield* persistReply(t0, "Hel", true);
      const initialHighWater = yield* persist(
        "turn-item.updated",
        t0,
        makeCommandTurnItem(threadId, "item:resume-tool-1", 2, t0),
      );
      const preDropLive = makeStoredReplyPair(
        "resume-delta",
        initialHighWater + 1,
        threadId,
        messageId,
        itemId,
        "Hello",
        true,
        t0,
        t1,
      );

      let preDropTailAfter: number | undefined;
      const preDropItems = yield* collectWithLiveTail(
        {
          threadId,
          afterSequence: 0,
          requestCompletionMarker: true,
          acceptDedupedBodies: true,
          acceptTextDeltas: true,
        },
        preDropLive,
        (seq) => void (preDropTailAfter = seq),
      );
      assert.equal(preDropTailAfter, initialHighWater);

      const dropSequence = yield* persistReply(t1, "Hello", true);
      assert.equal(dropSequence, initialHighWater + 2);
      yield* persistReply(t2, "Hello, ", true);
      yield* persist(
        "turn-item.updated",
        t2,
        makeCommandTurnItem(threadId, "item:resume-tool-2", 3, t2),
      );
      yield* persistReply(t3, "Hello, world", true);
      const replayEndSequence = yield* persist(
        "turn-item.updated",
        t3,
        makeCommandTurnItem(threadId, "item:resume-tool-3", 4, t3),
      );
      const liveTail = makeStoredReplyPair(
        "resume-live",
        replayEndSequence + 1,
        threadId,
        messageId,
        itemId,
        "Hello, world!",
        false,
        t0,
        t4,
      );

      let resumedTailAfter: number | undefined;
      const resumedItems = yield* collectWithLiveTail(
        {
          threadId,
          afterSequence: dropSequence,
          requestCompletionMarker: true,
          acceptDedupedBodies: true,
          acceptTextDeltas: true,
        },
        liveTail,
        (seq) => void (resumedTailAfter = seq),
      );
      assert.equal(resumedTailAfter, replayEndSequence);

      let legacyTailAfter: number | undefined;
      const legacyItems = yield* collectWithLiveTail(
        { threadId, afterSequence: 0, requestCompletionMarker: true, acceptDedupedBodies: true },
        liveTail,
        (seq) => void (legacyTailAfter = seq),
      );
      assert.equal(legacyTailAfter, replayEndSequence);

      const codec = Schema.toCodecJson(OrchestrationV2ThreadStreamItem);
      const wireRoundTrip = (items: ReadonlyArray<OrchestrationV2ThreadStreamItem>) =>
        items.map((item) =>
          Schema.decodeSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(item)))),
        );

      const seed = applyThreadStreamItem(initialThreadStreamState, {
        kind: "snapshot",
        snapshotSequence: 0,
        projection: makeEmptyProjection(
          makeAppThread({
            id: threadId,
            projectId,
            title: "Resume delta test",
            createdAt: t0,
            updatedAt: t0,
          }),
        ),
      });
      const afterDrop = wireRoundTrip(preDropItems).reduce(applyThreadStreamItem, seed);
      const preDropSyncIndex = preDropItems.findIndex((item) => item.kind === "synchronized");
      assert.isAbove(preDropSyncIndex, 0);
      assert.equal(afterDrop.sequence, dropSequence);
      assert.isTrue(
        preDropItems
          .slice(preDropSyncIndex + 1)
          .some((item) => item.kind === "text-delta" && item.sequence === dropSequence),
      );

      const afterResume = wireRoundTrip(resumedItems).reduce(applyThreadStreamItem, afterDrop);
      const legacyFinal = wireRoundTrip(legacyItems).reduce(applyThreadStreamItem, seed);
      assert.isTrue(legacyItems.every((item) => item.kind !== "text-delta"));
      const syncIndex = resumedItems.findIndex((item) => item.kind === "synchronized");
      assert.isAbove(syncIndex, 0);
      assert.isTrue(resumedItems.slice(0, syncIndex).some((item) => item.kind === "text-delta"));
      assert.isTrue(
        resumedItems
          .slice(syncIndex + 1)
          .some((item) => item.kind === "text-delta" && item.target === "message" && item.done),
      );
      assert.equal(afterResume.sequence, replayEndSequence + 2);
      assert.deepEqual(afterResume.projection, legacyFinal.projection);
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// A prune pass can delete replayed rows after the boundary check; the read must not be trusted.
it.effect.each(["thread", "shell"] as const)(
  "%s resume loads a snapshot when pruning advances during the replay read",
  (scope) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:prune-race");
      const insert = (version: number) =>
        insertOrchestrationEvent({
          eventId: `prune-race:${version}`,
          aggregateKind: "thread",
          streamId: threadId,
          version,
          eventType: "provider-session.detached",
          occurredAt: now,
          payload: { providerSessionId: "session:race", detachedAt: now },
        });
      const first = yield* insert(0);
      const second = yield* insert(1);
      yield* insert(2);

      const readStarted = yield* Deferred.make<void>();
      const releaseRead = yield* Deferred.make<void>();
      let gated = false;
      const gateReplayRead: Statement.Transformer = (statement) => {
        if (!gated && /^\s*SELECT\s+sequence,\s+event_id,/.test(statement.compile()[0])) {
          gated = true;
          return Deferred.succeed(readStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseRead)),
            Effect.as(statement),
          );
        }
        return Effect.succeed(statement);
      };
      const fiber = yield* Effect.gen(function* () {
        return scope === "thread"
          ? yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first })
          : yield* subscribeOrchestrationV2Shell({
              afterSequence: first,
              requestCompletionMarker: true,
            });
      }).pipe(
        Effect.provideService(Statement.CurrentTransformer, gateReplayRead),
        Effect.provide(
          provideReplayServices({
            threadManagement: {
              getThreadSnapshot: () => Effect.die("snapshot"),
              listActiveShellIndex: () => Effect.die("snapshot"),
              readShellSnapshot: () => Effect.die("snapshot"),
            },
          }),
        ),
        Effect.exit,
        Effect.forkChild,
      );
      yield* Deferred.await(readStarted);
      yield* insertPrunedThrough(second, now);
      yield* sql`DELETE FROM orchestration_events WHERE sequence = ${second}`;
      yield* Deferred.succeed(releaseRead, undefined);
      const exit = yield* Fiber.join(fiber);
      assert.deepEqual(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit, "snapshot");
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// A cursor at the high-water missed nothing, even below the pruned boundary.
it.effect.each([
  { scope: "thread", knowsIdentities: false, isRepository: true, kinds: [] },
  {
    scope: "shell",
    knowsIdentities: false,
    isRepository: true,
    kinds: ["snapshot", "synchronized"],
  },
  { scope: "shell", knowsIdentities: true, isRepository: true, kinds: ["synchronized"] },
  {
    scope: "shell",
    knowsIdentities: true,
    isRepository: false,
    kinds: ["snapshot", "synchronized"],
  },
] as const)(
  "$scope resume at its own high-water below the pruned boundary skips the snapshot (knows identities: $knowsIdentities, repository: $isRepository)",
  ({ scope, knowsIdentities, isRepository, kinds }) =>
    Effect.gen(function* () {
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:idle");
      const last = yield* insertOrchestrationEvent({
        eventId: "idle:0",
        aggregateKind: "thread",
        streamId: threadId,
        version: 0,
        eventType: "provider-session.detached",
        occurredAt: now,
        payload: { providerSessionId: "session:idle", detachedAt: now },
      });
      yield* insertPrunedThrough(last + 10, now);
      const identity = isRepository
        ? ({
            canonicalKey: "github.com/t3/idle",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@github.com:t3/idle",
            },
          } as const)
        : null;
      const project = makeProjectShell("project:idle", {
        title: "Idle",
        workspaceRoot: "/tmp/idle",
        createdAt: now,
        updatedAt: now,
      });
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const exit = yield* Effect.gen(function* () {
        if (scope === "thread") {
          return yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: last }).pipe(
            Effect.as([] as ReadonlyArray<string>),
          );
        }
        const stream = yield* subscribeOrchestrationV2Shell({
          afterSequence: last,
          requestCompletionMarker: true,
          ...(knowsIdentities
            ? {
                knownProjectIdentities: projectIdentitiesDigest([
                  { ...project, repositoryIdentity: identity },
                ]),
              }
            : {}),
        }).pipe(
          Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, {
            ...events,
            readApplicationEvents: () => Stream.die("A cursor at the head has no events to replay"),
          }),
        );
        return yield* stream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.map((item) => item.kind),
          Stream.runCollect,
        );
      }).pipe(
        Effect.provide(
          provideReplayServices({
            threadManagement: {
              getThreadSnapshot: () => Effect.die("snapshot"),
              listActiveShellIndex: () => Effect.die("snapshot"),
              readShellSnapshot: () => Effect.die("snapshot"),
            },
            projectStore: { listShells: () => Effect.succeed([project]) },
            projectEnrichment: {
              getAvailable: () =>
                Effect.succeed({
                  repositoryIdentity: identity,
                  faviconPath: null,
                  repositoryIdentityResolved: true,
                }),
            },
          }),
        ),
        Effect.exit,
      );
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : Array.from(exit.value),
        kinds,
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.live.each([
  { subject: "desktop-bootstrap", extensions: "", framed: false },
  { subject: "one-time-token", extensions: "permessage-deflate", framed: false },
])(
  "negotiates compression for $subject sessions (framed=$framed)",
  ({ subject, extensions, framed }) =>
    Effect.gen(function* () {
      const origin = yield* openWsHttpOrigin(
        boundaryLayer(EnvironmentAuth.EnvironmentAuth, {
          authenticateWebSocketUpgrade: () =>
            Effect.succeed({
              sessionId: AuthSessionId.make("compression-test"),
              subject,
              method: "bearer-access-token",
              scopes: [],
            }),
        }),
      );
      const socket = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new WebSocket(
              `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}${framed ? `&${SOCKET_FRAME_PARTS_QUERY_PARAM}=1` : ""}`,
              { origin: "t3code://app" },
            ),
        ),
        (ws) => Effect.sync(() => ws.terminate()),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            socket.once("open", resolve);
            socket.once("error", reject);
          }),
      );
      assert.equal(socket.extensions, extensions);
    }).pipe(Effect.scoped),
);

it.effect.each([
  "pending",
  "cached",
  "omit-keybindings",
  "expired-editors",
  "expired-targets",
  "direct-pending",
  "direct-cached",
  "direct-settled",
  "direct-reversed-completion",
  "direct-failed",
  "direct-interrupted",
] as const)(
  "%s endpoint discovery preserves initial config and updates through discovery and ACK",
  (discovery) =>
    withWsEnv(
      Effect.gen(function* () {
        const keybindings = yield* Keybindings.Keybindings;
        const settings = yield* ServerSettings.ServerSettingsService;
        const keybindingsSubscribed = yield* Deferred.make<void>();
        const settingsSubscribed = yield* Deferred.make<void>();
        const keybindingsChanges = keybindings.subscribeChanges.pipe(
          Effect.tap(() => Deferred.succeed(keybindingsSubscribed, undefined)),
        );
        const settingsChanges = settings.subscribeChanges.pipe(
          Effect.tap(() => Deferred.succeed(settingsSubscribed, undefined)),
        );
        const initialKeybindings = (yield* keybindings.getSnapshot).keybindings;
        const [discoveryStarted, finishDiscovery, remoteStarted, finishRemote] = yield* Effect.all([
          Deferred.make<void>(),
          Deferred.make<void>(),
          Deferred.make<void>(),
          Deferred.make<void>(),
        ]);
        const [directStarted, finishDirect, directStopped, availableStarted, finishAvailable] =
          yield* Effect.all([
            Deferred.make<void>(),
            Deferred.make<void>(),
            Deferred.make<void>(),
            Deferred.make<void>(),
            Deferred.make<void>(),
          ]);
        const targets = [{ kind: "mdns" as const, host: "test.local" }];
        const omitKeybindings = discovery === "omit-keybindings";
        const direct = discovery.startsWith("direct-");
        const bound = [{ kind: "lan" as const, httpBaseUrl: "http://192.168.1.10:3773/" }];
        const fresherBound = [
          ...bound,
          { kind: "lan" as const, httpBaseUrl: "http://192.168.1.20:3773/" },
        ];
        const tailnet = { kind: "tailnet" as const, httpBaseUrl: "https://test.ts.net/" };
        const endpoints = [...bound, tailnet];
        const mergedEndpoints = [...fresherBound, tailnet];
        let resolveAvailableCalls = 0;

        const { subscribe } = yield* openWsTestServer(RpcGroup.make(WsSubscribeServerConfigRpc), {
          overrides: Layer.mergeAll(
            boundaryLayer(ExternalLauncher.ExternalLauncher, {
              resolveAvailableEditors: () =>
                Deferred.succeed(discoveryStarted, undefined).pipe(
                  Effect.andThen(
                    discovery === "expired-editors" ? Effect.void : Deferred.await(finishDiscovery),
                  ),
                  Effect.as(discovery === "expired-editors" ? [] : (["file-manager"] as const)),
                ),
              resolveSettledAvailableEditors: () =>
                Deferred.await(finishDiscovery).pipe(Effect.as(["file-manager"] as const)),
              resolveFileManagerRevealKind: () => Effect.succeed("file-explorer"),
              resolveSettledFileManagerRevealKind: () => Effect.succeed("file-explorer"),
            }),
            boundaryLayer(RemoteOpenTargets.RemoteOpenTargets, {
              resolveTargets: () =>
                Deferred.succeed(remoteStarted, undefined).pipe(
                  Effect.andThen(
                    discovery === "cached" || direct || discovery === "expired-targets"
                      ? Effect.void
                      : Deferred.await(finishRemote),
                  ),
                  Effect.as(discovery === "expired-targets" ? [] : targets),
                ),
              resolveSettledTargets: () =>
                (discovery === "cached" || direct
                  ? Effect.void
                  : Deferred.await(finishRemote)
                ).pipe(Effect.as(targets)),
            }),
            boundaryLayer(DirectEndpoints.DirectEndpoints, {
              resolveAvailable: () =>
                Effect.suspend(() => {
                  resolveAvailableCalls += 1;
                  return discovery === "direct-reversed-completion"
                    ? Deferred.succeed(availableStarted, undefined).pipe(
                        Effect.andThen(Deferred.await(finishAvailable)),
                        Effect.as(bound),
                      )
                    : Effect.succeed(discovery === "direct-cached" ? endpoints : bound);
                }),
              resolve: () =>
                direct
                  ? Deferred.succeed(directStarted, undefined).pipe(
                      Effect.andThen(
                        discovery === "direct-cached" || discovery === "direct-settled"
                          ? Effect.void
                          : discovery === "direct-reversed-completion"
                            ? Deferred.await(availableStarted)
                            : Deferred.await(finishDirect),
                      ),
                      Effect.andThen(
                        discovery === "direct-failed"
                          ? Effect.die("probe failed")
                          : Effect.succeed(
                              discovery === "direct-reversed-completion"
                                ? mergedEndpoints
                                : endpoints,
                            ),
                      ),
                      Effect.tap(() =>
                        discovery === "direct-reversed-completion"
                          ? Deferred.succeed(finishAvailable, undefined)
                          : Effect.void,
                      ),
                      Effect.onExit(() => Deferred.succeed(directStopped, undefined)),
                    )
                  : Effect.succeed(bound),
            }),
            Layer.succeed(Keybindings.Keybindings, {
              ...keybindings,
              streamChanges: Stream.unwrap(keybindingsChanges),
              subscribeChanges: keybindingsChanges,
            }),
            Layer.succeed(ServerSettings.ServerSettingsService, {
              ...settings,
              streamChanges: Stream.unwrap(settingsChanges),
              subscribeChanges: settingsChanges,
            }),
          ),
        });

        const stream = yield* subscribe<ServerConfigStreamEvent>(
          WS_METHODS.subscribeServerConfig,
          omitKeybindings ? { omitKeybindings: true } : {},
          "config",
        );
        yield* Deferred.await(discoveryStarted);
        assert.isTrue(yield* Deferred.isDone(remoteStarted));

        const snapshot = yield* stream.expectEvent("snapshot");
        assert.deepEqual(snapshot.config.availableEditors, []);
        assert.deepEqual(
          snapshot.config.remoteOpenTargets,
          discovery === "cached" || direct ? targets : [],
        );
        assert.deepEqual(
          snapshot.config.directEndpoints,
          discovery === "direct-reversed-completion"
            ? mergedEndpoints
            : discovery === "direct-cached" || discovery === "direct-settled"
              ? endpoints
              : bound,
        );
        if (discovery === "direct-settled") assert.equal(resolveAvailableCalls, 0);
        assert.isFalse(snapshot.config.settings.defaultAutoPull);
        assert.deepEqual(snapshot.config.keybindings, omitKeybindings ? [] : initialKeybindings);

        const duringDiscovery = yield* settings.updateSettings({ defaultAutoPull: true });
        const duringAck = yield* keybindings.upsertKeybindingRule({
          key: "mod+alt+y",
          command: "terminal.toggle",
        });
        yield* stream.ack;
        if (!omitKeybindings) yield* Deferred.await(keybindingsSubscribed);
        yield* Deferred.await(settingsSubscribed);

        const latestSettings = yield* settings.updateSettings({
          enableProviderUpdateChecks: false,
        });
        const latestKeybindings = yield* keybindings.upsertKeybindingRule({
          key: "mod+alt+z",
          command: "terminal.split",
        });
        const redact = (value: typeof latestSettings) =>
          ServerSettings.redactServerSettingsForClient(value, { secretReferences: true });
        const expectedSettings = [duringDiscovery, latestSettings].map(redact);
        const expectedKeybindings = omitKeybindings
          ? []
          : [duringAck.keybindings, latestKeybindings.keybindings];
        const expectedUpdateCount = expectedSettings.length + expectedKeybindings.length;
        for (let i = 0; i < expectedUpdateCount; i++) {
          const event = yield* stream.take;
          if (event.type === "settingsUpdated") {
            assert.deepEqual(event.payload.settings, expectedSettings.shift());
          } else {
            assert.equal(event.type, "keybindingsUpdated");
            if (event.type !== "keybindingsUpdated")
              return yield* Effect.die("Unexpected config event");
            assert.deepEqual(event.payload.keybindings, expectedKeybindings.shift());
            assert.deepEqual(event.payload.issues, []);
          }
          yield* stream.ack;
        }
        assert.isEmpty(expectedSettings);
        assert.isEmpty(expectedKeybindings);

        if (discovery === "pending" || discovery === "expired-targets") {
          yield* Deferred.await(remoteStarted);
          yield* Deferred.succeed(finishRemote, undefined);
          const resolved = yield* stream.expectEvent("snapshot", true);
          assert.deepEqual(resolved.config.remoteOpenTargets, targets);
          assert.deepEqual(resolved.config.settings, redact(latestSettings));
          assert.deepEqual(resolved.config.keybindings, latestKeybindings.keybindings);
        }
        if (direct) {
          yield* Deferred.await(directStarted);
          if (discovery === "direct-pending") {
            yield* Deferred.succeed(finishDirect, undefined);
            const resolved = yield* stream.expectEvent("snapshot", true);
            assert.deepEqual(resolved.config.directEndpoints, endpoints);
            assert.deepEqual(resolved.config.settings, redact(latestSettings));
            assert.deepEqual(resolved.config.keybindings, latestKeybindings.keybindings);
          } else if (discovery === "direct-failed") {
            yield* Deferred.succeed(finishDirect, undefined);
            yield* Deferred.await(directStopped);
            yield* settings.updateSettings({ defaultAutoPull: false });
            yield* stream.expectEvent("settingsUpdated", true);
          }
        }
        yield* Deferred.succeed(finishDiscovery, undefined);
        const resolvedEditors = yield* stream.expectEvent("snapshot", true);
        assert.deepEqual(resolvedEditors.config.availableEditors, ["file-manager"]);
        assert.equal(resolvedEditors.config.shellRevealInFileManagerKind, "file-explorer");
        assert.deepEqual(
          resolvedEditors.config.keybindings,
          omitKeybindings ? [] : latestKeybindings.keybindings,
        );
        yield* stream.interrupt;
        if (direct) yield* Deferred.await(directStopped);
      }),
    ),
);

it.effect(
  "subscribeServerConfig with discoveryDeltas emits compact discoveryUpdated events instead of full snapshots",
  () =>
    withWsEnv(
      Effect.gen(function* () {
        const [finishEditors, finishRemote, finishDirect] = yield* Effect.all([
          Deferred.make<void>(),
          Deferred.make<void>(),
          Deferred.make<void>(),
        ]);
        const targets = [{ kind: "mdns" as const, host: "test.local" }];
        const bound = [{ kind: "lan" as const, httpBaseUrl: "http://192.168.1.10:3773/" }];
        const endpoints = [
          ...bound,
          { kind: "tailnet" as const, httpBaseUrl: "https://test.ts.net/" },
        ];
        const { subscribe } = yield* openWsTestServer(RpcGroup.make(WsSubscribeServerConfigRpc), {
          overrides: Layer.mergeAll(
            boundaryLayer(ExternalLauncher.ExternalLauncher, {
              resolveAvailableEditors: () =>
                Deferred.await(finishEditors).pipe(Effect.as(["file-manager"] as const)),
              resolveSettledAvailableEditors: () =>
                Deferred.await(finishEditors).pipe(Effect.as(["file-manager"] as const)),
              resolveFileManagerRevealKind: () => Effect.succeed("file-explorer"),
              resolveSettledFileManagerRevealKind: () => Effect.succeed("file-explorer"),
            }),
            boundaryLayer(RemoteOpenTargets.RemoteOpenTargets, {
              resolveTargets: () => Deferred.await(finishRemote).pipe(Effect.as(targets)),
              resolveSettledTargets: () => Deferred.await(finishRemote).pipe(Effect.as(targets)),
            }),
            boundaryLayer(DirectEndpoints.DirectEndpoints, {
              resolveAvailable: () => Effect.succeed(bound),
              resolve: () => Deferred.await(finishDirect).pipe(Effect.as(endpoints)),
            }),
          ),
        });
        const stream = yield* subscribe<ServerConfigStreamEvent>(WS_METHODS.subscribeServerConfig, {
          discoveryDeltas: true,
        });
        const snapshotBytes = JSON.stringify(yield* stream.expectEvent("snapshot", true)).length;

        yield* Deferred.succeed(finishRemote, undefined);
        const remoteEvent = yield* stream.expectEvent("discoveryUpdated", true);
        assert.deepEqual(remoteEvent, {
          version: 1,
          type: "discoveryUpdated",
          payload: { remoteOpenTargets: targets },
        });

        yield* Deferred.succeed(finishDirect, undefined);
        const directEvent = yield* stream.expectEvent("discoveryUpdated", true);
        assert.deepEqual(directEvent, {
          version: 1,
          type: "discoveryUpdated",
          payload: { directEndpoints: endpoints },
        });

        yield* Deferred.succeed(finishEditors, undefined);
        const editorsEvent = yield* stream.expectEvent("discoveryUpdated", true);
        assert.deepEqual(editorsEvent, {
          version: 1,
          type: "discoveryUpdated",
          payload: {
            availableEditors: ["file-manager"],
            shellRevealInFileManager: true,
            shellRevealInFileManagerKind: "file-explorer",
          },
        });
        assert.isBelow(
          JSON.stringify([remoteEvent, directEvent, editorsEvent]).length,
          snapshotBytes * 0.25,
        );
        yield* stream.interrupt;
      }),
    ),
);

it.effect("a scratch folder whose Git check recovers after the snapshot reaches the client", () =>
  withWsEnv(
    Effect.gen(function* () {
      const gitAnswers = yield* Deferred.make<void>();
      const { subscribe } = yield* openWsTestServer(RpcGroup.make(WsSubscribeServerConfigRpc), {
        overrides: boundaryLayer(ManagedProjectFolders.ManagedProjectFolders, {
          scratchRoot: Effect.succeedNone,
          settledScratchRoot: Deferred.await(gitAnswers).pipe(
            Effect.as(Option.some("/t3/scratch")),
          ),
          namedProjectsRoot: process.cwd(),
        }),
      });
      const stream = yield* subscribe<ServerConfigStreamEvent>(
        WS_METHODS.subscribeServerConfig,
        {},
      );
      assert.isUndefined((yield* stream.expectEvent("snapshot", true)).config.scratchWorkspaceRoot);
      yield* Deferred.succeed(gitAnswers, undefined);
      assert.equal(
        (yield* stream.expectEvent("snapshot")).config.scratchWorkspaceRoot,
        "/t3/scratch",
      );
      yield* stream.interrupt;
    }),
  ),
);

it.effect("access changes made while the snapshot loads reach the client after it", () =>
  withWsEnv(
    Effect.gen(function* () {
      const pairingChanges = yield* PubSub.unbounded<PairingGrantStore.BootstrapCredentialChange>();
      const sessionChanges = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
      const subscribed = yield* Queue.unbounded<void>();
      const subscribeChanges = <A>(changes: PubSub.PubSub<A>) =>
        Stream.unwrap(
          PubSub.subscribe(changes).pipe(
            Effect.tap(() => Queue.offer(subscribed, undefined)),
            Effect.map(Stream.fromSubscription),
          ),
        );
      const revokedElsewhere = AuthSessionId.make("revoked-elsewhere");
      const { subscribe } = yield* openWsTestServer(pickWsRpcs(WS_METHODS.subscribeAuthAccess), {
        scopes: [AuthAccessReadScope],
        overrides: Layer.mergeAll(
          boundaryLayer(EnvironmentAuth.EnvironmentAuth, {
            listPairingLinks: () => Effect.succeed([]),
            listConnectDevices: () => Effect.succeed([]),
            listClientSessions: () =>
              PubSub.publish(sessionChanges, {
                type: "clientRemoved",
                sessionId: revokedElsewhere,
              }).pipe(Effect.as([])),
          }),
          boundaryLayer(PairingGrantStore.PairingGrantStore, {
            streamChanges: subscribeChanges(pairingChanges),
          }),
          boundaryLayer(SessionStore.SessionStore, {
            cookieName: "auth-access-test",
            legacyCookieName: undefined,
            streamChanges: subscribeChanges(sessionChanges),
          }),
        ),
      });
      const stream = yield* subscribe<AuthAccessStreamEvent>(WS_METHODS.subscribeAuthAccess, {});
      yield* stream.expectEvent("snapshot", true);
      yield* Queue.take(subscribed);
      yield* Queue.take(subscribed);

      yield* PubSub.publish(pairingChanges, { type: "pairingLinkRemoved", id: "later" });
      assert.deepEqual(yield* stream.expectEvent("clientRemoved", true), {
        version: 1,
        revision: 2,
        type: "clientRemoved",
        payload: { sessionId: revokedElsewhere },
      });
      yield* stream.expectEvent("pairingLinkRemoved", true);

      yield* PubSub.publish(pairingChanges, { type: "connectDevicesChanged" });
      assert.deepEqual(yield* stream.expectEvent("snapshot"), {
        version: 1,
        revision: 4,
        type: "snapshot",
        payload: { pairingLinks: [], clientSessions: [], connectDevices: [] },
      });
      yield* stream.interrupt;
    }),
  ),
);

it.effect("on-demand clients get provider config without workspace snapshots", () =>
  withWsEnv(
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const snapshotFor = (cwd: string, checkedAt: string) => ({
        cwd,
        checkedAt,
        slashCommands: [{ name: `${cwd.slice(1)}-command` }],
        skills: [],
      });
      const provider = makeTestProvider({
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        slashCommands: [{ name: "machine-command", description: "A machine command" }],
        skills: [
          {
            name: "machine-skill",
            description: "Machine skill",
            path: "/skills/machine-skill",
            enabled: true,
          },
        ],
        workspaceSnapshots: [
          snapshotFor("/a", "2026-10-25T00:00:00.000Z"),
          snapshotFor("/b", "2026-10-25T00:00:00.000Z"),
        ],
      });
      let scansCwd = true;
      let registryProviders: ReadonlyArray<ServerProvider> = [provider];
      const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
      const pulled = yield* Queue.unbounded<void>();
      const makeInstance = () =>
        makeTestProviderInstance(
          scansCwd ? { instanceId, snapshotForCwd: () => Effect.die("unused") } : { instanceId },
        );

      const { subscribe, call } = yield* openWsTestServer(
        RpcGroup.make(WsSubscribeServerConfigRpc, WsServerRefreshProvidersRpc),
        {
          overrides: Layer.mergeAll(
            boundaryLayer(ProviderRegistry.ProviderRegistry, {
              getProviders: Effect.sync(() => registryProviders),
              streamChanges: Stream.fromQueue(providerChanges).pipe(
                Stream.tap(() => Queue.offer(pulled, undefined)),
              ),
              refresh: () => Effect.sync(() => registryProviders),
              refreshWorkspaceSnapshot: () => Effect.sync(() => registryProviders),
            }),
            boundaryLayer(ProjectService.ProjectService, {
              workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
            }),
            boundaryLayer(ProviderInstanceRegistry.ProviderInstanceRegistry, {
              listInstances: Effect.sync(() => [makeInstance()]),
              getInstance: () => Effect.sync(makeInstance),
            }),
          ),
        },
      );
      const pushProviders = Effect.fn("test.pushProviders")(function* (
        next: ReadonlyArray<ServerProvider>,
      ) {
        yield* Queue.offer(providerChanges, next);
        yield* Queue.take(pulled);
        yield* TestClock.adjust("1 second");
      });

      const stream = yield* subscribe<ServerConfigStreamEvent>(WS_METHODS.subscribeServerConfig, {
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
      });
      const snapshot = yield* stream.expectEvent("snapshot", true);
      assert.isUndefined(snapshot.config.providers[0]?.workspaceSnapshots);
      assert.deepEqual(snapshot.config.providers[0]?.slashCommands, [{ name: "machine-command" }]);
      assert.deepEqual(snapshot.config.providers[0]?.skills, [
        { name: "machine-skill", path: "/skills/machine-skill", enabled: true },
      ]);

      // A rescan that only touches a snapshot sends nothing; the next real change does.
      yield* pushProviders([
        { ...provider, workspaceSnapshots: [snapshotFor("/a", "2026-10-25T00:05:00.000Z")] },
      ]);
      yield* pushProviders([
        {
          ...provider,
          status: "warning",
          slashCommands: [...provider.slashCommands, USAGE_LIMITS_COMMAND],
        },
      ]);
      const update = yield* stream.expectEvent("providerStatuses", true);
      assert.equal(update.payload.providers[0]?.status, "warning");
      assert.isUndefined(update.payload.providers[0]?.workspaceSnapshots);
      assert.deepEqual(update.payload.providers[0]?.slashCommands, [
        { name: "machine-command" },
        { name: USAGE_LIMITS_COMMAND.name },
      ]);

      scansCwd = false;
      yield* pushProviders([{ ...provider, status: "warning" }]);
      const replaced = yield* stream.expectEvent("providerStatuses");
      assert.deepEqual(replaced.payload.providers[0]?.slashCommands, provider.slashCommands);
      assert.deepEqual(replaced.payload.providers[0]?.skills, provider.skills);

      const refreshed = yield* call<{ readonly providers: ReadonlyArray<ServerProvider> }>(
        WS_METHODS.serverRefreshProviders,
        {
          instanceId,
          cwd: "/b",
          workspaceSnapshotsOnDemand: true,
        },
      );
      assert.deepEqual(
        refreshed.providers.map((entry) => [entry.workspaceSnapshots, entry.slashCommands]),
        [[[snapshotFor("/b", "2026-10-25T00:00:00.000Z")], []]],
      );
      scansCwd = true;
      const fallback = yield* call<{ readonly providers: ReadonlyArray<ServerProvider> }>(
        WS_METHODS.serverRefreshProviders,
        {
          instanceId,
          cwd: "/c",
          workspaceSnapshotsOnDemand: true,
          providerCatalogsOnDemand: true,
        },
      );
      assert.deepEqual(fallback.providers[0]?.workspaceSnapshots, [
        {
          cwd: "/c",
          checkedAt: provider.checkedAt,
          slashCommands: provider.slashCommands,
          slashCommandsPending: true,
          skills: provider.skills,
        },
      ]);
      yield* stream.interrupt;

      const heavy: ServerProvider = {
        ...provider,
        slashCommands: [
          ...Array.from({ length: 250 }, (_, i) => ({
            name: `command-${i}`,
            description: "d".repeat(400),
          })),
          { name: "compact", description: "Compact the conversation" },
        ],
        skills: Array.from({ length: 200 }, (_, i) => ({
          name: `skill-${i}`,
          description: "d".repeat(500),
          path: `/home/user/.claude/skills/skill-${i}/SKILL.md`,
          enabled: true,
        })),
      };
      registryProviders = [heavy];
      const lightStream = yield* subscribe<ServerConfigStreamEvent>(
        WS_METHODS.subscribeServerConfig,
        {
          workspaceSnapshotsOnDemand: true,
          providerCatalogsOnDemand: true,
          providerCatalogDigests: true,
          providerStatusDeltas: true,
        },
      );
      const light = yield* lightStream.expectEvent("snapshot", true);
      const digest = light.config.providers[0]?.catalogDigest;
      assert.isString(digest);
      assert.deepEqual(
        [light.config.providers[0]?.slashCommands, light.config.providers[0]?.skills],
        [[{ name: "compact" }], []],
      );
      assert.isBelow(JSON.stringify(light.config.providers).length, 1024);

      yield* pushProviders([{ ...heavy, checkedAt: "2026-10-25T00:01:00.000Z" }]);
      yield* pushProviders([{ ...heavy, checkedAt: "2026-10-25T00:10:00.000Z" }]);
      const delta = yield* lightStream.expectEvent("providerStatusDeltas", true);
      assert.deepEqual(
        delta.payload.providers.map((e) => [
          e.checkedAt,
          e.catalogDigest,
          e.models,
          e.slashCommands,
          e.skills,
        ]),
        [["2026-10-25T00:10:00.000Z", digest, undefined, undefined, undefined]],
      );

      yield* pushProviders([{ ...heavy, checkedAt: "2026-10-25T00:09:00.000Z" }]);
      assert.equal(
        (yield* lightStream.expectEvent("providerStatusDeltas", true)).payload.providers[0]
          ?.checkedAt,
        "2026-10-25T00:09:00.000Z",
      );

      yield* pushProviders([
        {
          ...heavy,
          checkedAt: "2026-10-25T00:20:00.000Z",
          skills: heavy.skills.map((s, i) => (i === 0 ? { ...s, description: "changed" } : s)),
        },
      ]);
      assert.notEqual(
        (yield* lightStream.expectEvent("providerStatusDeltas", true)).payload.providers[0]
          ?.catalogDigest,
        digest,
      );

      assert.deepEqual(
        yield* call(WS_METHODS.serverRefreshProviders, {
          workspaceSnapshotsOnDemand: true,
          omitProviders: true,
        }),
        { providers: [] },
      );
      const loaded = yield* call<{ readonly providers: ReadonlyArray<ServerProvider> }>(
        WS_METHODS.serverRefreshProviders,
        {
          instanceId,
          cwd: "/b",
          workspaceSnapshotsOnDemand: true,
          providerCatalogsOnDemand: true,
          omitProviders: true,
          machineCatalog: true,
        },
      );
      assert.equal(loaded.providers[0]?.catalogDigest, digest);
      assert.deepEqual(loaded.providers[0]?.slashCommands[0], { name: "command-0" });
      assert.deepEqual(loaded.providers[0]?.skills[0], {
        name: "skill-0",
        path: "/home/user/.claude/skills/skill-0/SKILL.md",
        enabled: true,
      });
      assert.lengthOf(loaded.providers[0]?.workspaceSnapshots ?? [], 1);
      yield* lightStream.interrupt;

      const effort = {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        options: [{ id: "low", label: "Low" }],
      };
      registryProviders = [
        {
          ...provider,
          models: ["a", "b", "c"].map((slug) => ({
            slug,
            name: slug,
            isCustom: false,
            capabilities: { optionDescriptors: [effort] },
          })),
        },
      ];
      const snapshotWith = Effect.fn("test.snapshotWith")(function* <
        K extends "snapshot" | "compactSnapshot",
      >(payload: object, kind: K) {
        const sub = yield* subscribe<ServerConfigStreamEvent>(
          WS_METHODS.subscribeServerConfig,
          payload,
        );
        const event = yield* sub.expectEvent(kind);
        yield* sub.interrupt;
        return event;
      });
      const legacy = yield* snapshotWith({ workspaceSnapshotsOnDemand: true }, "snapshot");
      const slim = yield* snapshotWith(
        { workspaceSnapshotsOnDemand: true, omitKeybindings: true, modelCapabilityProfiles: true },
        "compactSnapshot",
      );
      assert.isAbove(legacy.config.keybindings.length, 0);
      assert.deepEqual(
        legacy.config.providers[0]?.models.map((m) => m.capabilities),
        [0, 1, 2].map(() => ({ optionDescriptors: [effort] })),
      );
      assert.deepEqual([slim.config.keybindings, slim.config.issues], [[], []]);
      assert.deepEqual(slim.config.modelCapabilityProfiles, { p0: [effort] });
      assert.deepEqual(
        slim.config.providers[0]?.models.map((m) => m.capabilities),
        [0, 1, 2].map(() => ({ optionProfileId: "p0" })),
      );
    }),
  ),
);

it.effect(
  "subscribeServerConfig with checkStampDeltas emits compact checkStampsUpdated deltas without resending catalogs",
  () =>
    withWsEnv(
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const hubId = UsageLimitSourceId.make("hub");
        const t0 = "2026-10-25T00:00:00.000Z";
        const t5 = "2026-10-25T00:05:00.000Z";
        const t10 = "2026-10-25T00:10:00.000Z";
        const initialProvider = makeTestProvider({
          instanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          models: Array.from({ length: 40 }, (_, i) => ({
            slug: `model-${i}`,
            name: `Model ${i}`,
            isCustom: false,
            capabilities: null,
          })),
          slashCommands: Array.from({ length: 80 }, (_, i) => ({
            name: `command-${i}`,
            description: "d".repeat(200),
          })),
          skills: Array.from({ length: 60 }, (_, i) => ({
            name: `skill-${i}`,
            description: "s".repeat(200),
            path: `/home/user/.claude/skills/skill-${i}/SKILL.md`,
            enabled: true,
          })),
          usageLimits: {
            checkedAt: t0,
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 10 }],
          },
          versionAdvisory: {
            status: "current",
            currentVersion: "1.0.0",
            latestVersion: "1.0.0",
            updateCommand: null,
            canUpdate: false,
            checkedAt: t0,
            message: null,
          },
        });
        const makeAccount = (
          id: string,
          driver: string,
          email: string,
          plan: string,
          prefix: string,
          usedPercent: number,
        ) => ({
          id,
          driver: ProviderDriverKind.make(driver),
          email,
          plan,
          models: Array.from({ length: 50 }, (_, i) => `${prefix}-model-${i}`),
          usageLimits: {
            checkedAt: t0,
            windows: [
              { id: "weekly" as const, kind: "weekly" as const, label: "Weekly", usedPercent },
            ],
          },
        });
        const initialSource: UsageLimitSourceSnapshot = {
          id: hubId,
          kind: "cliproxy",
          label: "Team Hub",
          origin: "http://hub.test:8317",
          endpoint: "http://hub.test:8317",
          checkedAt: t0,
          accounts: [
            makeAccount("acc-1", "codex", "first@example.com", "Pro", "gpt", 35),
            makeAccount("acc-2", "claudeAgent", "second@example.com", "Max", "claude", 50),
          ],
        };

        const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
        const providerPulled = yield* Queue.unbounded<void>();
        const sourceChanges = yield* PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
        const { subscribe } = yield* openWsTestServer(RpcGroup.make(WsSubscribeServerConfigRpc), {
          overrides: Layer.mergeAll(
            boundaryLayer(ProviderRegistry.ProviderRegistry, {
              getProviders: Effect.succeed([initialProvider]),
              streamChanges: Stream.fromQueue(providerChanges).pipe(
                Stream.tap(() => Queue.offer(providerPulled, undefined)),
              ),
            }),
            boundaryLayer(ProviderInstanceRegistry.ProviderInstanceRegistry, {
              listInstances: Effect.succeed([
                makeTestProviderInstance({
                  instanceId,
                  snapshotForCwd: () => Effect.die("unused"),
                }),
              ]),
            }),
            boundaryLayer(UsageLimitSources.UsageLimitSources, {
              current: Effect.succeed([initialSource]),
              get streamChanges() {
                return Stream.unwrap(
                  Effect.map(PubSub.subscribe(sourceChanges), (sub) =>
                    Stream.concat(Stream.make([initialSource]), Stream.fromSubscription(sub)),
                  ),
                );
              },
            }),
          ),
        });
        const stream = yield* subscribe<ServerConfigStreamEvent>(WS_METHODS.subscribeServerConfig, {
          workspaceSnapshotsOnDemand: true,
          providerCatalogsOnDemand: true,
          providerCatalogDigests: true,
          providerStatusDeltas: true,
          usageLimitSources: true,
          discoveryDeltas: true,
          checkStampDeltas: true,
        });
        yield* stream.expectEvent("snapshot", true);
        const fullSourceEventBytes = JSON.stringify(
          yield* stream.expectEvent("usageLimitSourcesUpdated", true),
        ).length;

        const pushProvider = Effect.fn("test.pushStampProvider")(function* (next: ServerProvider) {
          yield* Queue.offer(providerChanges, [next]);
          yield* Queue.take(providerPulled);
          yield* TestClock.adjust("1 second");
        });
        const withFirstAccount = (
          checkedAt: string,
          usedPercent = 35,
        ): UsageLimitSourceSnapshot => ({
          ...initialSource,
          checkedAt,
          accounts: [
            {
              ...initialSource.accounts[0]!,
              usageLimits: {
                checkedAt,
                windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent }],
              },
            },
            initialSource.accounts[1]!,
          ],
        });

        yield* pushProvider({
          ...initialProvider,
          checkedAt: t5,
          usageLimits: { ...initialProvider.usageLimits!, checkedAt: t5 },
        });
        const providerStampEvent = yield* stream.expectEvent("checkStampsUpdated", true);
        assert.deepEqual(providerStampEvent, {
          version: 1,
          type: "checkStampsUpdated",
          payload: { providers: [{ instanceId, checkedAt: t5, usageLimitsCheckedAt: t5 }] },
        });
        assert.isBelow(JSON.stringify(providerStampEvent).length, 256);

        yield* PubSub.publish(sourceChanges, [withFirstAccount(t5)]);
        const sourceStampEvent = yield* stream.expectEvent("checkStampsUpdated", true);
        assert.deepEqual(sourceStampEvent, {
          version: 1,
          type: "checkStampsUpdated",
          payload: {
            usageLimitSources: [
              { id: hubId, checkedAt: t5, accounts: [{ index: 0, id: "acc-1", checkedAt: t5 }] },
            ],
          },
        });
        assert.isBelow(JSON.stringify(sourceStampEvent).length, fullSourceEventBytes * 0.2);

        yield* pushProvider({
          ...initialProvider,
          checkedAt: t10,
          usageLimits: {
            checkedAt: t10,
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 25 }],
          },
        });
        const realProviderDelta = yield* stream.expectEvent("providerStatusDeltas", true);
        const p = realProviderDelta.payload.providers[0];
        assert.deepEqual(
          [p?.models, p?.slashCommands, p?.skills, p?.usageLimits?.windows[0]?.usedPercent],
          [undefined, undefined, undefined, 25],
        );

        yield* PubSub.publish(sourceChanges, [withFirstAccount(t10, 48)]);
        yield* stream.expectEvent("usageLimitSourcesUpdated");
        yield* stream.interrupt;
      }),
    ),
);

it.effect(
  "worktree requests run a project's layout commands only for a session that may run commands",
  () =>
    withWsEnv(
      Effect.gen(function* () {
        const worktreeRpcs = pickWsRpcs(WS_METHODS.vcsCreateWorktree, WS_METHODS.vcsRemoveWorktree);
        const requested = Effect.fn("test.requestWorktreeWithScopes")(function* (
          scopes: ReadonlyArray<AuthEnvironmentScope>,
        ) {
          const seen: TaskFolders.ProjectCommandsNow[] = [];
          const client = yield* openWsRpcClient(worktreeRpcs, {
            scopes,
            overrides: Layer.mergeAll(
              boundaryLayer(TaskFolders.TaskFolders, {
                createForProjectFolder: (_input, options) =>
                  Effect.sync(() => seen.push(options.projectCommands)).pipe(
                    Effect.as({
                      worktree: { path: "/repo-worktrees/feature", refName: "feature" },
                    }),
                  ),
                removeWorktree: (input) => Effect.sync(() => seen.push(input.projectCommands)),
              }),
              boundaryLayer(VcsStatusBroadcaster.VcsStatusBroadcaster, {
                refreshStatus: () => Effect.die("unused"),
              }),
            ),
          });
          yield* client[WS_METHODS.vcsCreateWorktree]({
            cwd: "/repo",
            refName: "main",
            newRefName: "feature",
            path: null,
          });
          yield* client[WS_METHODS.vcsRemoveWorktree]({
            cwd: "/repo",
            path: "/repo-worktrees/feature",
          });
          return seen;
        });

        assert.deepEqual(yield* requested([AuthSourceControlWriteScope]), [
          "request-not-permitted",
          "request-not-permitted",
        ]);
        assert.deepEqual(
          yield* requested([AuthSourceControlWriteScope, AuthOrchestrationOperateScope]),
          ["permitted", "permitted"],
        );
        assert.deepEqual(
          yield* requested([AuthSourceControlWriteScope, AuthTerminalOperateScope]),
          ["permitted", "permitted"],
        );
      }),
    ),
);

it.effect(
  "a project's layout command is approved only from a session that may use the terminal",
  () =>
    withWsEnv(
      Effect.gen(function* () {
        const approveRpc = pickWsRpcs(WS_METHODS.workspaceApproveLayoutCommands);
        const projectId = ProjectId.make("project:layout");
        const approval = { kind: "create", command: "make worktree" } as const;
        const requested = Effect.fn("test.requestLayoutApprovalWithScopes")(function* (
          scopes: ReadonlyArray<AuthEnvironmentScope>,
        ) {
          const recorded: unknown[] = [];
          const client = yield* openWsRpcClient(approveRpc, {
            scopes,
            overrides: Layer.mergeAll(
              boundaryLayer(TaskFolders.TaskFolders, {
                layoutCommands: () =>
                  Effect.succeed({ commands: [{ ...approval, approved: true }] }),
              }),
              boundaryLayer(LayoutCommandApprovalWrites.LayoutCommandApprovalWrites, {
                set: (input) => Effect.sync(() => void recorded.push(input)),
              }),
            ),
          });
          const exit = yield* client[WS_METHODS.workspaceApproveLayoutCommands]({
            projectId,
            approvals: [approval],
          }).pipe(Effect.exit);
          return { exit: exit._tag, recorded };
        });

        assert.deepEqual(yield* requested(mcpClientScopes("full-access")), {
          exit: "Failure",
          recorded: [],
        });
        assert.deepEqual(
          yield* requested(
            AuthEnvironmentScope.literals.filter((scope) => scope !== AuthTerminalOperateScope),
          ),
          { exit: "Failure", recorded: [] },
        );
        assert.deepEqual(yield* requested([AuthTerminalOperateScope]), {
          exit: "Success",
          recorded: [{ projectId, ...approval }],
        });
      }),
    ),
);

it.effect("a git action that fails partway still refreshes the repository status", () =>
  withWsEnv(
    Effect.gen(function* () {
      const failure = new GitManagerError({
        operation: "test",
        cwd: "/repo",
        detail: "push failed",
      });
      const refreshFailure = new GitManagerError({
        operation: "refresh",
        cwd: "/repo",
        detail: "refresh failed",
      });
      const refreshed = yield* Deferred.make<string>();
      const client = yield* openWsRpcClient(pickWsRpcs(WS_METHODS.gitRunStackedAction), {
        scopes: [AuthSourceControlWriteScope],
        overrides: Layer.mergeAll(
          boundaryLayer(GitWorkflowService.GitWorkflowService, {
            runStackedAction: () => Effect.fail(failure),
          }),
          boundaryLayer(VcsStatusBroadcaster.VcsStatusBroadcaster, {
            refreshStatus: (cwd) =>
              Deferred.succeed(refreshed, cwd).pipe(Effect.andThen(Effect.fail(refreshFailure))),
          }),
        ),
      });
      assert.deepEqual(
        yield* client[WS_METHODS.gitRunStackedAction]({
          actionId: "action",
          cwd: "/repo",
          action: "commit_push",
        }).pipe(Stream.runDrain, Effect.flip),
        failure,
      );
      assert.equal(yield* Deferred.await(refreshed), "/repo");
    }),
  ),
);

const acpDriver = ProviderDriverKind.make("acpRegistry");
const acpInstanceId = ProviderInstanceId.make("acpRegistry_test");
const acpProjectId = ProjectId.make("project:acp");
const acpSessionRpcs = pickWsRpcs(
  WS_METHODS.serverListAcpRegistrySessions,
  WS_METHODS.serverImportAcpRegistrySession,
  WS_METHODS.serverDeleteAcpRegistrySession,
  WS_METHODS.serverPrepareAcpRegistryAgent,
);

const seedAcpThread = Effect.fn("test.seedAcpThread")(function* (
  sessionId: string,
  state: { readonly imported: boolean; readonly ran: boolean; readonly nativeId?: string },
) {
  const sink = yield* EventSink.EventSinkV2;
  const now = DateTime.makeUnsafe("2026-10-23T00:00:00.000Z");
  const threadId = IdAllocator.deriveThreadFromProviderThread({
    driver: acpDriver,
    providerInstanceId: acpInstanceId,
    nativeThreadId: sessionId,
  });
  const thread = makeAppThread({
    id: threadId,
    projectId: acpProjectId,
    title: sessionId,
    providerInstanceId: acpInstanceId,
    modelSelection: { instanceId: acpInstanceId, model: "default" },
    ...(state.imported ? { historyOrigin: "v1_import" as const } : {}),
  });
  const events: Array<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make(`${threadId}:created`),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: thread,
    },
  ];
  if (state.nativeId !== undefined) {
    events.push({
      id: EventId.make(`${threadId}:provider`),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make(`${threadId}:provider`),
        appThreadId: threadId,
        ownerNodeId: null,
        driver: acpDriver,
        providerInstanceId: acpInstanceId,
        providerSessionId: null,
        nativeThreadRef: { driver: acpDriver, nativeId: state.nativeId, strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [],
      },
    });
  }
  if (state.ran) {
    events.push({
      id: EventId.make(`${threadId}:run`),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: RunId.make(`${threadId}:run`),
        threadId,
        ordinal: 1,
        providerInstanceId: acpInstanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`${threadId}:prompt`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
  }
  yield* sink.write({ events });
  return threadId;
});

it.effect("ACP session RPCs list a thread missing its history and repair it on import", () =>
  withWsEnv(
    Effect.gen(function* () {
      const otherProjectId = ProjectId.make("project:acp-other");
      let ownerRoot = "/workspace/acp";
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const pending = yield* seedAcpThread("pending", { imported: false, ran: false });
      const complete = yield* seedAcpThread("complete", { imported: true, ran: false });
      const ran = yield* seedAcpThread("ran", { imported: false, ran: true });
      const owned = yield* seedAcpThread("existing-t3-thread", {
        imported: false,
        ran: true,
        nativeId: "owned-session",
      });
      const crossProject = yield* seedAcpThread("existing-pending-thread", {
        imported: false,
        ran: false,
        nativeId: "cross-project",
      });
      const repaired: Array<{ threadId: ThreadId; workspaceRoot: string }> = [];
      const deleted: Array<string> = [];
      const instance = makeTestProviderInstance({
        driverKind: acpDriver,
        snapshot: {
          getSnapshot: Effect.succeed({
            nativeSessions: { canList: true, canLoad: true, canDelete: true },
          }),
        },
        acpSessionManagement: {
          listSessions: ({ cwd }) =>
            Effect.succeed({
              sessions:
                cwd === "/workspace/acp"
                  ? ["new", "pending", "complete", "ran", "owned-session", "cross-project"].map(
                      (sessionId) => ({
                        sessionId,
                        cwd: "/workspace/acp",
                        additionalDirectories: [],
                        title: null,
                        updatedAt: null,
                        importedThreadId: null,
                      }),
                    )
                  : [],
              nextCursor: null,
              canLoad: true,
              canResume: true,
              canDelete: true,
            }),
          deleteSession: ({ sessionId }) => Effect.sync(() => void deleted.push(sessionId)),
        },
      });
      const acpDependencies = Layer.mergeAll(
        boundaryLayer(ProjectService.ProjectService, {
          getById: (id) =>
            Effect.succeedSome({
              ...makeProjectShell(id, {
                title: "ACP",
                workspaceRoot: id === acpProjectId ? ownerRoot : "/workspace/acp",
                createdAt: "2026-10-23T00:00:00.000Z",
                updatedAt: "2026-10-23T00:00:00.000Z",
              }),
              deletedAt: null,
            }),
        }),
        boundaryLayer(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: () => Effect.succeed(instance),
        }),
        boundaryLayer(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator, {
          withSessionMutation: (effect) => effect,
        }),
        boundaryLayer(ThreadManagement.ThreadManagementService, {
          getThreadShell: (threadId) =>
            projections
              .getThreadShell(threadId)
              .pipe(
                Effect.mapError(
                  (cause) => new Orchestrator.OrchestratorProjectionError({ threadId, cause }),
                ),
              ),
        }),
        boundaryLayer(AgentSessionImporter.AgentSessionImporter, {
          importNativeHistory: ({ threadId, workspaceRoot }) =>
            Effect.sync(() => repaired.push({ threadId, workspaceRoot })).pipe(Effect.as(1)),
        }),
        Layer.succeed(SqlClient.SqlClient, sql),
      );
      const client = yield* openWsRpcClient(acpSessionRpcs, {
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        overrides: AcpRegistrySessions.layer.pipe(
          Layer.provideMerge(Layer.merge(layerWsBoundaryDefaults, acpDependencies)),
        ),
      });

      const listed = yield* client[WS_METHODS.serverListAcpRegistrySessions]({
        instanceId: acpInstanceId,
        projectId: acpProjectId,
      });
      assert.deepEqual(
        listed.sessions.map(({ sessionId, importedThreadId, nativeHistoryPending }) => [
          sessionId,
          importedThreadId,
          nativeHistoryPending,
        ]),
        [
          ["new", null, undefined],
          ["pending", pending, true],
          ["complete", complete, undefined],
          ["ran", ran, undefined],
          ["owned-session", owned, undefined],
          ["cross-project", crossProject, true],
        ],
      );
      assert.deepEqual(
        yield* client[WS_METHODS.serverImportAcpRegistrySession]({
          instanceId: acpInstanceId,
          projectId: acpProjectId,
          sessionId: "pending",
        }),
        { threadId: pending, imported: true },
      );
      assert.deepEqual(repaired, [{ threadId: pending, workspaceRoot: "/workspace/acp" }]);
      assert.deepEqual(
        yield* client[WS_METHODS.serverImportAcpRegistrySession]({
          instanceId: acpInstanceId,
          projectId: acpProjectId,
          sessionId: "owned-session",
        }),
        { threadId: owned, imported: false },
      );
      assert.deepEqual(repaired, [{ threadId: pending, workspaceRoot: "/workspace/acp" }]);
      assert.isTrue(
        Exit.isFailure(
          yield* client[WS_METHODS.serverDeleteAcpRegistrySession]({
            instanceId: acpInstanceId,
            projectId: acpProjectId,
            sessionId: "owned-session",
          }).pipe(Effect.exit),
        ),
      );
      assert.deepEqual(deleted, []);

      ownerRoot = "/workspace/moved";
      const otherListing = yield* client[WS_METHODS.serverListAcpRegistrySessions]({
        instanceId: acpInstanceId,
        projectId: otherProjectId,
      });
      assert.strictEqual(
        otherListing.sessions.find(({ sessionId }) => sessionId === "cross-project")
          ?.nativeHistoryPending,
        true,
      );
      const retried = yield* client[WS_METHODS.serverImportAcpRegistrySession]({
        instanceId: acpInstanceId,
        projectId: otherProjectId,
        sessionId: "cross-project",
      });
      assert.deepEqual([retried.imported, retried.threadId], [true, crossProject]);
      assert.deepEqual(repaired, [
        { threadId: pending, workspaceRoot: "/workspace/acp" },
        { threadId: crossProject, workspaceRoot: "/workspace/acp" },
      ]);
    }),
  ),
);

it.effect("preparing an ACP Registry agent follows the policy's allowed providers", () =>
  withWsEnv(
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const policy = (...allowedDrivers: ReadonlyArray<string>): ManagedPolicySummary => ({
        organization: "Example Corp",
        lockedSettings: [],
        limits: {
          providers: {
            allowedDrivers: [
              ProviderDriverKind.make("codex"),
              ...allowedDrivers.map((d) => ProviderDriverKind.make(d)),
            ],
            lockedInstanceFields: {},
          },
        },
      });
      const makeClient = (managedPolicy?: ManagedPolicySummary) =>
        openWsRpcClient(acpSessionRpcs, {
          scopes: [AuthOrchestrationReadScope, AuthProvidersManageScope],
          overrides: Layer.mergeAll(
            ServerSettings.layerTest({}, managedPolicy),
            boundaryLayer(AcpRegistrySupport.AcpRegistryCatalog, {
              prepare: ({ agentId }) =>
                Effect.sync(() => calls.push(`prepare:${agentId}`)).pipe(
                  Effect.as({
                    agentId,
                    version: "1.0.0",
                    distribution: "npx",
                    prepared: true,
                  } as const),
                ),
            }),
          ),
        });

      const excluded = yield* makeClient(policy());
      const refused = yield* excluded[WS_METHODS.serverPrepareAcpRegistryAgent]({
        agentId: "example-agent",
      }).pipe(Effect.flip);
      assert.strictEqual(
        refused._tag === "AcpRegistryOperationError" ? refused.message : refused._tag,
        "Example Corp's policy does not allow the ACP Registry provider.",
      );
      assert.deepEqual(calls, []);
      const included = yield* makeClient(policy("acpRegistry"));
      yield* included[WS_METHODS.serverPrepareAcpRegistryAgent]({ agentId: "example-agent" });
      const unmanaged = yield* makeClient();
      yield* unmanaged[WS_METHODS.serverPrepareAcpRegistryAgent]({ agentId: "example-agent" });
      assert.deepEqual(calls, ["prepare:example-agent", "prepare:example-agent"]);
    }),
  ),
);

it.effect("a session that can only read sees a workflow run but cannot steer it", () =>
  withWsEnv(
    Effect.gen(function* () {
      const workflowRpcs = pickWsRpcs(
        WS_METHODS.workflowsGet,
        WS_METHODS.workflowsAnswer,
        WS_METHODS.workflowsResume,
        WS_METHODS.workflowsCancel,
      );
      const workflowRun: WorkflowRun = {
        runId: "run-1",
        workflow: "release",
        version: 1,
        title: "Release 1.2",
        status: "paused",
        detail: "build failed: exit 1",
        result: null,
        pauses: 1,
        retired: false,
        resumesAt: null,
        parentRunId: null,
        parentStep: null,
        startedAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-11-01T00:01:00.000Z",
        endedAt: null,
      };
      const workflowStep: WorkflowStep = {
        name: "build",
        kind: "step",
        status: "failed",
        attempts: 2,
        detail: "exit 1",
        threadId: null,
        environmentId: null,
        result: null,
        said: null,
        startedAt: "2026-11-01T00:00:10.000Z",
        endedAt: "2026-11-01T00:01:00.000Z",
      };
      const calls: Array<unknown> = [];
      const client = yield* openWsRpcClient(workflowRpcs, {
        scopes: [AuthOrchestrationReadScope],
        overrides: boundaryLayer(Workflows.Workflows, {
          get: (runId) =>
            runId === workflowRun.runId
              ? Effect.succeed({
                  run: workflowRun,
                  steps: [workflowStep],
                  references: [],
                  questions: [],
                })
              : Effect.fail(new Workflows.WorkflowRunNotFoundError({ runId })),
          answer: (runId, name, value, answeredBy) =>
            Effect.sync(() => calls.push({ answer: [runId, name], value, answeredBy })),
          resume: (runId) => Effect.sync(() => calls.push({ resume: runId })),
          cancel: (runId, reason) => Effect.sync(() => calls.push({ cancel: runId, reason })),
        }),
      });

      assert.equal((yield* client[WS_METHODS.workflowsGet]({ runId: "run-1" })).run.runId, "run-1");
      const refused = yield* Effect.all([
        client[WS_METHODS.workflowsAnswer]({ runId: "run-1", name: "approve", choice: "yes" }).pipe(
          Effect.flip,
        ),
        client[WS_METHODS.workflowsResume]({ runId: "run-1" }).pipe(Effect.flip),
        client[WS_METHODS.workflowsCancel]({ runId: "run-1" }).pipe(Effect.flip),
      ]);
      assert.deepEqual(
        refused.map((error) => error._tag),
        [
          "EnvironmentAuthorizationError",
          "EnvironmentAuthorizationError",
          "EnvironmentAuthorizationError",
        ],
      );
      assert.deepEqual(calls, []);
    }),
  ),
);

const omittableShellRpcs = pickWsRpcs(
  ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
  ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds,
);
const decodeWireThreadFamily = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadFamily),
);
const decodeWireWorktreeThreadIds = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2WorktreeThreadIds),
);

const seedOmittableShellThread = Effect.fn("test.seedOmittableShellThread")(function* (input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly instanceId: ProviderInstanceId;
  readonly parentThreadId?: ThreadId | null;
  readonly rootThreadId?: ThreadId;
  readonly worktreePath?: string | null;
  readonly archived?: boolean;
  readonly deleted?: boolean;
}) {
  const sink = yield* EventSink.EventSinkV2;
  const now = DateTime.makeUnsafe("2026-10-23T00:00:00.000Z");
  const parentThreadId = input.parentThreadId ?? null;
  const baseThread = makeAppThread({
    id: input.id,
    projectId: input.projectId,
    providerInstanceId: input.instanceId,
    modelSelection: { instanceId: input.instanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    worktreePath: input.worktreePath ?? null,
    lineage: {
      parentThreadId,
      relationshipToParent: parentThreadId === null ? null : "subagent",
      rootThreadId: input.rootThreadId ?? input.id,
    },
  });
  const events: Array<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make(`${input.id}:created`),
      type: "thread.created",
      threadId: input.id,
      occurredAt: now,
      payload: baseThread,
    },
  ];
  if (input.archived) {
    events.push({
      id: EventId.make(`${input.id}:archived`),
      type: "thread.archived",
      threadId: input.id,
      occurredAt: now,
      payload: { ...baseThread, archivedAt: now },
    });
  }
  if (input.deleted) {
    events.push({
      id: EventId.make(`${input.id}:deleted`),
      type: "thread.deleted",
      threadId: input.id,
      occurredAt: now,
      payload: { ...baseThread, deletedAt: now },
    });
  }
  yield* sink.write({ events });
});

const openOmittableShellWireCaller = Effect.fn("test.openOmittableShellWireCaller")(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const projectionError = (cause: unknown) =>
    new Orchestrator.OrchestratorProjectionError({
      threadId: ThreadId.make("thread:shell"),
      cause,
    });
  const sqlLayer = Layer.succeed(SqlClient.SqlClient, sql);
  const realTaskFolders = TaskFolders.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerWsBoundaryDefaults,
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
        TaskFolderStore.layer.pipe(Layer.provide(sqlLayer)),
        LayoutCommandApprovals.layer.pipe(Layer.provide(sqlLayer)),
        boundaryLayer(GitVcsDriver.GitVcsDriver),
      ),
    ),
  );
  return yield* openWsWireCaller(omittableShellRpcs, {
    scopes: [AuthOrchestrationReadScope],
    overrides: Layer.mergeAll(
      boundaryLayer(ThreadManagement.ThreadManagementService, {
        readShellSnapshot: (options) =>
          projections
            .readShellSnapshot(options)
            .pipe(Effect.mapError(projectionError), Effect.map(Effect.mapError(projectionError))),
      }),
      realTaskFolders,
    ),
  });
});

it.effect(
  "getThreadFamily with compactShell and compactIds encodes active family threads compactly and excludes archived ones",
  () =>
    withWsEnv(
      Effect.gen(function* () {
        const projectId = ProjectId.make("project:family-compact");
        const instanceId = ProviderInstanceId.make("codex-family-instance");
        const rootId = ThreadId.make("thread:family-root");
        const activeChildId = ThreadId.make("thread:family-active-child");
        yield* seedOmittableShellThread({ id: rootId, projectId, instanceId });
        yield* seedOmittableShellThread({
          id: activeChildId,
          projectId,
          instanceId,
          parentThreadId: rootId,
          rootThreadId: rootId,
        });
        yield* seedOmittableShellThread({
          id: ThreadId.make("thread:family-archived-child"),
          projectId,
          instanceId,
          parentThreadId: rootId,
          rootThreadId: rootId,
          archived: true,
        });
        yield* seedOmittableShellThread({
          id: ThreadId.make("thread:unrelated-root"),
          projectId,
          instanceId,
        });

        const call = yield* openOmittableShellWireCaller();
        const plainWire = (yield* call(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
          threadId: rootId,
        })) as Record<string, unknown>;
        const compactWire = (yield* call(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
          threadId: activeChildId,
          compactShell: true,
          compactIds: true,
        })) as Record<string, unknown>;

        assert.isUndefined(plainWire.compactShell);
        assert.isUndefined(plainWire.ids);
        assert.strictEqual(compactWire.compactShell, true);
        assert.isTrue(Array.isArray(compactWire.ids));
        const ids = compactWire.ids as ReadonlyArray<string>;
        for (const expected of [projectId, rootId, instanceId, "gpt-5.4"])
          assert.isTrue(ids.includes(expected));
        const compactRows = compactWire.threads as ReadonlyArray<Record<string, unknown>>;
        assert.strictEqual(compactRows.length, 2);
        for (const row of compactRows) {
          for (const omitted of [
            "runtimeMode",
            "interactionMode",
            "providerInstanceId",
            "archivedAt",
          ])
            assert.isFalse(omitted in row);
          assert.strictEqual(typeof row.projectId, "number");
        }
        assert.isBelow(JSON.stringify(compactWire).length, JSON.stringify(plainWire).length);
        const plainDecoded = yield* decodeWireThreadFamily(plainWire);
        const compactDecoded = yield* decodeWireThreadFamily(compactWire);
        assert.deepEqual(compactDecoded, plainDecoded);
        assert.deepEqual(
          compactDecoded.threads.map((t) => t.id).toSorted(),
          [activeChildId, rootId].toSorted(),
        );
      }),
    ),
);

it.effect("getWorktreeThreadIds returns both active and archived threads owning a worktree", () =>
  withWsEnv(
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:worktree-owners");
      const instanceId = ProviderInstanceId.make("codex-worktree-instance");
      const sharedWorktree = "/worktrees/shared-feature";
      const archivedOnlyWorktree = "/worktrees/archived-only";
      const activeOwnerId = ThreadId.make("thread:worktree-active");
      const archivedOwnerId = ThreadId.make("thread:worktree-archived");
      const archivedOnlyOwnerId = ThreadId.make("thread:worktree-archived-only");
      yield* seedOmittableShellThread({
        id: activeOwnerId,
        projectId,
        instanceId,
        worktreePath: sharedWorktree,
      });
      yield* seedOmittableShellThread({
        id: archivedOwnerId,
        projectId,
        instanceId,
        worktreePath: sharedWorktree,
        archived: true,
      });
      yield* seedOmittableShellThread({
        id: archivedOnlyOwnerId,
        projectId,
        instanceId,
        worktreePath: archivedOnlyWorktree,
        archived: true,
      });
      yield* seedOmittableShellThread({
        id: ThreadId.make("thread:worktree-deleted"),
        projectId,
        instanceId,
        worktreePath: sharedWorktree,
        deleted: true,
      });
      yield* seedOmittableShellThread({
        id: ThreadId.make("thread:worktree-other"),
        projectId,
        instanceId,
        worktreePath: "/worktrees/other",
      });

      const call = yield* openOmittableShellWireCaller();
      const sharedResult = yield* decodeWireWorktreeThreadIds(
        yield* call(ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds, {
          worktreePath: sharedWorktree,
        }),
      );
      assert.deepEqual(
        sharedResult.threadIds.toSorted(),
        [activeOwnerId, archivedOwnerId].toSorted(),
      );
      const archivedOnlyResult = yield* decodeWireWorktreeThreadIds(
        yield* call(ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds, {
          worktreePath: archivedOnlyWorktree,
        }),
      );
      assert.deepEqual(archivedOnlyResult.threadIds, [archivedOnlyOwnerId]);
    }),
  ),
);

it.effect("getWorktreeThreadIds finds a thread that stores a symlink alias of the worktree", () =>
  withWsEnv(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const tmp = yield* fileSystem.makeTempDirectoryScoped();
      const worktree = `${tmp}/feature`;
      const alias = `${tmp}/feature-alias`;
      yield* fileSystem.makeDirectory(worktree);
      yield* fileSystem.symlink(worktree, alias);
      const aliasOwnerId = ThreadId.make("thread:worktree-alias-owner");
      yield* seedOmittableShellThread({
        id: aliasOwnerId,
        projectId: ProjectId.make("project:worktree-alias"),
        instanceId: ProviderInstanceId.make("codex-worktree-alias-instance"),
        worktreePath: alias,
        archived: true,
      });
      const call = yield* openOmittableShellWireCaller();
      const result = yield* decodeWireWorktreeThreadIds(
        yield* call(ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds, { worktreePath: worktree }),
      );
      assert.deepEqual(result.threadIds, [aliasOwnerId]);
    }),
  ),
);

const serverConfigEventJsonCodec = Schema.toCodecJson(ServerConfigStreamEvent);
const encodeServerConfigEventJson = Schema.encodeSync(serverConfigEventJsonCodec);
const decodeServerConfigEventJson = Schema.decodeUnknownSync(serverConfigEventJsonCodec);
const serverSettingsUpdateResultJsonCodec = Schema.toCodecJson(ServerSettingsUpdateResult);
const encodeServerSettingsUpdateResultJson = Schema.encodeSync(serverSettingsUpdateResultJsonCodec);
const decodeServerSettingsUpdateResultJson = Schema.decodeUnknownSync(
  serverSettingsUpdateResultJsonCodec,
);
const compactConfigRpcs = pickWsRpcs(
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.serverUpdateSettings,
  WS_METHODS.serverUpsertKeybinding,
  WS_METHODS.serverRemoveKeybinding,
);

const selectOption = (
  id: string,
  label: string,
  currentValue: string,
  choices: ReadonlyArray<readonly [string, string, boolean?]>,
  description?: string,
): ProviderOptionDescriptor => ({
  id,
  label,
  type: "select",
  currentValue,
  ...(description ? { description } : {}),
  options: choices.map(([choiceId, choiceLabel, isDefault]) => ({
    id: choiceId,
    label: choiceLabel,
    ...(isDefault ? { isDefault } : {}),
  })),
});

it.effect(
  "compact ServerConfig cuts bootstrap and settings-edit RX bytes while keeping exact parity with legacy clients",
  () =>
    withWsEnv(
      Effect.gen(function* () {
        yield* (yield* Keybindings.Keybindings).syncDefaultKeybindingsOnStartup;
        const claudeOptions: ReadonlyArray<ProviderOptionDescriptor> = [
          selectOption(
            "effort",
            "Effort",
            "high",
            [
              ["low", "Low"],
              ["medium", "Medium"],
              ["high", "High", true],
              ["max", "Max"],
            ],
            "Controls reasoning depth and response latency.",
          ),
          {
            id: "fastMode",
            label: "Fast mode",
            type: "boolean",
            currentValue: false,
            description: "Use lower-latency routing when available.",
          },
          selectOption("contextWindow", "Context window", "200k", [
            ["200k", "200K", true],
            ["1m", "1M"],
          ]),
        ];
        const codexOptions: ReadonlyArray<ProviderOptionDescriptor> = [
          selectOption(
            "reasoningEffort",
            "Reasoning effort",
            "medium",
            [
              ["low", "Low"],
              ["medium", "Medium", true],
              ["high", "High"],
              ["xhigh", "Extra high"],
            ],
            "Controls Codex reasoning token budget.",
          ),
          selectOption("serviceTier", "Service tier", "default", [
            ["default", "Default", true],
            ["fast", "Fast"],
          ]),
        ];
        const antigravityOptions: ReadonlyArray<ProviderOptionDescriptor> = [
          selectOption(
            "thought_level",
            "Thinking level",
            "medium",
            [
              ["minimal", "Minimal"],
              ["low", "Low"],
              ["medium", "Medium", true],
              ["high", "High"],
            ],
            "Controls thinking budget for Antigravity models.",
          ),
        ];
        const makeCatalogProvider = (
          name: string,
          count: number,
          optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>,
          checkedAt = "2026-11-01T00:00:00.000Z",
        ) =>
          makeTestProvider({
            instanceId: ProviderInstanceId.make(name),
            driver: ProviderDriverKind.make(name),
            checkedAt,
            models: Array.from({ length: count }, (_, i) => ({
              slug: `${name}-model-${i}`,
              name: `${name} Model ${i}`,
              isCustom: false,
              capabilities: { optionDescriptors },
            })),
          });

        const initialProviders = [
          makeCatalogProvider("claudeAgent", 10, claudeOptions),
          makeCatalogProvider("codex", 8, codexOptions),
          makeCatalogProvider("antigravity", 8, antigravityOptions),
        ];
        let currentProviders: ReadonlyArray<ServerProvider> = initialProviders;
        const providerChanges = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
        const providerSubscribed = yield* Queue.unbounded<void>();
        const providerPulled = yield* Queue.unbounded<void>();
        const { subscribe, call } = yield* openWsTestServer(compactConfigRpcs, {
          scopes: [AuthOrchestrationReadScope, AuthSettingsWriteScope],
          overrides: boundaryLayer(ProviderRegistry.ProviderRegistry, {
            getProviders: Effect.sync(() => currentProviders),
            streamChanges: Stream.unwrap(
              PubSub.subscribe(providerChanges).pipe(
                Effect.tap(() => Queue.offer(providerSubscribed, undefined)),
                Effect.map((sub) =>
                  Stream.fromSubscription(sub).pipe(
                    Stream.tap(() => Queue.offer(providerPulled, undefined)),
                  ),
                ),
              ),
            ),
          }),
        });

        const legacy = yield* subscribe<ServerConfigStreamEvent>(
          WS_METHODS.subscribeServerConfig,
          {},
          "legacy-config",
        );
        const compact = yield* subscribe<ServerConfigStreamEvent>(
          WS_METHODS.subscribeServerConfig,
          {
            keybindingsOverridesOnly: true,
            keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
            modelCapabilityProfiles: true,
            sparseSettings: true,
            settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
            providerStatusDeltas: true,
          },
          "compact-config",
        );

        const legacyBootstrap = yield* legacy.expectEvent("snapshot", true);
        const compactBootstrap = yield* compact.expectEvent("compactSnapshot", true);
        const legacyBootstrapWire = JSON.stringify(encodeServerConfigEventJson(legacyBootstrap));
        const compactBootstrapWire = JSON.stringify(encodeServerConfigEventJson(compactBootstrap));
        const decodedCompactBootstrap = decodeServerConfigEventJson(
          JSON.parse(compactBootstrapWire),
        );
        assert.equal(decodedCompactBootstrap.type, "compactSnapshot");
        if (decodedCompactBootstrap.type !== "compactSnapshot")
          return yield* Effect.die("Expected compactSnapshot after wire round-trip");
        assert.deepEqual(decodedCompactBootstrap.config.keybindings, []);
        assert.equal(decodedCompactBootstrap.config.keybindingsOverridesOnly, true);
        assert.equal(
          Object.keys(decodedCompactBootstrap.config.modelCapabilityProfiles ?? {}).length,
          3,
        );
        assert.isDefined(decodedCompactBootstrap.config.sparseSettings);
        assert.equal(decodedCompactBootstrap.config.sparseSettings?.idleCompaction, "onReturn");
        assert.isAtMost(Object.keys(decodedCompactBootstrap.config.sparseSettings ?? {}).length, 3);

        const expandedBootstrap = {
          ...expandCompactServerConfig(decodedCompactBootstrap.config),
          keybindings: mergeWithDefaultKeybindings(decodedCompactBootstrap.config.keybindings),
        };
        const { serverTime: _e, ...expandedWithoutTime } = expandedBootstrap;
        const { serverTime: _l, ...legacyWithoutTime } = legacyBootstrap.config;
        assert.deepEqual(expandedWithoutTime, legacyWithoutTime);
        assert.isAtMost(
          Buffer.byteLength(compactBootstrapWire),
          Buffer.byteLength(legacyBootstrapWire) * 0.3,
        );

        const legacyReplyValue = yield* call<typeof ServerSettingsUpdateResult.Type>(
          WS_METHODS.serverUpdateSettings,
          {
            patch: { defaultAutoPull: true },
          },
        );
        const legacySettingsEvent = yield* legacy.expectEvent("settingsUpdated", true);
        const compactSettingsEvent = yield* compact.expectEvent("settingsPatched", true);

        const compactReplyValue = yield* call<typeof ServerSettingsUpdateResult.Type>(
          WS_METHODS.serverUpdateSettings,
          {
            patch: { enableProviderUpdateChecks: false },
            sparseResult: true,
            settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
          },
        );
        const legacySettingsEvent2 = yield* legacy.expectEvent("settingsUpdated", true);
        const compactSettingsEvent2 = yield* compact.expectEvent("settingsPatched", true);

        const afterFirstPatch = applyServerSettingsWirePatch(
          expandedBootstrap.settings,
          compactSettingsEvent.payload,
        );
        assert.deepEqual(afterFirstPatch, legacySettingsEvent.payload.settings);
        assert.deepEqual(
          applyServerSettingsWirePatch(afterFirstPatch, compactSettingsEvent2.payload),
          legacySettingsEvent2.payload.settings,
        );

        const legacyFirstReplyWire = JSON.stringify(
          encodeServerSettingsUpdateResultJson(legacyReplyValue),
        );
        assert.isUndefined((JSON.parse(legacyFirstReplyWire) as Record<string, unknown>)._tag);
        assert.deepEqual(
          decodeServerSettingsUpdateResultJson(JSON.parse(legacyFirstReplyWire)),
          legacySettingsEvent.payload.settings,
        );
        const legacyReplyWire = JSON.stringify(
          encodeServerSettingsUpdateResultJson(legacySettingsEvent2.payload.settings),
        );
        assert.isUndefined((JSON.parse(legacyReplyWire) as Record<string, unknown>)._tag);
        const compactReplyWire = JSON.stringify(
          encodeServerSettingsUpdateResultJson(compactReplyValue),
        );
        assert.deepEqual(
          decodeServerSettingsUpdateResultJson(JSON.parse(compactReplyWire)),
          legacySettingsEvent2.payload.settings,
        );
        assert.isAtMost(
          Buffer.byteLength(compactReplyWire) +
            Buffer.byteLength(JSON.stringify(encodeServerConfigEventJson(compactSettingsEvent2))),
          (Buffer.byteLength(legacyReplyWire) +
            Buffer.byteLength(JSON.stringify(encodeServerConfigEventJson(legacySettingsEvent2)))) *
            0.25,
        );

        const upsertReply = yield* call<{
          readonly keybindings: ReadonlyArray<unknown>;
          readonly overridesOnly?: boolean;
        }>(WS_METHODS.serverUpsertKeybinding, {
          key: "mod+d",
          command: "diff.toggle",
          when: "false",
          replace: { key: "mod+d", command: "diff.toggle", when: "!terminalFocus" },
          overridesOnly: true,
          keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
        });
        const legacyKbEvent = yield* legacy.expectEvent("keybindingsUpdated", true);
        const compactKbEvent = yield* compact.expectEvent("keybindingsUpdated", true);
        assert.equal(compactKbEvent.payload.keybindings.length, 1);
        assert.equal(compactKbEvent.payload.overridesOnly, true);
        assert.deepEqual(upsertReply.keybindings, compactKbEvent.payload.keybindings);
        assert.equal(upsertReply.overridesOnly, true);
        assert.equal(
          mergeWithDefaultKeybindings(compactKbEvent.payload.keybindings).length,
          DEFAULT_RESOLVED_KEYBINDINGS.length,
        );
        assert.deepEqual(
          mergeWithDefaultKeybindings(compactKbEvent.payload.keybindings).filter(
            (r) => r.command === "diff.toggle",
          ),
          legacyKbEvent.payload.keybindings.filter((r) => r.command === "diff.toggle"),
        );

        yield* Queue.take(providerSubscribed);
        yield* Queue.take(providerSubscribed);
        currentProviders = [
          makeCatalogProvider("claudeAgent", 11, claudeOptions, "2026-11-01T00:05:00.000Z"),
          initialProviders[1]!,
          initialProviders[2]!,
        ];
        yield* PubSub.publish(providerChanges, currentProviders);
        yield* Queue.take(providerPulled);
        yield* Queue.take(providerPulled);
        yield* TestClock.adjust("1 second");

        const legacyProviderEvent = yield* legacy.expectEvent("providerStatuses");
        const compactProviderEvent = yield* compact.expectEvent("providerStatusDeltas");
        assert.isDefined(compactProviderEvent.payload.modelCapabilityProfiles);
        assert.deepEqual(
          applyServerProviderDeltas(
            expandedBootstrap.providers,
            expandProviderModelCapabilities(
              compactProviderEvent.payload.providers,
              compactProviderEvent.payload.modelCapabilityProfiles,
            ),
          ),
          legacyProviderEvent.payload.providers,
        );
        yield* legacy.interrupt;
        yield* compact.interrupt;
      }),
    ),
);

it.effect(
  "falls back to full settings and keybindings when defaults digests are missing or mismatched",
  () =>
    withWsEnv(
      Effect.gen(function* () {
        yield* (yield* Keybindings.Keybindings).syncDefaultKeybindingsOnStartup;
        const sharedOptions = [
          selectOption("effort", "Effort", "high", [
            ["low", "Low"],
            ["high", "High", true],
          ]),
        ];
        const providers = [
          makeTestProvider({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            checkedAt: "2026-11-01T00:00:00.000Z",
            models: [
              {
                slug: "claude-a",
                name: "Claude A",
                isCustom: false,
                capabilities: { optionDescriptors: sharedOptions },
              },
              {
                slug: "claude-b",
                name: "Claude B",
                isCustom: false,
                capabilities: { optionDescriptors: sharedOptions },
              },
            ],
          }),
        ];
        const { subscribe, call } = yield* openWsTestServer(compactConfigRpcs, {
          scopes: [AuthOrchestrationReadScope, AuthSettingsWriteScope],
          overrides: boundaryLayer(ProviderRegistry.ProviderRegistry, {
            getProviders: Effect.succeed(providers),
            streamChanges: Stream.never,
          }),
        });

        const missing = yield* subscribe<ServerConfigStreamEvent>(
          WS_METHODS.subscribeServerConfig,
          { keybindingsOverridesOnly: true, sparseSettings: true },
          "missing-digest-config",
        );
        const mismatched = yield* subscribe<ServerConfigStreamEvent>(
          WS_METHODS.subscribeServerConfig,
          {
            keybindingsOverridesOnly: true,
            keybindingsDefaultsDigest: "0000000000000000",
            modelCapabilityProfiles: true,
            sparseSettings: true,
            settingsDefaultsDigest: "ffffffffffffffff",
          },
          "mismatched-digest-config",
        );

        const missingBootstrap = yield* missing.expectEvent("snapshot", true);
        const mismatchedBootstrap = yield* mismatched.expectEvent("compactSnapshot", true);
        assert.deepEqual(missingBootstrap.config.keybindings, DEFAULT_RESOLVED_KEYBINDINGS);
        assert.deepEqual(mismatchedBootstrap.config.keybindings, DEFAULT_RESOLVED_KEYBINDINGS);
        assert.isUndefined(mismatchedBootstrap.config.keybindingsOverridesOnly);
        assert.isUndefined(mismatchedBootstrap.config.sparseSettings);
        assert.deepEqual(mismatchedBootstrap.config.settings, missingBootstrap.config.settings);
        assert.isDefined(mismatchedBootstrap.config.modelCapabilityProfiles);

        const missingUpdateReply = yield* call<typeof ServerSettingsUpdateResult.Type>(
          WS_METHODS.serverUpdateSettings,
          {
            patch: { defaultAutoPull: true },
            sparseResult: true,
          },
        );
        yield* missing.expectEvent("settingsUpdated", true);
        yield* mismatched.expectEvent("settingsUpdated", true);

        const mismatchedUpdateReply = yield* call<typeof ServerSettingsUpdateResult.Type>(
          WS_METHODS.serverUpdateSettings,
          {
            patch: { enableProviderUpdateChecks: false },
            sparseResult: true,
            settingsDefaultsDigest: "ffffffffffffffff",
          },
        );
        yield* missing.expectEvent("settingsUpdated", true);
        yield* mismatched.expectEvent("settingsUpdated", true);

        const missingReplyWire = JSON.parse(
          JSON.stringify(encodeServerSettingsUpdateResultJson(missingUpdateReply)),
        ) as Record<string, unknown>;
        const mismatchedReplyWire = JSON.parse(
          JSON.stringify(encodeServerSettingsUpdateResultJson(mismatchedUpdateReply)),
        ) as Record<string, unknown>;
        assert.isUndefined(missingReplyWire._tag);
        assert.isUndefined(mismatchedReplyWire._tag);
        assert.equal(missingReplyWire.defaultAutoPull, true);
        assert.equal(mismatchedReplyWire.enableProviderUpdateChecks, false);

        const upsertResult = yield* call<{
          readonly keybindings: ReadonlyArray<unknown>;
          readonly overridesOnly?: boolean;
        }>(WS_METHODS.serverUpsertKeybinding, {
          key: "mod+alt+y",
          command: "terminal.toggle",
          replace: { key: "mod+j", command: "terminal.toggle" },
          overridesOnly: true,
          keybindingsDefaultsDigest: "0000000000000000",
        });
        const missingKbEvent = yield* missing.expectEvent("keybindingsUpdated", true);
        const mismatchedKbEvent = yield* mismatched.expectEvent("keybindingsUpdated", true);
        assert.isUndefined(missingKbEvent.payload.overridesOnly);
        assert.isUndefined(mismatchedKbEvent.payload.overridesOnly);
        assert.equal(
          missingKbEvent.payload.keybindings.length,
          DEFAULT_RESOLVED_KEYBINDINGS.length,
        );
        assert.equal(
          mismatchedKbEvent.payload.keybindings.length,
          DEFAULT_RESOLVED_KEYBINDINGS.length,
        );
        assert.isUndefined(upsertResult.overridesOnly);
        assert.equal(upsertResult.keybindings.length, DEFAULT_RESOLVED_KEYBINDINGS.length);
        yield* missing.interrupt;
        yield* mismatched.interrupt;
      }),
    ),
);

const txCleanupRpcs = pickWsRpcs(
  ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
  ORCHESTRATION_V2_WS_METHODS.searchThread,
  ORCHESTRATION_V2_WS_METHODS.searchThreadStream,
  WS_METHODS.serverGetConfig,
);

it.effect(
  "getThreadProjection serves targeted slices without materializing full snapshots and keeps full legacy reads working",
  () =>
    withWsEnv(
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe("2026-11-05T00:00:00.000Z");
        const threadId = ThreadId.make("thread-targeted-projection");
        const projectId = ProjectId.make("project-targeted-projection");
        const providerInstanceId = ProviderInstanceId.make("claudeAgent");
        const thread = makeAppThread({
          id: threadId,
          projectId,
          title: "Targeted",
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "claude-sonnet-4-5" },
          runtimeMode: "full-access",
          createdAt: now,
          updatedAt: now,
        });
        const session: OrchestrationV2ProviderSession = {
          id: ProviderSessionId.make("session-targeted"),
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId,
          status: "ready",
          cwd: "/workspace/targeted",
          model: "claude-sonnet-4-5",
          capabilities: emptyProviderCapabilities,
          extensionStatuses: [],
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        const subagentA: OrchestrationV2Subagent = {
          id: NodeId.make("subagent-a"),
          threadId,
          runId: RunId.make("run-1"),
          parentNodeId: NodeId.make("node-root"),
          origin: "provider_native",
          createdBy: "agent",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId,
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "First",
          title: null,
          model: null,
          result: null,
          status: "running",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        };
        const subagentB: OrchestrationV2Subagent = {
          ...subagentA,
          id: NodeId.make("subagent-b"),
          prompt: "Second",
        };
        const scope: OrchestrationV2CheckpointScope = {
          id: CheckpointScopeId.make("scope-root"),
          threadId,
          runId: null,
          nodeId: NodeId.make("node-root"),
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: "/workspace/targeted",
          createdAt: now,
        };
        const checkpoint: OrchestrationV2Checkpoint = {
          id: CheckpointId.make("checkpoint-1"),
          threadId,
          scopeId: scope.id,
          runId: RunId.make("run-1"),
          nodeId: NodeId.make("node-root"),
          parentCheckpointId: null,
          ordinalWithinScope: 1,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/1"),
          status: "ready",
          files: [{ path: "src/index.ts", kind: "modified", additions: 10, deletions: 2 }],
          capturedAt: now,
        };
        const messageId = MessageId.make("msg-1");
        const userTurnItem = {
          ...baseTurnItem(threadId, TurnItemId.make("item-msg-1"), 1, now),
          createdBy: "user",
          creationSource: "web",
          type: "user_message",
          messageId,
          inputIntent: "turn_start",
          text: "Heavy history message",
          attachments: [],
        } as const;
        const checkpointTurnItem = {
          ...baseTurnItem(threadId, TurnItemId.make("item-checkpoint-1"), 2, now),
          nodeId: NodeId.make("node-root"),
          createdBy: "system",
          creationSource: "server",
          type: "checkpoint",
          checkpointId: checkpoint.id,
          scopeId: scope.id,
          files: checkpoint.files,
        } as const;
        const fullProjection = makeEmptyProjection(thread, {
          subagents: [subagentA, subagentB],
          providerSessions: [session],
          messages: [
            {
              createdBy: "user",
              creationSource: "web",
              id: messageId,
              threadId,
              runId: null,
              nodeId: null,
              role: "user",
              text: "Heavy history message",
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          ],
          turnItems: [userTurnItem, checkpointTurnItem],
          checkpointScopes: [scope],
          checkpoints: [checkpoint],
          visibleTurnItems: [userTurnItem, checkpointTurnItem].map((item, position) => ({
            position,
            visibility: "local" as const,
            sourceThreadId: threadId,
            sourceItemId: item.id,
            item,
          })),
        });
        const recordCalls: Array<{
          readonly fields: ReadonlyArray<string>;
          readonly filter: unknown;
        }> = [];
        let snapshotWindowCalls = 0;
        const deletedThreadId = ThreadId.make("thread-targeted-deleted");

        const client = yield* openWsRpcClient(txCleanupRpcs, {
          scopes: [AuthOrchestrationReadScope],
          overrides: boundaryLayer(ThreadManagement.ThreadManagementService, {
            getThreadRecords: (requestedThreadId, fields, filter) =>
              Effect.sync(() => {
                recordCalls.push({ fields, filter });
                return (
                  requestedThreadId === deletedThreadId
                    ? {
                        ...fullProjection,
                        thread: { ...thread, id: deletedThreadId, deletedAt: now },
                      }
                    : fullProjection
                ) as never;
              }),
            getThreadSnapshotWindow: () =>
              Effect.sync(() => {
                snapshotWindowCalls += 1;
                return {
                  schemaVersion: 1,
                  snapshotSequence: 1,
                  projection: fullProjection,
                  historyCursor: null,
                  hasMoreHistory: false,
                  latestLocalTurnOrdinal: null,
                };
              }),
          }),
        });

        const sessionsOnly = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId,
          fields: ["providerSessions"],
        });
        assert.deepEqual(
          sessionsOnly.providerSessions.map((e) => e.id),
          [session.id],
        );
        assert.deepEqual([sessionsOnly.messages, sessionsOnly.checkpoints], [[], []]);

        const singleSubagent = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId,
          fields: ["subagents"],
          subagentId: subagentB.id,
        });
        assert.deepEqual(
          singleSubagent.subagents.map((e) => e.id),
          [subagentB.id],
        );
        assert.deepEqual(singleSubagent.providerSessions, []);

        const expectedFilesTotal = { count: 1, additions: 10, deletions: 2 };
        const checkpointsLight = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId,
          fields: ["checkpoints", "checkpointScopes"],
          omitCheckpointFiles: true,
        });
        assert.deepEqual(
          checkpointsLight.checkpoints.map((e) => [e.id, e.files, e.filesTotal]),
          [[checkpoint.id, [], expectedFilesTotal]],
        );
        assert.deepEqual(
          checkpointsLight.checkpointScopes.map((e) => e.id),
          [scope.id],
        );
        assert.equal(snapshotWindowCalls, 0);
        assert.deepEqual(recordCalls, [
          { fields: ["providerSessions"], filter: undefined },
          { fields: ["subagents"], filter: { subagentIds: [subagentB.id] } },
          { fields: ["checkpoints", "checkpointScopes"], filter: undefined },
        ]);

        assert.strictEqual(
          (yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
            threadId: deletedThreadId,
            fields: [],
          }).pipe(Effect.flip))._tag,
          "OrchestrationV2GetThreadProjectionError",
        );

        const checkpointSummary = (projection: OrchestrationV2ThreadProjection) => {
          const turnCp = projection.turnItems.find((item) => item.type === "checkpoint");
          const visibleCp = projection.visibleTurnItems.find(
            (row) => row.item.type === "checkpoint",
          )?.item;
          return {
            turnCp,
            visibleCp: visibleCp?.type === "checkpoint" ? visibleCp : undefined,
            counts: [
              projection.checkpoints[0]?.files.length,
              turnCp?.files.length,
              visibleCp?.type === "checkpoint" ? visibleCp.files.length : -1,
            ],
          };
        };

        const transcriptSlice = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId,
          fields: ["runs", "providerThreads", "turnItems"],
          omitCheckpointFiles: true,
        });
        assert.equal(snapshotWindowCalls, 1);
        assert.deepEqual(
          [transcriptSlice.messages, transcriptSlice.checkpoints, transcriptSlice.providerSessions],
          [[], [], []],
        );
        const slicedCp = checkpointSummary(transcriptSlice).turnCp;
        assert.deepEqual(
          [slicedCp?.files, slicedCp?.filesTotal, slicedCp?.filesOmitted],
          [[], expectedFilesTotal, true],
        );

        const legacyFull = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId,
        });
        assert.equal(snapshotWindowCalls, 2);
        assert.equal(legacyFull.messages.length, 1);
        assert.deepEqual(checkpointSummary(legacyFull).counts, [1, 1, 1]);

        const legacyOmitted = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
          threadId,
          omitCheckpointFiles: true,
        });
        assert.equal(snapshotWindowCalls, 3);
        assert.equal(legacyOmitted.messages.length, 1);
        const omitted = checkpointSummary(legacyOmitted);
        assert.deepEqual(omitted.counts, [0, 0, 0]);
        assert.deepEqual(legacyOmitted.checkpoints[0]?.filesTotal, expectedFilesTotal);
        assert.deepEqual(
          [omitted.turnCp?.filesTotal, omitted.turnCp?.filesOmitted],
          [expectedFilesTotal, true],
        );
        assert.deepEqual(
          [omitted.visibleCp?.filesTotal, omitted.visibleCp?.filesOmitted],
          [expectedFilesTotal, true],
        );
      }),
    ),
);

it.effect(
  "searchThread and searchThreadStream resolve skills from ProviderRegistry when omitted and preserve explicit client skills",
  () =>
    withWsEnv(
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe("2026-11-05T00:00:00.000Z");
        const threadId = ThreadId.make("thread-search-skills");
        const projectId = ProjectId.make("project-search-skills");
        const defaultProviderId = ProviderInstanceId.make("claudeAgent");
        const overrideProviderId = ProviderInstanceId.make("codex");
        let worktreePath: string | null = "/workspace/worktree-a";
        const skill = (name: string, displayName: string, path: string) => ({
          name,
          displayName,
          path,
          enabled: true,
        });
        const providers: ReadonlyArray<ServerProvider> = [
          makeTestProvider({
            instanceId: defaultProviderId,
            driver: ProviderDriverKind.make("claudeAgent"),
            checkedAt: "2026-11-05T00:00:00.000Z",
            skills: [skill("machine-skill", "Machine Skill", "/skills/machine/SKILL.md")],
            workspaceSnapshots: [
              {
                cwd: "/workspace/worktree-a",
                checkedAt: "2026-11-05T00:00:00.000Z",
                slashCommands: [],
                skills: [
                  skill(
                    "worktree-skill",
                    "Worktree Skill",
                    "/workspace/worktree-a/.agents/skills/worktree-skill/SKILL.md",
                  ),
                ],
              },
              {
                cwd: "/workspace/project-root",
                checkedAt: "2026-11-05T00:00:00.000Z",
                slashCommands: [],
                skills: [
                  skill(
                    "project-skill",
                    "Project Skill",
                    "/workspace/project-root/.agents/skills/project-skill/SKILL.md",
                  ),
                ],
              },
            ],
          }),
          makeTestProvider({
            instanceId: overrideProviderId,
            driver: ProviderDriverKind.make("codex"),
            checkedAt: "2026-11-05T00:00:00.000Z",
            skills: [skill("codex-skill", "Codex Skill", "/skills/codex/SKILL.md")],
          }),
        ];
        const receivedSearchInputs: Array<OrchestrationV2SearchThreadInput> = [];
        const receivedStreamInputs: Array<OrchestrationV2SearchThreadInput> = [];
        const emptyResult = {
          complete: true,
          snapshotSequence: 1,
          totalMatches: 0,
          activeIndex: 0,
          match: null,
        };
        const client = yield* openWsRpcClient(txCleanupRpcs, {
          scopes: [AuthOrchestrationReadScope],
          overrides: Layer.mergeAll(
            boundaryLayer(ProviderRegistry.ProviderRegistry, {
              getProviders: Effect.succeed(providers),
            }),
            boundaryLayer(ProjectService.ProjectService, {
              getById: (id) =>
                Effect.succeedSome({
                  ...makeProjectShell(id, {
                    title: "Search",
                    workspaceRoot: "/workspace/project-root",
                    createdAt: "2026-11-05T00:00:00.000Z",
                    updatedAt: "2026-11-05T00:00:00.000Z",
                  }),
                  deletedAt: null,
                }),
            }),
            boundaryLayer(ThreadManagement.ThreadManagementService, {
              getThreadRecords: () =>
                Effect.sync(
                  () =>
                    ({
                      thread: makeAppThread({
                        id: threadId,
                        projectId,
                        title: "Search",
                        providerInstanceId: defaultProviderId,
                        modelSelection: {
                          instanceId: defaultProviderId,
                          model: "claude-sonnet-4-5",
                        },
                        runtimeMode: "full-access",
                        worktreePath,
                        createdAt: now,
                        updatedAt: now,
                      }),
                    }) as never,
                ),
              searchThread: (input) =>
                Effect.sync(() => (receivedSearchInputs.push(input), emptyResult)),
              searchThreadStream: (input) =>
                Stream.fromEffect(
                  Effect.sync(() => (receivedStreamInputs.push(input), emptyResult)),
                ),
            }),
          ),
        });

        assert.strictEqual(
          (yield* client[WS_METHODS.serverGetConfig]({})).threadFindServerSkills,
          true,
        );
        yield* client[ORCHESTRATION_V2_WS_METHODS.searchThread]({
          threadId,
          query: "Worktree Skill",
        });
        worktreePath = null;
        yield* client[ORCHESTRATION_V2_WS_METHODS.searchThread]({
          threadId,
          query: "Project Skill",
        });
        yield* client[ORCHESTRATION_V2_WS_METHODS.searchThread]({
          threadId,
          providerInstanceId: overrideProviderId,
          query: "Codex Skill",
        });
        yield* client[ORCHESTRATION_V2_WS_METHODS.searchThread]({
          threadId,
          query: "Legacy",
          skills: [{ name: "legacy-skill", displayName: "Legacy Skill" }],
        });
        yield* client[ORCHESTRATION_V2_WS_METHODS.searchThreadStream]({
          threadId,
          query: "Stream Skill",
        }).pipe(Stream.runCollect);

        assert.deepEqual(
          receivedSearchInputs.map((entry) => entry.skills),
          [
            [{ name: "worktree-skill", displayName: "Worktree Skill" }],
            [{ name: "project-skill", displayName: "Project Skill" }],
            [{ name: "codex-skill", displayName: "Codex Skill" }],
            [{ name: "legacy-skill", displayName: "Legacy Skill" }],
          ],
        );
        assert.deepEqual(
          receivedStreamInputs.map((entry) => entry.skills),
          [[{ name: "project-skill", displayName: "Project Skill" }]],
        );
      }),
    ),
);

it.effect("vcs.refreshStatus omits the full status payload when omitResult is true", () =>
  withWsEnv(
    Effect.gen(function* () {
      const calls: Array<{ readonly cwd: string; readonly localOnly?: boolean }> = [];
      const fullStatus = {
        isRepo: true,
        hasPrimaryRemote: true,
        isDefaultRef: false,
        refName: "feature/opt",
        hasWorkingTreeChanges: true,
        workingTree: {
          files: [{ path: "a.ts", insertions: 10, deletions: 2 }],
          insertions: 10,
          deletions: 2,
        },
        hasUpstream: true,
        aheadCount: 1,
        behindCount: 0,
        pr: null,
        refsDigest: "digest-1",
      };
      let includeRefsDigest = true;
      const client = yield* openWsRpcClient(pickWsRpcs(WS_METHODS.vcsRefreshStatus), {
        scopes: [AuthOrchestrationReadScope, AuthSourceControlWriteScope],
        overrides: boundaryLayer(VcsStatusBroadcaster.VcsStatusBroadcaster, {
          refreshStatus: (cwd, options) =>
            Effect.sync(() => {
              calls.push({
                cwd,
                ...(options?.localOnly === undefined ? {} : { localOnly: options.localOnly }),
              });
              if (includeRefsDigest) return fullStatus;
              const { refsDigest: _refsDigest, ...withoutDigest } = fullStatus;
              return withoutDigest;
            }),
        }),
      });

      assert.deepEqual(yield* client[WS_METHODS.vcsRefreshStatus]({ cwd: "/repo" }), fullStatus);
      assert.deepEqual(
        yield* client[WS_METHODS.vcsRefreshStatus]({ cwd: "/repo", omitResult: true }),
        { omitted: true, refsDigest: "digest-1" },
      );
      includeRefsDigest = false;
      assert.deepEqual(
        yield* client[WS_METHODS.vcsRefreshStatus]({
          cwd: "/repo",
          localOnly: true,
          omitResult: true,
        }),
        { omitted: true },
      );
      assert.deepEqual(calls, [
        { cwd: "/repo", localOnly: false },
        { cwd: "/repo", localOnly: false },
        { cwd: "/repo", localOnly: true },
      ]);
    }),
  ),
);
