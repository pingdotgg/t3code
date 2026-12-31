import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as DatabaseMigrationProgress from "./persistence/DatabaseMigrationProgress.ts";
import * as Random from "effect/Random";
import * as EnvironmentKeys from "./cloud/environmentKeys.ts";
import * as AssetSigner from "./assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as AgentPullRequestEnds from "./orchestration-v2/AgentPullRequestEnds.ts";
import * as PullRequestWatchReactor from "./orchestration-v2/PullRequestWatchReactor.ts";
import * as DelegatedTaskQuestionReactor from "./orchestration-v2/DelegatedTaskQuestionReactor.ts";
import * as BotRuntime from "./botRuntime.ts";
import * as RoutineImportService from "./bots/routineImport/RoutineImportService.ts";
import * as BotGateway from "./bots/BotGateway.ts";
import * as BotInstructions from "./bots/BotInstructions.ts";
import * as BotSkills from "./bots/BotSkills.ts";
import * as BotThreads from "./bots/BotThreads.ts";
import * as BotWorkspace from "./bots/BotWorkspace.ts";
import * as BotWriteWindows from "./bots/BotWriteWindows.ts";
import * as KevBinding from "./bots/KevBinding.ts";
import * as SignedHttpClient from "./signedHttp/SignedHttpClient.ts";
import * as WorkUpdateToken from "./workUpdates/WorkUpdateToken.ts";
import * as ServerExtensionHost from "./extensions/ServerExtensionHost.ts";
import * as AddonLoader from "./extensions/addon/AddonLoader.ts";
import * as TruSphereGateway from "./bots/TruSphereGateway.ts";
import * as MilestoneHub from "./milestones/MilestoneHub.ts";
import * as OrchestrationMilestones from "./milestones/OrchestrationMilestones.ts";
// Effect wraps this raw Node HTTP server after its startup and write-error guards attach.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import * as ClickFinder from "./desktopControl/ClickFinder.ts";
import * as DesktopControl from "./desktopControl/DesktopControl.ts";
import * as TandemSession from "./desktopControl/TandemSession.ts";
import * as TandemTaskLedger from "./desktopControl/TandemTaskLedger.ts";
import * as TruSphereVoiceClient from "./desktopControl/TruSphereVoiceClient.ts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "./background/HostPowerMonitor.ts";
import * as KeepAwake from "./background/KeepAwake.ts";
import * as HostTimeZone from "./scheduling/HostTimeZone.ts";
import * as ServerConfig from "./config.ts";
import { withRootRequestSpans, withUntracedRequests } from "./http.ts";
import * as ServerHttp from "./http.ts";
import {
  exemptLongUploadsFromRequestTimeout,
  guardHttpResponseWriteErrors,
  keepIdleConnections,
  rejectRequestsUntilServing,
} from "./httpResponseErrorGuard.ts";
import { claimLoopback, needsLoopbackClaim } from "./loopbackClaim.ts";
import * as Ws from "./ws.ts";
import * as AgentScopeLive from "./process/agentScope.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as AsarSafeFileSystem from "./AsarSafeFileSystem.ts";
import * as ProcessLauncher from "./process/ProcessLauncher.ts";
import * as SpawnWorker from "./process/SpawnWorker.ts";
import * as WatchWorker from "./process/WatchWorker.ts";
import * as NodePtyAdapter from "./terminal/NodePtyAdapter.ts";
import * as PullRequestHttp from "./pullRequest/http.ts";
import * as PreviewHttp from "./preview/http.ts";
import * as ThreadBrowser from "./preview/ThreadBrowser.ts";
import * as SpeechCleanupTagger from "./speech/cleanup/CleanupTagger.ts";
import * as DesignCatalogService from "./designCatalog/DesignCatalogService.ts";
import * as StudioAutomationBroker from "./studio/StudioAutomationBroker.ts";
import * as StudioBundles from "./studio/StudioBundles.ts";
import * as StudioPacks from "./studio/StudioPacks.ts";
import * as StudioFigcraftSession from "./studio/StudioFigcraftSession.ts";
import * as ProblemReportService from "./problemReports/ProblemReportService.ts";
import * as StudioHttp from "./studio/StudioHttp.ts";
import * as SpeechModelStore from "./speech/SpeechModelStore.ts";
import * as LocalSpeechSynthesis from "./speech/LocalSpeechSynthesis.ts";
import * as MathSpeech from "./speech/MathSpeech.ts";
import * as SpeechAligner from "./speech/SpeechAligner.ts";
import * as SpeechService from "./speech/SpeechService.ts";
import * as CloudSpeech from "./speech/CloudSpeech.ts";
import { speechHttpApiLayer } from "./speech/http.ts";
import * as OpenRouterSignIn from "./speech/OpenRouterSignIn.ts";
import { speechStreamRouteLayer } from "./speech/stream.ts";
import * as SpeechSynthesisStreams from "./speech/synthesisStreams.ts";
import * as PullRequestProviderRegistry from "./pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as TeamRelay from "./teamRelay/TeamRelay.ts";
import * as TeamRelayHttp from "./teamRelay/http.ts";
import * as TailscaleIdentityAuth from "./auth/TailscaleIdentityAuth.ts";
import * as SharedUserSubscriptionService from "./provider/SharedUserSubscriptionService.ts";
import * as FactorySubscriptionPool from "./provider/FactorySubscriptionPool.ts";
import * as TeamRelayBots from "./teamRelay/TeamRelayBots.ts";
import * as SlackBots from "./slack/SlackBots.ts";
import * as BotSafety from "./bots/BotSafety.ts";
import * as BotConfigChanges from "./bots/BotConfigChanges.ts";
import * as BotSecretRequests from "./bots/BotSecretRequests.ts";
import * as BotSecretUse from "./bots/BotSecretUse.ts";
import * as BotBundles from "./bots/BotBundles.ts";
import * as RoutineEventRouter from "./routineTriggers/RoutineEventRouter.ts";
import * as TeamRelayChat from "./teamRelay/TeamRelayChat.ts";
import * as TeamRelayConnect from "./teamRelay/TeamRelayConnect.ts";
import * as TeamRelayPeople from "./teamRelay/TeamRelayPeople.ts";
import * as PingHuddle from "./teamRelay/ping/PingHuddle.ts";
import * as PingLinkPreviews from "./teamRelay/ping/PingLinkPreviews.ts";
import * as PingWebhooks from "./teamRelay/ping/PingWebhooks.ts";
import * as PingPresence from "./teamRelay/ping/PingPresence.ts";
import * as PingState from "./teamRelay/ping/PingState.ts";
import * as PingSummaries from "./teamRelay/ping/PingSummaries.ts";
import * as PingFiles from "./teamRelay/ping/PingFiles.ts";
import * as PingFilesHttp from "./teamRelay/ping/PingFilesHttp.ts";
import * as PingPins from "./teamRelay/ping/PingPins.ts";
import * as TeamRelayHost from "./teamRelay/TeamRelayHost.ts";
import * as TeamRelayThreadInvites from "./teamRelay/TeamRelayThreadInvites.ts";
import * as TeamRelayTunnel from "./teamRelay/TeamRelayTunnel.ts";
import * as TeamRelaySocket from "./teamRelay/TeamRelaySocket.ts";
import * as IssueTrackerBindings from "./persistence/IssueTrackerBindings.ts";
import * as IssueTrackerRegistry from "./issue/IssueTrackerRegistry.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as PullRequestFilesViewed from "./persistence/PullRequestFilesViewed.ts";
import * as PullRequestReviewGuides from "./persistence/PullRequestReviewGuides.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as TandemTelemetry from "./telemetry/TandemTelemetry.ts";
import * as DelegatedTaskAnalytics from "./telemetry/DelegatedTaskAnalytics.ts";
import * as ProviderUsageAnalytics from "./telemetry/ProviderUsageAnalytics.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as ResetCreditCoordinator from "./provider/resetCreditCoordinator.ts";
import * as EventNdjsonLogger from "./provider/EventNdjsonLogger.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@t3tools/provider-opencode/server/OpenCodeServerLedger";
import * as ProviderHostLive from "./provider/ProviderHostLive.ts";
import * as ProviderAutoUpdate from "./provider/ProviderAutoUpdate.ts";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as CheckpointStore from "./checkpointing/CheckpointStore.ts";
import * as SourceControlBuiltInDrivers from "./sourceControl/builtInDrivers.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import { sourceControlDefinitions } from "./sourceControl/sourceControlDefinitions.ts";
import * as TextGeneration from "./textGeneration/TextGeneration.ts";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as SecretResolver from "./secrets/SecretResolver.ts";
import * as ProviderInstanceRegistryHydration from "./provider/ProviderInstanceRegistryHydration.ts";
import * as ProviderHostPathWatcher from "./provider/ProviderHostPathWatcher.ts";
import * as ProjectSettingsOverrideSweep from "./provider/ProjectSettingsOverrideSweep.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as LaunchNotices from "./mcp/LaunchNotices.ts";
import * as McpHttpServer from "./mcp/McpHttpServer.ts";
import * as PeerForwarding from "./peer/PeerForwarding.ts";
import * as RemoteDelegation from "./peer/RemoteDelegation.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as PeerClientPairingHttp from "./peer/http.ts";
import * as PeerLinkRequests from "./peer/PeerLinkRequests.ts";
import * as HandoffGit from "./peer/handoff/HandoffGit.ts";
import * as HandoffImport from "./peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "./peer/handoff/ThreadHandoff.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as PeerMcpClient from "./peer/PeerMcpClient.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as McpSessionRegistry from "./mcp/McpSessionRegistry.ts";
import * as McpClientOAuth from "./mcp/McpClientOAuth.ts";
import * as CommandRelay from "./mcp/CommandRelay.ts";
import * as McpGateway from "./mcp/McpGateway.ts";
import * as AgentMcpServers from "./mcp/AgentMcpServers.ts";
import * as McpServerIcons from "./mcp/McpServerIcons.ts";
import * as McpSignInNotices from "./mcp/McpSignInNotices.ts";
import * as McpGatewayHttp from "./mcp/McpGatewayHttp.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DeviceHubProxy from "./device/DeviceHubProxy.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as PreviewTunnel from "./preview/PreviewTunnel.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as PreviewAgentActivity from "./preview/PreviewAgentActivity.ts";
import * as DesktopBrowserChannel from "./preview/DesktopBrowserChannel.ts";
import * as ServerBrowserStream from "./preview/ServerBrowserStream.ts";
import * as PreviewBrowser from "./preview/PreviewBrowser.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as GitManager from "./git/GitManager.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as HomeWidgets from "./homeWidgets.ts";
import * as Keybindings from "./keybindings.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerOwnership from "./serverOwnership.ts";
import * as AgentAwarenessRelay from "./relay/AgentAwarenessRelay.ts";
import { hasCloudPublicConfig } from "./cloud/publicConfig.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ManagedLimits from "./policy/managedLimits.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as NativeAppIconResolver from "./assets/NativeAppIconResolver.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as VendorCliInstallation from "./provider/VendorCliInstallation.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as ProviderInstallationGate from "./provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapterRegistry from "./orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as ProviderUsageLimitsIngestion from "./provider/ProviderUsageLimitsIngestion.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as T3ProjectFileLoader from "./project/T3ProjectFileLoader.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
import * as LayoutCommandApprovals from "./workspace/LayoutCommandApprovals.ts";
import * as LayoutCommandApprovalWrites from "./workspace/LayoutCommandApprovalWrites.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import * as TaskFolderStore from "./workspace/TaskFolderStore.ts";
import * as KnownWorkspaces from "./workspace/KnownWorkspaces.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsAutomaticFetchInterval from "./vcs/VcsAutomaticFetchInterval.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as PullRequestReadCache from "./pullRequest/PullRequestReadCache.ts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as Observability from "./observability/Observability.ts";
import * as HeapSnapshot from "./observability/HeapSnapshot.ts";
import * as EventLoopMonitor from "./observability/EventLoopMonitor.ts";
import * as HealthTelemetry from "./telemetry/HealthTelemetry.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as PrivateNetworkListener from "./environment/PrivateNetworkListener.ts";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as AuthHttp from "./auth/http.ts";
import * as ReplayMarkers from "./auth/replayMarkers.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as CodexManagedTokenBroker from "./provider/CodexManagedTokenBroker.ts";
import * as WebhookRoute from "./scheduledTasks/webhookRoute.ts";
import * as RelayDeliveryProof from "./scheduledTasks/RelayDeliveryProof.ts";
import * as HeldHooksWaker from "./relay/HeldHooksWaker.ts";
import * as McpOAuth from "./auth/McpOAuth.ts";
import * as McpOAuthHttp from "./auth/mcpOAuthHttp.ts";
import {
  relayHookBaseUrl,
  ScheduledTaskWebhookOrigin,
} from "./scheduledTasks/ScheduledTaskService.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  decodeRuntimeConfig,
  RELAY_URL_SECRET,
} from "./cloud/config.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as EnvironmentAuthPolicy from "./auth/EnvironmentAuthPolicy.ts";
import * as CloudHttp from "./cloud/http.ts";
import * as GuestHttp from "./guest/http.ts";
import * as LinkThreadHttp from "./peer/linkThreadHttp.ts";
import * as CloudLink from "./cloud/CloudLink.ts";
import * as HostEnrollment from "./cloud/HostEnrollment.ts";
import * as ConnectReachability from "./cloud/ConnectReachability.ts";
import { pendingServiceUpdateExists } from "./cloud/updateHandoff.ts";
import * as RelayTracing from "./cloud/relayTracing.ts";
import * as AccountSignIn from "./cloud/AccountSignIn.ts";
import * as CloudConnectRenewal from "./cloud/ConnectRenewal.ts";
import * as CloudManagedEndpointRuntime from "./cloud/ManagedEndpointRuntime.ts";
import * as RelayClientLedger from "./cloud/RelayClientLedger.ts";
import {
  MANAGED_TUNNEL_FIRST_REGISTRATION_JITTER,
  makeManagedTunnelRecovery,
  managedTunnelStartupAction,
  retryDesiredLinkReconcile,
  retryManagedTunnelRegistration,
  watchManagedTunnelOrigin,
} from "./cloud/managedTunnelStartup.ts";
import * as CloudCliTokenManager from "./cloud/CliTokenManager.ts";
import * as CloudCliState from "./cloud/CliState.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as DesktopAppUpdate from "./desktopUpdate/DesktopAppUpdate.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as HistoryReads from "./diagnostics/HistoryReads.ts";
import * as HeavyRunQueue from "./resourceTelemetry/heavyRuns/HeavyRunQueue.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as MemoryMonitor from "./resourceTelemetry/memoryMonitor/MemoryMonitor.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as DesktopTelemetryReceiver from "./resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as NativeTelemetryClient from "./resourceTelemetry/NativeTelemetryClient.ts";
import * as ResourceAttribution from "./resourceTelemetry/ResourceAttribution.ts";
import * as ResourceMonitorBinary from "./resourceTelemetry/ResourceMonitorBinary.ts";
import * as ProcessGroupMetrics from "./resourceTelemetry/ProcessGroupMetrics.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as AntigravityUsage from "./provider/Drivers/AntigravityUsage.ts";
import * as MuseUsageHome from "@t3tools/provider-muse/server/MuseUsageHome";
import * as CursorAccountReader from "@t3tools/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import * as UsageService from "./usage/UsageService.ts";
import * as WrappedService from "./wrapped/WrappedService.ts";
import * as CodexUsageHistory from "./usage/CodexUsageHistory.ts";
import * as RuntimeLayer from "./orchestration-v2/runtimeLayer.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as WorkflowForge from "./workflows/WorkflowForge.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ThreadSettlementService from "./orchestration-v2/ThreadSettlementService.ts";
import * as IdleCompactionService from "./orchestration-v2/IdleCompactionService.ts";
import { OrchestratorV2 } from "./orchestration-v2/Orchestrator.ts";
import * as BackgroundCompactionService from "./orchestration-v2/BackgroundCompactionService.ts";
import * as ThreadPullRequestService from "./orchestration-v2/ThreadPullRequestService.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as RunFinalizationService from "./orchestration-v2/RunFinalizationService.ts";
import * as ProjectionMaintenance from "./orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStoreV2 from "./orchestration-v2/ProjectionStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makePersistedServerRuntimeState } from "./serverRuntimeState.ts";
import { closeNonPrivateNetworkConnections, loopbackUrlHostForAddress } from "./startupAccess.ts";
import * as OrchestrationHttp from "./orchestration-v2/http.ts";
import * as ProjectHttp from "./project/http.ts";
import * as NetService from "@t3tools/shared/Net";
import * as RelayClient from "@t3tools/shared/relayClient";
import { manageTailscaleServe } from "@t3tools/tailscale";
import * as ServerActivation from "./serverActivation.ts";

// Escaped MCP handoff provenance can exceed find-my-way's 100-character segment default.
const HTTP_ROUTER_CONFIG = {
  maxParamLength: 512,
} as const;

// Skip Effect's default 20 s grace; WebSocket scope finalizers already close connections gracefully.
const HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS = 0;
const layerResourceAttribution = ResourceAttribution.layer;
const layerApplicationObservability = Observability.layer.pipe(
  Layer.provideMerge(layerResourceAttribution),
);

// Share rotation state so driver loggers cannot race.
const layerProviderEventLoggers = Layer.effect(
  ProviderEventLoggers.ProviderEventLoggers,
  Effect.gen(function* () {
    const { providerEventLogPath } = yield* ServerConfig.ServerConfig;
    const attribution = yield* ResourceAttribution.ResourceAttribution;
    const store = yield* EventNdjsonLogger.makeEventNdjsonLogStore(providerEventLogPath, {
      attribution,
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(error.message, { error }).pipe(
          Effect.annotateLogs({ scope: "provider-observability" }),
          Effect.as(undefined),
        ),
      ),
    );
    if (!store) return ProviderEventLoggers.NoOpProviderEventLoggers;
    yield* Effect.addFinalizer(() => store.close());
    return { native: store.logger("native"), canonical: store.logger("canonical") };
  }),
);

const layerPtyAdapter = NodePtyAdapter.layer;

const layerServerSettings = ServerSettings.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provideMerge(ManagedPolicy.layer),
  Layer.provideMerge(SqlitePersistence.layerConfig),
);

const layerNativeTelemetry = NativeTelemetryClient.layer.pipe(
  Layer.provide(ResourceMonitorBinary.layer),
);
const layerDesktopTelemetryReceiver = DesktopTelemetryReceiver.layer.pipe(
  Layer.provideMerge(layerServerSettings),
);

// The launcher reads the receiver optionally, so the dependency has to be provided by hand.
const layerExternalLauncher = ExternalLauncher.layer.pipe(
  Layer.provide(layerDesktopTelemetryReceiver),
);

const layerResourceTelemetry = ResourceTelemetry.layer.pipe(
  Layer.provideMerge(layerNativeTelemetry),
  Layer.provideMerge(layerDesktopTelemetryReceiver),
);

const layerHostPowerMonitor = HostPowerMonitor.layer.pipe(
  Layer.provide(layerDesktopTelemetryReceiver),
);

// A fresh receiver layer would open a second reader on the desktop telemetry fd.
const layerDesktopAppUpdate = DesktopAppUpdate.layer.pipe(
  Layer.provide(layerDesktopTelemetryReceiver),
);

const layerBackground = BackgroundPolicy.layer.pipe(
  Layer.provide(layerHostPowerMonitor),
  Layer.provideMerge(layerServerSettings),
);

const layerUsage = UsageService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      AntigravityUsage.layer,
      MuseUsageHome.layer,
      CodexUsageHistory.layer,
      CursorUsageAccounts.layer.pipe(Layer.provide(CursorAccountReader.layer)),
    ).pipe(Layer.provide(ProviderHostLive.layer.pipe(Layer.provide(ServerSecretStore.layer)))),
  ),
  Layer.provide(layerServerSettings),
);

const layerResourceDiagnostics = Layer.mergeAll(
  HostResources.layer.pipe(Layer.provide(layerNativeTelemetry)),
  layerResourceTelemetry,
  ProcessDiagnostics.layer.pipe(Layer.provide(layerResourceTelemetry)),
  ProcessResourceMonitor.layer.pipe(Layer.provide(layerResourceTelemetry)),
  ProcessGroupMetrics.layer.pipe(Layer.provide(layerResourceTelemetry)),
);

const layerRelayClient = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const policy = yield* ManagedPolicy.ManagedPolicy;
    const layerCloudflared = RelayClient.layerCloudflared({ baseDir: config.baseDir });
    if (ManagedLimits.allowsConnect(policy)) return layerCloudflared;
    // The connector only carries T3 Connect, so a policy without Connect never installs one.
    const refused = Effect.fn("RelayClient.installRefusedByPolicy")(function* () {
      return yield* new RelayClient.RelayClientInstallError({
        reason: "managed_by_policy",
        message: ManagedLimits.refuseConnect(policy).message,
      });
    });
    return Layer.effect(
      RelayClient.RelayClient,
      Effect.gen(function* () {
        const relayClient = yield* RelayClient.RelayClient;
        return RelayClient.RelayClient.of({
          ...relayClient,
          install: refused(),
          installWithProgress: refused,
        });
      }),
    ).pipe(Layer.provide(layerCloudflared));
  }),
).pipe(Layer.provide(ManagedPolicy.layer));

// NodeServices and NodeHttpServer each output Node's own spawner and file system, so each is
// followed by these.
const layerFileSystem = WatchWorker.layer.pipe(
  Layer.provide(AsarSafeFileSystem.layer),
  Layer.provide(NodeServices.layer),
);

const layerHttpServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const migrationProgress = yield* DatabaseMigrationProgress.DatabaseMigrationProgress;
    // Before binding: a host the policy does not allow must never listen, not even briefly.
    const policy = yield* ManagedPolicy.ManagedPolicy;
    const bindHost = yield* ManagedLimits.checkServerReachability(policy, {
      authPolicy: EnvironmentAuthPolicy.resolveServerAuthPolicy(config),
      host: config.host,
      tailscaleServeEnabled: config.tailscaleServeEnabled,
      privateNetworkOnly: config.privateNetworkOnly,
    });
    yield* ManagedLimits.closeTailscaleServeTo(policy, { host: bindHost, port: config.port });
    const runSync = Effect.runSyncWith(yield* Effect.context<never>());
    let httpServer: NodeHttp.Server | undefined;
    const layerListen = NodeHttpServer.layer(
      () => {
        const server = rejectRequestsUntilServing(
          exemptLongUploadsFromRequestTimeout(
            keepIdleConnections(guardHttpResponseWriteErrors(NodeHttp.createServer())),
          ),
          () => Ref.getUnsafe(migrationProgress.current),
        );
        if (config.privateNetworkOnly) {
          runSync(closeNonPrivateNetworkConnections(server));
        }
        httpServer = server;
        return server;
      },
      {
        host: bindHost,
        port: config.port,
        gracefulShutdownTimeout: HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS,
        // Context takeover stays enabled (ws default) so the compression
        // window is shared across frames — that also makes small frames cheap
        // to compress, so no size threshold is set (ws only honors
        // `threshold` when context takeover is disabled).
        websocket: { perMessageDeflate: true },
      },
    );
    const layerServe = needsLoopbackClaim(yield* HostProcess.Platform, bindHost)
      ? Layer.effectDiscard(Effect.suspend(() => claimLoopback(httpServer!))).pipe(
          Layer.provideMerge(layerListen),
        )
      : layerListen;
    return PrivateNetworkListener.layer(() => httpServer!).pipe(
      Layer.provideMerge(layerServe),
      Layer.merge(SpawnWorker.layerServer),
      Layer.merge(layerFileSystem),
    );
  }),
).pipe(
  Layer.provide(ManagedPolicy.layer),
  // NodeHttpServer.layer also outputs NodeServices, whose spawner would shadow the wrapped one.
  (layer) => ProcessLauncher.layerServer.pipe(Layer.provideMerge(layer)),
);

const layerPlatformServices = DocumentText.layer.pipe(
  Layer.provideMerge(ProcessLauncher.layerServer),
  Layer.provideMerge(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, SpawnWorker.layerServer, layerFileSystem),
  ),
);

const layerPersistence = Layer.empty.pipe(Layer.provideMerge(SqlitePersistence.layerConfig));

const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer));

const layerSourceControlProviderRegistry = SourceControlProviderRegistry.layer.pipe(
  Layer.provideMerge(SourceControlBuiltInDrivers.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
);

const layerRepositoryIdentityResolver = Layer.effect(
  RepositoryIdentityResolver.RepositoryIdentityResolver,
  Effect.gen(function* () {
    const registry = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
    return yield* RepositoryIdentityResolver.make({
      refine: Effect.fn(function* (identity: RepositoryIdentity) {
        const claimed = identity.provider !== undefined && identity.provider !== "unknown";
        for (const { kind } of sourceControlDefinitions.definitions) {
          // A host refines only identities it claimed or no host did, so others stay unloaded.
          if (claimed && kind !== identity.provider) continue;
          const provider = yield* registry.get(kind);
          if (provider.refineRepositoryIdentity === undefined) continue;
          const refined = yield* provider.refineRepositoryIdentity({
            identity,
            resolveContext: (input) =>
              registry.resolveHandle(input).pipe(Effect.map((handle) => handle.context)),
          });
          if (refined !== identity) return refined;
        }
        return identity;
      }),
    });
  }),
).pipe(Layer.provide(layerSourceControlProviderRegistry), Layer.provide(ProcessRunner.layer));

const layerPullRequestService = PullRequestService.layer.pipe(
  Layer.provide(PullRequestProviderRegistry.layer),
  Layer.provide(PullRequestFilesViewed.layer),
  Layer.provide(PullRequestReadCache.layer),
  Layer.provide(layerSourceControlProviderRegistry),
  Layer.provide(SourceControlRateLimit.layer),
);

// Both read the one registry, so a standalone tracker connected in Settings is the same
// instance the listing reads through.
const layerIssueService = Layer.merge(IssueService.layer, IssueTrackerConnections.layer).pipe(
  Layer.provide(Layer.merge(IssueTrackerRegistry.layer, IssueTrackerBindings.layer)),
);

// One instance serves MCP link calls and refreshes snapshots on thread events.
const layerThreadIssueService = ThreadIssueService.layer;

const layerGitManager = GitManager.layer.pipe(
  Layer.provide(Layer.merge(ProjectionStoreV2.layer, ProjectStore.layer)),
  Layer.provide(layerPullRequestService.pipe(Layer.provide(RuntimeLayer.layerProjectService))),
  Layer.provideMerge(RuntimeLayer.layerProjectSetupScriptRunner),
  Layer.provideMerge(WorktreeSetupTracker.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerSourceControlProviderRegistry),
  Layer.provideMerge(TextGeneration.layer.pipe(Layer.provide(layerSourceControlProviderRegistry))),
);

const layerGit = Layer.empty.pipe(
  Layer.provideMerge(layerGitManager),
  Layer.provideMerge(GitVcsDriver.layer),
);

const layerGitWorkflow = GitWorkflowService.layer.pipe(
  Layer.provideMerge(layerVcsDriverRegistry),
  Layer.provideMerge(layerGit),
);

const layerSourceControlRepositoryService = SourceControlRepositoryService.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerSourceControlProviderRegistry),
);

const layerProjectCloneTracker = ProjectCloneTracker.layer.pipe(
  Layer.provide(layerSourceControlRepositoryService),
);

const layerKnownWorkspaces = KnownWorkspaces.layer.pipe(
  Layer.provide(ProjectStore.layer),
  Layer.provide(GitVcsDriver.layer),
);

const layerReview = ReviewService.layer.pipe(
  Layer.provideMerge(layerKnownWorkspaces),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
);

const layerVcs = Layer.empty.pipe(
  Layer.provideMerge(VcsProjectConfig.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
  Layer.provideMerge(VcsProvisioningService.layer.pipe(Layer.provide(layerVcsDriverRegistry))),
  Layer.provideMerge(layerGitWorkflow),
  Layer.provideMerge(layerReview),
  Layer.provideMerge(layerSourceControlRepositoryService),
  Layer.provideMerge(
    SourceControlSignIn.layer.pipe(Layer.provide(layerSourceControlProviderRegistry)),
  ),
  Layer.provideMerge(layerProjectCloneTracker),
  Layer.provideMerge(
    VcsStatusBroadcaster.layer.pipe(
      Layer.provide(layerGitWorkflow),
      // The orchestration runtime also consumes the broadcaster (run
      // finalization), so the policy cannot read the store from the runtime's
      // output.
      Layer.provide(
        VcsStatusBroadcaster.layerAutoPullPolicy.pipe(Layer.provide(ProjectStore.layer)),
      ),
    ),
  ),
);

const layerCheckpointStore = CheckpointStore.layer.pipe(Layer.provide(layerVcsDriverRegistry));

const layerPortScanner = PortScanner.layer.pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provide(layerBackground),
);

const layerTerminal = TerminalManager.layer(
  ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap,
).pipe(
  Layer.provide(layerPtyAdapter),
  Layer.provide(layerPortScanner),
  Layer.provide(layerNativeTelemetry),
);

const layerPreview = Layer.empty.pipe(
  Layer.provideMerge(PreviewTunnel.layer),
  Layer.provideMerge(PreviewManager.layer),
  Layer.provideMerge(layerPortScanner),
);

const layerDevice = DeviceService.layer.pipe(
  Layer.provide(layerServerSettings),
  Layer.provide(ProcessRunner.layer),
  Layer.provide(NetService.layer),
);

const layerWorkspaceEntries = WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer));

const layerWorkspaceFileSystem = WorkspaceFileSystem.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(layerWorkspaceEntries),
  Layer.provide(layerKnownWorkspaces),
);

const layerWorkspace = Layer.mergeAll(
  WorkspacePaths.layer,
  layerWorkspaceEntries,
  layerWorkspaceFileSystem,
  WorkspaceFolders.layer.pipe(
    Layer.provide(Layer.mergeAll(ProjectStore.layer, TaskFolderStore.layer, GitVcsDriver.layer)),
  ),
);

const layerProjectFaviconResolver = ProjectFaviconResolver.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(T3ProjectFileLoader.layer),
);

const layerServerEnvironment = ServerEnvironment.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(layerServerSettings),
);

const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provideMerge(layerPersistence),
  Layer.provide(layerServerEnvironment),
  Layer.provide(ServerSecretStore.layer),
);

const layerCloudManagedEndpointRuntime = Layer.mergeAll(
  layerRelayClient,
  CloudManagedEndpointRuntime.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(layerRelayClient),
    Layer.provide(
      Layer.unwrap(
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          return RelayClientLedger.layer({ stateDir: config.stateDir });
        }),
      ),
    ),
  ),
);

const layerScheduledTaskWebhookOrigin = Layer.effect(
  ScheduledTaskWebhookOrigin,
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    return Effect.gen(function* () {
      const [relayUrl, tunnelConfig] = yield* Effect.all([
        secrets.get(RELAY_URL_SECRET),
        secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
      ]).pipe(Effect.orElseSucceed(() => [Option.none(), Option.none()] as const));
      if (Option.isNone(relayUrl) || Option.isNone(tunnelConfig)) {
        return { relayHookBaseUrl: null };
      }
      const config = decodeRuntimeConfig(new TextDecoder().decode(tunnelConfig.value));
      return {
        relayHookBaseUrl: relayHookBaseUrl({
          relayUrl: new TextDecoder().decode(relayUrl.value),
          tunnelName: Option.isSome(config) ? config.value.tunnelName : undefined,
        }),
      };
    });
  }),
);

const layerTaskFolders = TaskFolders.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      TaskFolderStore.layer,
      LayoutCommandApprovals.layer,
      ManagedPolicy.layer,
      ProjectStore.layer,
      ProjectionStoreV2.layer,
      VcsProcess.layer,
    ),
  ),
  Layer.provide(layerGitWorkflow),
);

const layerTruSphereCredential = KevBinding.layerSignedHttpCredential.pipe(
  Layer.provide(KevBinding.layerLive),
);

const layerTruSphereSignedHttp = SignedHttpClient.layerLive.pipe(
  Layer.provide(layerTruSphereCredential),
);

// Turn identity and sign-in share the relay that holds this environment's account binding.
const layerTeamRelay = TeamRelay.layer.pipe(
  Layer.provide(Layer.merge(KevBinding.layerLive, layerTruSphereSignedHttp)),
);

// The build's extension, signing its remote calls with the same binding.
const layerServerExtensionHost = ServerExtensionHost.layerLive(layerTruSphereCredential);

// Work feed tokens, fetched from TruSphere with the same binding.
const layerWorkUpdateToken = WorkUpdateToken.layer.pipe(Layer.provide(layerTruSphereSignedHttp));
const layerWorkUpdateTokenRoute = WorkUpdateToken.routeLayer.pipe(
  Layer.provide(layerWorkUpdateToken),
);

// The runtime add-on: downloaded with a Work feed token, verified, then installed in the host.
const layerAddonRoute = AddonLoader.routeLayer.pipe(
  Layer.provide(
    AddonLoader.layer.pipe(Layer.provide(Layer.merge(layerWorkUpdateToken, KevBinding.layerLive))),
  ),
);

// One instance: orchestration reads bot policies and answer grants from it, BotService writes them.
const layerBotThreads = BotThreads.layerWithProjections;
const layerBotSkills = BotSkills.layer.pipe(Layer.provide(layerBotThreads));
// Read where present: bots without a project get their own brain folder.
const layerBotsRuntime = BotRuntime.layerBots.pipe(
  Layer.provide(layerTeamRelay),
  Layer.provide(BotWorkspace.layer.pipe(Layer.provide(RuntimeLayer.layerProjectService))),
);

const layerOrchestrationV2Runtime = RuntimeLayer.layerProduction.pipe(
  Layer.provide(layerBotThreads),
  // Read where present: turn start and session preparation give bot turns their gateway.
  Layer.provide(BotGateway.layerLive),
  // Read where present: turn start gives a bot owner's turns their saved secrets, the session
  // their process environment, and every provider event passes its redaction.
  Layer.provide(BotSecretUse.layer),
  Layer.provide(layerTeamRelay),
  // Read where present: turn start loads a bot turn's accepted skills.
  Layer.provide(layerBotSkills),
  // Read where present: turn start tells a live bot thread when its standing instructions changed.
  Layer.provide(BotInstructions.layer),
  Layer.provide(
    WorkflowForge.layer.pipe(
      Layer.provide(layerIssueService),
      Layer.provide(layerPullRequestService),
      Layer.provide(RuntimeLayer.layerProjectService),
    ),
  ),
  Layer.provide(UsageLimitSources.layerResetFallback),
  Layer.provide(layerTaskFolders),
  Layer.provide(layerScheduledTaskWebhookOrigin),
  Layer.provide(ProviderUsageAnalytics.layer),
  Layer.provide(layerCheckpointStore),
  Layer.provide(layerGitWorkflow),
  Layer.provide(
    RunFinalizationService.layerObserver.pipe(
      Layer.provide(ProjectionStoreV2.layer),
      Layer.provide(layerPullRequestService),
      Layer.provide(RuntimeLayer.layerProjectService),
    ),
  ),
);

const layerOrchestrationApplication = Layer.merge(
  CheckpointDiffQuery.layer,
  NativeChildWorkQuery.layer,
).pipe(Layer.provideMerge(layerCheckpointStore), Layer.provideMerge(layerOrchestrationV2Runtime));

const layerThreadSettlementWorker = Layer.effectDiscard(
  ThreadSettlementService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(layerPullRequestService), Layer.provide(ProjectionStoreV2.layer));

const layerIdleCompactionWorker = Layer.effectDiscard(
  IdleCompactionService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(ProjectionStoreV2.layer));

const layerBackgroundCompactionWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const service = yield* BackgroundCompactionService.make;
    yield* service.start(orchestrator.streamReactorEvents("withTurnItems"));
  }),
).pipe(Layer.provide(ProjectionStoreV2.layer));

const layerThreadPullRequestWorker = Layer.effectDiscard(
  ThreadPullRequestService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(layerPullRequestService));

const layerProviderInstallationRefresh = Layer.effectDiscard(
  Effect.gen(function* () {
    const antigravity = yield* AntigravityInstallation.AntigravityInstallation;
    const codex = yield* CodexInstallation.CodexInstallation;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    yield* Stream.merge(
      antigravity.changes.pipe(
        Stream.changesWith((a, b) => a.installedVersion === b.installedVersion),
        Stream.drop(1),
      ),
      codex.changes.pipe(
        Stream.changesWith((a, b) => a.installedVersion === b.installedVersion),
        Stream.drop(1),
      ),
    ).pipe(
      Stream.runForEach((state) =>
        instances.listInstances.pipe(
          Effect.flatMap((entries) =>
            Effect.forEach(
              entries.filter((instance) => instance.driverKind === state.driver),
              (instance) => providers.refreshInstance(instance.instanceId),
              { discard: true },
            ),
          ),
        ),
      ),
      Effect.forkScoped,
    );
  }),
);

// The desktop app and the background service start the server again after it exits.
const layerServerRestart = Layer.effect(
  DatabaseStorage.ServerRestart,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
    // As in runServerCommand, only the desktop app passes a bootstrap token; `serve --mode desktop` by hand has no supervisor.
    const desktopLaunched = config.mode === "desktop" && config.desktopBootstrapToken !== undefined;
    if (!desktopLaunched && !launcher.managed) return null;
    // Stop as a SIGTERM would: runMain's listener interrupts the server, so its shutdown path runs.
    return Effect.sync(() => void process.emit("SIGTERM"));
  }),
);

const layerRuntimeCoreDependenciesBase = Layer.mergeAll(
  layerBotThreads,
  layerBotSkills,
  layerBotsRuntime,
  BotRuntime.layerDefaultBots.pipe(Layer.provide(Layer.merge(layerBotsRuntime, layerBotSkills))),
  AgentAwarenessRelay.layer,
  ProviderHostPathWatcher.layer.pipe(Layer.provide(layerDesktopTelemetryReceiver)),
  HeldHooksWaker.layer,
  HostTimeZone.layer,
  layerThreadSettlementWorker,
  layerIdleCompactionWorker,
  StorageCleanup.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectionStoreV2.layer,
        ThreadCommandExecutor.layer,
        RuntimeLayer.layerEventSink,
        IdAllocator.layer,
      ),
    ),
  ),
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provide(layerServerRestart),
  ),
  layerThreadPullRequestWorker,
  KeepAwake.layer,
  HeavyRunQueue.layer,
  DelegatedTaskAnalytics.layer,
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* PullRequestSyncReactor.PullRequestSyncReactor;
      yield* service.start();
    }),
  ).pipe(
    Layer.provideMerge(PullRequestSyncReactor.layer),
    Layer.provide(layerPullRequestService),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* PullRequestWatchReactor.PullRequestWatchReactor;
      yield* service.start();
    }),
  ).pipe(
    Layer.provide(PullRequestWatchReactor.layer),
    Layer.provide(AgentPullRequestEnds.layer),
    Layer.provide(layerPullRequestService),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      yield* service.start();
    }),
  ).pipe(Layer.provide(DelegatedTaskQuestionReactor.layer), Layer.provide(ProjectionStoreV2.layer)),
  Layer.effectDiscard(
    Effect.gen(function* () {
      yield* (yield* OrchestrationMilestones.OrchestrationMilestones).start();
    }),
  ).pipe(Layer.provide(OrchestrationMilestones.layer), Layer.provide(ProjectionStoreV2.layer)),
  ProviderUsageLimitsIngestion.layer,
  layerProviderInstallationRefresh,
  ProviderInstallation.layer,
  ReplayMarkers.layer,
  Layer.effectDiscard(ProjectSettingsOverrideSweep.sweep),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      // A removed or disabled server won't start again to report recovery.
      const changes = yield* settings.subscribeChanges;
      let previous = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
      yield* changes.pipe(
        Stream.runForEach((current) => {
          const before = previous;
          previous = current;
          return sessions.clearStartupFailures(({ name, definedBy, projectId }) => {
            if (definedBy === "agent") return isAgentMcpServerOff(current, name);
            if (before === undefined) return false;
            const config = (value: typeof current) =>
              projectId === null
                ? value.mcpServers[name]
                : value.projectSettingsOverrides[projectId]?.mcpServers?.[name];
            return JSON.stringify(config(before)) !== JSON.stringify(config(current));
          });
        }),
        Effect.forkScoped,
      );
    }),
  ),
).pipe(
  Layer.provideMerge(layerOrchestrationApplication),
  // One hub, which the feeders above and the workflow store inside the runtime publish to.
  Layer.provideMerge(MilestoneHub.layer),
  Layer.provideMerge(Layer.merge(layerTaskFolders, LayoutCommandApprovalWrites.layer)),
  Layer.provideMerge(RuntimeLayer.layerEventInfrastructure),
  // Settlement registers queued settle scripts in PendingSettleScripts; storage cleanup reads them.
  Layer.provideMerge(
    Layer.mergeAll(
      ProjectStore.layer,
      ThreadSearch.layer,
      PendingSettleScripts.layer,
      WrappedService.layer,
    ),
  ),
  Layer.provideMerge(SecretCheck.layer),
  Layer.provideMerge(SecretResolver.layer),
  // Above the settings it writes when a theme is applied.
  Layer.provideMerge(Layer.merge(EnvironmentTheme.layer, HomeWidgets.layer)),
  Layer.provideMerge(layerServerSettings),
  Layer.provideMerge(layerSourceControlProviderRegistry),
  Layer.provideMerge(layerGit),
  Layer.provideMerge(layerVcs),
  Layer.provideMerge(Layer.mergeAll(layerTerminal, layerPreview, layerDevice)),
  Layer.provideMerge(HistoryReads.layer.pipe(Layer.provideMerge(layerPersistence))),
  Layer.provideMerge(Layer.mergeAll(Keybindings.layer, UsageLimitSources.layer)),
  Layer.provideMerge(ProviderRegistry.layer),
  Layer.provideMerge(
    ProviderInstanceRegistryHydration.layer.pipe(
      Layer.provide(SqlitePersistence.layerConfig),
      Layer.provide(layerNativeTelemetry),
    ),
  ),
  // One gate for the server, below hydration so the Claude adapter sees it: layers memoize by
  // reference, so the runtime layer shares it.
  Layer.provideMerge(ProviderInstallationGate.layer),
  // Provider hydration builds the Claude runner, which reports agents to the same scanner the
  // terminal and preview layers share.
  Layer.provideMerge(layerPortScanner),
  Layer.provideMerge(
    Layer.mergeAll(
      AntigravityInstallation.AntigravityInstallation.layer.pipe(
        Layer.provide(layerServerSettings),
      ),
      CodexInstallation.CodexInstallation.layer,
      VendorCliInstallation.layer,
    ),
  ),
);

const layerRuntimeCoreDependencies = layerRuntimeCoreDependenciesBase.pipe(
  Layer.provideMerge(layerPtyAdapter),
  Layer.provideMerge(AcpRegistrySupport.layerFromHost.pipe(Layer.provide(ProviderHostLive.layer))),
  Layer.provideMerge(
    Layer.mergeAll(
      layerProviderEventLoggers,
      ModelManifest.layerModelCatalog.pipe(Layer.provideMerge(ModelManifest.layer)),
      ResetCreditCoordinator.layer,
      ProviderLatestVersions.layer,
      McpProviderSessions.layer,
      // One store: the Claude adapter checks team bots' write windows per call, BotService opens them.
      BotWriteWindows.layer,
    ),
  ),
  Layer.provideMerge(
    OpenCodeRuntime.layer.pipe(
      Layer.provide(
        Layer.unwrap(
          Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            return OpenCodeServerLedger.layer({ stateDir: config.stateDir });
          }),
        ),
      ),
    ),
  ),
  Layer.provideMerge(layerWorkspace),
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(Layer.mergeAll(NativeAppIconResolver.layer, layerProjectFaviconResolver)),
  Layer.provideMerge(layerRepositoryIdentityResolver),
  Layer.provideMerge(CodexManagedTokenBroker.layer),
  Layer.provideMerge(layerServerEnvironment),
  Layer.provideMerge(layerAuth),
  Layer.provideMerge(
    Layer.mergeAll(AssetSigner.layer, EnvironmentKeys.layer, WorkspacePreviewRevisions.layer),
  ),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      CloudCliTokenManager.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(layerExternalLauncher),
      ),
      layerCloudManagedEndpointRuntime,
    ),
  ),
);

const layerRuntimeDependencies = layerRuntimeCoreDependencies.pipe(
  // One Studio cache for its routes, its RPCs and its agent tools.
  Layer.provideMerge(StudioBundles.layer),
  Layer.provideMerge(StudioPacks.layer),
  // One design catalog cache for every thread's pattern tools.
  Layer.provideMerge(DesignCatalogService.layer),
  // One broker for the windows that host Studio and the agent tools that drive it.
  Layer.provideMerge(StudioAutomationBroker.layer),
  Layer.provideMerge(layerUsage),
  Layer.provideMerge(layerBackground),
  // The same layer the event sink uses; memoized, subscriptions and batch ranking share it.
  Layer.provideMerge(ThreadViewers.layer),
  Layer.provideMerge(layerResourceDiagnostics),
  Layer.provideMerge(TraceDiagnostics.layer),
  Layer.provideMerge(TriageService.layer.pipe(Layer.provide(GitVcsDriver.layer))),
  // Layers memoize by reference, so this is the same policy the settings layer reads.
  // The event loop monitor reports stalls to analytics, so it is built over it.
  Layer.provideMerge(
    Layer.merge(
      EventLoopMonitor.layer,
      // The receiver is the one the other layers share: a layer is built once per reference.
      HealthTelemetry.layer.pipe(Layer.provide(layerDesktopTelemetryReceiver)),
    ).pipe(
      Layer.provideMerge(
        // The secret store lets analytics read the linked account again after an opt-in.
        AnalyticsService.layer.pipe(
          Layer.provide(ManagedPolicy.layer),
          Layer.provide(layerServerSettings),
          Layer.provide(ServerSecretStore.layer),
        ),
      ),
    ),
  ),
  Layer.provideMerge(layerExternalLauncher),
  Layer.provideMerge(RemoteOpenTargets.layer.pipe(Layer.provide(ProcessRunner.layer))),
  Layer.provideMerge(
    DirectEndpoints.layer.pipe(
      Layer.provide(layerServerEnvironment),
      Layer.provide(layerCloudManagedEndpointRuntime.pipe(Layer.provide(ManagedPolicy.layer))),
    ),
  ),
  Layer.provideMerge(ServerLifecycleEvents.layer),
  // GitVcsDriver.layer is memoized and some of its build sites live outside this file, so the
  // fetch interval goes in context here, before the first build captures it.
  Layer.provideMerge(VcsAutomaticFetchInterval.layer.pipe(Layer.provide(layerServerSettings))),
  Layer.provide(NetService.layer),
);

const layerCommandReadiness = HttpRouter.middleware(
  (httpEffect) =>
    Effect.flatMap(ServerRuntimeStartup.ServerRuntimeStartup, (startup) =>
      startup.awaitCommandReady.pipe(Effect.orDie, Effect.andThen(httpEffect)),
    ),
  { global: true },
);

// Links to other environments, shared by clients (WebSocket) and agents (/mcp).
// Provided with ManagedPolicy and TeamRelay so WebSocket and other non-MCP paths enforce
// private-machine ownership on forwarded calls, thread streams, and client pairing.
export const layerPeerLinks = Layer.mergeAll(
  PeerForwarding.layer,
  PeerThreadRelay.layer,
  PeerClientPairing.layer,
).pipe(
  Layer.provide(Layer.merge(ManagedPolicy.layer, layerTeamRelay)),
  Layer.provideMerge(PeerMcpClient.layer),
  Layer.provideMerge(PeerLinks.layer),
);

const layerMakeRoutes = Layer.mergeAll(
  Layer.mergeAll(
    HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
      Layer.provide(
        AuthHttp.layer.pipe(
          Layer.provide(CloudConnectRenewal.layer.pipe(Layer.provide(AccountSignIn.layer))),
        ),
      ),
      Layer.provide(McpOAuthHttp.layer.pipe(Layer.provide(McpOAuth.layer))),
      Layer.provide(PeerClientPairingHttp.layer.pipe(Layer.provide(PeerClientPairing.layerIssuer))),
      Layer.provide(CloudHttp.layer),
      Layer.provide(OrchestrationHttp.layer),
      Layer.provide(PullRequestHttp.layer),
      Layer.provide(PreviewHttp.layer.pipe(Layer.provide(ThreadBrowser.layer))),
      Layer.provide(ProjectHttp.layer),
      Layer.provide(speechHttpApiLayer),
      Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
      Layer.provide(WebhookRoute.layer.pipe(Layer.provide(RelayDeliveryProof.layer))),
      Layer.provide(
        TeamRelayHttp.layer.pipe(
          Layer.provide(Layer.merge(TeamRelayConnect.layer, TailscaleIdentityAuth.layer)),
        ),
      ),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
      Layer.provide(ServerHttp.layerApiBodyLimit),
    ),
    ServerHttp.layerOtlpTracesProxyRoute,
    ServerHttp.layerDesktopReadinessProofRoute,
    layerWorkUpdateTokenRoute,
    layerAddonRoute,
    ServerHttp.layerAssetRoute,
    ServerHttp.layerAttachmentUploadRoute,
    PingFilesHttp.layerPingFileUploadRoute,
    PingFilesHttp.layerPingFileDownloadRoute,
    StudioHttp.layerStudioRoutes,
    GuestHttp.layer,
    LinkThreadHttp.layer,
    DeviceHubProxy.layer,
    ServerBrowserStream.routeLayer,
    PreviewTunnel.routeLayer,
    ServerHttp.layerStaticAndDevRoute,
    Ws.layer,
    speechStreamRouteLayer,
    SpeechSynthesisStreams.speechSynthesisAudioRouteLayer,
  ),
  McpGatewayHttp.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectionStoreV2.layer,
        McpSignInNotices.layer.pipe(
          Layer.provide(
            Layer.mergeAll(ProjectionStoreV2.layer, RuntimeLayer.layerEventSink, IdAllocator.layer),
          ),
        ),
      ),
    ),
  ),
  McpHttpServer.layer.pipe(
    Layer.provide(Layer.merge(ManagedPolicy.layer, layerTeamRelay)),
    Layer.provide(layerBotSkills),
    Layer.provide(BotThreads.layerWithProjections),
    Layer.provide(ProviderAdapterRegistry.layerFromProviderInstanceRegistry),
    Layer.provide(McpOAuth.layerMcpClientAuthenticator),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  // Follows delegated tasks running in linked environments, including after a restart.
  Layer.effectDiscard(
    RemoteDelegation.RemoteDelegation.pipe(Effect.flatMap((remote) => remote.start())),
  ),
  // Keeps shared Team Relay threads mirrored and their collaborators' actions heard.
  Layer.effectDiscard(TeamRelayHost.TeamRelayHost.pipe(Effect.flatMap((host) => host.start))),
  // Answers requests to join this person's shared threads from Messaging invites.
  Layer.effectDiscard(
    TeamRelayThreadInvites.TeamRelayThreadInvites.pipe(Effect.flatMap((invites) => invites.start)),
  ),
  BotRuntime.layerTeamRelayBotChannel,
  BotRuntime.layerRoutineChannels,
  // Runs moves that waited for a turn to end, and settles any a restart cut short.
  Layer.effectDiscard(
    ThreadHandoff.ThreadHandoff.pipe(Effect.flatMap((handoff) => handoff.start_())),
  ),
  // Shares the WebSocket's ProviderMaintenanceRunner, so its updates queue behind manual ones.
  ProviderAutoUpdate.layer,
).pipe(
  Layer.provide(
    PullRequestReviewGuideService.layer.pipe(Layer.provide(PullRequestReviewGuides.layer)),
  ),
  // delegate_task to a linked environment, from /mcp and the follower above, and what
  // t3_thread_launch owes its caller when the launch ends.
  Layer.provide(
    Layer.merge(
      RemoteDelegation.layer.pipe(Layer.provide(ProjectionStoreV2.layer)),
      LaunchNotices.layer,
    ),
  ),
  // Links agents ask for: shown in a thread from /mcp, answered over WebSocket.
  Layer.provide(PeerLinkRequests.layer),
  // Moving a thread to a linked environment, from Settings, menus and agents,
  // and applying one moved here (t3_thread_import).
  Layer.provide(
    Layer.merge(
      ThreadHandoff.layer.pipe(Layer.provide(ProjectionStoreV2.layer)),
      HandoffImport.layer,
    ).pipe(Layer.provideMerge(HandoffGit.layer)),
  ),
  // Share the service so HTTP/WS clients single-flight reads and invalidate each other's cached patches.
  Layer.provide(layerPullRequestService),
  Layer.provide(layerThreadIssueService),
  Layer.provide(layerIssueService),
  // Slack bots resolve askers through the relay host that the Team Relay layers provide. The
  // kill switch revokes Slack apps, so it sits on the Slack layer.
  Layer.provide(
    Layer.mergeAll(
      BotSafety.layer,
      // Its change notices go into the bot's thread, as sign-in notices do.
      BotConfigChanges.layer.pipe(
        Layer.provide(Layer.mergeAll(RuntimeLayer.layerEventSink, IdAllocator.layer)),
      ),
      BotSecretRequests.layer,
      // bot_secrets lists them; the same instance as turn start's, by layer memoization.
      BotSecretUse.layer,
      BotBundles.layer,
      // Reads the relay sign-in's email from the Team Relay layers below.
      TruSphereGateway.layerSweeping.pipe(Layer.provide(KevBinding.layerLive)),
      // Connects to TruSphere with the relay vouching for this server's key, and renews it.
      TeamRelay.layerRelayTrustRenewal,
      TeamRelayTunnel.layer,
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(SlackBots.layerLive, RoutineEventRouter.layer, RoutineImportService.layer),
      ),
      Layer.provideMerge(
        TeamRelayBots.layer.pipe(
          Layer.provideMerge(
            TeamRelayThreadInvites.layer.pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  Layer.mergeAll(
                    TeamRelayPeople.layerLive,
                    PingPresence.layer.pipe(Layer.provideMerge(PingState.layer)),
                    PingHuddle.layer,
                    PingLinkPreviews.layer,
                    PingSummaries.layer,
                    PingFiles.layer,
                    PingPins.layer,
                    PingWebhooks.layer,
                  ).pipe(Layer.provideMerge(TeamRelayChat.layer)),
                  TeamRelayHost.layer,
                  // FigCraft's sign-in, minted by TruSphere with the same binding.
                  StudioFigcraftSession.layerLive,
                  // Problem reports to TruSphere Work, signed with the same binding.
                  ProblemReportService.layerLive,
                ),
              ),
            ),
          ),
          Layer.provide(TeamRelaySocket.layer),
          // Sign-in also binds this server for Kev through TruSphere.
          Layer.provideMerge(layerTeamRelay),
        ),
      ),
    ),
  ),
  // The same activity instance RunExecutionService reports to, by layer memoization.
  Layer.provide(
    ServerBrowser.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          DesktopBrowserChannel.layer,
          PreviewAgentActivity.layer,
          ProjectionStoreV2.layer,
        ),
      ),
    ),
  ),
  Layer.provide(PreviewBrowser.layer),
  // Links to other environments, shared by clients (WebSocket) and agents (/mcp).
  Layer.provide(layerPeerLinks),
  // Grouped because `.pipe` is only typed up to 20 steps.
  Layer.provide(
    SpeechSynthesisStreams.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          SpeechService.layer.pipe(
            Layer.provide(layerServerSettings),
            Layer.provide(SpeechCleanupTagger.layer),
          ),
          SpeechAligner.layer.pipe(Layer.provideMerge(LocalSpeechSynthesis.layer)),
          MathSpeech.layer,
        ).pipe(Layer.provide(SpeechModelStore.layer)),
      ),
    ),
  ),
  Layer.provide(
    OpenRouterSignIn.layer.pipe(
      Layer.provideMerge(CloudSpeech.layer.pipe(Layer.provide(SecretResolver.layer))),
    ),
  ),
  Layer.provide(layerServerExtensionHost.pipe(Layer.provideMerge(layerServerSettings))),
  Layer.provide(PreviewAutomationBroker.layer.pipe(Layer.provide(ProjectionStoreV2.layer))),
  Layer.provide(
    ServerSelfUpdate.layer.pipe(
      Layer.provide(layerDesktopAppUpdate),
      Layer.provide(ServerSecretStore.layer),
      Layer.provideMerge(ServerSelfUpdate.layerRefusedUpdates),
    ),
  ),
  Layer.provide(
    Layer.mergeAll(
      ProviderMaintenanceRunner.layer,
      SharedUserSubscriptionService.layer,
      FactorySubscriptionPool.layer,
    ),
  ),
  Layer.provide(layerCommandReadiness),
  Layer.provide(ServerHttp.layerBrowserApiCors),
  Layer.provide(ServerHttp.layerHttpCompression),
);

/** `serverStartup.ts` provides the ownership and prepares the environment these services copy. */
export const layerApplication = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const ownership = yield* ServerOwnership.ServerOwnership;
    const activation = yield* Deferred.make<void>();
    const awaitActivation = Deferred.await(activation);
    const layerActivation = Layer.succeed(ServerActivation.ServerActivation, awaitActivation);
    const runtimeStateParked = yield* Deferred.make<void>();
    const tailscaleParked = yield* Deferred.make<void>();
    const tailscaleServePublished = yield* Deferred.make<boolean>();
    const cloudLinkParked = yield* Deferred.make<void>();
    const routesReady = yield* Deferred.make<void>();
    const layerLauncher = ServiceLauncherClient.layer;

    const layerHttpListening = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* HttpServer.HttpServer;
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening;
      }),
    );
    const layerDesktopReadySignal = Layer.effectDiscard(
      Effect.gen(function* () {
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        const receiver = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
        yield* startup.awaitCommandReady.pipe(
          Effect.andThen(receiver.announceServerReady),
          Effect.ignore,
          Effect.forkScoped,
        );
      }),
    );
    const layerRuntimeState = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* Deferred.succeed(runtimeStateParked, undefined).pipe(Effect.orDie);
        yield* awaitActivation;
        const server = yield* HttpServer.HttpServer;
        const address = server.address;
        if (typeof address === "string" || !("port" in address)) {
          return;
        }

        const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
        const state = yield* makePersistedServerRuntimeState({
          config,
          port: address.port,
          serviceManaged: launcher.managed,
          managedPolicy: yield* ManagedPolicy.loadedPolicy(yield* ManagedPolicy.ManagedPolicy),
        });
        // A failed write must stay eligible for the next identical reachability check.
        let published: typeof state | undefined;
        const publish = Effect.fn("Server.publishRuntimeState")(
          function* (next: typeof state) {
            if (Equal.equals(published, next)) return;
            yield* ownership.publish(next);
            published = next;
          },
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to persist server runtime state", { cause }),
          ),
        );
        yield* publish(state);

        // The CLI can read this machine's public address without creating a client session.
        const reachability = yield* ConnectReachability.ConnectReachability;
        yield* reachability.tunnelChanges.pipe(
          Stream.runForEach((connectTunnel) =>
            publish(connectTunnel ? { ...state, connectTunnel } : state),
          ),
          Effect.forkScoped,
        );
      }),
    );
    const layerTailscaleServe = config.tailscaleServeEnabled
      ? Layer.effectDiscard(
          Effect.gen(function* () {
            yield* Deferred.succeed(tailscaleParked, undefined).pipe(Effect.orDie);
            yield* awaitActivation;
            yield* Effect.gen(function* () {
              const server = yield* HttpServer.HttpServer;
              const address = server.address;
              if (typeof address === "string" || !("port" in address)) {
                return false;
              }
              return yield* manageTailscaleServe({
                localPort: address.port,
                servePort: config.tailscaleServePort,
                localHost: loopbackUrlHostForAddress(address),
              });
            }).pipe(
              Effect.onExit((exit) =>
                Deferred.succeed(tailscaleServePublished, Exit.isSuccess(exit) && exit.value),
              ),
            );
          }),
        ).pipe(Layer.provide(NetService.layer))
      : Layer.empty;
    const layerCloudDesiredLinkReconcile = Layer.effectDiscard(
      Effect.gen(function* () {
        const cloudLink = yield* CloudLink.CloudLink;
        // CloudLink unlinks on startup when the policy turns Connect off; nothing to restore.
        if (!ManagedLimits.allowsConnect(yield* ManagedPolicy.ManagedPolicy)) {
          yield* Deferred.succeed(cloudLinkParked, undefined).pipe(Effect.orDie);
          return;
        }
        const releaseManagedTunnel = cloudLink.releaseManagedTunnelOnShutdown().pipe(
          Effect.timeout("10 seconds"),
          Effect.tap((released) =>
            released ? Effect.logInfo("Released the managed tunnel on shutdown") : Effect.void,
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "Failed to release the managed tunnel on shutdown; the next link reuses it",
              { errors: Cause.prettyErrors(cause).map((error) => error.message) },
            ),
          ),
          Effect.asVoid,
        );
        // Trials own cleanup immediately after the old server exits, retaining tunnels for commit/rollback unless explicitly stopped.
        // Other runtimes wait for activation so failed standbys cannot tear down active tunnels.
        const cleanupBeforeActivation = yield* pendingServiceUpdateExists;
        if (cleanupBeforeActivation) {
          yield* Effect.addFinalizer(() => releaseManagedTunnel);
        }
        yield* ServerActivation.forkParked(
          Effect.gen(function* () {
            if (!cleanupBeforeActivation) {
              yield* Effect.addFinalizer(() => releaseManagedTunnel);
            }
            const server = yield* HttpServer.HttpServer;
            const address = server.address;
            if (typeof address === "string" || !("port" in address)) return;
            const localOrigin = `http://${loopbackUrlHostForAddress(address)}:${address.port}`;
            const endpointRuntime = yield* CloudManagedEndpointRuntime.CloudManagedEndpointRuntime;
            const runManagedTunnelRecovery = yield* makeManagedTunnelRecovery({
              recover: (config, context) =>
                cloudLink.recoverManagedTunnel(localOrigin, config, {
                  retryRuntimeFailures: true,
                  ...context,
                }),
              isRetryable: (error) =>
                CloudLink.shouldRetryCloudLink(error) &&
                error._tag !== "CloudLinkEndpointUnavailableError",
            });
            const recoverManagedTunnel = (
              request: CloudManagedEndpointRuntime.CloudManagedEndpointRecoveryRequest,
            ) =>
              runManagedTunnelRecovery(request.config, request).pipe(
                Effect.tap((recovered) =>
                  recovered ? Effect.logInfo("T3 Connect managed tunnel recovered") : Effect.void,
                ),
                Effect.catchCause((cause) =>
                  Cause.hasInterrupts(cause)
                    ? Effect.interrupt
                    : Effect.logWarning("Failed to recover the T3 Connect managed tunnel", {
                        cause,
                      }),
                ),
              );
            yield* endpointRuntime.recoveryRequests.pipe(
              Stream.runForEach(recoverManagedTunnel),
              Effect.forkScoped,
            );
            yield* watchManagedTunnelOrigin({
              localOrigin,
              readIngressOrigin: endpointRuntime.inspectConnector.pipe(
                Effect.map((connector) => connector?.origin ?? null),
              ),
              // Like startup, a publish-only link never routes the tunnel to this host.
              register: CloudCliState.readCliDesiredLinkMode.pipe(
                Effect.flatMap((mode) =>
                  mode === "publish_only"
                    ? Effect.void
                    : cloudLink
                        .registerManagedTunnelRecovery(localOrigin)
                        .pipe(
                          Effect.flatMap((registration) =>
                            registration.status === "recovery_required"
                              ? endpointRuntime.requestRecovery(registration.config)
                              : Effect.void,
                          ),
                        ),
                ),
              ),
            }).pipe(Effect.forkScoped);
            const wantsCliLink = hasCloudPublicConfig
              ? yield* CloudCliState.readCliDesiredCloudLink.pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("Failed to read the desired T3 Connect link", { cause }).pipe(
                      Effect.as(false),
                    ),
                  ),
                )
              : false;
            // Recover reads so this fiber still registers and consumes recovery requests.
            const desiredCliLinkMode = wantsCliLink
              ? yield* CloudCliState.readCliDesiredLinkMode.pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("Failed to read the desired T3 Connect link mode", {
                      cause,
                    }).pipe(Effect.as("managed" as const)),
                  ),
                )
              : null;
            const startConfirmedManagedTunnel = cloudLink
              .startManagedTunnelIfOriginConfirmed(localOrigin)
              .pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Failed to start the confirmed T3 Connect tunnel", {
                    cause,
                  }).pipe(Effect.as(false)),
                ),
              );
            // Publish-only links must not expose the host through old managed configs.
            const startedConfirmed =
              desiredCliLinkMode === "publish_only" ? false : yield* startConfirmedManagedTunnel;
            const registerManagedTunnel = retryManagedTunnelRegistration(
              cloudLink.registerManagedTunnelRecovery(localOrigin, {
                retryRuntimeFailures: true,
              }),
              (error) =>
                CloudLink.shouldRetryCloudLink(error) &&
                error._tag !== "CloudLinkEndpointUnavailableError",
              // Keeps retrying past the window; a connector starts meanwhile only for its confirmed
              // origin, never for an unconfirmed one.
              startedConfirmed ? Effect.void : Effect.asVoid(startConfirmedManagedTunnel),
            ).pipe(
              Effect.tap((result) =>
                result.status === "ready"
                  ? Effect.logInfo("T3 Connect managed tunnel recovery registered")
                  : Effect.void,
              ),
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("Failed to register T3 Connect managed tunnel recovery", {
                      cause,
                    }).pipe(Effect.as({ status: "unavailable" as const })),
              ),
            );
            const registerAfterLink = registerManagedTunnel.pipe(
              Effect.flatMap((registration) =>
                registration.status === "recovery_required"
                  ? endpointRuntime.requestRecovery(registration.config)
                  : Effect.void,
              ),
            );
            if (hasCloudPublicConfig) {
              yield* HostEnrollment.runHostEnrollment((record, challenge) =>
                cloudLink
                  .linkFromHostRequest(localOrigin, {
                    relayUrl: record.relayUrl,
                    requestId: record.requestId,
                    challenge,
                  })
                  .pipe(
                    // A failed install can still leave a usable link; let registration recover it.
                    Effect.tapError(() => registerAfterLink),
                    Effect.tap((linked) =>
                      linked
                        ? Effect.logInfo("T3 Connect host request linked").pipe(
                            Effect.andThen(registerAfterLink),
                          )
                        : Effect.void,
                    ),
                  ),
              ).pipe(Effect.forkScoped);
            }
            // Jitter registrations so update waves do not hit the relay simultaneously.
            if (!startedConfirmed && desiredCliLinkMode !== "publish_only") {
              const jitter = yield* Random.nextIntBetween(
                0,
                Duration.toMillis(MANAGED_TUNNEL_FIRST_REGISTRATION_JITTER),
              );
              yield* Effect.sleep(Duration.millis(jitter));
            }
            const registration =
              desiredCliLinkMode === "publish_only"
                ? { status: "not_linked" as const }
                : yield* registerManagedTunnel;
            if (registration.status === "unavailable" && !startedConfirmed) {
              yield* startConfirmedManagedTunnel;
            }
            const startupAction = managedTunnelStartupAction({ wantsCliLink, registration });
            if (startupAction.action === "request_recovery") {
              yield* endpointRuntime.requestRecovery(startupAction.config);
            }
            if (startupAction.action === "reconcile_link") {
              const reconciledMode = yield* cloudLink
                .reconcileDesiredLinkIfStillDesired(localOrigin)
                .pipe(
                  (reconcile) =>
                    retryDesiredLinkReconcile(reconcile, CloudLink.shouldRetryCloudLink, (cause) =>
                      Effect.logWarning(
                        "T3 Connect relay is still unavailable; retrying the desired link in the background",
                        { cause },
                      ),
                    ),
                  Effect.tap((mode) =>
                    mode === null
                      ? Effect.void
                      : Effect.logInfo("T3 Connect desired link reconciled on startup"),
                  ),
                  Effect.catch((cause) =>
                    Effect.logWarning("Failed to reconcile T3 Connect desired link on startup", {
                      cause,
                    }).pipe(Effect.as(null)),
                  ),
                );
              if (reconciledMode === "managed") {
                yield* registerAfterLink;
              }
            }
          }),
        );
        yield* Deferred.succeed(cloudLinkParked, undefined).pipe(Effect.orDie);
      }),
    );

    const layerRuntimeServices = ServerRuntimeStartup.layerWithOptions({
      activate: Deferred.succeed(activation, undefined).pipe(Effect.asVoid),
      abort: (error) => Deferred.die(activation, error).pipe(Effect.asVoid),
      awaitTailscaleServePublished: Deferred.await(tailscaleServePublished),
      awaitAuxiliaryParked: Effect.all(
        [
          Deferred.await(runtimeStateParked),
          Deferred.await(cloudLinkParked),
          Deferred.await(routesReady),
          ...(config.tailscaleServeEnabled ? [Deferred.await(tailscaleParked)] : []),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.asVoid),
    }).pipe(Layer.provideMerge(layerRuntimeDependencies), Layer.provide(layerLauncher));

    const layerRoutes = HttpRouter.serve(layerMakeRoutes.pipe(Layer.provide(layerLauncher)), {
      disableLogger: !config.logWebSocketEvents,
      routerConfig: HTTP_ROUTER_CONFIG,
    }).pipe(
      withUntracedRequests,
      withRootRequestSpans,
      Layer.tap(() => Deferred.succeed(routesReady, undefined).pipe(Effect.orDie)),
    );
    const layerServerApplication = Layer.mergeAll(
      // Discard unused forks before runtime shutdown closes the provider connections.
      layerBackgroundCompactionWorker,
      layerRoutes,
      layerHttpListening,
      layerDesktopReadySignal,
      layerRuntimeState.pipe(Layer.provide(layerLauncher)),
      layerCloudDesiredLinkReconcile,
      HeapSnapshot.layer,
    );

    return layerServerApplication.pipe(
      Layer.provide(CloudLink.layer.pipe(Layer.provideMerge(ConnectReachability.layer))),
      // Desktop control's helper starts with the server so its pill is up whenever it's on.
      // Grouped with the memory monitor, which pings that pill, to stay within pipe's 20 steps.
      Layer.provideMerge(
        MemoryMonitor.layer.pipe(Layer.provideMerge(DesktopControl.layerLauncher)),
      ),
      Layer.provideMerge(
        Layer.mergeAll(
          TandemTaskLedger.layer,
          TandemSession.layer,
          ClickFinder.layer,
          TruSphereVoiceClient.layer,
        ),
      ),
      Layer.provideMerge(
        // Under Tandem's own layers, which record to it as they are built.
        TandemTelemetry.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(layerTruSphereSignedHttp, KevBinding.layerLive, layerTeamRelay),
          ),
        ),
      ),
      Layer.provideMerge(layerRuntimeServices),
      // Serve and session recovery can shut down together while the HTTP listener still owns its port.
      Layer.merge(layerTailscaleServe),
      // One gateway for the sessions that route through it and the /mcp/up route that serves them.
      Layer.provideMerge(
        CommandRelay.layer.pipe(
          Layer.provideMerge(McpGateway.layer),
          Layer.provideMerge(McpClientOAuth.layer.pipe(Layer.provide(ServerSecretStore.layer))),
        ),
      ),
      Layer.provideMerge(AgentMcpServers.layer.pipe(Layer.provide(layerServerSettings))),
      Layer.provideMerge(McpServerIcons.layer),
      Layer.provideMerge(McpSessionRegistry.layer.pipe(Layer.provide(layerServerEnvironment))),
      Layer.provide(layerActivation),
      Layer.provideMerge(
        RelayTracing.layerServerRelayBroker.pipe(
          Layer.provide(ManagedPolicy.layer),
          Layer.provide(layerServerSettings),
        ),
      ),
      Layer.provideMerge(
        Layer.merge(layerHttpServer, ServiceLauncherClient.layerReportTrialMigrations),
      ),
      Layer.provide(DatabaseMigrationProgress.layer),
      Layer.provide(layerApplicationObservability),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provide(VcsProcess.layer),
      Layer.provideMerge(AgentScopeLive.layer),
      Layer.provideMerge(layerPlatformServices),
      Layer.provideMerge(FeatureFlags.layer),
    );
  }),
);
