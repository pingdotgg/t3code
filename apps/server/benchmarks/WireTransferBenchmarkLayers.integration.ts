import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import {
  defaultProviderContinuationIdentity,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as CursorAccountReader from "@t3tools/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import { MuseUsageHome } from "@t3tools/provider-muse/server";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import {
  AuthEnvironmentScope,
  AuthSessionId,
  CALM_HOST_PRESSURE,
  EventId,
  NodeId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  TurnItemId,
  VcsProcessSpawnError,
  type EnvironmentId,
  type ProjectEntry,
  type PullRequestDiffResult,
  type ResourceMonitorSnapshotEvent,
  type ReviewDiffPreviewResult,
  type ServerProvider,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
} from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as NetService from "@t3tools/shared/Net";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as Clock from "effect/Clock";
import type * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as AssetSigner from "../src/assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "../src/assets/WorkspacePreviewRevisions.ts";
import * as EnvironmentAuth from "../src/auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../src/auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as SessionStore from "../src/auth/SessionStore.ts";
import * as BackgroundPolicy from "../src/background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../src/background/HostPowerMonitor.ts";
import * as CheckpointDiffQuery from "../src/checkpointing/CheckpointDiffQuery.ts";
import * as CheckpointStore from "../src/checkpointing/CheckpointStore.ts";
import * as EnvironmentKeys from "../src/cloud/environmentKeys.ts";
import * as CloudManagedEndpointRuntime from "../src/cloud/ManagedEndpointRuntime.ts";
import * as NpmRelease from "../src/cloud/npmRelease.ts";
import * as RelayClientLedger from "../src/cloud/RelayClientLedger.ts";
import * as ServerSelfUpdate from "../src/cloud/selfUpdate.ts";
import * as ServiceLauncherClient from "../src/cloud/serviceLauncherClient.ts";
import * as ServerConfigModule from "../src/config.ts";
import * as DesktopAppUpdate from "../src/desktopUpdate/DesktopAppUpdate.ts";
import * as DeviceService from "../src/device/DeviceService.ts";
import * as HistoryReads from "../src/diagnostics/HistoryReads.ts";
import * as ProcessDiagnostics from "../src/diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "../src/diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "../src/diagnostics/TraceDiagnostics.ts";
import * as DirectEndpoints from "../src/environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "../src/environment/RemoteOpenTargets.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as EnvironmentTheme from "../src/environmentTheme.ts";
import * as FeedbackStore from "../src/feedback/FeedbackStore.ts";
import * as GitManager from "../src/git/GitManager.ts";
import * as GitWorkflowService from "../src/git/GitWorkflowService.ts";
import * as GuestShareService from "../src/guest/GuestShareService.ts";
import * as IssueService from "../src/issue/IssueService.ts";
import * as IssueTrackerConnections from "../src/issue/IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "../src/issue/IssueTrackerRegistry.ts";
import * as Keybindings from "../src/keybindings.ts";
import * as AgentMcpServers from "../src/mcp/AgentMcpServers.ts";
import * as McpSignInNotices from "../src/mcp/McpSignInNotices.ts";
import * as PreviewAutomationBroker from "../src/mcp/PreviewAutomationBroker.ts";
import * as McpAppModelContext from "../src/mcpApps/McpAppModelContext.ts";
import * as McpAppRequests from "../src/mcpApps/McpAppRequests.ts";
import * as McpSignIn from "../src/mcpApps/McpSignIn.ts";
import * as MilestoneHub from "../src/milestones/MilestoneHub.ts";
import * as OtlpEndpointCheck from "../src/observability/OtlpEndpointCheck.ts";
import * as CommandOutputHub from "../src/orchestration-v2/CommandOutputHub.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as LegacyV1ThreadImporter from "../src/orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as NativeChildWorkQuery from "../src/orchestration-v2/NativeChildWorkQuery.ts";
import * as PendingSettleScripts from "../src/orchestration-v2/PendingSettleScripts.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionMaintenance from "../src/orchestration-v2/ProjectionMaintenance.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as PullRequestSyncReactor from "../src/orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadIssueService from "../src/orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "../src/orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../src/orchestration-v2/ThreadSearch.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../src/orchestration-v2/TurnItemPositionStore.ts";
import * as PeerClientPairing from "../src/peer/PeerClientPairing.ts";
import * as PeerForwarding from "../src/peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../src/peer/PeerLinkRequests.ts";
import * as PeerLinks from "../src/peer/PeerLinks.ts";
import * as PeerMcpClient from "../src/peer/PeerMcpClient.ts";
import * as PeerThreadRelay from "../src/peer/PeerThreadRelay.ts";
import * as HandoffGit from "../src/peer/handoff/HandoffGit.ts";
import * as ThreadHandoff from "../src/peer/handoff/ThreadHandoff.ts";
import * as DatabaseStorage from "../src/persistence/DatabaseStorage.ts";
import * as IssueTrackerBindings from "../src/persistence/IssueTrackerBindings.ts";
import * as OrchestrationCommandReceipts from "../src/persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as ProviderSessionRuntime from "../src/persistence/ProviderSessionRuntime.ts";
import * as PullRequestFilesViewed from "../src/persistence/PullRequestFilesViewed.ts";
import * as PullRequestReviewGuides from "../src/persistence/PullRequestReviewGuides.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as DesktopBrowserChannel from "../src/preview/DesktopBrowserChannel.ts";
import * as PreviewManager from "../src/preview/Manager.ts";
import * as PortScanner from "../src/preview/PortScanner.ts";
import * as PreviewAgentActivity from "../src/preview/PreviewAgentActivity.ts";
import * as PreviewBrowser from "../src/preview/PreviewBrowser.ts";
import * as PreviewTunnel from "../src/preview/PreviewTunnel.ts";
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
import * as T3ProjectFileLoader from "../src/project/T3ProjectFileLoader.ts";
import * as ThreadWorkspaceService from "../src/project/ThreadWorkspaceService.ts";
import * as AcpRegistrySessions from "../src/provider/AcpRegistrySessions.ts";
import * as AntigravityInstallation from "../src/provider/AntigravityInstallation.ts";
import * as CodexInstallation from "../src/provider/CodexInstallation.ts";
import * as DocumentText from "../src/provider/DocumentText.ts";
import * as AntigravityUsage from "../src/provider/Drivers/AntigravityUsage.ts";
import * as ModelManifest from "../src/provider/ModelManifest.ts";
import * as ProviderAuthService from "../src/provider/ProviderAuthService.ts";
import * as ProviderHostLive from "../src/provider/ProviderHostLive.ts";
import * as ProviderInstallation from "../src/provider/providerInstallation.ts";
import * as ProviderInstallationGate from "../src/provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../src/provider/ProviderInstanceRegistry.ts";
import * as ProviderMaintenanceRunner from "../src/provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "../src/provider/ProviderRegistry.ts";
import * as VendorCliInstallation from "../src/provider/VendorCliInstallation.ts";
import * as PullRequestProviderRegistry from "../src/pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../src/pullRequest/PullRequestReadCache.ts";
import * as PullRequestReviewGuideService from "../src/pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../src/pullRequest/PullRequestService.ts";
import * as DesktopTelemetryReceiver from "../src/resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as HostResources from "../src/resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../src/resourceTelemetry/NativeTelemetryClient.ts";
import * as ResourceAttribution from "../src/resourceTelemetry/ResourceAttribution.ts";
import * as ResourceTelemetry from "../src/resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "../src/review/ReviewService.ts";
import * as ScheduledTasks from "../src/scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../src/scheduling/Scheduler.ts";
import * as SecretCheck from "../src/secrets/SecretCheck.ts";
import * as SecretRequests from "../src/secrets/SecretRequests.ts";
import * as SecretResolver from "../src/secrets/SecretResolver.ts";
import * as ServerLifecycleEvents from "../src/serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "../src/serverRuntimeStartup.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as BuiltInDrivers from "../src/sourceControl/builtInDrivers.ts";
import * as ServerSourceControlHost from "../src/sourceControl/ServerSourceControlHost.ts";
import * as SourceControlDiscovery from "../src/sourceControl/SourceControlDiscovery.ts";
import * as SourceControlProviderRegistry from "../src/sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../src/sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "../src/sourceControl/SourceControlSignIn.ts";
import * as StorageCleanup from "../src/storageCleanup.ts";
import * as AnalyticsService from "../src/telemetry/AnalyticsService.ts";
import * as TerminalManager from "../src/terminal/Manager.ts";
import * as TextGeneration from "../src/textGeneration/TextGeneration.ts";
import * as TextGenerators from "../src/textGeneration/TextGenerators.ts";
import * as TriageService from "../src/triage/TriageService.ts";
import * as CodexUsageHistory from "../src/usage/CodexUsageHistory.ts";
import * as UsageLimitSources from "../src/usage/UsageLimitSources.ts";
import * as UsageService from "../src/usage/UsageService.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import * as VcsAutomaticFetchInterval from "../src/vcs/VcsAutomaticFetchInterval.ts";
import * as VcsDriverRegistry from "../src/vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../src/vcs/VcsProjectConfig.ts";
import * as VcsProvisioningService from "../src/vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "../src/vcs/VcsStatusBroadcaster.ts";
import * as WorkflowRuntime from "../src/workflows/WorkflowRuntime.ts";
import * as Workflows from "../src/workflows/Workflows.ts";
import * as KnownWorkspaces from "../src/workspace/KnownWorkspaces.ts";
import * as LayoutCommandApprovals from "../src/workspace/LayoutCommandApprovals.ts";
// oxlint-disable-next-line t3code/no-layout-command-approval-writes -- Test harness mounts Ws.layer which requires LayoutCommandApprovalWrites.
import * as LayoutCommandApprovalWrites from "../src/workspace/LayoutCommandApprovalWrites.ts";
import * as TaskFolderStore from "../src/workspace/TaskFolderStore.ts";
import * as TaskFolders from "../src/workspace/TaskFolders.ts";
import * as WorkspaceEntries from "../src/workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../src/workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "../src/workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import { FLEET_PROJECT_IDENTITY } from "./TransferBudgetV2Fixture.integration.ts";
import type { WireTransportMode } from "./WireTransferBenchmarkReport.integration.ts";

const CODEX_PROVIDER = ProviderDriverKind.make("codex");
const CLAUDE_PROVIDER = ProviderDriverKind.make("claudeAgent");

function makeBenchmarkProviderInstance(provider: ServerProvider): ProviderInstance {
  const unused = (name: string) => Effect.die(`Unused benchmark provider method: ${name}`);
  return {
    instanceId: provider.instanceId,
    driverKind: provider.driver,
    continuationIdentity: defaultProviderContinuationIdentity({
      driverKind: provider.driver,
      instanceId: provider.instanceId,
    }),
    displayName: provider.displayName,
    enabled: provider.enabled,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({
            provider: provider.driver,
            packageName: null,
          }),
        ),
      getSnapshot: Effect.succeed(provider),
      refresh: Effect.succeed(provider),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    },
    snapshotForCwd: () => unused("snapshotForCwd"),
    orchestrationAdapter: {
      instanceId: provider.instanceId,
      driver: provider.driver,
      getCapabilities: () => unused("getCapabilities"),
      planSelectionTransition: () => unused("planSelectionTransition"),
      openSession: () => unused("openSession"),
    },
    textGeneration: {
      generateTranscriptionPostProcessing: () => unused("generateTranscriptionPostProcessing"),
      generateCommitMessage: () => unused("generateCommitMessage"),
      generatePrContent: () => unused("generatePrContent"),
      generateBranchName: () => unused("generateBranchName"),
      generateThreadTitle: () => unused("generateThreadTitle"),
      generateReviewGuide: () => unused("generateReviewGuide"),
    },
  };
}

interface WireBenchmarkServicesInput {
  readonly mode: WireTransportMode;
  readonly sessionSubject: string;
  readonly terminalCwd: string;
  readonly terminalManager: TerminalManager.TerminalManager["Service"];
  readonly initialProviders: ReadonlyArray<ServerProvider>;
  readonly providerChanges: Queue.Queue<ReadonlyArray<ServerProvider>>;
  readonly lateEditorsGate: Deferred.Deferred<void>;
  readonly lateRemoteTargetsGate: Deferred.Deferred<void>;
  readonly lateDirectEndpointsGate: Deferred.Deferred<void>;
  readonly getCurrentVcsLocalStatus: () => VcsStatusLocalResult;
  readonly getVcsRefStamp: () => string;
  readonly vcsRemoteStatus: VcsStatusRemoteResult;
  readonly telemetrySnapshots: ReadonlyArray<ResourceMonitorSnapshotEvent>;
  readonly fixedTelemetryClock: Clock.Clock;
  readonly prDiffFixture: PullRequestDiffResult;
  readonly reviewDiffFixture: ReviewDiffPreviewResult;
  readonly workspaceEntriesFixture: ReadonlyArray<ProjectEntry>;
  readonly benchEnvId: EnvironmentId;
  readonly benchWorkspaceRoot: string;
  readonly fixedTime: DateTime.Utc;
}

export function makeWireBenchmarkServicesLayer(input: WireBenchmarkServicesInput) {
  const dispatchRunId = RunId.make("bench-dispatch-run-1");
  const dispatchNodeId = NodeId.make("bench-dispatch-node-1");
  const dispatchUserItemId = TurnItemId.make("bench-dispatch-user-item-1");

  const benchmarkInstances = input.initialProviders
    .filter((provider) => provider.driver === CODEX_PROVIDER || provider.driver === CLAUDE_PROVIDER)
    .map(makeBenchmarkProviderInstance);

  const stage1Platform = Layer.mergeAll(
    NodeCrypto.layer,
    FetchHttpClient.layer,
    NetService.layer,
    ProcessRunner.layer,
    FeatureFlags.layerTest(),
    ManagedPolicy.layerTest(),
  ).pipe(Layer.provideMerge(NodeServices.layer));

  const stage2ConfigAndDb = Layer.mergeAll(
    SqlitePersistence.layerMemory,
    ServerConfigModule.layerTest(input.terminalCwd, {
      prefix: `t3-wire-bench-cfg-${input.mode}-`,
    }),
  ).pipe(Layer.provideMerge(stage1Platform));

  const stage2bShared = Layer.mergeAll(
    ServerSecretStore.layer,
    McpProviderSessions.layer,
    McpAppModelContext.layerEmpty,
    Layer.succeed(
      AnalyticsService.AnalyticsService,
      AnalyticsService.AnalyticsService.of({
        record: Effect.fn("wireBench.AnalyticsService.record")(() => Effect.succeed(false)),
        flush: Effect.void,
        recordOwners: Effect.fn("wireBench.AnalyticsService.recordOwners")(() => Effect.void),
      }),
    ),
    Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (base) =>
        ProviderRegistry.ProviderRegistry.of({
          ...base,
          getProviders: Effect.succeed(input.initialProviders),
          streamChanges: Stream.fromQueue(input.providerChanges),
        }),
      ),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
  ).pipe(Layer.provideMerge(stage2ConfigAndDb));

  const stage3Base = Layer.mergeAll(
    Layer.effect(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (base) =>
        ProviderInstanceRegistry.ProviderInstanceRegistry.of({
          ...base,
          listInstances: Effect.succeed(benchmarkInstances),
        }),
      ),
    ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
    Layer.succeed(
      VcsProcess.VcsProcess,
      VcsProcess.VcsProcess.of({
        run: Effect.fn("wireBench.VcsProcess.run")((proc) =>
          Effect.fail(
            new VcsProcessSpawnError({
              operation: proc.operation,
              command: proc.command,
              cwd: proc.cwd,
              cause: "No VCS subprocesses in wire benchmark",
            }),
          ),
        ),
      }),
    ),
    Layer.succeed(
      BuiltInDrivers.SourceControlDrivers,
      BuiltInDrivers.SourceControlDrivers.of({
        kinds: [],
        get: Effect.fn("wireBench.SourceControlDrivers.get")(() => Effect.succeed(null)),
        loaded: () => [],
      }),
    ),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(input.benchEnvId),
    }),
    Layer.succeed(
      ServerEnvironment.ServerEnvironment,
      ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(input.benchEnvId),
        getDescriptor: Effect.succeed({
          environmentId: input.benchEnvId,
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
    ),
    DocumentText.layer,
    WorkspacePaths.layer,
    T3ProjectFileLoader.layer,
    IdAllocator.layer,
    DesktopTelemetryReceiver.layerTest(),
    NativeTelemetryClient.layerTest({
      readHistory: () => Effect.succeed(input.telemetrySnapshots),
    }),
    ResourceAttribution.layer,
    OrchestrationEventStore.layer,
    OrchestrationCommandReceipts.layer,
    ProjectStore.layer,
    HistoryReads.layer,
    TurnItemPositionStore.layer,
    PendingSettleScripts.layer,
    MilestoneHub.layer,
    ThreadViewers.layer,
    TaskFolderStore.layer,
    LayoutCommandApprovals.layer,
    LayoutCommandApprovalWrites.layer,
    IssueTrackerBindings.layer,
    PullRequestFilesViewed.layer,
    PullRequestReviewGuides.layer,
    ProviderSessionRuntime.layer,
    Keybindings.layer,
    EnvironmentKeys.layer,
    WorkspacePreviewRevisions.layer,
    ServerLifecycleEvents.layer,
    PreviewAgentActivity.layer,
    PortScanner.layerTest,
    ModelManifest.layerTest,
    ProviderInstallationGate.layer,
    Workflows.layerDisabled,
    RelayClientLedger.layerTest,
    Scheduler.layer,
    ServiceLauncherClient.layer,
    NpmRelease.layer,
    SourceControlRateLimit.layer,
    VcsProjectConfig.layer,
    Layer.succeed(DatabaseStorage.ServerRestart, null),
    Layer.succeed(
      ScheduledTasks.ScheduledTaskWebhookOrigin,
      Effect.succeed({ relayHookBaseUrl: null }),
    ),
    Layer.succeed(TerminalManager.TerminalManager, input.terminalManager),
    Layer.succeed(
      HostResources.HostResources,
      HostResources.HostResources.of({
        read: Effect.succeed({
          sampledAt: 0,
          cpuUtilization: null,
          cpuCount: 1,
          availableMemoryBytes: 0,
          totalMemoryBytes: 0,
          diskFreeBytes: null,
          diskTotalBytes: null,
        }),
        pressure: Stream.never,
        readPressure: Effect.succeed(CALM_HOST_PRESSURE),
      }),
    ),
    Layer.succeed(
      ServerRuntimeStartup.ServerRuntimeStartup,
      ServerRuntimeStartup.ServerRuntimeStartup.of({
        awaitCommandReady: Effect.void,
        markHttpListening: Effect.void,
        enqueueCommand: Effect.fn("wireBench.ServerRuntimeStartup.enqueueCommand")(
          (effect) => effect,
        ),
      }),
    ),
    Layer.succeed(
      WorkflowRuntime.WorkflowDefinitions,
      WorkflowRuntime.WorkflowDefinitions.of({
        read: Effect.succeed({
          revision: 0,
          problem: null,
          directory: input.terminalCwd,
          single: false,
          files: [],
          problems: [],
        }),
        save: Effect.fn("wireBench.WorkflowDefinitions.save")(() =>
          Effect.die("Unused benchmark WorkflowDefinitions.save"),
        ),
        remove: Effect.fn("wireBench.WorkflowDefinitions.remove")(() =>
          Effect.die("Unused benchmark WorkflowDefinitions.remove"),
        ),
      }),
    ),
    Layer.succeed(
      UsageLimitSources.UsageLimitSources,
      UsageLimitSources.UsageLimitSources.of({
        current: Effect.succeed([]),
        streamChanges: Stream.make([]),
        refresh: Effect.void,
        consumeResetCredit: Effect.fn("wireBench.UsageLimitSources.consumeResetCredit")(() =>
          Effect.die("Unused benchmark UsageLimitSources.consumeResetCredit"),
        ),
      }),
    ),
    Layer.succeed(
      ExternalLauncher.ExternalLauncher,
      ExternalLauncher.ExternalLauncher.of({
        resolveAvailableEditors: Effect.fn("wireBench.ExternalLauncher.resolveAvailableEditors")(
          () =>
            Deferred.await(input.lateEditorsGate).pipe(
              Effect.as(["cursor", "vscode", "zed", "file-manager"] as const),
            ),
        ),
        resolveSettledAvailableEditors: Effect.fn(
          "wireBench.ExternalLauncher.resolveSettledAvailableEditors",
        )(() =>
          Deferred.await(input.lateEditorsGate).pipe(
            Effect.as(["cursor", "vscode", "zed", "file-manager"] as const),
          ),
        ),
        resolveFileManagerRevealKind: Effect.fn(
          "wireBench.ExternalLauncher.resolveFileManagerRevealKind",
        )(() => Effect.succeed("file-explorer" as const)),
        resolveSettledFileManagerRevealKind: Effect.fn(
          "wireBench.ExternalLauncher.resolveSettledFileManagerRevealKind",
        )(() => Effect.succeed("file-explorer" as const)),
        launchBrowser: Effect.fn("wireBench.ExternalLauncher.launchBrowser")(() =>
          Effect.die("Unused benchmark ExternalLauncher.launchBrowser"),
        ),
        launchEditor: Effect.fn("wireBench.ExternalLauncher.launchEditor")(() =>
          Effect.die("Unused benchmark ExternalLauncher.launchEditor"),
        ),
      }),
    ),
    Layer.succeed(
      RemoteOpenTargets.RemoteOpenTargets,
      RemoteOpenTargets.RemoteOpenTargets.of({
        resolveTargets: Effect.fn("wireBench.RemoteOpenTargets.resolveTargets")(() =>
          Deferred.await(input.lateRemoteTargetsGate).pipe(
            Effect.as([{ kind: "mdns" as const, host: "bench.local" }]),
          ),
        ),
        resolveSettledTargets: Effect.fn("wireBench.RemoteOpenTargets.resolveSettledTargets")(() =>
          Deferred.await(input.lateRemoteTargetsGate).pipe(
            Effect.as([{ kind: "mdns" as const, host: "bench.local" }]),
          ),
        ),
      }),
    ),
    Layer.succeed(
      DirectEndpoints.DirectEndpoints,
      DirectEndpoints.DirectEndpoints.of({
        resolveAvailable: Effect.fn("wireBench.DirectEndpoints.resolveAvailable")(() =>
          Effect.succeed([{ kind: "lan" as const, httpBaseUrl: "http://127.0.0.1:3773/" }]),
        ),
        resolve: Effect.fn("wireBench.DirectEndpoints.resolve")(() =>
          Deferred.await(input.lateDirectEndpointsGate).pipe(
            Effect.as([
              { kind: "lan" as const, httpBaseUrl: "http://127.0.0.1:3773/" },
              { kind: "tailnet" as const, httpBaseUrl: "https://bench.ts.net/" },
            ]),
          ),
        ),
      }),
    ),
    Layer.effect(
      ProjectEnrichmentService.ProjectEnrichmentService,
      Effect.gen(function* () {
        const changes = yield* PubSub.unbounded<ProjectEnrichmentService.ProjectEnrichmentChange>();
        const available: ProjectEnrichmentService.ProjectEnrichment = {
          repositoryIdentity: FLEET_PROJECT_IDENTITY,
          faviconPath: null,
          repositoryIdentityResolved: true,
        };
        return ProjectEnrichmentService.ProjectEnrichmentService.of({
          peek: Effect.fn("wireBench.ProjectEnrichment.peek")(() => Effect.succeed(available)),
          request: Effect.fn("wireBench.ProjectEnrichment.request")(() => Effect.void),
          getAvailable: Effect.fn("wireBench.ProjectEnrichment.getAvailable")(() =>
            Effect.succeed(available),
          ),
          readRepositoryIdentity: Effect.fn("wireBench.ProjectEnrichment.readRepositoryIdentity")(
            () => Effect.succeed(FLEET_PROJECT_IDENTITY),
          ),
          invalidate: Effect.fn("wireBench.ProjectEnrichment.invalidate")(() => Effect.void),
          refreshRepositoryIdentity: Effect.fn(
            "wireBench.ProjectEnrichment.refreshRepositoryIdentity",
          )(() => Effect.void),
          subscribeChanges: PubSub.subscribe(changes),
        });
      }),
    ),
  ).pipe(Layer.provideMerge(stage2bShared));

  const stage3bSettings = Layer.mergeAll(ServerSettings.layer, HostPowerMonitor.layer).pipe(
    Layer.provideMerge(stage3Base),
  );

  const stage4aFoundations = Layer.mergeAll(
    BackgroundPolicy.layer,
    OtlpEndpointCheck.layer,
    AssetSigner.layer,
    CommandReceiptStore.layerFromApplicationReceipts,
    ProviderReplayHarness.layerWithRegistry(
      { name: `wire-benchmark-${input.mode}` },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { runEffectWorker: false, databaseLayer: SqlitePersistence.layerMemory },
    ),
    Layer.effect(
      ResourceTelemetry.ResourceTelemetry,
      Effect.map(ResourceTelemetry.ResourceTelemetry, (service) =>
        ResourceTelemetry.ResourceTelemetry.of({
          ...service,
          readHistory: Effect.fn("wireBench.ResourceTelemetry.readHistory")((req) =>
            service
              .readHistory(req)
              .pipe(Effect.provideService(Clock.Clock, input.fixedTelemetryClock)),
          ),
        }),
      ),
    ).pipe(Layer.provide(ResourceTelemetry.layer)),
    ModelManifest.layerModelCatalog,
    VcsDriverRegistry.layer,
    GitVcsDriver.layer,
    PairingGrantStore.layer,
    Layer.effect(
      SessionStore.SessionStore,
      Effect.map(SessionStore.SessionStore, (base) =>
        SessionStore.SessionStore.of({
          ...base,
          cookieName: "wire-bench-session",
          legacyCookieName: undefined,
          markConnected: Effect.fn("wireBench.SessionStore.markConnected")(() => Effect.void),
          markDisconnected: Effect.fn("wireBench.SessionStore.markDisconnected")(() => Effect.void),
          awaitInvalidation: Effect.fn("wireBench.SessionStore.awaitInvalidation")(
            () => Effect.never,
          ),
        }),
      ),
    ).pipe(Layer.provide(SessionStore.layer)),
    DesktopAppUpdate.layer,
    PreviewTunnel.layer,
    Layer.unwrap(
      Effect.map(ServerConfigModule.ServerConfig, (config) =>
        RelayClient.layerCloudflared({ baseDir: config.baseDir }),
      ),
    ),
    VendorCliInstallation.layer,
  ).pipe(Layer.provideMerge(stage3bSettings));

  const stage4bDerivedFoundations = Layer.mergeAll(
    CommandOutputHub.layer,
    ProviderHostLive.layer,
    SecretResolver.layer,
    ServerSourceControlHost.layer,
    ProjectionMaintenance.layer,
    ProviderLatestVersions.layer,
    CheckpointStore.layer,
    ProcessDiagnostics.layer,
    ProcessResourceMonitor.layer,
    LegacyV1ThreadImporter.layer,
    McpSignInNotices.layer,
    VcsProvisioningService.layer,
    KnownWorkspaces.layer,
    Layer.effect(
      WorkspaceEntries.WorkspaceEntries,
      Effect.map(WorkspaceEntries.WorkspaceEntries, (base) =>
        WorkspaceEntries.WorkspaceEntries.of({
          ...base,
          list: Effect.fn("wireBench.WorkspaceEntries.list")(() =>
            Effect.succeed({
              entries: input.workspaceEntriesFixture,
              truncated: false,
            }),
          ),
        }),
      ),
    ).pipe(Layer.provide(WorkspaceEntries.layer)),
    WorkspaceFolders.layer,
    ProjectFaviconResolver.layer,
    DesktopBrowserChannel.layer,
    PreviewManager.layer,
    CloudManagedEndpointRuntime.layer,
    AgentMcpServers.layer,
    ThreadSearch.layer,
  ).pipe(Layer.provideMerge(stage4aFoundations));

  const stage5MidServices = Layer.mergeAll(
    SecretCheck.layer,
    DeviceService.layer,
    AcpRegistrySupport.layerFromHost,
    SourceControlProviderRegistry.layer,
    ProviderAuthService.layer,
    AntigravityInstallation.AntigravityInstallation.layer,
    CodexInstallation.CodexInstallation.layer,
    Layer.effect(
      EnvironmentTheme.EnvironmentThemeService,
      Effect.map(EnvironmentTheme.EnvironmentThemeService, (base) =>
        EnvironmentTheme.EnvironmentThemeService.of({
          ...base,
          streamChanges: Stream.never,
        }),
      ),
    ).pipe(Layer.provide(EnvironmentTheme.layer)),
    Layer.effect(
      EnvironmentAuth.EnvironmentAuth,
      Effect.map(EnvironmentAuth.EnvironmentAuth, (base) =>
        EnvironmentAuth.EnvironmentAuth.of({
          ...base,
          getDescriptor: Effect.fn("wireBench.EnvironmentAuth.getDescriptor")(() =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "wire-bench-session",
            }),
          ),
          authenticateWebSocketUpgrade: Effect.fn(
            "wireBench.EnvironmentAuth.authenticateWebSocketUpgrade",
          )(() =>
            Effect.succeed({
              sessionId: AuthSessionId.make(`wire-bench-${input.mode}`),
              subject: input.sessionSubject,
              method: "bearer-access-token",
              scopes: [...AuthEnvironmentScope.literals],
            }),
          ),
        }),
      ),
    ).pipe(Layer.provide(EnvironmentAuth.layer)),
    ServerSelfUpdate.layer,
    ProviderMaintenanceRunner.layer,
    DatabaseStorage.layer,
    UsageService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          AntigravityUsage.layer,
          MuseUsageHome.layer,
          CodexUsageHistory.layer,
          CursorUsageAccounts.layer.pipe(Layer.provide(CursorAccountReader.layer)),
        ),
      ),
    ),
    WorkspaceFileSystem.layer,
    PreviewBrowser.layer,
    PreviewAutomationBroker.layer,
    CheckpointDiffQuery.layer,
    NativeChildWorkQuery.layer,
    TriageService.layer,
    TraceDiagnostics.layer,
  ).pipe(Layer.provideMerge(stage4bDerivedFoundations));

  const stage5bCoreApp = Layer.mergeAll(
    Layer.effect(
      ThreadManagementService.ThreadManagementService,
      Effect.gen(function* () {
        const base = yield* ThreadManagementService.ThreadManagementService;
        const sink = yield* EventSink.EventSinkV2;
        return ThreadManagementService.ThreadManagementService.of({
          ...base,
          dispatch: Effect.fn("wireBench.ThreadManagement.dispatch")((command) => {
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
                occurredAt: input.fixedTime,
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
                        requestedAt: input.fixedTime,
                        startedAt: input.fixedTime,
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
                        createdAt: input.fixedTime,
                        updatedAt: input.fixedTime,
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
                        startedAt: input.fixedTime,
                        completedAt: input.fixedTime,
                        updatedAt: input.fixedTime,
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
          }),
        });
      }),
    ).pipe(Layer.provide(ThreadManagementService.layerWithLegacyImporter)),
    ProjectService.layer,
    TextGeneration.layer,
  ).pipe(Layer.provideMerge(stage5MidServices));

  const stage6AppServices = Layer.mergeAll(
    ProjectSetupScriptRunner.layer,
    FeedbackStore.layer,
    SecretRequests.layer,
    McpAppRequests.layer,
    McpSignIn.layer,
    RepositoryIdentityResolver.layer,
    ProviderInstallation.layer,
    ServerBrowser.layer,
    SourceControlDiscovery.layer,
    SourceControlRepositoryService.layer,
    SourceControlSignIn.layer,
    IssueTrackerRegistry.layer,
    AgentSessionScanner.layer,
    GuestShareService.layer,
    PeerLinks.layer,
  ).pipe(Layer.provideMerge(stage5bCoreApp));

  const stage7DomainServices = Layer.mergeAll(
    TextGenerators.layer,
    Layer.effect(
      PullRequestService.PullRequestService,
      Effect.map(PullRequestService.PullRequestService, (base) =>
        PullRequestService.PullRequestService.of({
          ...base,
          diff: Effect.fn("wireBench.PullRequestService.diff")(() =>
            Effect.succeed(input.prDiffFixture),
          ),
        }),
      ),
    ).pipe(
      Layer.provide(
        PullRequestService.layer.pipe(
          Layer.provide(PullRequestProviderRegistry.layer),
          Layer.provide(PullRequestReadCache.layer),
        ),
      ),
    ),
    Layer.effect(
      ReviewService.ReviewService,
      Effect.map(ReviewService.ReviewService, (base) =>
        ReviewService.ReviewService.of({
          ...base,
          getDiffPreview: Effect.fn("wireBench.ReviewService.getDiffPreview")(() =>
            Effect.succeed(input.reviewDiffFixture),
          ),
        }),
      ),
    ).pipe(Layer.provide(ReviewService.layer)),
    ProjectCloneTracker.layer,
    IssueService.layer,
    IssueTrackerConnections.layer,
    AgentSessionImporter.layer,
    PeerMcpClient.layer,
  ).pipe(Layer.provideMerge(stage6AppServices));

  const stage8aGitManager = GitManager.layer.pipe(Layer.provideMerge(stage7DomainServices));

  const stage8WorkflowServices = Layer.mergeAll(
    ThreadIssueService.layer,
    PullRequestReviewGuideService.layer,
    PullRequestSyncReactor.layer,
    PeerForwarding.layer,
  ).pipe(Layer.provideMerge(stage8aGitManager));

  const stage9GitAndPeers = Layer.mergeAll(
    HandoffGit.layer,
    Layer.effect(
      GitWorkflowService.GitWorkflowService,
      Effect.map(GitWorkflowService.GitWorkflowService, (base) =>
        GitWorkflowService.GitWorkflowService.of({
          ...base,
          localStatus: Effect.fn("wireBench.GitWorkflow.localStatus")(() =>
            Effect.sync(input.getCurrentVcsLocalStatus),
          ),
          repositoryRoot: Effect.fn("wireBench.GitWorkflow.repositoryRoot")(() =>
            Effect.succeed(input.benchWorkspaceRoot),
          ),
          currentBranch: Effect.fn("wireBench.GitWorkflow.currentBranch")(() =>
            Effect.sync(() => input.getCurrentVcsLocalStatus().refName),
          ),
          readStatusRefreshRefs: Effect.fn("wireBench.GitWorkflow.readStatusRefreshRefs")(() =>
            Effect.sync(input.getVcsRefStamp),
          ),
          readStatusPoll: Effect.fn("wireBench.GitWorkflow.readStatusPoll")((_cwd, branch) =>
            Effect.sync(() => ({
              inputStamp: input.getVcsRefStamp(),
              inputStampAfterLookup: Effect.succeed(input.getVcsRefStamp()),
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
          ),
          readRefSnapshot: Effect.fn("wireBench.GitWorkflow.readRefSnapshot")(() =>
            Effect.sync(() => `${input.getVcsRefStamp()}\0wt`),
          ),
          upstreamDivergence: Effect.fn("wireBench.GitWorkflow.upstreamDivergence")(() =>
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
          ),
          remoteStatus: Effect.fn("wireBench.GitWorkflow.remoteStatus")(() =>
            Effect.succeed(input.vcsRemoteStatus),
          ),
          invalidateLocalStatus: Effect.fn("wireBench.GitWorkflow.invalidateLocalStatus")(
            () => Effect.void,
          ),
          invalidateRemoteStatus: Effect.fn("wireBench.GitWorkflow.invalidateRemoteStatus")(
            () => Effect.void,
          ),
          invalidateStatus: Effect.fn("wireBench.GitWorkflow.invalidateStatus")(() => Effect.void),
          headPath: Effect.fn("wireBench.GitWorkflow.headPath")(() => Effect.succeed(null)),
        }),
      ),
    ).pipe(Layer.provide(GitWorkflowService.layer)),
    PeerLinkRequests.layer,
    PeerThreadRelay.layer,
    PeerClientPairing.layer,
  ).pipe(Layer.provideMerge(stage8WorkflowServices));

  const stage10a = Layer.mergeAll(
    VcsStatusBroadcaster.layer.pipe(
      Layer.provide(
        Layer.succeed(
          VcsAutomaticFetchInterval.VcsAutomaticFetchInterval,
          Effect.succeed(Duration.hours(1)),
        ),
      ),
    ),
    TaskFolders.layer,
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (base) =>
        ManagedProjectFolders.ManagedProjectFolders.of({
          ...base,
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: input.terminalCwd,
        }),
      ),
    ).pipe(Layer.provide(ManagedProjectFolders.layer)),
  ).pipe(Layer.provideMerge(stage9GitAndPeers));

  const stage10b = Layer.mergeAll(
    ThreadHandoff.layer,
    StorageCleanup.layer,
    ThreadLaunchService.layer,
  ).pipe(Layer.provideMerge(stage10a));

  const stage10c = Layer.mergeAll(ScheduledTasks.layer, AcpRegistrySessions.layer).pipe(
    Layer.provideMerge(stage10b),
  );

  return ThreadWorkspaceService.layer.pipe(Layer.provideMerge(stage10c));
}
