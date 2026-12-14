import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  defaultProviderContinuationIdentity,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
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
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as SessionStore from "../src/auth/SessionStore.ts";
import * as BackgroundPolicy from "../src/background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../src/background/HostPowerMonitor.ts";
import * as ServerConfigModule from "../src/config.ts";
import * as TraceDiagnostics from "../src/diagnostics/TraceDiagnostics.ts";
import * as DirectEndpoints from "../src/environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "../src/environment/RemoteOpenTargets.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as EnvironmentTheme from "../src/environmentTheme.ts";
import * as GitWorkflowService from "../src/git/GitWorkflowService.ts";
import * as Keybindings from "../src/keybindings.ts";
import * as AgentMcpServers from "../src/mcp/AgentMcpServers.ts";
import * as CommandOutputHub from "../src/orchestration-v2/CommandOutputHub.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as LegacyV1ThreadImporter from "../src/orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../src/orchestration-v2/ThreadSearch.ts";
import * as OrchestrationCommandReceipts from "../src/persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as PreviewManager from "../src/preview/Manager.ts";
import * as ServerBrowser from "../src/preview/ServerBrowser.ts";
import * as ExternalLauncher from "../src/process/externalLauncher.ts";
import * as ManagedProjectFolders from "../src/project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../src/project/ProjectEnrichmentService.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as DocumentText from "../src/provider/DocumentText.ts";
import * as ProviderInstallationGate from "../src/provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../src/provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../src/provider/ProviderRegistry.ts";
import * as PullRequestService from "../src/pullRequest/PullRequestService.ts";
import * as DesktopTelemetryReceiver from "../src/resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as HostResources from "../src/resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../src/resourceTelemetry/NativeTelemetryClient.ts";
import * as ResourceAttribution from "../src/resourceTelemetry/ResourceAttribution.ts";
import * as ResourceTelemetry from "../src/resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "../src/review/ReviewService.ts";
import * as ServerRuntimeStartup from "../src/serverRuntimeStartup.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as AnalyticsService from "../src/telemetry/AnalyticsService.ts";
import * as TerminalManager from "../src/terminal/Manager.ts";
import * as UsageLimitSources from "../src/usage/UsageLimitSources.ts";
import * as VcsAutomaticFetchInterval from "../src/vcs/VcsAutomaticFetchInterval.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import * as VcsStatusBroadcaster from "../src/vcs/VcsStatusBroadcaster.ts";
import * as WorkflowRuntime from "../src/workflows/WorkflowRuntime.ts";
// oxlint-disable-next-line t3code/no-layout-command-approval-writes -- Test harness mounts Ws.layer which requires LayoutCommandApprovalWrites.
import * as LayoutCommandApprovalWrites from "../src/workspace/LayoutCommandApprovalWrites.ts";
import * as WorkspaceEntries from "../src/workspace/WorkspaceEntries.ts";
import * as WorkspacePaths from "../src/workspace/WorkspacePaths.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import {
  layerWsRpcTestDefaults,
  makeAnalyticsService,
  makeDirectEndpoints,
  makeEnvironmentAuth,
  makeExternalLauncher,
  makeGitWorkflowService,
  makeManagedProjectFolders,
  makeProjectEnrichmentService,
  makeRemoteOpenTargets,
  makeServerBrowser,
  makeServerEnvironment,
  makeSessionStore,
  makeUsageLimitSources,
  makeVcsProcess,
  unusedMethod,
} from "../testkit/WsRpcTestLayers.ts";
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
    snapshotForCwd: unusedMethod,
    orchestrationAdapter: {
      instanceId: provider.instanceId,
      driver: provider.driver,
      getCapabilities: unusedMethod,
      planSelectionTransition: unusedMethod,
      openSession: unusedMethod,
    },
    textGeneration: {
      generateTranscriptionPostProcessing: unusedMethod,
      generateCommitMessage: unusedMethod,
      generatePrContent: unusedMethod,
      generateBranchName: unusedMethod,
      generateThreadTitle: unusedMethod,
      generateReviewGuide: unusedMethod,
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

  const stagePlatform = Layer.mergeAll(
    NodeCrypto.layer,
    FetchHttpClient.layer,
    SqlitePersistence.layerMemory,
    ServerConfigModule.layerTest(input.terminalCwd, {
      prefix: `t3-wire-bench-cfg-${input.mode}-`,
    }),
    ManagedPolicy.layerTest(),
    DesktopTelemetryReceiver.layerTest(),
    layerWsRpcTestDefaults,
  ).pipe(Layer.provideMerge(NodeServices.layer));

  const stageCore = Layer.mergeAll(
    ServerSecretStore.layer,
    ProviderReplayHarness.layerWithRegistry(
      { name: `wire-benchmark-${input.mode}` },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { runEffectWorker: false, databaseLayer: SqlitePersistence.layerMemory },
    ),
  ).pipe(Layer.provideMerge(stagePlatform));

  const stageBaseOverrides = Layer.mergeAll(
    Keybindings.layer,
    AssetSigner.layer,
    WorkspacePreviewRevisions.layer,
    WorkspacePaths.layer,
    DocumentText.layer,
    AgentMcpServers.layer,
    PreviewManager.layer,
    TraceDiagnostics.layer,
    ThreadSearch.layer,
    OrchestrationEventStore.layer,
    OrchestrationCommandReceipts.layer,
    ProjectStore.layer,
    LayoutCommandApprovalWrites.layer,
    ProviderInstallationGate.layer,
    IdAllocator.layer,
    HostPowerMonitor.layer,
    CommandOutputHub.layer,
    NativeTelemetryClient.layerTest({
      readHistory: () => Effect.succeed(input.telemetrySnapshots),
    }),
    ResourceAttribution.layer,
    Layer.succeed(
      AnalyticsService.AnalyticsService,
      makeAnalyticsService({
        record: () => Effect.succeed(false),
        flush: Effect.void,
        recordOwners: () => Effect.void,
      }),
    ),
    Layer.succeed(
      ServerBrowser.ServerBrowser,
      makeServerBrowser({ profileReporter: Effect.succeed(() => Effect.void) }),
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
    ),
    Layer.effect(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (base) =>
        ProviderInstanceRegistry.ProviderInstanceRegistry.of({
          ...base,
          listInstances: Effect.succeed(benchmarkInstances),
        }),
      ),
    ),
    Layer.succeed(
      VcsProcess.VcsProcess,
      makeVcsProcess({
        run: (proc) =>
          Effect.fail(
            new VcsProcessSpawnError({
              operation: proc.operation,
              command: proc.command,
              cwd: proc.cwd,
              cause: "No VCS subprocesses in wire benchmark",
            }),
          ),
      }),
    ),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(input.benchEnvId),
    }),
    Layer.succeed(
      ServerEnvironment.ServerEnvironment,
      makeServerEnvironment({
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
    Layer.succeed(
      EnvironmentAuth.EnvironmentAuth,
      makeEnvironmentAuth({
        getDescriptor: () =>
          Effect.succeed({
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "wire-bench-session",
          }),
        authenticateWebSocketUpgrade: () =>
          Effect.succeed({
            sessionId: AuthSessionId.make(`wire-bench-${input.mode}`),
            subject: input.sessionSubject,
            method: "bearer-access-token",
            scopes: [...AuthEnvironmentScope.literals],
          }),
      }),
    ),
    Layer.succeed(
      SessionStore.SessionStore,
      makeSessionStore({
        cookieName: "wire-bench-session",
        legacyCookieName: undefined,
        markConnected: () => Effect.void,
        markDisconnected: () => Effect.void,
        awaitInvalidation: () => Effect.never,
      }),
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
        save: unusedMethod,
        remove: unusedMethod,
      }),
    ),
    Layer.succeed(
      UsageLimitSources.UsageLimitSources,
      makeUsageLimitSources({
        current: Effect.succeed([]),
        streamChanges: Stream.make([]),
        refresh: Effect.void,
      }),
    ),
    Layer.succeed(
      ExternalLauncher.ExternalLauncher,
      makeExternalLauncher({
        resolveAvailableEditors: () =>
          Deferred.await(input.lateEditorsGate).pipe(
            Effect.as(["cursor", "vscode", "zed", "file-manager"] as const),
          ),
        resolveSettledAvailableEditors: () =>
          Deferred.await(input.lateEditorsGate).pipe(
            Effect.as(["cursor", "vscode", "zed", "file-manager"] as const),
          ),
        resolveFileManagerRevealKind: () => Effect.succeed("file-explorer" as const),
        resolveSettledFileManagerRevealKind: () => Effect.succeed("file-explorer" as const),
      }),
    ),
    Layer.succeed(
      RemoteOpenTargets.RemoteOpenTargets,
      makeRemoteOpenTargets({
        resolveTargets: () =>
          Deferred.await(input.lateRemoteTargetsGate).pipe(
            Effect.as([{ kind: "mdns" as const, host: "bench.local" }]),
          ),
        resolveSettledTargets: () =>
          Deferred.await(input.lateRemoteTargetsGate).pipe(
            Effect.as([{ kind: "mdns" as const, host: "bench.local" }]),
          ),
      }),
    ),
    Layer.succeed(
      DirectEndpoints.DirectEndpoints,
      makeDirectEndpoints({
        resolveAvailable: () =>
          Effect.succeed([{ kind: "lan" as const, httpBaseUrl: "http://127.0.0.1:3773/" }]),
        resolve: () =>
          Deferred.await(input.lateDirectEndpointsGate).pipe(
            Effect.as([
              { kind: "lan" as const, httpBaseUrl: "http://127.0.0.1:3773/" },
              { kind: "tailnet" as const, httpBaseUrl: "https://bench.ts.net/" },
            ]),
          ),
      }),
    ),
    Layer.succeed(
      ManagedProjectFolders.ManagedProjectFolders,
      makeManagedProjectFolders({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: input.terminalCwd,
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
        return makeProjectEnrichmentService({
          peek: () => Effect.succeed(available),
          request: () => Effect.void,
          getAvailable: () => Effect.succeed(available),
          readRepositoryIdentity: () => Effect.succeed(FLEET_PROJECT_IDENTITY),
          invalidate: () => Effect.void,
          refreshRepositoryIdentity: () => Effect.void,
          subscribeChanges: PubSub.subscribe(changes),
        });
      }),
    ),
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
    ),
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
    ),
    Layer.succeed(
      GitWorkflowService.GitWorkflowService,
      makeGitWorkflowService({
        localStatus: () => Effect.sync(input.getCurrentVcsLocalStatus),
        repositoryRoot: () => Effect.succeed(input.benchWorkspaceRoot),
        currentBranch: () => Effect.sync(() => input.getCurrentVcsLocalStatus().refName),
        readStatusRefreshRefs: () => Effect.sync(input.getVcsRefStamp),
        readStatusPoll: (_cwd, branch) =>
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
        readRefSnapshot: () => Effect.sync(() => `${input.getVcsRefStamp()}\0wt`),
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
        remoteStatus: () => Effect.succeed(input.vcsRemoteStatus),
        invalidateLocalStatus: () => Effect.void,
        invalidateRemoteStatus: () => Effect.void,
        invalidateStatus: () => Effect.void,
        headPath: () => Effect.succeed(null),
      }),
    ),
  ).pipe(Layer.provideMerge(stageCore));

  const stageSettingsAndRuntime = Layer.mergeAll(
    ServerSettings.layer,
    CommandReceiptStore.layerFromApplicationReceipts,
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
  ).pipe(Layer.provideMerge(stageBaseOverrides));

  const stageMidServices = Layer.mergeAll(
    BackgroundPolicy.layer,
    LegacyV1ThreadImporter.layer,
    Layer.effect(
      EnvironmentTheme.EnvironmentThemeService,
      Effect.map(EnvironmentTheme.EnvironmentThemeService, (base) =>
        EnvironmentTheme.EnvironmentThemeService.of({
          ...base,
          streamChanges: Stream.never,
        }),
      ),
    ).pipe(Layer.provide(EnvironmentTheme.layer)),
  ).pipe(Layer.provideMerge(stageSettingsAndRuntime));

  return Layer.mergeAll(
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
    VcsStatusBroadcaster.layer.pipe(
      Layer.provide(
        Layer.succeed(
          VcsAutomaticFetchInterval.VcsAutomaticFetchInterval,
          Effect.succeed(Duration.hours(1)),
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(stageMidServices));
}
