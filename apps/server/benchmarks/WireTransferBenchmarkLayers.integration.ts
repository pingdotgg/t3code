import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  defaultProviderContinuationIdentity,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  EventId,
  NodeId,
  RunId,
  TurnItemId,
  type EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import type { VcsStatusLocalResult, VcsStatusRemoteResult } from "@t3tools/contracts/git";
import type { ProjectEntry } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestDiffResult } from "@t3tools/contracts/pullRequest";
import {
  CALM_HOST_PRESSURE,
  type ResourceMonitorSnapshotEvent,
} from "@t3tools/contracts/resourceTelemetry";
import type { ReviewDiffPreviewResult } from "@t3tools/contracts/review";
import type { ServerProvider } from "@t3tools/contracts/server";
import { VcsProcessSpawnError } from "@t3tools/contracts/vcs";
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

import * as EnvironmentAuth from "../src/auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../src/auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as ServerSelfUpdate from "../src/cloud/selfUpdate.ts";
import * as SessionStore from "../src/auth/SessionStore.ts";
import * as BackgroundPolicy from "../src/background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../src/background/HostPowerMonitor.ts";
import * as CheckpointStore from "../src/checkpointing/CheckpointStore.ts";
import * as ServerConfigModule from "../src/config.ts";
import * as DirectEndpoints from "../src/environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "../src/environment/RemoteOpenTargets.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import { EnvironmentControl } from "../src/environmentControl/EnvironmentControl.ts";
import * as EnvironmentTheme from "../src/environmentTheme.ts";
import { notHomeLayer } from "../src/home/HomeTestkit.ts";
import * as HomeWidgets from "../src/homeWidgets.ts";
import * as GitWorkflowService from "../src/git/GitWorkflowService.ts";
import * as Keybindings from "../src/keybindings.ts";
import * as EventLoopMonitor from "../src/observability/EventLoopMonitor.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandOutputHub from "../src/orchestration-v2/CommandOutputHub.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as LegacyV1ThreadImporter from "../src/orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../src/orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as OrchestrationCommandReceipts from "../src/persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as PullRequestFilesViewed from "../src/persistence/PullRequestFilesViewed.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as ExternalLauncher from "../src/process/externalLauncher.ts";
import * as ProcessRunner from "../src/processRunner.ts";
import * as ManagedProjectFolders from "../src/project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../src/project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../src/project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../src/project/ProjectFaviconResolver.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../src/project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../src/project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../src/project/T3ProjectFileLoader.ts";
import * as WorktreeSetupTracker from "../src/project/WorktreeSetupTracker.ts";
import * as DocumentText from "../src/provider/DocumentText.ts";
import * as ProviderInstallationGate from "../src/provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../src/provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../src/provider/ProviderRegistry.ts";
import * as PullRequestProviderRegistry from "../src/pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "../src/pullRequest/PullRequestReadCache.ts";
import * as PullRequestService from "../src/pullRequest/PullRequestService.ts";
import * as DesktopTelemetryReceiver from "../src/resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as HostResources from "../src/resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../src/resourceTelemetry/NativeTelemetryClient.ts";
import * as ResourceAttribution from "../src/resourceTelemetry/ResourceAttribution.ts";
import * as ResourceTelemetry from "../src/resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "../src/review/ReviewService.ts";
import * as SecretResolver from "../src/secrets/SecretResolver.ts";
import * as ServerLifecycleEvents from "../src/serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "../src/serverRuntimeStartup.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as SourceControlBuiltInDrivers from "../src/sourceControl/builtInDrivers.ts";
import * as SourceControlProviderRegistry from "../src/sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../src/sourceControl/SourceControlRepositoryService.ts";
import { layerTestAnalytics } from "../testkit/AnalyticsFixtures.ts";
import * as TerminalManager from "../src/terminal/Manager.ts";
import * as TextGeneration from "../src/textGeneration/TextGeneration.ts";
import * as UsageLimitSources from "../src/usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import * as VcsAutomaticFetchInterval from "../src/vcs/VcsAutomaticFetchInterval.ts";
import * as VcsDriverRegistry from "../src/vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../src/vcs/VcsProjectConfig.ts";
import * as VcsStatusBroadcaster from "../src/vcs/VcsStatusBroadcaster.ts";
import * as KnownWorkspaces from "../src/workspace/KnownWorkspaces.ts";
import * as LayoutCommandApprovals from "../src/workspace/LayoutCommandApprovals.ts";
import { layerThreadWorktreeRestore } from "../src/workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../src/workspace/TaskFolders.ts";
import * as TaskFolderStore from "../src/workspace/TaskFolderStore.ts";
import * as WorkspaceEntries from "../src/workspace/WorkspaceEntries.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import { FLEET_PROJECT_IDENTITY } from "./TransferBudgetV2Fixture.integration.ts";
import type { WireTransportMode } from "./WireTransferBenchmarkReport.integration.ts";

const CODEX_PROVIDER = ProviderDriverKind.make("codex");
const CLAUDE_PROVIDER = ProviderDriverKind.make("claudeAgent");

function makeBenchmarkProviderInstance(provider: ServerProvider): ProviderInstance {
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
      resolveMaintenance: Effect.fn("wireBench.ProviderInstance.resolveMaintenance")(() =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({
            provider: provider.driver,
            packageName: null,
          }),
        ),
      ),
      getSnapshot: Effect.succeed(provider),
      refresh: Effect.succeed(provider),
      streamChanges: Stream.empty,
      applyUsageLimits: Effect.fn("wireBench.ProviderInstance.applyUsageLimits")(() => Effect.void),
    },
    snapshotForCwd: Effect.fn("wireBench.ProviderInstance.snapshotForCwd")(() =>
      Effect.die("snapshotForCwd is not exercised by wire benchmarks"),
    ),
    orchestrationAdapter: {
      instanceId: provider.instanceId,
      driver: provider.driver,
      getCapabilities: Effect.fn("wireBench.ProviderInstance.getCapabilities")(() =>
        Effect.succeed(CodexProviderCapabilities),
      ),
      planSelectionTransition: Effect.fn("wireBench.ProviderInstance.planSelectionTransition")(() =>
        Effect.succeed({ type: "apply_on_next_turn" as const }),
      ),
      openSession: Effect.fn("wireBench.ProviderInstance.openSession")(() =>
        Effect.die("openSession is not exercised by wire benchmarks"),
      ),
    },
    textGeneration: fromRunner("wire-benchmark", () =>
      Effect.die("textGeneration is not exercised by wire benchmarks"),
    ),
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

  const stageRoot = Layer.mergeAll(
    NodeCrypto.layer,
    FetchHttpClient.layer,
    SqlitePersistence.layerMemory,
    ServerConfigModule.layerTest(input.terminalCwd, {
      prefix: `t3-wire-bench-cfg-${input.mode}-`,
    }),
    ManagedPolicy.layerTest(),
    FeatureFlags.layer,
  ).pipe(Layer.provideMerge(NodeServices.layer));

  const stageHarness = Layer.mergeAll(
    ServerSecretStore.layer,
    ProviderReplayHarness.layerWithRegistry(
      { name: `wire-benchmark-${input.mode}` },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { runEffectWorker: false, databaseLayer: SqlitePersistence.layerMemory },
    ),
  ).pipe(Layer.provideMerge(stageRoot));

  const noCloudOperation = () => Effect.die("Unexpected cloud operation in wire benchmark");
  const stagePlatform = Layer.mergeAll(
    DesktopTelemetryReceiver.layerTest(),
    notHomeLayer,
    Layer.succeed(
      EnvironmentControl,
      EnvironmentControl.of({
        namespaceProxyOrigin: Effect.fn("wireBench.EnvironmentControl.namespaceProxyOrigin")(() =>
          Effect.succeed(null),
        ),
        list: Effect.succeed([]),
        controlConfig: Effect.succeed(null),
        modalForkSource: Effect.fn("wireBench.EnvironmentControl.modalForkSource")(() =>
          Effect.succeed(null),
        ),
        modalBoxes: Effect.succeed(null),
        provisionProviders: Effect.succeed([]),
        provisionedSkills: Effect.undefined,
        listProvisioned: Effect.fn("wireBench.EnvironmentControl.listProvisioned")(() =>
          Effect.succeed([]),
        ),
        start: noCloudOperation,
        stop: noCloudOperation,
        provision: noCloudOperation,
        attach: noCloudOperation,
        dispose: noCloudOperation,
        pause: noCloudOperation,
        claim: noCloudOperation,
        resume: noCloudOperation,
        touch: noCloudOperation,
        keep: noCloudOperation,
        upgrade: noCloudOperation,
        switchAccount: noCloudOperation,
        restore: noCloudOperation,
        presence: noCloudOperation,
      }),
    ),
    ProcessRunner.layer,
    WorkspacePaths.layer,
    T3ProjectFileLoader.layer,
    McpProviderSessions.layer,
    EventLoopMonitor.layer,
    ServerLifecycleEvents.layer,
    ThreadViewers.layer,
    CommandOutputHub.layer,
    WorktreeSetupTracker.layer,
    ProviderInstallationGate.layer,
    SourceControlRateLimit.layer,
    PullRequestReadCache.layer,
    VcsProjectConfig.layer,
    TaskFolderStore.layer,
    LayoutCommandApprovals.layer,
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
  ).pipe(Layer.provideMerge(stageHarness));

  const stageBaseServices = Layer.mergeAll(
    Keybindings.layer,
    DocumentText.layer,
    OrchestrationEventStore.layer,
    OrchestrationCommandReceipts.layer,
    ProjectStore.layer,
    IdAllocator.layer,
    HostPowerMonitor.layer,
    GitVcsDriver.layer,
    PullRequestFilesViewed.layer,
    NativeTelemetryClient.layerTest({
      readHistory: () => Effect.succeed(input.telemetrySnapshots),
    }),
    ResourceAttribution.layer,
    layerTestAnalytics,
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
    Layer.effect(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (base) =>
        ProviderInstanceRegistry.ProviderInstanceRegistry.of({
          ...base,
          listInstances: Effect.succeed(benchmarkInstances),
        }),
      ),
    ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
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
    Layer.succeed(TerminalManager.TerminalManager, input.terminalManager),
    ServerSelfUpdate.layerRefusedUpdates,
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
        readPressure: Effect.succeed({ ...CALM_HOST_PRESSURE, unmeasured: [] }),
      }),
    ),
    Layer.succeed(
      ServerRuntimeStartup.ServerRuntimeStartup,
      ServerRuntimeStartup.ServerRuntimeStartup.of({
        awaitCommandReady: Effect.void,
        markHttpListening: Effect.void,
        shutdown: Effect.void,
        enqueueCommand: Effect.fn("wireBench.ServerRuntimeStartup.enqueueCommand")(
          (effect) => effect,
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
          Effect.succeed({ outcome: "noCredit" as const }),
        ),
      }),
    ),
    Layer.effect(
      ExternalLauncher.ExternalLauncher,
      Effect.map(ExternalLauncher.ExternalLauncher, (base) =>
        ExternalLauncher.ExternalLauncher.of({
          ...base,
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
        }),
      ),
    ).pipe(Layer.provide(ExternalLauncher.layer)),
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
        subscribeChanges: Effect.succeed(Stream.empty),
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
  ).pipe(Layer.provideMerge(stagePlatform));

  const stageVcsAndSettings = Layer.mergeAll(
    ServerSettings.layer,
    CommandReceiptStore.layerFromApplicationReceipts,
    VcsDriverRegistry.layer,
    Layer.effect(
      SessionStore.SessionStore,
      Effect.map(SessionStore.SessionStore, (base) =>
        SessionStore.SessionStore.of({
          ...base,
          markConnected: Effect.fn("wireBench.SessionStore.markConnected")(() => Effect.void),
          markDisconnected: Effect.fn("wireBench.SessionStore.markDisconnected")(() => Effect.void),
          awaitInvalidation: Effect.fn("wireBench.SessionStore.awaitInvalidation")(
            () => Effect.never,
          ),
        }),
      ),
    ).pipe(Layer.provide(SessionStore.layer)),
    PairingGrantStore.layer,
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
  ).pipe(Layer.provideMerge(stageBaseServices));

  const stageAuthAndDrivers = Layer.mergeAll(
    SecretResolver.layer,
    BackgroundPolicy.layer,
    LegacyV1ThreadImporter.layer,
    SourceControlBuiltInDrivers.layer,
    PullRequestProviderRegistry.layer,
    RepositoryIdentityResolver.layer,
    ProjectFaviconResolver.layer,
    Layer.effect(
      EnvironmentTheme.EnvironmentThemeService,
      Effect.map(EnvironmentTheme.EnvironmentThemeService, (base) =>
        EnvironmentTheme.EnvironmentThemeService.of({
          ...base,
          streamChanges: Stream.never,
        }),
      ),
    ).pipe(Layer.provide(EnvironmentTheme.layer)),
    HomeWidgets.layer,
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
  ).pipe(Layer.provideMerge(stageVcsAndSettings));

  const stageGitAndEnrichment = Layer.mergeAll(
    CheckpointStore.layer,
    SourceControlProviderRegistry.layer,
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
    ).pipe(Layer.provide(GitWorkflowService.layerGitOnly)),
    Layer.effect(
      ProjectEnrichmentService.ProjectEnrichmentService,
      Effect.gen(function* () {
        const base = yield* ProjectEnrichmentService.ProjectEnrichmentService;
        const changes = yield* PubSub.unbounded<ProjectEnrichmentService.ProjectEnrichmentChange>();
        const available: ProjectEnrichmentService.ProjectEnrichment = {
          repositoryIdentity: FLEET_PROJECT_IDENTITY,
          faviconPath: null,
          repositoryIdentityResolved: true,
        };
        return ProjectEnrichmentService.ProjectEnrichmentService.of({
          ...base,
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
    ).pipe(Layer.provide(ProjectEnrichmentService.layer)),
  ).pipe(Layer.provideMerge(stageAuthAndDrivers));

  const stageProjectsAndWorkspaces = Layer.mergeAll(
    ProjectService.layer,
    SourceControlRepositoryService.layer,
    TaskFolders.layer,
    KnownWorkspaces.layer,
    Layer.effect(
      WorkspaceEntries.WorkspaceEntries,
      Effect.map(WorkspaceEntries.WorkspaceEntries, (base) =>
        WorkspaceEntries.WorkspaceEntries.of({
          ...base,
          list: Effect.fn("wireBench.WorkspaceEntries.list")(() =>
            Effect.succeed({ entries: input.workspaceEntriesFixture, truncated: false }),
          ),
        }),
      ),
    ).pipe(Layer.provide(WorkspaceEntries.layer)),
  ).pipe(Layer.provideMerge(stageGitAndEnrichment));

  const stageProjectDerived = Layer.mergeAll(
    ProjectCloneTracker.layer,
    ProjectSetupScriptRunner.layer,
    TextGeneration.layer,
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
    ).pipe(Layer.provide(PullRequestService.layer)),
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
  ).pipe(Layer.provideMerge(stageProjectsAndWorkspaces));

  return Layer.mergeAll(
    ThreadLaunchService.layer,
    layerThreadWorktreeRestore,
    VcsStatusBroadcaster.layer.pipe(
      Layer.provide(
        Layer.succeed(
          VcsAutomaticFetchInterval.VcsAutomaticFetchInterval,
          Effect.succeed(Duration.hours(1)),
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(stageProjectDerived));
}
