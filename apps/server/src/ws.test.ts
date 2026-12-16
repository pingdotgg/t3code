import * as UsageLimitLogin from "./usage/UsageLimitLoginService.ts";
import { noiseHttpSession } from "./auth/noiseHttp.ts";
import * as WorkItems from "./work-items/WorkItemService.ts";
import * as DeliveryAutomation from "./work-items/DeliveryAutomationService.ts";
import * as DeliverySync from "./work-items/DeliverySyncReactor.ts";
import * as WechatBridge from "./communication/WechatBridge.ts";
import * as DaxiangApproval from "./communication/DaxiangApprovalService.ts";
import * as WorkspaceRecovery from "./workspace/WorkspaceRecovery.ts";
import * as ManagedWorktrees from "./workspace/ManagedWorktrees.ts";
import * as WorkspaceCheckout from "./workspace/WorkspaceCheckout.ts";
import * as WorkspaceAccess from "./workspace/WorkspaceAccess.ts";
import * as ThreadPrediction from "./textGeneration/ThreadPrediction.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bind an isolated WebSocket negotiation fixture.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ATTACHMENT_TRANSFER_CHUNK_BYTES,
  AuthAccessReadScope,
  AuthEnvironmentScope,
  AuthOrchestrationOperateScope,
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type ManagedPolicySummary,
  type WorkflowRun,
  type WorkflowStep,
  AuthSessionId,
  AuthSourceControlWriteScope,
  AuthTerminalReadScope,
  CONNECT_NOISE_PATH,
  decodeNoiseMediaFrame,
  encodeNoiseMediaControl,
  encodeNoiseMediaData,
  CommandId,
  GitCommandError,
  SourceControlRepositoryError,
  AuthTerminalOperateScope,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadFamily,
  OrchestrationV2WorktreeThreadIds,
  EnvironmentId,
  EventId,
  GitManagerError,
  VcsProcessSpawnError,
  MessageId,
  mcpClientScopes,
  ProjectId,
  ThreadId,
  TurnItemId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  WS_METHODS,
  WsRpcGroup,
  WsServerRefreshProvidersRpc,
  WsSubscribeServerConfigRpc,
  isListedThreadLineage,
  OrchestrationV2ThreadStreamItem,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  ServerConfigStreamEvent,
  ServerSettingsUpdateResult,
  applyServerProviderDeltas,
  applyServerSettingsWirePatch,
  expandCompactServerConfig,
  expandProviderModelCapabilities,
  type AuthAccessStreamEvent,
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
  type OrchestrationProjectShell,
  type ProviderOptionDescriptor,
  type ServerProvider,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  KEYBINDINGS_DEFAULTS_DIGEST,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";
import { SOCKET_FRAME_PARTS_QUERY_PARAM } from "@t3tools/shared/socketFrameParts";
import * as Deferred from "effect/Deferred";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import {
  Headers,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as Context from "effect/Context";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as ProviderInstallationGate from "./provider/ProviderInstallationGate.ts";
import * as Ws from "./ws.ts";
import * as Socket from "effect/socket/Socket";
import { type Rpc, RpcClient, RpcGroup, RpcMessage, RpcSerialization, RpcServer } from "effect/rpc";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import {
  applyShellStreamEvents,
  mergeShellSnapshotProjects,
} from "../../../packages/client-runtime/src/state/shellReducer.ts";
import * as Statement from "effect/sql/Statement";

import * as AssetSigner from "./assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as AgentSessionImporter from "./project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "./project/AgentSessionScanner.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as ProviderInstanceService from "./provider/ProviderInstanceService.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as BuiltInDrivers from "./sourceControl/builtInDrivers.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as ClaudeInstallation from "./provider/ClaudeInstallation.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import {
  applyThreadStreamItem,
  initialThreadStreamState,
} from "../../../packages/client-runtime/src/state/threadStream.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import { createNoisePin } from "./auth/connectNoise.ts";
import { connectNoiseClient } from "./auth/connectNoise.testkit.ts";
import { makeDpopKey } from "./auth/dpop.testkit.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import { AgentAwarenessRelay } from "./relay/AgentAwarenessRelay.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ThreadWorkspaceService from "./project/ThreadWorkspaceService.ts";
import * as McpAppRequests from "./mcpApps/McpAppRequests.ts";
import * as AgentMcpServers from "./mcp/AgentMcpServers.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpSignIn from "./mcpApps/McpSignIn.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as OtlpEndpointCheck from "./observability/OtlpEndpointCheck.ts";
import * as SpotlightExclusion from "./environment/SpotlightExclusion.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as PeerLinkRequests from "./peer/PeerLinkRequests.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as ThreadHandoff from "./peer/handoff/ThreadHandoff.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as ProjectConfigurationService from "./project/ProjectConfigurationService.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "./provider/ProviderAuthService.ts";
import * as AcpRegistrySessions from "./provider/AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";
import * as Workflows from "./workflows/Workflows.ts";
import * as WorkflowRuntime from "./workflows/WorkflowRuntime.ts";
import * as SecretRequests from "./secrets/SecretRequests.ts";
import * as GuestShareService from "./guest/GuestShareService.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as NpmRelease from "./cloud/npmRelease.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as BranchIssueService from "./sourceControl/BranchIssueService.ts";
import * as RequirementIssueService from "./sourceControl/IssueService.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import * as SourceControlToolMaintenance from "./sourceControl/SourceControlToolMaintenance.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as SkillManager from "./skills/SkillManager.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as UsageService from "./usage/UsageService.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
import * as LayoutCommandApprovalWrites from "./workspace/LayoutCommandApprovalWrites.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { ThreadWorktreeRestore } from "./workspace/restoreMissingWorktree.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as BotLaneStateStore from "./assistant/BotLaneStateStore.ts";
import * as BotService from "./assistant/BotService.ts";
import * as BotSupervisionLaneService from "./assistant/BotSupervisionLaneService.ts";
import * as BotWatchdogService from "./assistant/BotWatchdogService.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as TextGenerators from "./textGeneration/TextGenerators.ts";
import * as KnownWorkspaces from "./workspace/KnownWorkspaces.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as ServerConfigModule from "./config.ts";
import * as Keybindings from "./keybindings.ts";
import { USAGE_LIMITS_COMMAND } from "@t3tools/shared/usageLimits";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as ServerSettings from "./serverSettings.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import { RpcInstrumentation, rpcInstrumentationLayer } from "./observability/RpcInstrumentation.ts";

import * as EventStore from "./orchestration-v2/EventStore.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { projectIdentitiesDigest } from "./orchestration-v2/ShellStream.ts";
import * as LegacyV1ThreadImporter from "./orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ThreadCommandExecutor from "./orchestration-v2/ThreadCommandExecutor.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectEnrichment from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import {
  layerWsRpc,
  projectMutationFailureMessage,
  sameProvidersIgnoringCheckedAt,
  subscribeOrchestrationV2Shell,
  subscribeOrchestrationV2Thread,
  WS_RPC_SERVER_OPTIONS,
} from "./ws.ts";

it("reports invalid workspace directories without exposing unrelated project failure details", () => {
  const workspaceRoot = "/work/shared";
  for (const cause of [
    new WorkspacePaths.WorkspaceRootNotExistsError({
      workspaceRoot,
      normalizedWorkspaceRoot: workspaceRoot,
    }),
    new WorkspacePaths.WorkspaceRootNotDirectoryError({
      workspaceRoot,
      normalizedWorkspaceRoot: workspaceRoot,
    }),
  ]) {
    assert.equal(
      projectMutationFailureMessage(
        new ProjectService.ProjectOperationError({
          operation: "normalize-workspace",
          workspaceRoot,
          cause,
        }),
      ),
      cause.message,
    );
  }
  assert.equal(
    projectMutationFailureMessage(
      new ProjectService.ProjectOperationError({
        operation: "dispatch-project-command",
        cause: new Error("private database detail"),
      }),
    ),
    "Failed to mutate project.",
  );
  const notEmpty = new ProjectService.ProjectNotEmptyError({
    projectId: ProjectId.make("project:occupied"),
  });
  assert.equal(projectMutationFailureMessage(notEmpty), notEmpty.message);
  const rootChangeBlocked = new ProjectService.ProjectWorkspaceRootChangeBlockedError({
    projectId: ProjectId.make("project:legacy-tasks"),
  });
  assert.equal(projectMutationFailureMessage(rootChangeBlocked), rootChangeBlocked.message);
});

it("sameProvidersIgnoringCheckedAt ignores volatile check stamps but catches real and legacy snapshot changes", () => {
  const base: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-25T00:00:00.000Z",
    models: [{ slug: "gpt", name: "GPT", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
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
  };

  assert.isTrue(
    sameProvidersIgnoringCheckedAt(
      [base],
      [
        {
          ...base,
          checkedAt: "2026-10-25T00:05:00.000Z",
          usageLimits: { ...base.usageLimits!, checkedAt: "2026-10-25T00:05:00.000Z" },
          versionAdvisory: {
            ...base.versionAdvisory!,
            checkedAt: "2026-10-25T00:05:00.000Z",
          },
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
          workspaceSnapshots: [
            { cwd: "/repo", checkedAt: "2026-10-25T00:05:00.000Z", slashCommands: [], skills: [] },
          ],
        },
      ],
    ),
  );
});
const ReplayTestLayer = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const resumeSkipsUnknownTypes = (scope: "thread" | "shell") =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-01-05T00:00:00.000Z";
    const threadId = ThreadId.make("thread:replay");
    const projectId = ProjectId.make("project:replay");
    const project = {
      id: projectId,
      title: "Replay",
      workspaceRoot: "/tmp/replay",
      defaultModelSelection: null,
      scripts: [],
      createdAt: now,
      updatedAt: now,
    } satisfies OrchestrationProjectShell;
    const insert = (version: number, unknown = false) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`replay:${version}`}, ${scope === "thread" ? "thread" : "project"},
          ${scope === "thread" ? threadId : projectId}, ${version},
          ${unknown ? "future.event" : scope === "thread" ? "provider-session.detached" : "project.meta-updated"},
          ${now}, 'server', ${JSON.stringify(
            scope === "thread"
              ? { providerSessionId: "session:replay", detachedAt: now }
              : { projectId, updatedAt: now },
          )}, '{}', 2
        ) RETURNING sequence
      `;
    const [before] = yield* insert(0);
    yield* insert(1, true);
    const [after] = yield* insert(2);
    const [highWater] = yield* insert(3, true);
    const updates = yield* PubSub.unbounded();
    let liveSequence = 0;
    const consume = <A extends { readonly kind: string; readonly sequence?: number }, E, R>(
      stream: Stream.Stream<A, E, R>,
    ) =>
      stream.pipe(
        Stream.tap((item) =>
          Effect.gen(function* () {
            if (item.kind !== "synchronized") return;
            const [live] = yield* insert(4);
            liveSequence = live!.sequence;
            const events = yield* store
              .readApplicationEvents({
                afterSequence: highWater!.sequence,
                throughSequence: liveSequence,
              })
              .pipe(Stream.runCollect);
            yield* store.publishCommitted(events);
          }),
        ),
        Stream.takeUntil((item) => item.sequence === liveSequence),
        Stream.map((item) => ({
          kind: item.kind as string,
          sequence: item.sequence,
          throughSequence: "throughSequence" in item ? item.throughSequence : undefined,
        })),
        Stream.runCollect,
      );
    const subscription = Effect.gen(function* () {
      return scope === "thread"
        ? yield* subscribeOrchestrationV2Thread({
            threadId,
            afterSequence: before!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.flatMap(consume))
        : yield* subscribeOrchestrationV2Shell({
            afterSequence: before!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.flatMap(consume));
    });
    const items = yield* subscription.pipe(
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        getShellSnapshot: () => Effect.die("shell resume must not load a full snapshot"),
        listActiveSubagentThreadIds: () => Effect.succeed([]),
        streamStoredEventsFrom: (
          input: Parameters<
            ThreadManagement.ThreadManagementService["Service"]["streamStoredEventsFrom"]
          >[0],
        ) => {
          assert.equal(input?.afterSequence, highWater!.sequence);
          return store
            .streamApplicationEvents({ afterSequence: input?.afterSequence ?? 0 })
            .pipe(Stream.filter((event): event is OrchestrationV2StoredEvent => "event" in event));
        },
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        listShells: () => Effect.succeed([]),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectService.ProjectService, {
        getShell: () => Effect.succeedSome(project),
      } as unknown as ProjectService.ProjectService["Service"]),
      Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(updates),
      } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
    );
    assert.deepEqual(
      items.map((item) => item.kind),
      scope === "thread"
        ? ["event", "synchronized", "event"]
        : ["project.updated", "synchronized", "project.updated"],
    );
    assert.deepEqual(
      items.flatMap((item) => (item.sequence === undefined ? [] : [item.sequence])),
      [after!.sequence, liveSequence],
    );
    assert.equal(
      items.find((item) => item.kind === "synchronized")?.throughSequence,
      scope === "shell" ? highWater!.sequence : undefined,
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer));

it.effect("thread resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("thread"),
);

// Shell updates batch through `Stream.groupedWithin`, whose window needs real time to close.
it.live("shell resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("shell"),
);

it.effect("coalesces streaming replay before synchronization and the live tail", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:streaming-replay");
    const now = "2026-10-27T00:00:00.000Z";
    const insert = (version: number, text: string, streaming: boolean) => sql<{
      sequence: number;
    }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`streaming-replay:${version}`}, 'thread', ${threadId}, ${version}, 'message.updated',
        ${now}, 'server', ${JSON.stringify({
          createdBy: "agent",
          creationSource: "web",
          id: "message:streaming-replay",
          threadId,
          runId: null,
          nodeId: null,
          role: "assistant",
          text,
          attachments: [],
          streaming,
          createdAt: now,
          updatedAt: now,
        })}, '{}', 2
      ) RETURNING sequence
    `;
    yield* insert(0, "H", true);
    yield* insert(1, "He", true);
    const [latest] = yield* insert(2, "Hello", true);
    const [completed] = yield* insert(3, "Hello!", false);
    const items = yield* subscribeOrchestrationV2Thread({
      threadId,
      afterSequence: 0,
      requestCompletionMarker: true,
    }).pipe(
      Effect.flatMap(Stream.runCollect),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        streamStoredEventsFrom: () =>
          Stream.unwrap(
            insert(4, "Next", false).pipe(
              Effect.map(() =>
                store.readAgentEvents({ threadId, afterSequence: completed!.sequence }),
              ),
            ),
          ),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
    );
    assert.deepEqual(
      items.map((item) =>
        item.kind === "event"
          ? [item.sequence, item.event.type === "message.updated" ? item.event.payload.text : null]
          : [item.kind],
      ),
      [
        [latest!.sequence, "Hello"],
        [completed!.sequence, "Hello!"],
        ["synchronized"],
        [completed!.sequence + 1, "Next"],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell groups read distinct threads once and keep each event's own sequence", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-10-27T00:00:00.000Z";
    const insert = (aggregateKind: "thread" | "project", streamId: string, version: number) =>
      sql<{ sequence: number }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`shell-group:${streamId}:${version}`}, ${aggregateKind}, ${streamId}, ${version},
        ${aggregateKind === "thread" ? "provider-session.detached" : "project.meta-updated"},
        ${now}, 'server', ${JSON.stringify(
          aggregateKind === "thread"
            ? { providerSessionId: "session:shell-group", detachedAt: now }
            : { projectId: streamId, updatedAt: now },
        )}, '{}', 2
      ) RETURNING sequence
    `.pipe(Effect.map(([row]) => row!.sequence));
    const shell = (id: string, archivedAt: string | null = null) =>
      ({ id: ThreadId.make(id), archivedAt }) as unknown as OrchestrationV2ThreadShell;
    const project = {
      id: ProjectId.make("project:group"),
    } as unknown as OrchestrationProjectShell;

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
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          listActiveSubagentThreadIds: () => Effect.succeed([]),
          getShellSnapshot: (options?: { readonly threadIds?: ReadonlyArray<string> }) =>
            Effect.suspend(() => {
              shellReads.push(options?.threadIds);
              return batchFails
                ? Effect.fail("batch failed")
                : Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: Number.MAX_SAFE_INTEGER,
                    threads: [shell("thread:active")],
                    archivedThreads: [shell("thread:archived", now)],
                  });
            }),
          getThreadShell: (threadId: string) =>
            Effect.sync(() => {
              shellReads.push([`scalar:${threadId}`]);
              return threadId === "thread:missing"
                ? null
                : shell(threadId, threadId === "thread:archived" ? now : null);
            }),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(ProjectService.ProjectService, {
          getShell: () => Effect.succeedSome(project),
        } as unknown as ProjectService.ProjectService["Service"]),
        Effect.provideServiceEffect(
          ProjectEnrichment.ProjectEnrichmentService,
          PubSub.unbounded().pipe(
            Effect.map(
              (changes) =>
                ({
                  subscribeChanges: PubSub.subscribe(changes),
                }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
            ),
          ),
        ),
      );

    const collectSummary = (afterSequence: number) =>
      collect(afterSequence).pipe(
        Effect.map((items) =>
          items.flatMap((item): ReadonlyArray<ReadonlyArray<string | number>> =>
            item.kind === "thread.updated"
              ? [[item.kind, item.sequence, item.thread.id]]
              : item.kind === "thread.removed"
                ? [[item.kind, item.sequence, item.threadId]]
                : item.kind === "project.updated"
                  ? [[item.kind, item.sequence, item.project.id]]
                  : [],
          ),
        ),
      );
    const expectedGroup = [
      ["thread.removed", archived, "thread:archived"],
      ["project.updated", projectUpdated, project.id],
      ["thread.updated", active, "thread:active"],
      ["thread.removed", missing, "thread:missing"],
    ];

    assert.deepEqual(yield* collectSummary(after), expectedGroup);
    assert.deepEqual(shellReads, [["thread:archived", "thread:active", "thread:missing"]]);

    shellReads.length = 0;
    assert.deepEqual(yield* collectSummary(active), [
      ["thread.removed", missing, "thread:missing"],
    ]);
    assert.deepEqual(shellReads, [["scalar:thread:missing"]]);

    shellReads.length = 0;
    batchFails = true;
    assert.deepEqual(yield* collectSummary(after), expectedGroup);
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
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    yield* store.publishCommitted(
      yield* store
        .readApplicationEvents({ afterSequence: 0, throughSequence: longGapHead })
        .pipe(Stream.runCollect),
    );
    shellReads.length = 0;
    batchFails = false;
    const longGapItems = Array.from(yield* collect(after));
    assert.deepEqual(
      longGapItems.flatMap((item): ReadonlyArray<ReadonlyArray<string | number>> =>
        item.kind === "thread.updated"
          ? [[item.kind, item.sequence, item.thread.id]]
          : item.kind === "thread.removed"
            ? [[item.kind, item.sequence, item.threadId]]
            : item.kind === "project.updated"
              ? [[item.kind, item.sequence, item.project.id]]
              : [],
      ),
      [
        ["thread.removed", archived, "thread:archived"],
        ["project.updated", projectUpdated, project.id],
        ["thread.removed", missing, "thread:missing"],
        ["thread.updated", longGapHead, "thread:active"],
      ],
    );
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
      const projectId = ProjectId.make("project:filtered-replay");
      const project = {
        id: projectId,
        title: "Filtered",
        workspaceRoot: "/tmp/filtered",
        defaultModelSelection: null,
        scripts: [],
        createdAt: now,
        updatedAt: now,
      } satisfies OrchestrationProjectShell;
      let nextVersion = 0;
      const insertProject = (sequence?: number) =>
        sequence === undefined
          ? sql<{ sequence: number }>`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${`filtered-replay:project:${nextVersion}`}, 'project', ${projectId}, ${nextVersion++},
                'project.meta-updated', ${now}, 'server',
                ${JSON.stringify({ projectId, updatedAt: now })}, '{}', 2
              ) RETURNING sequence
            `.pipe(Effect.map(([row]) => row!.sequence))
          : sql<{ sequence: number }>`
              INSERT INTO orchestration_events (
                sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${sequence}, ${`filtered-replay:project:${nextVersion}`}, 'project', ${projectId}, ${nextVersion++},
                'project.meta-updated', ${now}, 'server',
                ${JSON.stringify({ projectId, updatedAt: now })}, '{}', 2
              ) RETURNING sequence
            `.pipe(Effect.map(([row]) => row!.sequence));
      const insertFilteredSubagentMessages = (count: number) =>
        sql.withTransaction(
          Effect.gen(function* () {
            let last = 0;
            for (let index = 0; index < count; index++) {
              const version = nextVersion++;
              const [row] = yield* sql<{ sequence: number }>`
                INSERT INTO orchestration_events (
                  event_id, aggregate_kind, stream_id, stream_version, event_type,
                  occurred_at, actor_kind, payload_json, metadata_json, application_event_version
                ) VALUES (
                  ${`filtered-replay:subagent:${version}`}, 'thread', ${subagentId}, ${version},
                  'message.updated', ${now}, 'server', ${JSON.stringify({
                    createdBy: "agent",
                    creationSource: "web",
                    id: `message:filtered:${version}`,
                    threadId: subagentId,
                    runId: null,
                    nodeId: null,
                    role: "assistant",
                    text: "delta",
                    attachments: [],
                    streaming: true,
                    createdAt: now,
                    updatedAt: now,
                  })}, '{}', 2
                ) RETURNING sequence
              `;
              last = row!.sequence;
            }
            return last;
          }),
        );

      const baseline = yield* insertProject(10_000);
      assert.equal(baseline, 10_000);
      const afterFiltered = yield* insertFilteredSubagentMessages(900);
      assert.equal(afterFiltered, 10_900);

      const runShell = (
        input: Parameters<typeof subscribeOrchestrationV2Shell>[0],
        eventStore: OrchestrationEventStore.OrchestrationEventStore["Service"] = {
          ...store,
          streamProjectedApplicationEvents: () => Stream.empty,
        },
      ) =>
        subscribeOrchestrationV2Shell(input).pipe(
          Effect.flatMap(Stream.runCollect),
          Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, eventStore),
          Effect.provideService(ThreadManagement.ThreadManagementService, {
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
          } as unknown as ThreadManagement.ThreadManagementService["Service"]),
          Effect.provideService(ProjectStore.ProjectStoreV2, {
            listShells: () => Effect.succeed([]),
          } as unknown as ProjectStore.ProjectStoreV2["Service"]),
          Effect.provideService(ProjectService.ProjectService, {
            getShell: () => Effect.succeedSome(project),
          } as unknown as ProjectService.ProjectService["Service"]),
          Effect.provideServiceEffect(
            ProjectEnrichment.ProjectEnrichmentService,
            PubSub.unbounded().pipe(
              Effect.tap(PubSub.shutdown),
              Effect.map(
                (changes) =>
                  ({
                    subscribeChanges: PubSub.subscribe(changes),
                  }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
              ),
            ),
          ),
        );

      // 1. 900 filtered subagent events emit only a verified synchronized marker at 10,900.
      const firstResume = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(firstResume, [{ kind: "synchronized", throughSequence: 10_900 }]);

      // Idle resume at highWater omits throughSequence.
      const idleResume = Array.from(
        yield* runShell({
          afterSequence: afterFiltered,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(idleResume, [{ kind: "synchronized" }]);

      // Full snapshot omits throughSequence on synchronized (snapshot already carries snapshotSequence).
      const fullSnapshot = Array.from(
        yield* runShell({
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(
        fullSnapshot.map((item) => (item.kind === "synchronized" ? item : { kind: item.kind })),
        [{ kind: "snapshot" }, { kind: "synchronized" }],
      );

      // Old client omitting requestCompletionMarker receives no synchronized marker.
      const legacyClient = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
        }),
      );
      assert.deepEqual(legacyClient, []);

      // 2. 101 more events push the gap from baseline to 1,001 (> 1,000), including one visible delta.
      const visible = yield* insertProject();
      const afterSecondGap = yield* insertFilteredSubagentMessages(100);
      assert.equal(afterSecondGap, 11_001);

      // Resuming from the certified 10,900 delivers the visible delta strictly before synchronized(11,001).
      const secondResume = Array.from(
        yield* runShell({
          afterSequence: afterFiltered,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(
        secondResume.map((item) =>
          item.kind === "project.updated" ? { kind: item.kind, sequence: item.sequence } : item,
        ),
        [
          { kind: "project.updated", sequence: visible },
          { kind: "synchronized", throughSequence: 11_001 },
        ],
      );

      // Without the advanced cursor, baseline (10,000) would now be refused with snapshot-required.
      const staleResume = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(staleResume, [{ kind: "snapshot-required" }]);

      // 3. A mid-replay projection failure fails the stream and never emits synchronized.
      const runFailingReplay = (afterSequence: number) =>
        Effect.gen(function* () {
          const emittedBeforeFailure: Array<unknown> = [];
          const exit = yield* subscribeOrchestrationV2Shell({
            afterSequence,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          }).pipe(
            Effect.flatMap((stream) =>
              stream.pipe(
                Stream.tap((item) =>
                  Effect.sync(() => {
                    emittedBeforeFailure.push(item);
                  }),
                ),
                Stream.runDrain,
              ),
            ),
            Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, {
              ...store,
              streamProjectedApplicationEvents: () => Stream.empty,
            }),
            Effect.provideService(ThreadManagement.ThreadManagementService, {
              listActiveSubagentThreadIds: () => Effect.succeed([subagentId]),
            } as unknown as ThreadManagement.ThreadManagementService["Service"]),
            Effect.provideService(ProjectStore.ProjectStoreV2, {
              listShells: () => Effect.succeed([]),
            } as unknown as ProjectStore.ProjectStoreV2["Service"]),
            Effect.provideService(ProjectService.ProjectService, {
              getShell: () => Effect.fail("project read failed"),
            } as unknown as ProjectService.ProjectService["Service"]),
            Effect.provideServiceEffect(
              ProjectEnrichment.ProjectEnrichmentService,
              PubSub.unbounded().pipe(
                Effect.map(
                  (changes) =>
                    ({
                      subscribeChanges: PubSub.subscribe(changes),
                    }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
                ),
              ),
            ),
            Effect.exit,
          );
          assert.isTrue(Exit.isFailure(exit));
          assert.deepEqual(emittedBeforeFailure, []);
        });
      yield* runFailingReplay(afterFiltered);

      // 4. Changed-key replay (> 1,000 events in ShellChangeLog) certifies throughSequence on
      //    both visible+filtered and all-filtered/empty replays, and never on failed or evicted resumes.
      const publishRange = (fromExclusive: number, throughInclusive: number) =>
        store
          .readApplicationEvents({
            afterSequence: fromExclusive,
            throughSequence: throughInclusive,
          })
          .pipe(Stream.runCollect, Effect.flatMap(store.publishCommitted));
      yield* publishRange(baseline - 1, afterSecondGap);

      const changesWithVisible = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(
        changesWithVisible.map((item) =>
          item.kind === "project.updated" ? { kind: item.kind, sequence: item.sequence } : item,
        ),
        [
          { kind: "project.updated", sequence: visible },
          { kind: "synchronized", throughSequence: afterSecondGap },
        ],
      );

      // Changed-key replay mid-projection failure never emits synchronized.
      yield* runFailingReplay(baseline);

      // Purely filtered > 1,000-event changed-key replay emits only synchronized(throughSequence).
      const afterLongFiltered = yield* insertFilteredSubagentMessages(1_050);
      yield* publishRange(afterSecondGap, afterLongFiltered);
      const changesAllFiltered = Array.from(
        yield* runShell({
          afterSequence: afterSecondGap,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(changesAllFiltered, [
        { kind: "synchronized", throughSequence: afterLongFiltered },
      ]);

      // Oversize event replay falls back to verified changed-key replay when covered, or refuses when not.
      const oversizeStore: OrchestrationEventStore.OrchestrationEventStore["Service"] = {
        ...store,
        streamProjectedApplicationEvents: () => Stream.empty,
        getReplayStats: () => Effect.succeed({ eventCount: 1, rawPayloadBytes: 9 * 1024 * 1024 }),
      };
      const oversizeCovered = Array.from(
        yield* runShell(
          {
            afterSequence: afterSecondGap,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          },
          oversizeStore,
        ),
      );
      assert.deepEqual(oversizeCovered, [
        { kind: "synchronized", throughSequence: afterLongFiltered },
      ]);

      // Evicting the cursor from ShellChangeLog (> 50 distinct keys) forces snapshot-required or an
      // authoritative snapshot without throughSequence.
      const evictedHead = yield* sql.withTransaction(
        Effect.gen(function* () {
          let last = afterLongFiltered;
          for (let index = 0; index < 51; index++) {
            const evictProjectId = ProjectId.make(`project:evict:${index}`);
            const version = nextVersion++;
            const [row] = yield* sql<{ sequence: number }>`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${`filtered-replay:evict:${version}`}, 'project', ${evictProjectId}, 0,
                'project.meta-updated', ${now}, 'server',
                ${JSON.stringify({ projectId: evictProjectId, updatedAt: now })}, '{}', 2
              ) RETURNING sequence
            `;
            last = row!.sequence;
          }
          return last;
        }),
      );
      yield* publishRange(afterLongFiltered, evictedHead);
      const evictedRefused = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(evictedRefused, [{ kind: "snapshot-required" }]);
      const evictedSnapshot = Array.from(
        yield* runShell({
          afterSequence: baseline,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(
        evictedSnapshot.map((item) => (item.kind === "synchronized" ? item : { kind: item.kind })),
        [{ kind: "snapshot" }, { kind: "synchronized" }],
      );
      const oversizeEvicted = Array.from(
        yield* runShell(
          {
            afterSequence: afterLongFiltered,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          },
          oversizeStore,
        ),
      );
      assert.deepEqual(oversizeEvicted, [{ kind: "snapshot-required" }]);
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
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-12-05T00:00:00.000Z";
      const versions = new Map<string, number>();
      const insert = (threadId: ThreadId, transcript = false) => {
        const version = versions.get(threadId) ?? 0;
        versions.set(threadId, version + 1);
        return sql<{ sequence: number }>`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            ${`wake:${threadId}:${version}`}, 'thread', ${threadId}, ${version},
            ${transcript ? "message.updated" : "provider-session.detached"}, ${now}, 'server',
            ${JSON.stringify(
              transcript
                ? {
                    createdBy: "agent",
                    creationSource: "web",
                    id: `message:wake:${version}`,
                    threadId,
                    runId: null,
                    nodeId: null,
                    role: "assistant",
                    text: "Working",
                    attachments: [],
                    streaming: true,
                    createdAt: now,
                    updatedAt: now,
                  }
                : { providerSessionId: "session:wake", detachedAt: now },
            )}, '{}', 2
          ) RETURNING sequence
        `.pipe(Effect.map(([row]) => row!.sequence));
      };
      const publish = (afterSequence: number) =>
        Effect.gen(function* () {
          yield* store.publishCommitted(
            yield* store
              .readApplicationEvents({
                afterSequence,
                throughSequence: yield* store.latestApplicationSequence,
              })
              .pipe(Stream.runCollect),
          );
        });
      const shell = (id: string, parent: string | null, title: string | null = null) =>
        ({
          id: ThreadId.make(id),
          projectId: ProjectId.make("project:wake"),
          title: title ?? id,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          pinnedAt: null,
          snoozedUntil: null,
          lineage: {
            parentThreadId: parent === null ? null : ThreadId.make(parent),
            relationshipToParent: parent === null ? null : "subagent",
            rootThreadId: ThreadId.make("thread:root"),
          },
          status: "completed",
          activityRunStatus: title === null ? null : "running",
          pendingRuntimeRequest: null,
          pendingBackgroundTasks: [],
        }) as unknown as OrchestrationV2ThreadShell;
      const root = shell("thread:root", null);
      const middle = shell("thread:middle", "thread:root");
      let child = shell("thread:child", "thread:middle");
      const rows = () => [root, middle, child];
      const work = (title: string) =>
        Effect.suspend(() => {
          child = shell("thread:child", "thread:middle", title);
          return insert(child.id);
        });

      // The client holds a trimmed snapshot: the dormant middle and child are left out.
      const cursor = yield* insert(root.id);
      const filtered = mode === "changes" ? 1_100 : 10;
      for (let index = 0; index < filtered; index++) yield* insert(child.id, true);
      let wake = isLiveWake ? 0 : yield* work("Working");
      const highWater = yield* store.latestApplicationSequence;
      // Leave the log cold in the stored-event case, as after a server restart.
      if (mode !== "events") yield* publish(0);

      let again = 0;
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
                  yield* publish(highWater);
                } else if (
                  again === 0 &&
                  wake > 0 &&
                  (item.kind === "snapshot" || ("sequence" in item && item.sequence >= wake))
                ) {
                  // The child works on, so the chain the client now holds is enough.
                  const before = yield* store.latestApplicationSequence;
                  again = yield* work("Still working");
                  yield* publish(before);
                }
              }),
            ),
            Stream.takeUntil((item) => "sequence" in item && item.sequence === again),
            Stream.runCollect,
          ),
        ),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          listActiveSubagentThreadIds: () => Effect.succeed([middle.id, child.id]),
          getThreadShell: (threadId: string) =>
            Effect.sync(() => rows().find((row) => row.id === threadId) ?? null),
          getShellSnapshot: (options?: { readonly threadIds?: ReadonlyArray<string> }) =>
            Effect.sync(() => ({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads: rows().filter((row) => options?.threadIds?.includes(row.id) ?? true),
              archivedThreads: [],
            })),
          listActiveShellIndex: () =>
            Effect.sync(() =>
              rows().map((row) => ({
                ...row,
                mayBeLive: row.activityRunStatus !== null,
                hasRemoteTasks: false,
              })),
            ),
          readShellSnapshot: (options: { readonly threadIds?: ReadonlyArray<string> }) =>
            Effect.succeed(
              Effect.sync(() => ({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: rows().filter((row) => options.threadIds?.includes(row.id) ?? true),
                archivedThreads: [],
              })),
            ),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as unknown as ProjectService.ProjectService["Service"],
        ),
        Effect.provideServiceEffect(
          ProjectEnrichment.ProjectEnrichmentService,
          PubSub.unbounded().pipe(
            Effect.map(
              (changes) =>
                ({
                  subscribeChanges: PubSub.subscribe(changes),
                }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
            ),
          ),
        ),
      );

      // The client's reducer commits a cursor after each item, and the completion marker moves it
      // past the filtered events it certifies.
      let held: OrchestrationV2ShellSnapshot = {
        schemaVersion: 1,
        snapshotSequence: cursor,
        projects: [],
        threads: [root],
        archivedThreads: [],
      };
      for (const item of items) {
        if (item.kind === "snapshot") {
          held = mergeShellSnapshotProjects(held, item.snapshot);
        } else if (item.kind === "synchronized" && item.throughSequence !== undefined) {
          held = {
            ...held,
            snapshotSequence: Math.max(held.snapshotSequence, item.throughSequence),
          };
        } else if ("sequence" in item) {
          held = applyShellStreamEvents(held, [item]);
        }
      }
      const byId = new Map(held.threads.map((thread) => [thread.id, thread] as const));
      let listed = byId.get(child.id);
      while (listed?.lineage.parentThreadId != null && !isListedThreadLineage(listed.lineage)) {
        listed = byId.get(listed.lineage.parentThreadId);
      }
      assert.equal(listed?.id, root.id);
      assert.equal(byId.get(child.id)?.title, "Still working");
      // One snapshot carries the chain; the child's next update goes out alone.
      const kinds = items.map((item) =>
        item.kind === "thread.updated"
          ? `${item.thread.id}@${item.sequence}`
          : item.kind === "thread.patched"
            ? `patch:${item.threadId}@${item.sequence}`
            : item.kind,
      );
      assert.deepEqual(
        kinds,
        compactDeltas
          ? ["synchronized", "snapshot", `patch:${child.id}@${again}`]
          : isLiveWake
            ? ["synchronized", "snapshot", `${child.id}@${again}`]
            : ["snapshot", "synchronized", `${child.id}@${again}`],
      );
      if (compactDeltas) {
        const syncItem = items[0];
        const snapItem = items[1];
        const patchItem = items[2];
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
    const owner = { threadId, runId: null, nodeId: null, createdAt: at, updatedAt: at };
    // DateTime memoizes its formatted parts, so only the plain records are frozen.
    const freeze = <A>(value: A): A => {
      if (typeof value === "object" && value !== null && !DateTime.isDateTime(value)) {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
      return value;
    };
    let serializedEvents = 0;
    const rawLive: ReadonlyArray<OrchestrationV2StoredEvent> = [
      {
        sequence: 1,
        commandId: null,
        event: {
          id: EventId.make("event:shared-live:message"),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            ...owner,
            id: messageId,
            role: "assistant",
            text: "Done",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
          },
        },
      },
      {
        sequence: 2,
        commandId: null,
        event: {
          id: EventId.make("event:shared-live:reply"),
          type: "turn-item.updated",
          threadId,
          occurredAt: at,
          payload: {
            ...owner,
            id: TurnItemId.make("item:shared-live:reply"),
            type: "assistant_message",
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            title: null,
            status: "completed",
            messageId,
            text: "Done",
            streaming: false,
            startedAt: at,
            completedAt: at,
          },
        },
      },
    ];
    for (const entry of rawLive) {
      Object.defineProperty(entry.event, "toJSON", {
        value() {
          serializedEvents += 1;
          return { ...entry.event };
        },
      });
    }
    const live = freeze(rawLive);
    // The EventSink hands every subscriber the same projected objects.
    const subscribe = (acceptDedupedBodies: boolean) =>
      subscribeOrchestrationV2Thread({ threadId, afterSequence: 0, acceptDedupedBodies }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: () => Stream.fromIterable(live),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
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
    // The live buffer sizes each shared item once, not once per subscriber.
    assert.equal(serializedEvents, live.length);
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
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        listActiveSubagentThreadIds: () => Effect.succeed([]),
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        ...projects,
        listShells: (options) =>
          projects
            .listShells(options)
            .pipe(Effect.tap((rows) => Effect.sync(() => rowsRead.push(rows.length)))),
      }),
      Effect.provideService(
        ProjectService.ProjectService,
        {} as ProjectService.ProjectService["Service"],
      ),
      Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(changes),
        getAvailable: () => Effect.succeed(unresolved),
      } as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"]),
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
      ({
        id: ThreadId.make(id),
        projectId: "project",
        archivedAt: null,
        status: activityRunStatus ?? "completed",
        activityRunStatus,
        pendingRuntimeRequest: null,
        pendingBackgroundTasks: [],
        settledOverride: settledDaysAgo === null ? null : "settled",
        settledAt:
          settledDaysAgo === null ? null : DateTime.makeUnsafe(-settledDaysAgo * 86_400_000),
        lineage: {
          parentThreadId: parent === null ? null : ThreadId.make(parent),
          relationshipToParent: parent === null ? null : "subagent",
          rootThreadId: ThreadId.make(root),
        },
      }) as unknown as OrchestrationV2ThreadShell;
    const threads = [
      shell("parent", null, null),
      shell("idle", "parent", null),
      shell("live", "parent", "running"),
      ...Array.from({ length: 25 }, (_, index) => shell(`recent-${index}`, null, null, 1)),
      shell("old", null, null, 30),
      shell("remote-parent", null, null, 40),
      shell("remote-child-parent", "parent", null),
      // A live grandchild keeps the idle subagent between it and its root.
      shell("chain-middle", "parent", null),
      shell("chain-leaf", "chain-middle", "running", null, "parent"),
      // A dormant chain is left out, but its older settled root stays listed.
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
        Effect.provideService(ThreadManagement.ThreadManagementService, {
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
          readShellSnapshot: (options?: { readonly threadIds?: ReadonlyArray<string> }) =>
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
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(ProjectService.ProjectService, {
          getShell: () => Effect.succeedNone,
        } as unknown as ProjectService.ProjectService["Service"]),
        Effect.provideServiceEffect(
          ProjectEnrichment.ProjectEnrichmentService,
          PubSub.unbounded().pipe(
            Effect.map(
              (changes) =>
                ({
                  subscribeChanges: PubSub.subscribe(changes),
                }) as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"],
            ),
          ),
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
    // A linked environment's clients nest its task under its parent, so that parent stays: an
    // older settled thread or an idle subagent.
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

// Build the production RPC layer; unrelated capabilities fail if this test calls them.
const layerUnusedConfigRpcServices = Layer.mergeAll(
  Layer.mock(BuiltInDrivers.SourceControlDrivers)({ kinds: [], loaded: () => [] }),
  Layer.mock(KnownWorkspaces.KnownWorkspaces)({}),
  Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
  Layer.mock(DocumentText.DocumentText)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(SecretCheck.SecretCheck)({}),
  Layer.mock(WorkspacePaths.WorkspacePaths)({}),
  Layer.mock(TraceDiagnostics.TraceDiagnostics)({}),
  Layer.mock(BotService.BotService)({}),
  Layer.mock(BotWatchdogService.BotWatchdogService)({}),
  Layer.mock(BotLaneStateStore.BotLaneStateStore)({}),
  Layer.mock(BotSupervisionLaneService.BotSupervisionLaneService)({}),
  Layer.mock(TriageService.TriageService)({}),
  Layer.mock(TextGenerators.TextGenerators)({}),
  Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
  Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
  Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
  Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
  Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({}),
  Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
  Layer.mock(AgentSessionScanner.AgentSessionScanner)({}),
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
  Layer.mock(ClaudeInstallation.ClaudeInstallation)({}),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(EnvironmentTheme.EnvironmentThemeService)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(AgentAwarenessRelay)({ readActivity: () => Effect.succeed([]) }),
  Layer.mock(HostResources.HostResources)({}),
  Layer.mock(McpAppRequests.McpAppRequests)({}),
  Layer.mock(McpSignIn.McpSignIn)({}),
  McpProviderSessions.layer,
  Layer.mock(AgentMcpServers.AgentMcpServers)({}),
  Layer.mock(ModelManifest.ModelManifest)({}),
  Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(OtlpEndpointCheck.OtlpEndpointCheck)({}),
  Layer.mock(SpotlightExclusion.SpotlightExclusion)({}),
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
  Layer.mock(ProjectConfigurationService.ProjectConfigurationService)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(ProjectStore.ProjectStoreV2)({}),
  Layer.mock(ProviderAuthService.ProviderAuthService)({}),
  Layer.mock(ProviderInstallation.ProviderInstallation)({}),
  Layer.mock(ProviderInstanceService.ProviderInstanceService)({}),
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
  Layer.mock(WorkItems.WorkItemService)({}),
  Layer.mock(DeliveryAutomation.DeliveryAutomationService)({}),
  Layer.mock(DeliverySync.DeliverySyncReactor)({}),
  Workflows.layerDisabled,
  Layer.mock(WorkflowRuntime.WorkflowDefinitions)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(SecretResolver.SecretResolver)({}),
  Layer.mock(GuestShareService.GuestShareService)({}),
  Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({}),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
  Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
  Layer.mock(NpmRelease.NpmRelease)({}),
  Layer.mock(SessionStore.SessionStore)({ cookieName: "config-test", legacyCookieName: undefined }),
  Layer.mock(SourceControlDiscovery.SourceControlDiscovery)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(BranchIssueService.BranchIssueService)({}),
  Layer.mock(RequirementIssueService.IssueService)({}),
  Layer.mock(SourceControlSignIn.SourceControlSignIn)({}),
  Layer.mock(SourceControlToolMaintenance.SourceControlToolMaintenance)({}),
  Layer.mock(StorageCleanup.StorageCleanup)({}),
  Layer.mock(SkillManager.SkillManager)({}),
  Layer.mock(DatabaseStorage.DatabaseStorage)({}),
  Layer.mock(TerminalManager.TerminalManager)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadManagement.ThreadManagementService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(ThreadPrediction.ThreadPrediction)({}),
  Layer.mock(UsageService.UsageService)({}),
  Layer.mock(UsageLimitLogin.UsageLimitLoginService)({}),
  Layer.mock(VcsProvisioningService.VcsProvisioningService)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(WorkspaceRecovery.WorkspaceRecovery)({}),
  Layer.mock(ManagedWorktrees.ManagedWorktrees)({}),
  Layer.mock(WorkspaceCheckout.WorkspaceCheckout)({}),
  Layer.mock(WorkspaceAccess.WorkspaceAccess)({
    validate: () => Effect.void,
    run: (_input, operation) => operation,
  }),
  Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
  Layer.mock(TaskFolders.TaskFolders)({}),
  Layer.mock(ThreadWorktreeRestore)({}),
  Layer.mock(LayoutCommandApprovalWrites.LayoutCommandApprovalWrites)({}),
  Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
  Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
  FeatureFlags.layerTest(),
);

const layerConfigSources = Layer.mergeAll(
  Layer.mock(WechatBridge.WechatBridge)({}),
  Layer.mock(DaxiangApproval.DaxiangApprovalService)({}),
  Keybindings.layer,
  AssetSigner.layer.pipe(Layer.provide(ServerSecretStore.layer)),
  WorkspacePreviewRevisions.layer,
  ServerSettings.layer.pipe(
    Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
  ),
).pipe(
  Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
  Layer.provideMerge(
    Layer.fresh(
      ServerConfigModule.layerTest(process.cwd(), { prefix: "t3-config-subscription-test-" }),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

it.effect("preserves workspace rejection details in the thread launch RPC error", () =>
  Effect.gen(function* () {
    const detail =
      "Resolve merge conflicts in the current checkout before forking into a new worktree.";
    const commandId = CommandId.make("fork-conflict");
    const projectId = ProjectId.make("fork-project");
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        resolveClientWorkspaceStrategy: ({ workspaceStrategy }) =>
          Effect.succeed(workspaceStrategy),
        checkWorktreeBase: () => Effect.void,
        launch: () =>
          Effect.fail(
            new ThreadLaunchService.ThreadLaunchError({
              operation: "provision-worktree",
              commandId,
              projectId,
              cause: new GitCommandError({
                operation: "carryCheckoutChanges",
                command: "git ls-files --unmerged",
                cwd: "/repo",
                detail,
              }),
            }),
          ),
      }),
      Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
        enqueueCommand: (command) => command,
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitLogin.UsageLimitLoginService)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const client = yield* RpcTest.makeClient(WsRpcGroup).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("fork-test"),
            subject: "fork-test",
            method: "browser-session-cookie",
            scopes: [AuthOrchestrationOperateScope],
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(RpcAuthorization.layer([AuthOrchestrationOperateScope])),
        ),
      ),
    );
    const error = yield* client[ORCHESTRATION_V2_WS_METHODS.launchThread]({
      commandId,
      projectId,
      title: "Fork",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: false },
    }).pipe(Effect.flip);
    assert.equal(error._tag, "OrchestrationV2ThreadLaunchError");
    assert.include(error.message, detail);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

const layerSocketTestServices = Layer.mergeAll(
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: process.cwd(),
  }),
  Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
  Layer.mock(ProviderRegistry.ProviderRegistry)({}),
  Layer.mock(UsageLimitLogin.UsageLimitLoginService)({}),
  Layer.mock(UsageLimitSources.UsageLimitSources)({}),
  Layer.mock(ExternalLauncher.ExternalLauncher)({}),
  Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
  Layer.mock(DirectEndpoints.DirectEndpoints)({}),
  Layer.mock(ServerEnvironment.ServerEnvironment)({}),
  Layer.mock(VcsProcess.VcsProcess)({
    run: (input) =>
      Effect.fail(
        new VcsProcessSpawnError({
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          cause: "No VCS commands in the compression fixture",
        }),
      ),
  }),
  ProviderInstallationGate.layer,
  FetchHttpClient.layer,
);

it.effect("project favicon RPC resolves shared roots by ID and retains legacy requests", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-favicon-project-id-" });
    const projects = yield* ProjectStore.ProjectStoreV2.pipe(Effect.provide(ProjectStore.layer));
    const createProject = (name: string, sequence: number) =>
      projects.apply({
        sequence,
        eventId: EventId.make(`favicon-${name}`),
        aggregateKind: "project",
        aggregateId: ProjectId.make(name),
        occurredAt: "2026-11-30T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: ProjectId.make(name),
          title: name,
          workspaceRoot: root,
          faviconPath: `${name}.svg`,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-11-30T00:00:00.000Z",
          updatedAt: "2026-11-30T00:00:00.000Z",
        },
      });
    for (const name of ["first", "second"]) {
      yield* fs.writeFileString(path.join(root, `${name}.svg`), `<svg>${name}</svg>`);
    }
    yield* createProject("first", 1);
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      layerSocketTestServices,
      Layer.succeed(ProjectStore.ProjectStoreV2, projects),
      Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
      WorkspacePaths.layer,
      Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({
        resolvePath: (cwd, selected) => Effect.succeed(path.join(cwd, selected ?? "first.svg")),
      }),
      Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    // Capture the instrumented RPC span so the failure's resource kind is observable.
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const client = yield* RpcTest.makeClient(WsRpcGroup.middleware(RpcInstrumentation)).pipe(
      Effect.provide(
        Layer.merge(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("favicon-test"),
              subject: "favicon-test",
              method: "browser-session-cookie",
              scopes: [AuthFilesystemReadScope, AuthOrchestrationReadScope],
            },
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(
            Layer.provide(services),
            Layer.merge(
              RpcAuthorization.layer([AuthFilesystemReadScope, AuthOrchestrationReadScope]),
            ),
          ),
          rpcInstrumentationLayer,
        ),
      ),
    );
    const legacy = yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "project-favicon", cwd: root },
    });
    assert.equal(legacy.sourcePath, "first.svg");
    yield* createProject("second", 2);
    for (const name of ["first", "second"]) {
      const icon = yield* client[WS_METHODS.assetsCreateUrl]({
        resource: {
          _tag: "project-favicon",
          projectId: ProjectId.make(name),
          cwd: "/untrusted-cache-hint",
          path: "wrong.svg",
        },
      });
      assert.equal(icon.sourcePath, `${name}.svg`);
    }
    const missing = yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "project-favicon", cwd: root, projectId: ProjectId.make("missing") },
    }).pipe(Effect.flip);
    assert.equal(missing._tag, "AssetWorkspaceContextNotFoundError");
    const ambiguous = yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "project-favicon", cwd: root },
    }).pipe(Effect.flip, Effect.withTracer(tracer));
    assert.equal(ambiguous._tag, "AssetWorkspaceContextResolutionError");
    assert.include(ambiguous.message, "(project-favicon)");
    assert.include(ambiguous.message, "Project store operation 'findActiveByWorkspaceRoot'");
    const rpcSpan = spans.find(
      (span) =>
        span.name === `ws.rpc.${WS_METHODS.assetsCreateUrl}` &&
        span.attributes.get("asset.resource_tag") !== undefined,
    );
    assert.equal(rpcSpan?.attributes.get("asset.resource_tag"), "project-favicon");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.live.each([
  { subject: "desktop-bootstrap", extensions: "", framed: false },
  { subject: "one-time-token", extensions: "permessage-deflate", framed: false },
])(
  "negotiates compression for $subject sessions (framed=$framed)",
  ({ subject, extensions, framed }) =>
    Effect.gen(function* () {
      const services = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ServerBrowser.ServerBrowser)({
          profileReporter: Effect.succeed(() => Effect.void),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          authenticateWebSocketUpgrade: () =>
            Effect.succeed({
              sessionId: AuthSessionId.make("compression-test"),
              subject,
              method: "bearer-access-token",
              scopes: [],
            }),
        }),
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "compression-test",
          legacyCookieName: undefined,
          markConnected: () => Effect.void,
          markDisconnected: () => Effect.void,
          awaitInvalidation: () => Effect.never,
        }),
        ManagedPolicy.layerTest(),
        Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({}),
        layerSocketTestServices,
      );
      const context = yield* Layer.build(
        HttpRouter.serve(Ws.layer, { disableListenLog: true }).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, {
              host: "127.0.0.1",
              port: 0,
              websocket: { perMessageDeflate: true },
            }),
          ),
          Layer.provide(services),
          Layer.provide(layerConfigSources),
        ),
      );
      const server = Context.get(context, HttpServer.HttpServer);
      const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
      const socket = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new WebSocket(
              `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}${framed ? `&${SOCKET_FRAME_PARTS_QUERY_PARAM}=1` : ""}`,
              {
                origin: "t3code://app",
              },
            ),
        ),
        (socket) => Effect.sync(() => socket.terminate()),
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

it.live("serves scoped RPC on the approved Noise socket until the device is revoked", () =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const grants = yield* PairingGrantStore.PairingGrantStore;
    const pin = new URL(yield* createNoisePin());
    const device = makeDpopKey();
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "noise-workspace-" }),
    );
    yield* fs.writeFile(path.join(root, "source.bin"), Uint8Array.of(0, 255, 13));
    const scopes = [
      AuthFilesystemReadScope,
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
      AuthTerminalReadScope,
    ] as const;
    const unsubscribed = Promise.withResolvers<void>();
    const grant = yield* grants.issueOneTimeToken({
      subject: "cloud-connect",
      proofKeyThumbprint: device.thumbprint,
      scopes,
    });
    const server = yield* Layer.build(
      HttpRouter.serve(
        Layer.mergeAll(
          Ws.layer,
          HttpRouter.add(
            "GET",
            "/api/preview-stream/ws",
            Effect.gen(function* () {
              const remote = yield* (yield* HttpServerRequest.HttpServerRequest).upgrade;
              const input = yield* remote.reader;
              const output = yield* remote.writer;
              yield* output.writeAll(yield* input.pull);
              return HttpServerResponse.empty();
            }),
          ),
          HttpRouter.add(
            "POST",
            "/api/preview-stream/upload",
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              return HttpServerResponse.uint8Array(new Uint8Array(yield* request.arrayBuffer));
            }),
          ),
          HttpRouter.add(
            "GET",
            "/api/preview-stream/download",
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              return HttpServerResponse.text(
                noiseHttpSession(request)?.proofKeyThumbprint ?? "ordinary",
              );
            }),
          ),
        ),
        { disableListenLog: true },
      ).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
        ),
        Layer.provide(layerSocketTestServices),
        Layer.provide(
          Layer.mock(ServerBrowser.ServerBrowser)({
            profileReporter: Effect.succeed(() => Effect.void),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            layerUnusedConfigRpcServices,
            WorkspacePaths.layer,
            Layer.mock(KnownWorkspaces.KnownWorkspaces)({
              contains: (candidate) => Effect.succeed(candidate === root),
            }),
            Layer.mock(DocumentText.DocumentText)({ ensure: () => Effect.undefined }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) =>
                Effect.fail(
                  new Orchestrator.OrchestratorProjectionError({
                    threadId,
                    cause:
                      threadId === "missing-thread"
                        ? new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId })
                        : new ProjectionStore.ProjectionStoreReadError({ threadId }),
                  }),
                ),
            }),
            Layer.mock(TerminalManager.TerminalManager)({
              subscribeMetadata: (listener) =>
                listener({ type: "snapshot", terminals: [], managerId: "noise-fixture" }).pipe(
                  Effect.as(unsubscribed.resolve),
                ),
            }),
            Layer.succeed(PairingGrantStore.PairingGrantStore, grants),
            Layer.succeed(SessionStore.SessionStore, yield* SessionStore.SessionStore),
            Layer.succeed(
              ServerSecretStore.ServerSecretStore,
              yield* ServerSecretStore.ServerSecretStore,
            ),
          ),
        ),
      ),
    );
    const url =
      HttpServer.formatAddress(Context.get(server, HttpServer.HttpServer).address).replace(
        /^http/,
        "ws",
      ) + CONNECT_NOISE_PATH;
    const connect = () =>
      connectNoiseClient(url, pin, device, grant.credential, {
        mode: "rpc",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      });
    assert.equal((yield* connect()).reply.status, "pending");
    assert.isTrue(yield* grants.approveNoiseRequest(grant.id));
    const { reply, socket, ws } = yield* connect();
    const openMedia = Effect.gen(function* () {
      const streamGrant = yield* grants.issueOneTimeToken({
        subject: "cloud-connect",
        proofKeyThumbprint: device.thumbprint,
        scopes,
      });
      const media = yield* connectNoiseClient(url, pin, device, streamGrant.credential, {
        mode: "media",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      });
      assert.equal(media.reply.status, "connected");
      return media;
    });
    for (const [path, expected] of [
      ["/api/preview-stream/download", device.thumbprint],
      ["/api/auth/session", "403 Forbidden"],
      ["/api/preview-stream/ws", "panel-frame"],
    ] as const) {
      const media = yield* openMedia;
      const writer = yield* media.socket.writer;
      const upgrade = path.endsWith("/ws");
      const headers = upgrade
        ? "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: MTIzNDU2Nzg5MDEyMzQ1Ng=="
        : "Connection: close";
      yield* writer.write(
        new TextEncoder().encode(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n${headers}\r\n\r\n`),
      );
      const reader = yield* media.socket.reader;
      let response = "";
      if (upgrade) {
        while (!response.includes("\r\n\r\n"))
          for (const part of yield* reader.pull) response += Buffer.from(part).toString();
        assert.include(response, "101 Switching Protocols");
        const payload = Buffer.from(expected);
        const mask = Buffer.from([1, 2, 3, 4]);
        yield* writer.write(
          Buffer.concat([
            Buffer.from([0x82, 0x80 | payload.length]),
            mask,
            payload.map((value, index) => value ^ mask[index % 4]!),
          ]),
        );
      }
      while (!response.includes(expected)) {
        for (const part of yield* reader.pull) response += Buffer.from(part).toString();
      }
      assert.include(response, expected);
      media.ws.close();
    }
    const largeFrame = Uint8Array.from({ length: 70 * 1024 }, (_, i) => i % 256);
    for (const method of ["GET", "POST"] as const) {
      const media = yield* openMedia;
      const writer = yield* media.socket.writer;
      const reader = yield* media.socket.reader;
      yield* writer.write(
        encodeNoiseMediaControl({
          op: "http",
          method,
          path: method === "GET" ? "/api/preview-stream/download" : "/api/preview-stream/upload",
          ...(method === "POST" && { headers: { "content-length": String(largeFrame.length) } }),
        }),
      );
      if (method === "POST") {
        yield* writer.write(encodeNoiseMediaData(largeFrame.subarray(0, 30_000)));
        yield* writer.write(encodeNoiseMediaData(largeFrame.subarray(30_000)));
        yield* writer.write(encodeNoiseMediaControl({ op: "end" }));
      }
      const chunks = [];
      let status,
        done = false;
      while (!done) {
        for (const value of yield* reader.pull) {
          const frame = typeof value === "string" ? null : decodeNoiseMediaFrame(value);
          if (frame?.kind === "binary") chunks.push(frame.bytes);
          else if (frame?.kind === "control" && frame.control.op === "response")
            status = frame.control.status;
          else if (frame?.kind === "control" && frame.control.op === "end") done = true;
          else assert.fail("Unexpected Noise HTTP frame");
        }
      }
      assert.equal(status, 200);
      assert.deepEqual(
        Buffer.concat(chunks),
        Buffer.from(method === "GET" ? device.thumbprint : largeFrame),
      );
      media.ws.close();
    }
    for (const message of [largeFrame, "panel text"] as const) {
      const media = yield* openMedia;
      const writer = yield* media.socket.writer;
      const reader = yield* media.socket.reader;
      yield* writer.write(encodeNoiseMediaControl({ op: "ws", path: "/api/preview-stream/ws" }));
      const receive = Effect.map(reader.pull, ([value]) =>
        typeof value === "string" ? null : decodeNoiseMediaFrame(value),
      );
      assert.deepEqual(yield* receive, { kind: "control", control: { op: "open" } });
      yield* writer.write(encodeNoiseMediaData(message));
      assert.deepEqual(
        yield* receive,
        typeof message === "string"
          ? { kind: "text", text: message }
          : { kind: "binary", bytes: message },
      );
      media.ws.close();
    }
    assert.equal(reply.status, "connected");
    assert.deepEqual(reply.status === "connected" && reply.scopes, scopes);
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(Layer.succeed(Socket.Socket, socket)),
        Layer.provide(RpcSerialization.layerJson),
      ),
    );
    const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provide(protocol));
    assert.deepEqual(yield* client[WS_METHODS.serverGetAgentActivity]({}), []);
    const denied = yield* client[WS_METHODS.terminalWrite]({
      threadId: "t",
      terminalId: "t",
      data: "hello",
    }).pipe(Effect.flip);
    assert.equal(denied._tag, "EnvironmentAuthorizationError");
    assert.equal(
      denied._tag === "EnvironmentAuthorizationError" && denied.requiredPermission,
      "terminal:operate",
    );
    const media = yield* client[WS_METHODS.assetsCreateUrl]({
      resource: { _tag: "attachment", attachmentId: "image" },
    }).pipe(Effect.flip);
    assert.equal(media._tag, "AssetAttachmentNotFoundError");
    for (const [threadId, expected] of [
      ["missing-thread", "AssetWorkspaceContextNotFoundError"],
      ["broken-storage", "AssetWorkspaceContextResolutionError"],
    ] as const) {
      const result = yield* client[WS_METHODS.assetsCreateUrl]({
        resource: { _tag: "workspace-file", threadId: ThreadId.make(threadId), path: "image.png" },
      }).pipe(Effect.flip);
      assert.equal(result._tag, expected);
    }
    const resource = { _tag: "draft-workspace-file", cwd: root, path: "source.bin" } as const;
    const first = yield* client[WS_METHODS.assetsReadWorkspaceChunk]({
      resource,
      offset: 0,
      length: 2,
    });
    assert.deepEqual(first.data, Uint8Array.of(0, 255));
    const next = yield* client[WS_METHODS.assetsReadWorkspaceChunk]({
      resource,
      offset: 2,
      revision: first.revision,
    });
    assert.deepEqual(next.data, Uint8Array.of(13));
    const reportDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "noise-report-" });
    const reportPath = path.join(reportDirectory, "diagnostics.md");
    const report = "# Renderer diagnostics\n\nOutside the thread workspace.\n";
    yield* fs.writeFileString(reportPath, report);
    const reportChunk = yield* client[WS_METHODS.assetsReadWorkspaceChunk]({
      resource: { ...resource, path: reportPath },
      offset: 0,
    });
    assert.equal(new TextDecoder().decode(reportChunk.data), report);
    const data = Uint8Array.from({ length: ATTACHMENT_TRANSFER_CHUNK_BYTES }, (_, i) => i % 256);
    const attachment = yield* client[WS_METHODS.attachmentsBeginUpload]({
      name: "camera.png",
      mimeType: "image/png",
      sizeBytes: data.length + 2,
    });
    yield* client[WS_METHODS.attachmentsWriteChunk]({ ...attachment, offset: 0, data });
    yield* client[WS_METHODS.attachmentsWriteChunk]({
      ...attachment,
      offset: data.length,
      data: Uint8Array.of(255, 17),
    });
    const chunk = yield* client[WS_METHODS.attachmentsReadChunk]({ ...attachment, offset: 0 });
    assert.equal(chunk.totalBytes, data.length + 2);
    assert.isTrue(Buffer.from(chunk.data).equals(data));
    assert.deepEqual(
      (yield* client[WS_METHODS.attachmentsReadChunk]({ ...attachment, offset: data.length })).data,
      Uint8Array.of(255, 17),
    );
    assert.isString((yield* client[WS_METHODS.serverProbe]({})).serverTime);
    const received = yield* Deferred.make<void>();
    yield* client[WS_METHODS.subscribeTerminalMetadata]({}).pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          assert.deepEqual(event, { type: "snapshot", terminals: [], managerId: "noise-fixture" });
          yield* Deferred.succeed(received, undefined);
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* Deferred.await(received);
    const closed = new Promise((resolve) => ws.addEventListener("close", resolve, { once: true }));
    assert.isTrue(yield* auth.revokeConnectDevice(device.thumbprint));
    yield* Effect.promise(() => closed);
    yield* Effect.promise(() => unsubscribed.promise);
    assert.equal((yield* connect()).reply.status, "rejected");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      EnvironmentAuth.layer.pipe(
        Layer.provideMerge(ServerSecretStore.layer),
        Layer.provideMerge(ServerEnvironment.layerIdentity),
        Layer.provideMerge(ManagedPolicy.layerTest()),
        Layer.provideMerge(layerConfigSources),
      ),
    ),
  ),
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
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ defaultAutoPull: false });
      const keybindingsSubscribed = yield* Deferred.make<void>();
      const settingsSubscribed = yield* Deferred.make<void>();
      const keybindingsChanges = keybindings.subscribeChanges.pipe(
        Effect.tap(() => Deferred.succeed(keybindingsSubscribed, undefined)),
      );
      const settingsChanges = settings.subscribeChanges.pipe(
        Effect.tap(() => Deferred.succeed(settingsSubscribed, undefined)),
      );
      const initialKeybindings = (yield* keybindings.getSnapshot).keybindings;
      const discoveryStarted = yield* Deferred.make<void>();
      const finishDiscovery = yield* Deferred.make<void>();
      const remoteDiscoveryStarted = yield* Deferred.make<void>();
      const finishRemoteDiscovery = yield* Deferred.make<void>();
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
      const directStarted = yield* Deferred.make<void>();
      const finishDirect = yield* Deferred.make<void>();
      const directStopped = yield* Deferred.make<void>();
      const availableStarted = yield* Deferred.make<void>();
      const finishAvailable = yield* Deferred.make<void>();
      let resolveAvailableCalls = 0;
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        Layer.succeed(WechatBridge.WechatBridge, {
          subscribe: Stream.empty,
          mutate: () => Effect.void,
          send: () => Effect.void,
          start: Effect.void,
        }),
        Layer.mock(DaxiangApproval.DaxiangApprovalService)({}),
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          // An expired cache answers stale at once; only the settled read sees its refresh.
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
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitLogin.UsageLimitLoginService)({}),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () =>
            Deferred.succeed(remoteDiscoveryStarted, undefined).pipe(
              Effect.andThen(
                discovery === "cached" || direct || discovery === "expired-targets"
                  ? Effect.void
                  : Deferred.await(finishRemoteDiscovery),
              ),
              Effect.as(discovery === "expired-targets" ? [] : targets),
            ),
          resolveSettledTargets: () =>
            (discovery === "cached" || direct
              ? Effect.void
              : Deferred.await(finishRemoteDiscovery)
            ).pipe(Effect.as(targets)),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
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
                          discovery === "direct-reversed-completion" ? mergedEndpoints : endpoints,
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
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("config-test"),
            label: "Config test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "config-test-session",
            }),
        }),
        // Signal subscription on either accessor so the test also fails, rather
        // than hangs, against a handler that subscribes after the snapshot.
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
      );
      const server = yield* RpcServer.makeNoSerialization(
        RpcGroup.make(WsSubscribeServerConfigRpc),
        {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Chunk"
              ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
                  discard: true,
                })
              : Effect.void,
        },
      ).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("config-test"),
              subject: "config-test",
              method: "browser-session-cookie",
              scopes: [],
            },
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.provide(configRpcServices)),
        ),
      );
      const requestId = RpcMessage.RequestId("config");
      const acknowledge = server.write(0, { _tag: "Ack", requestId });
      yield* server.write(0, {
        _tag: "Request",
        id: requestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: omitKeybindings ? { omitKeybindings: true } : {},
        headers: Headers.empty,
      });
      yield* Deferred.await(discoveryStarted);
      assert.isTrue(yield* Deferred.isDone(remoteDiscoveryStarted));

      const snapshot = yield* Queue.take(responses);
      assert.equal(snapshot.type, "snapshot");
      if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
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
      if (discovery === "direct-settled") {
        assert.equal(resolveAvailableCalls, 0);
      }
      assert.isFalse(snapshot.config.settings.defaultAutoPull);
      assert.deepEqual(snapshot.config.keybindings, omitKeybindings ? [] : initialKeybindings);
      const duringDiscovery = yield* settings.updateSettings({ defaultAutoPull: true });
      const duringAck = yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+y",
        command: "terminal.toggle",
      });
      yield* acknowledge;
      if (!omitKeybindings) yield* Deferred.await(keybindingsSubscribed);
      yield* Deferred.await(settingsSubscribed);

      // Later updates expose a dropped buffered event as a value mismatch, not a timeout.
      const latestSettings = yield* settings.updateSettings({ enableProviderUpdateChecks: false });
      const latestKeybindings = yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+z",
        command: "terminal.split",
      });
      const expectedSettings = [duringDiscovery, latestSettings].map((value) =>
        ServerSettings.redactServerSettingsForClient(value, { secretReferences: true }),
      );
      const expectedKeybindings = omitKeybindings
        ? []
        : [duringAck.keybindings, latestKeybindings.keybindings];
      // The two sources can interleave, but each must retain its own publication order.
      const expectedUpdateCount = expectedSettings.length + expectedKeybindings.length;
      for (let i = 0; i < expectedUpdateCount; i++) {
        const event = yield* Queue.take(responses);
        if (event.type === "settingsUpdated") {
          assert.deepEqual(event.payload.settings, expectedSettings.shift());
        } else {
          assert.equal(event.type, "keybindingsUpdated");
          if (event.type !== "keybindingsUpdated")
            return yield* Effect.die("Unexpected config event");
          assert.deepEqual(event.payload.keybindings, expectedKeybindings.shift());
          assert.deepEqual(event.payload.issues, []);
        }
        yield* acknowledge;
      }
      assert.isEmpty(expectedSettings);
      assert.isEmpty(expectedKeybindings);
      if (discovery === "pending" || discovery === "expired-targets") {
        yield* Deferred.await(remoteDiscoveryStarted);
        yield* Deferred.succeed(finishRemoteDiscovery, undefined);
        const resolved = yield* Queue.take(responses);
        assert.equal(resolved.type, "snapshot");
        if (resolved.type !== "snapshot") return yield* Effect.die("Missing remote targets");
        assert.deepEqual(resolved.config.remoteOpenTargets, targets);
        assert.deepEqual(
          resolved.config.settings,
          ServerSettings.redactServerSettingsForClient(latestSettings, { secretReferences: true }),
        );
        assert.deepEqual(resolved.config.keybindings, latestKeybindings.keybindings);
        yield* acknowledge;
      }
      if (direct) {
        yield* Deferred.await(directStarted);
        if (discovery === "direct-pending") {
          yield* Deferred.succeed(finishDirect, undefined);
          const resolved = yield* Queue.take(responses);
          assert.equal(resolved.type, "snapshot");
          if (resolved.type !== "snapshot") return yield* Effect.die("Missing direct endpoints");
          assert.deepEqual(resolved.config.directEndpoints, endpoints);
          assert.deepEqual(
            resolved.config.settings,
            ServerSettings.redactServerSettingsForClient(latestSettings, {
              secretReferences: true,
            }),
          );
          assert.deepEqual(resolved.config.keybindings, latestKeybindings.keybindings);
          yield* acknowledge;
        } else if (discovery === "direct-failed") {
          yield* Deferred.succeed(finishDirect, undefined);
          yield* Deferred.await(directStopped);
          yield* settings.updateSettings({ defaultAutoPull: false });
          const event = yield* Queue.take(responses);
          assert.equal(event.type, "settingsUpdated");
          yield* acknowledge;
        }
      }
      yield* Deferred.succeed(finishDiscovery, undefined);
      const resolvedEditors = yield* Queue.take(responses);
      assert.equal(resolvedEditors.type, "snapshot");
      if (resolvedEditors.type !== "snapshot") return yield* Effect.die("Missing editors");
      assert.deepEqual(resolvedEditors.config.availableEditors, ["file-manager"]);
      assert.equal(resolvedEditors.config.shellRevealInFileManagerKind, "file-explorer");
      assert.deepEqual(
        resolvedEditors.config.keybindings,
        omitKeybindings ? [] : latestKeybindings.keybindings,
      );
      yield* acknowledge;
      yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
      if (direct) yield* Deferred.await(directStopped);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);

it.effect(
  "subscribeServerConfig with discoveryDeltas emits compact discoveryUpdated events instead of full snapshots",
  () =>
    Effect.gen(function* () {
      const finishEditors = yield* Deferred.make<void>();
      const finishRemote = yield* Deferred.make<void>();
      const finishDirect = yield* Deferred.make<void>();
      const targets = [{ kind: "mdns" as const, host: "test.local" }];
      const bound = [{ kind: "lan" as const, httpBaseUrl: "http://192.168.1.10:3773/" }];
      const endpoints = [
        ...bound,
        { kind: "tailnet" as const, httpBaseUrl: "https://test.ts.net/" },
      ];
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () =>
            Deferred.await(finishEditors).pipe(Effect.as(["file-manager"] as const)),
          resolveSettledAvailableEditors: () =>
            Deferred.await(finishEditors).pipe(Effect.as(["file-manager"] as const)),
          resolveFileManagerRevealKind: () => Effect.succeed("file-explorer"),
          resolveSettledFileManagerRevealKind: () => Effect.succeed("file-explorer"),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([]),
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Deferred.await(finishRemote).pipe(Effect.as(targets)),
          resolveSettledTargets: () => Deferred.await(finishRemote).pipe(Effect.as(targets)),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed(bound),
          resolve: () => Deferred.await(finishDirect).pipe(Effect.as(endpoints)),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("config-delta-test"),
            label: "Config delta test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "config-delta-test-session",
            }),
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(
        RpcGroup.make(WsSubscribeServerConfigRpc),
        {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Chunk"
              ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
                  discard: true,
                })
              : Effect.void,
        },
      ).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("config-delta-test"),
              subject: "config-delta-test",
              method: "browser-session-cookie",
              scopes: [],
            },
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.provide(configRpcServices)),
        ),
      );
      const requestId = RpcMessage.RequestId("config-delta");
      const acknowledge = server.write(0, { _tag: "Ack", requestId });
      yield* server.write(0, {
        _tag: "Request",
        id: requestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: { discoveryDeltas: true },
        headers: Headers.empty,
      });

      const snapshot = yield* Queue.take(responses);
      assert.equal(snapshot.type, "snapshot");
      const snapshotBytes = JSON.stringify(snapshot).length;
      yield* acknowledge;

      yield* Deferred.succeed(finishRemote, undefined);
      const remoteEvent = yield* Queue.take(responses);
      assert.deepEqual(remoteEvent, {
        version: 1,
        type: "discoveryUpdated",
        payload: { remoteOpenTargets: targets },
      });
      yield* acknowledge;

      yield* Deferred.succeed(finishDirect, undefined);
      const directEvent = yield* Queue.take(responses);
      assert.deepEqual(directEvent, {
        version: 1,
        type: "discoveryUpdated",
        payload: { directEndpoints: endpoints },
      });
      yield* acknowledge;

      yield* Deferred.succeed(finishEditors, undefined);
      const editorsEvent = yield* Queue.take(responses);
      assert.deepEqual(editorsEvent, {
        version: 1,
        type: "discoveryUpdated",
        payload: {
          availableEditors: ["file-manager"],
          shellRevealInFileManager: true,
          shellRevealInFileManagerKind: "file-explorer",
        },
      });
      yield* acknowledge;

      const deltaBytes = JSON.stringify([remoteEvent, directEvent, editorsEvent]).length;
      assert.isBelow(deltaBytes, snapshotBytes * 0.25);

      yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);

it.effect("a scratch folder whose Git check recovers after the snapshot reaches the client", () =>
  Effect.gen(function* () {
    const gitAnswers = yield* Deferred.make<void>();
    const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
    const configRpcServices = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ExternalLauncher.ExternalLauncher)({
        resolveAvailableEditors: () => Effect.succeed([]),
        resolveSettledAvailableEditors: () => Effect.succeed([]),
        resolveFileManagerRevealKind: () => Effect.undefined,
        resolveSettledFileManagerRevealKind: () => Effect.undefined,
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([]),
        streamChanges: Stream.never,
      }),
      Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
        resolveTargets: () => Effect.succeed([]),
        resolveSettledTargets: () => Effect.succeed([]),
      }),
      Layer.mock(DirectEndpoints.DirectEndpoints)({
        resolve: () => Effect.succeed([]),
        resolveAvailable: () => Effect.succeed([]),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        settledScratchRoot: Deferred.await(gitAnswers).pipe(Effect.as(Option.some("/t3/scratch"))),
        namedProjectsRoot: process.cwd(),
      }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("config-scratch-test"),
          label: "Config scratch test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        }),
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        getDescriptor: () =>
          Effect.succeed({
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "config-scratch-test-session",
          }),
      }),
    );
    const server = yield* RpcServer.makeNoSerialization(RpcGroup.make(WsSubscribeServerConfigRpc), {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Chunk"
          ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
              discard: true,
            })
          : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("config-scratch-test"),
            subject: "config-scratch-test",
            method: "browser-session-cookie",
            scopes: [],
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.provide(configRpcServices)),
      ),
    );
    const requestId = RpcMessage.RequestId("config-scratch");
    yield* server.write(0, {
      _tag: "Request",
      id: requestId,
      tag: WS_METHODS.subscribeServerConfig,
      payload: {},
      headers: Headers.empty,
    });

    const snapshot = yield* Queue.take(responses);
    if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
    assert.isUndefined(snapshot.config.scratchWorkspaceRoot);
    yield* server.write(0, { _tag: "Ack", requestId });

    yield* Deferred.succeed(gitAnswers, undefined);
    const recovered = yield* Queue.take(responses);
    if (recovered.type !== "snapshot") return yield* Effect.die("Expected a config snapshot");
    assert.equal(recovered.config.scratchWorkspaceRoot, "/t3/scratch");

    yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("access changes made while the snapshot loads reach the client after it", () =>
  Effect.gen(function* () {
    const pairingChanges = yield* PubSub.unbounded<PairingGrantStore.BootstrapCredentialChange>();
    const sessionChanges = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
    const subscribed = yield* Queue.unbounded<void>();
    const subscribe = <A>(changes: PubSub.PubSub<A>) =>
      Stream.unwrap(
        PubSub.subscribe(changes).pipe(
          Effect.tap(() => Queue.offer(subscribed, undefined)),
          Effect.map(Stream.fromSubscription),
        ),
      );
    const revokedElsewhere = AuthSessionId.make("revoked-elsewhere");
    const responses = yield* Queue.unbounded<AuthAccessStreamEvent>();
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Chunk"
          ? Effect.forEach(
              response.values,
              (event) => Queue.offer(responses, event as AuthAccessStreamEvent),
              {
                discard: true,
              },
            )
          : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("current"),
            subject: "current",
            method: "browser-session-cookie",
            scopes: [],
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.merge(RpcAuthorization.layer([AuthAccessReadScope])),
          Layer.provide(
            Layer.mergeAll(
              layerUnusedConfigRpcServices,
              Layer.mock(ExternalLauncher.ExternalLauncher)({}),
              Layer.mock(ProviderRegistry.ProviderRegistry)({}),
              Layer.mock(UsageLimitLogin.UsageLimitLoginService)({}),
              Layer.mock(UsageLimitSources.UsageLimitSources)({}),
              Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
              Layer.mock(DirectEndpoints.DirectEndpoints)({}),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/unused",
              }),
              Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
              Layer.mock(ServerEnvironment.ServerEnvironment)({}),
              Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                listPairingLinks: () => Effect.succeed([]),
                listConnectDevices: () => Effect.succeed([]),
                // Another client revokes a session after the snapshot read it.
                listClientSessions: () =>
                  PubSub.publish(sessionChanges, {
                    type: "clientRemoved",
                    sessionId: revokedElsewhere,
                  }).pipe(Effect.as([])),
              }),
              Layer.mock(PairingGrantStore.PairingGrantStore)({
                streamChanges: subscribe(pairingChanges),
              }),
              Layer.mock(SessionStore.SessionStore)({
                cookieName: "auth-access-test",
                legacyCookieName: undefined,
                streamChanges: subscribe(sessionChanges),
              }),
            ),
          ),
        ),
      ),
    );
    const requestId = RpcMessage.RequestId("auth-access");
    yield* server.write(0, {
      _tag: "Request",
      id: requestId,
      tag: WS_METHODS.subscribeAuthAccess,
      payload: {},
      headers: Headers.empty,
    });
    const snapshot = yield* Queue.take(responses);
    assert.equal(snapshot.type, "snapshot");
    yield* server.write(0, { _tag: "Ack", requestId });
    yield* Queue.take(subscribed);
    yield* Queue.take(subscribed);

    // A later change arrives either way, so a dropped revocation fails as a mismatch.
    yield* PubSub.publish(pairingChanges, { type: "pairingLinkRemoved", id: "later" });
    const next = yield* Queue.take(responses);
    assert.deepEqual(next, {
      version: 1,
      revision: 2,
      type: "clientRemoved",
      payload: { sessionId: revokedElsewhere },
    });
    yield* server.write(0, { _tag: "Ack", requestId });
    assert.equal((yield* Queue.take(responses)).type, "pairingLinkRemoved");
    yield* server.write(0, { _tag: "Ack", requestId });

    // Device trust has no incremental event, so a change re-sends the whole snapshot.
    yield* PubSub.publish(pairingChanges, { type: "connectDevicesChanged" });
    assert.deepEqual(yield* Queue.take(responses), {
      version: 1,
      revision: 4,
      type: "snapshot",
      payload: { pairingLinks: [], clientSessions: [], connectDevices: [] },
    });
    yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("on-demand clients get provider config without workspace snapshots", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const snapshotFor = (cwd: string, checkedAt: string) => ({
      cwd,
      checkedAt,
      slashCommands: [{ name: `${cwd.slice(1)}-command` }],
      skills: [],
    });
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-25T00:00:00.000Z",
      models: [],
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
    };
    let scansCwd = true;
    let registryProviders: ReadonlyArray<ServerProvider> = [provider];
    const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
    const pulled = yield* Queue.unbounded<void>();
    const responses = yield* Queue.unbounded<unknown>();
    const configRpcServices = Layer.mergeAll(
      Layer.succeed(WechatBridge.WechatBridge, {
        subscribe: Stream.empty,
        mutate: () => Effect.void,
        send: () => Effect.void,
        start: Effect.void,
      }),
      Layer.mock(DaxiangApproval.DaxiangApprovalService)({}),
      layerUnusedConfigRpcServices,
      Layer.mock(ExternalLauncher.ExternalLauncher)({
        resolveAvailableEditors: () => Effect.succeed([]),
        resolveSettledAvailableEditors: () => Effect.succeed([]),
        resolveFileManagerRevealKind: () => Effect.undefined,
        resolveSettledFileManagerRevealKind: () => Effect.undefined,
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.sync(() => registryProviders),
        streamChanges: Stream.fromQueue(providerChanges).pipe(
          Stream.tap(() => Queue.offer(pulled, undefined)),
        ),
        refresh: () => Effect.sync(() => registryProviders),
        refreshWorkspaceSnapshot: () => Effect.sync(() => registryProviders),
      }),
      Layer.mock(ProjectService.ProjectService)({
        workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
      }),
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        listInstances: Effect.sync(() => [
          (scansCwd
            ? { instanceId, snapshotForCwd: () => Effect.die("unused") }
            : { instanceId }) as never,
        ]),
        getInstance: () =>
          Effect.sync(
            () =>
              (scansCwd
                ? { instanceId, snapshotForCwd: () => Effect.die("unused") }
                : { instanceId }) as never,
          ),
      }),
      Layer.mock(UsageLimitLogin.UsageLimitLoginService)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({
        current: Effect.succeed([]),
        streamChanges: Stream.make([]),
        refresh: Effect.void,
      }),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
        resolveTargets: () => Effect.succeed([]),
        resolveSettledTargets: () => Effect.succeed([]),
      }),
      Layer.mock(DirectEndpoints.DirectEndpoints)({
        resolve: () => Effect.succeed([]),
        resolveAvailable: () => Effect.succeed([]),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: process.cwd(),
      }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("config-test"),
          label: "Config test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        }),
      }),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        getDescriptor: () =>
          Effect.succeed({
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "config-test-session",
          }),
      }),
    );
    const server = yield* RpcServer.makeNoSerialization(
      RpcGroup.make(WsSubscribeServerConfigRpc, WsServerRefreshProvidersRpc),
      {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(response.values, (value) => Queue.offer(responses, value), {
                discard: true,
              })
            : response._tag === "Exit" && response.exit._tag === "Success"
              ? Queue.offer(responses, response.exit.value)
              : Effect.void,
      },
    ).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("config-test"),
            subject: "config-test",
            method: "browser-session-cookie",
            scopes: [],
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.provide(configRpcServices)),
      ),
    );
    const configRequest = RpcMessage.RequestId("config");
    yield* server.write(0, {
      _tag: "Request",
      id: configRequest,
      tag: WS_METHODS.subscribeServerConfig,
      payload: { workspaceSnapshotsOnDemand: true, providerCatalogsOnDemand: true },
      headers: Headers.empty,
    });
    const snapshot = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
    assert.isUndefined(snapshot.config.providers[0]?.workspaceSnapshots);
    // The cwd snapshot the client fetches carries the catalog, so only command names are sent.
    assert.deepEqual(snapshot.config.providers[0]?.slashCommands, [{ name: "machine-command" }]);
    assert.deepEqual(snapshot.config.providers[0]?.skills, [
      { name: "machine-skill", path: "/skills/machine-skill", enabled: true },
    ]);
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });

    // A rescan that only touches a snapshot sends nothing; the next real change does.
    yield* Queue.offer(providerChanges, [
      { ...provider, workspaceSnapshots: [snapshotFor("/a", "2026-10-25T00:05:00.000Z")] },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    // Late /usage-limits discovery still reaches the client, so it refetches its cwd snapshot.
    yield* Queue.offer(providerChanges, [
      {
        ...provider,
        status: "warning",
        slashCommands: [...provider.slashCommands, USAGE_LIMITS_COMMAND],
      },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const update = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (update.type !== "providerStatuses") return yield* Effect.die("Expected provider update");
    assert.equal(update.payload.providers[0]?.status, "warning");
    assert.isUndefined(update.payload.providers[0]?.workspaceSnapshots);
    assert.deepEqual(update.payload.providers[0]?.slashCommands, [
      { name: "machine-command" },
      { name: USAGE_LIMITS_COMMAND.name },
    ]);
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });
    // A replacement that cannot scan a cwd sends its full machine catalog.
    scansCwd = false;
    yield* Queue.offer(providerChanges, [{ ...provider, status: "warning" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const replaced = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (replaced.type !== "providerStatuses") return yield* Effect.die("Expected provider update");
    assert.deepEqual(replaced.payload.providers[0]?.slashCommands, provider.slashCommands);
    assert.deepEqual(replaced.payload.providers[0]?.skills, provider.skills);

    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { instanceId, cwd: "/b", workspaceSnapshotsOnDemand: true },
      headers: Headers.empty,
    });
    const refreshed = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.deepEqual(
      refreshed.providers.map((entry) => [entry.workspaceSnapshots, entry.slashCommands]),
      [[[snapshotFor("/b", "2026-10-25T00:00:00.000Z")], []]],
    );
    // A failed scan still gives a client without the machine catalog its commands.
    scansCwd = true;
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-failed-scan"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: {
        instanceId,
        cwd: "/c",
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
      },
      headers: Headers.empty,
    });
    const fallback = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.deepEqual(fallback.providers[0]?.workspaceSnapshots, [
      {
        cwd: "/c",
        checkedAt: provider.checkedAt,
        slashCommands: provider.slashCommands,
        slashCommandsPending: true,
        skills: provider.skills,
      },
    ]);
    yield* server.write(0, { _tag: "Interrupt", requestId: configRequest, interruptors: [] });

    // A client that takes digests and deltas, against a catalog of over 200 KB.
    const heavy: ServerProvider = {
      ...provider,
      slashCommands: [
        ...Array.from({ length: 250 }, (_, index) => ({
          name: `command-${index}`,
          description: "d".repeat(400),
        })),
        { name: "compact", description: "Compact the conversation" },
      ],
      skills: Array.from({ length: 200 }, (_, index) => ({
        name: `skill-${index}`,
        description: "d".repeat(500),
        path: `/home/user/.claude/skills/skill-${index}/SKILL.md`,
        enabled: true,
      })),
    };
    registryProviders = [heavy];
    const lightRequest = RpcMessage.RequestId("light-config");
    yield* server.write(0, {
      _tag: "Request",
      id: lightRequest,
      tag: WS_METHODS.subscribeServerConfig,
      payload: {
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
        providerCatalogDigests: true,
        providerStatusDeltas: true,
      },
      headers: Headers.empty,
    });
    const light = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (light.type !== "snapshot") return yield* Effect.die("Missing light snapshot");
    const digest = light.config.providers[0]?.catalogDigest;
    assert.isString(digest);
    assert.deepEqual(
      [light.config.providers[0]?.slashCommands, light.config.providers[0]?.skills],
      [[{ name: "compact" }], []],
    );
    // Budget for the first config a phone decodes: the catalog stays out of it.
    assert.isBelow(JSON.stringify(light.config.providers).length, 1024);
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A probe that only restamps checkedAt sends nothing: the next push is the 00:10 one below.
    yield* Queue.offer(providerChanges, [{ ...heavy, checkedAt: "2026-10-25T00:01:00.000Z" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");

    // A health check sends the provider without the lists the client already holds.
    yield* Queue.offer(providerChanges, [{ ...heavy, checkedAt: "2026-10-25T00:10:00.000Z" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const delta = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (delta.type !== "providerStatusDeltas") return yield* Effect.die("Expected provider deltas");
    assert.deepEqual(
      delta.payload.providers.map((entry) => [
        entry.checkedAt,
        entry.catalogDigest,
        entry.models,
        entry.slashCommands,
        entry.skills,
      ]),
      [["2026-10-25T00:10:00.000Z", digest, undefined, undefined, undefined]],
    );
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A backward checkedAt change is emitted immediately instead of being suppressed.
    yield* Queue.offer(providerChanges, [{ ...heavy, checkedAt: "2026-10-25T00:09:00.000Z" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const backward = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (backward.type !== "providerStatusDeltas") {
      return yield* Effect.die("Expected provider deltas");
    }
    assert.equal(backward.payload.providers[0]?.checkedAt, "2026-10-25T00:09:00.000Z");
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A changed description changes the digest, so the client loads the lists again.
    yield* Queue.offer(providerChanges, [
      {
        ...heavy,
        checkedAt: "2026-10-25T00:20:00.000Z",
        skills: heavy.skills.map((skill, index) =>
          index === 0 ? { ...skill, description: "changed" } : skill,
        ),
      },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const redescribed = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (redescribed.type !== "providerStatusDeltas") {
      return yield* Effect.die("Expected provider deltas");
    }
    assert.notEqual(redescribed.payload.providers[0]?.catalogDigest, digest);
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A caller that only waits for a machine refresh gets no provider list back.
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-omitted"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { workspaceSnapshotsOnDemand: true, omitProviders: true },
      headers: Headers.empty,
    });
    assert.deepEqual(yield* Queue.take(responses), { providers: [] });

    // The cwd snapshot brings the lists the digest stands for, under the same digest.
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-machine-catalog"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: {
        instanceId,
        cwd: "/b",
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
        omitProviders: true,
        machineCatalog: true,
      },
      headers: Headers.empty,
    });
    const loaded = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.equal(loaded.providers[0]?.catalogDigest, digest);
    assert.deepEqual(loaded.providers[0]?.slashCommands[0], { name: "command-0" });
    assert.deepEqual(loaded.providers[0]?.skills[0], {
      name: "skill-0",
      path: "/home/user/.claude/skills/skill-0/SKILL.md",
      enabled: true,
    });
    assert.lengthOf(loaded.providers[0]?.workspaceSnapshots ?? [], 1);
    yield* server.write(0, { _tag: "Interrupt", requestId: lightRequest, interruptors: [] });

    // A client that never reads keybindings and takes capability profiles gets neither the
    // keybindings nor the repeated option descriptors; an older client's snapshot is unchanged.
    const effort = {
      id: "effort",
      label: "Effort",
      type: "select" as const,
      options: [{ id: "low", label: "Low" }],
    };
    const withModels: ServerProvider = {
      ...provider,
      models: ["a", "b", "c"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: { optionDescriptors: [effort] },
      })),
    };
    registryProviders = [withModels];
    const snapshotWith = (id: string, payload: object) =>
      Effect.gen(function* () {
        const requestId = RpcMessage.RequestId(id);
        yield* server.write(0, {
          _tag: "Request",
          id: requestId,
          tag: WS_METHODS.subscribeServerConfig,
          payload,
          headers: Headers.empty,
        });
        const event = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
        if (event.type !== "snapshot" && event.type !== "compactSnapshot") {
          return yield* Effect.die("Missing snapshot");
        }
        yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
        return event;
      });
    const legacy = yield* snapshotWith("legacy-config", { workspaceSnapshotsOnDemand: true });
    const slim = yield* snapshotWith("slim-config", {
      workspaceSnapshotsOnDemand: true,
      omitKeybindings: true,
      modelCapabilityProfiles: true,
    });
    assert.equal(legacy.type, "snapshot");
    assert.isAbove(legacy.config.keybindings.length, 0);
    assert.deepEqual(
      legacy.config.providers[0]?.models.map((model) => model.capabilities),
      [0, 1, 2].map(() => ({ optionDescriptors: [effort] })),
    );
    if (slim.type !== "compactSnapshot") return yield* Effect.die("Expected a compact snapshot");
    assert.deepEqual([slim.config.keybindings, slim.config.issues], [[], []]);
    assert.deepEqual(slim.config.modelCapabilityProfiles, { p0: [effort] });
    assert.deepEqual(
      slim.config.providers[0]?.models.map((model) => model.capabilities),
      [0, 1, 2].map(() => ({ optionProfileId: "p0" })),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("a missing thread worktree gets its project's skills in the cwd snapshot", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverConfig = yield* ServerConfigModule.ServerConfig;
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const projectId = ProjectId.make("project:skills");
    const workspaceRoot = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-missing-worktree-project-",
    });
    const skillPath = path.join(workspaceRoot, ".claude", "skills", "finalize", "SKILL.md");
    yield* fileSystem.makeDirectory(path.dirname(skillPath), { recursive: true });
    yield* fileSystem.writeFileString(skillPath, "---\nname: finalize\n---\n");
    // Removed with `git worktree remove`; only the next turn start recreates it.
    const worktreePath = path.join(serverConfig.worktreesDir, "proj", "t3-6f94fb95");
    const thread = {
      id: ThreadId.make("thread:worktree"),
      projectId,
      archivedAt: null,
      worktreePath,
      branch: "t3/reply-ok",
    } as unknown as OrchestrationV2ThreadShell;
    const project = {
      id: projectId,
      title: "proj",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-11-07T00:00:00.000Z",
      updatedAt: "2026-11-07T00:00:00.000Z",
    } satisfies OrchestrationProjectShell;
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-07T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    };
    // Like Claude's probe: project skills come from the scanned cwd, and a missing cwd is final.
    const scan = (cwd: string) =>
      fileSystem.exists(path.join(cwd, ".claude", "skills", "finalize", "SKILL.md")).pipe(
        Effect.orDie,
        Effect.map((found) => ({
          cwd,
          checkedAt: "2026-11-07T00:00:00.000Z",
          slashCommands: [],
          slashCommandsPending: false,
          skills: found
            ? [{ name: "finalize", path: path.join(cwd, ".claude/skills/finalize"), enabled: true }]
            : [],
        })),
      );
    const responses = yield* Queue.unbounded<unknown>();
    const sourcesStarted = yield* Deferred.make<void>();
    const providersStarted = yield* Deferred.make<void>();
    const releaseLimits = yield* Deferred.make<void>();
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([provider]),
        refreshUsageLimits: () =>
          Deferred.succeed(providersStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseLimits)),
          ),
        refreshWorkspaceSnapshot: (input) =>
          Effect.map(scan(input.scanCwd ?? input.cwd), (snapshot) => [
            { ...provider, workspaceSnapshots: [{ ...snapshot, cwd: input.cwd }] },
          ]),
      }),
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        listInstances: Effect.succeed([]),
        getInstance: () => Effect.succeed({ instanceId, snapshotForCwd: scan } as never),
      }),
      Layer.effect(ProjectService.ProjectService, ProjectService.make).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              readShellSnapshot: (options) =>
                Effect.succeed(
                  Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: 0,
                    threads: [thread].filter(
                      (candidate) =>
                        options?.worktreePath === undefined ||
                        candidate.worktreePath === options.worktreePath,
                    ),
                    archivedThreads: [],
                  } as never),
                ),
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeedSome(project as never),
            }),
            Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
            Layer.mock(WorkspacePaths.WorkspacePaths)({}),
            Layer.mock(EventSink.EventSinkV2)({}),
            IdAllocator.layer,
            Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({}),
            Layer.mock(ThreadCommandExecutor.ThreadCommandExecutor)({}),
          ),
        ),
      ),
      Layer.mock(UsageLimitLogin.UsageLimitLoginService)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({
        current: Effect.succeed([]),
        refresh: Deferred.succeed(sourcesStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseLimits)),
        ),
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: process.cwd(),
      }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const server = yield* RpcServer.makeNoSerialization(
      RpcGroup.make(WsServerRefreshProvidersRpc),
      {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Exit" && response.exit._tag === "Success"
            ? Queue.offer(responses, response.exit.value)
            : response._tag === "Exit"
              ? Queue.offer(responses, response.exit)
              : Effect.void,
      },
    ).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("worktree-skills-test"),
            subject: "worktree-skills-test",
            method: "browser-session-cookie",
            scopes: [],
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.provide(services)),
      ),
    );

    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { instanceId, cwd: worktreePath, workspaceSnapshotsOnDemand: true },
      headers: Headers.empty,
    });
    const refreshed = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    const snapshot = refreshed.providers[0]?.workspaceSnapshots?.find(
      (candidate) => candidate.cwd === worktreePath,
    );
    assert.deepEqual(
      snapshot?.skills?.map((skill) => skill.name),
      ["finalize"],
      "the thread's removed worktree should list the project's skills",
    );

    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("limits-only"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { limitsOnly: true },
      headers: Headers.empty,
    });
    yield* Deferred.await(sourcesStarted);
    yield* Deferred.await(providersStarted);
    yield* Deferred.succeed(releaseLimits, undefined);
    assert.deepEqual(yield* Queue.take(responses), { providers: [] });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect(
  "serverRefreshProviders runs usage limit sources, provider refresh, and instance model refreshes concurrently",
  () =>
    Effect.gen(function* () {
      const firstId = ProviderInstanceId.make("codex");
      const secondId = ProviderInstanceId.make("antigravity");
      const makeProvider = (instanceId: ProviderInstanceId, driver: string): ServerProvider => ({
        instanceId,
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-11-07T00:00:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
      });
      const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        makeProvider(firstId, "codex"),
        makeProvider(secondId, "antigravity"),
      ]);
      const responses = yield* Queue.unbounded<unknown>();
      const sourcesStarted = yield* Deferred.make<void>();
      const releaseSources = yield* Deferred.make<void>();
      const providersStarted = yield* Deferred.make<void>();
      const releaseProviders = yield* Deferred.make<void>();
      const modelsFirstStarted = yield* Deferred.make<void>();
      const releaseModelsFirst = yield* Deferred.make<void>();
      const modelsSecondStarted = yield* Deferred.make<void>();
      const releaseModelsSecond = yield* Deferred.make<void>();

      const services = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          invalidateModelCaches: () => Effect.void,
          refresh: () =>
            Deferred.succeed(providersStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseProviders)),
              Effect.andThen(Ref.get(providersRef)),
            ),
          refreshInstance: (targetId) =>
            Ref.updateAndGet(providersRef, (current) =>
              current.map((entry) =>
                entry.instanceId === targetId
                  ? { ...entry, checkedAt: "2026-11-07T00:05:00.000Z" }
                  : entry,
              ),
            ),
          getProviders: Ref.get(providersRef),
        }),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          listInstances: Effect.succeed([
            {
              instanceId: firstId,
              refreshModels: () =>
                Deferred.succeed(modelsFirstStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseModelsFirst)),
                ),
            } as never,
            {
              instanceId: secondId,
              refreshModels: () =>
                Deferred.succeed(modelsSecondStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseModelsSecond)),
                ),
            } as never,
          ]),
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({
          current: Effect.succeed([]),
          refresh: Deferred.succeed(sourcesStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSources)),
          ),
        }),
        Layer.mock(ExternalLauncher.ExternalLauncher)({}),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
        Layer.mock(DirectEndpoints.DirectEndpoints)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({}),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      );
      const server = yield* RpcServer.makeNoSerialization(
        RpcGroup.make(WsServerRefreshProvidersRpc),
        {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Exit" && response.exit._tag === "Success"
              ? Queue.offer(responses, response.exit.value)
              : response._tag === "Exit"
                ? Queue.offer(responses, response.exit)
                : Effect.void,
        },
      ).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("refresh-concurrent-test"),
              subject: "refresh-concurrent-test",
              method: "browser-session-cookie",
              scopes: [],
            },
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.provide(services)),
        ),
      );

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("refresh-concurrent"),
        tag: WS_METHODS.serverRefreshProviders,
        payload: { refreshModels: true },
        headers: Headers.empty,
      });
      yield* Deferred.await(sourcesStarted);
      yield* Deferred.await(providersStarted);
      yield* Deferred.succeed(releaseProviders, undefined);
      yield* Deferred.await(modelsFirstStarted);
      yield* Deferred.await(modelsSecondStarted);
      yield* Deferred.succeed(releaseModelsFirst, undefined);
      yield* Deferred.succeed(releaseModelsSecond, undefined);
      yield* Deferred.succeed(releaseSources, undefined);

      const refreshed = (yield* Queue.take(responses)) as {
        readonly providers: ReadonlyArray<ServerProvider>;
      };
      assert.deepEqual(
        refreshed.providers.map((entry) => [entry.instanceId, entry.checkedAt]),
        [
          [firstId, "2026-11-07T00:05:00.000Z"],
          [secondId, "2026-11-07T00:05:00.000Z"],
        ],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);

it.effect(
  "subscribeServerConfig with checkStampDeltas emits compact checkStampsUpdated deltas without resending catalogs",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const hubId = UsageLimitSourceId.make("hub");
      const initialProvider: ServerProvider = {
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-10-25T00:00:00.000Z",
        models: Array.from({ length: 40 }, (_, index) => ({
          slug: `model-${index}`,
          name: `Model ${index}`,
          isCustom: false,
          capabilities: null,
        })),
        slashCommands: Array.from({ length: 80 }, (_, index) => ({
          name: `command-${index}`,
          description: "d".repeat(200),
        })),
        skills: Array.from({ length: 60 }, (_, index) => ({
          name: `skill-${index}`,
          description: "s".repeat(200),
          path: `/home/user/.claude/skills/skill-${index}/SKILL.md`,
          enabled: true,
        })),
        usageLimits: {
          checkedAt: "2026-10-25T00:00:00.000Z",
          windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 10 }],
        },
        versionAdvisory: {
          status: "current",
          currentVersion: "1.0.0",
          latestVersion: "1.0.0",
          updateCommand: null,
          canUpdate: false,
          checkedAt: "2026-10-25T00:00:00.000Z",
          message: null,
        },
      };
      const initialSource: UsageLimitSourceSnapshot = {
        id: hubId,
        kind: "cliproxy",
        label: "Team Hub",
        origin: "http://hub.test:8317",
        endpoint: "http://hub.test:8317",
        checkedAt: "2026-10-25T00:00:00.000Z",
        accounts: [
          {
            id: "acc-1",
            driver: ProviderDriverKind.make("codex"),
            email: "first@example.com",
            plan: "Pro",
            models: Array.from({ length: 50 }, (_, index) => `gpt-model-${index}`),
            usageLimits: {
              checkedAt: "2026-10-25T00:00:00.000Z",
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 35 }],
            },
          },
          {
            id: "acc-2",
            driver: ProviderDriverKind.make("claudeAgent"),
            email: "second@example.com",
            plan: "Max",
            models: Array.from({ length: 50 }, (_, index) => `claude-model-${index}`),
            usageLimits: {
              checkedAt: "2026-10-25T00:00:00.000Z",
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 50 }],
            },
          },
        ],
      };

      const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
      const providerPulled = yield* Queue.unbounded<void>();
      const sourceChanges = yield* PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () => Effect.succeed([]),
          resolveSettledAvailableEditors: () => Effect.succeed([]),
          resolveFileManagerRevealKind: () => Effect.undefined,
          resolveSettledFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([initialProvider]),
          streamChanges: Stream.fromQueue(providerChanges).pipe(
            Stream.tap(() => Queue.offer(providerPulled, undefined)),
          ),
        }),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          listInstances: Effect.succeed([
            {
              instanceId,
              snapshotForCwd: () => Effect.undefined,
            } as unknown as ProviderInstance,
          ]),
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({
          current: Effect.succeed([initialSource]),
          get streamChanges() {
            return Stream.unwrap(
              Effect.map(PubSub.subscribe(sourceChanges), (subscription) =>
                Stream.concat(Stream.make([initialSource]), Stream.fromSubscription(subscription)),
              ),
            );
          },
        }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
          resolveSettledTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolveAvailable: () => Effect.succeed([]),
          resolve: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("check-stamp-delta-test"),
            label: "Check stamp delta test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(UsageLimitLogin.UsageLimitLoginService)({}),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "check-stamp-delta-test-session",
            }),
        }),
      );

      const server = yield* RpcServer.makeNoSerialization(
        RpcGroup.make(WsSubscribeServerConfigRpc),
        {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Chunk"
              ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
                  discard: true,
                })
              : Effect.void,
        },
      ).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("check-stamp-delta-test"),
              subject: "check-stamp-delta-test",
              method: "browser-session-cookie",
              scopes: [],
            },
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.provide(configRpcServices)),
        ),
      );

      const requestId = RpcMessage.RequestId("check-stamps");
      const ack = server.write(0, { _tag: "Ack", requestId });
      yield* server.write(0, {
        _tag: "Request",
        id: requestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {
          workspaceSnapshotsOnDemand: true,
          providerCatalogsOnDemand: true,
          providerCatalogDigests: true,
          providerStatusDeltas: true,
          usageLimitSources: true,
          discoveryDeltas: true,
          checkStampDeltas: true,
        },
        headers: Headers.empty,
      });

      const snapshot = yield* Queue.take(responses);
      assert.equal(snapshot.type, "snapshot");
      yield* ack;
      const initialSourcesEvent = yield* Queue.take(responses);
      assert.equal(initialSourcesEvent.type, "usageLimitSourcesUpdated");
      const fullSourceEventBytes = JSON.stringify(initialSourcesEvent).length;
      yield* ack;

      // 1. Provider health tick with only checkedAt changes sends a tiny checkStampsUpdated delta.
      yield* Queue.offer(providerChanges, [
        {
          ...initialProvider,
          checkedAt: "2026-10-25T00:05:00.000Z",
          usageLimits: {
            ...initialProvider.usageLimits!,
            checkedAt: "2026-10-25T00:05:00.000Z",
          },
        },
      ]);
      yield* Queue.take(providerPulled);
      yield* TestClock.adjust("1 second");
      const providerStampEvent = yield* Queue.take(responses);
      assert.deepEqual(providerStampEvent, {
        version: 1,
        type: "checkStampsUpdated",
        payload: {
          providers: [
            {
              instanceId,
              checkedAt: "2026-10-25T00:05:00.000Z",
              usageLimitsCheckedAt: "2026-10-25T00:05:00.000Z",
            },
          ],
        },
      });
      assert.isBelow(JSON.stringify(providerStampEvent).length, 256);
      yield* ack;

      // 2. Hub poll where acc-1 succeeded and acc-2 kept its last good reading sends only acc-1's stamp.
      yield* PubSub.publish(sourceChanges, [
        {
          ...initialSource,
          checkedAt: "2026-10-25T00:05:00.000Z",
          accounts: [
            {
              ...initialSource.accounts[0]!,
              usageLimits: {
                ...initialSource.accounts[0]!.usageLimits,
                checkedAt: "2026-10-25T00:05:00.000Z",
              },
            },
            initialSource.accounts[1]!,
          ],
        },
      ]);
      const sourceStampEvent = yield* Queue.take(responses);
      assert.deepEqual(sourceStampEvent, {
        version: 1,
        type: "checkStampsUpdated",
        payload: {
          usageLimitSources: [
            {
              id: hubId,
              checkedAt: "2026-10-25T00:05:00.000Z",
              accounts: [{ index: 0, id: "acc-1", checkedAt: "2026-10-25T00:05:00.000Z" }],
            },
          ],
        },
      });
      assert.isBelow(JSON.stringify(sourceStampEvent).length, fullSourceEventBytes * 0.2);
      yield* ack;

      // 3. A real quota change still delivers providerStatusDeltas (still omitting unchanged catalogs).
      yield* Queue.offer(providerChanges, [
        {
          ...initialProvider,
          checkedAt: "2026-10-25T00:10:00.000Z",
          usageLimits: {
            checkedAt: "2026-10-25T00:10:00.000Z",
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 25 }],
          },
        },
      ]);
      yield* Queue.take(providerPulled);
      yield* TestClock.adjust("1 second");
      const realProviderDelta = yield* Queue.take(responses);
      assert.equal(realProviderDelta.type, "providerStatusDeltas");
      if (realProviderDelta.type === "providerStatusDeltas") {
        assert.equal(realProviderDelta.payload.providers[0]?.models, undefined);
        assert.equal(realProviderDelta.payload.providers[0]?.slashCommands, undefined);
        assert.equal(realProviderDelta.payload.providers[0]?.skills, undefined);
        assert.equal(
          realProviderDelta.payload.providers[0]?.usageLimits?.windows[0]?.usedPercent,
          25,
        );
      }
      yield* ack;

      // 4. A real hub balance change still delivers usageLimitSourcesUpdated.
      yield* PubSub.publish(sourceChanges, [
        {
          ...initialSource,
          checkedAt: "2026-10-25T00:10:00.000Z",
          accounts: [
            {
              ...initialSource.accounts[0]!,
              usageLimits: {
                checkedAt: "2026-10-25T00:10:00.000Z",
                windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 48 }],
              },
            },
            initialSource.accounts[1]!,
          ],
        },
      ]);
      const realSourceUpdate = yield* Queue.take(responses);
      assert.equal(realSourceUpdate.type, "usageLimitSourcesUpdated");

      yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);

it.effect(
  "worktree requests run a project's layout commands only for a session that may run commands",
  () =>
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const requested = Effect.fnUntraced(function* (scopes: ReadonlyArray<AuthEnvironmentScope>) {
        const seen: TaskFolders.ProjectCommandsNow[] = [];
        const exits = yield* Queue.unbounded<string>();
        const services = Layer.mergeAll(
          layerUnusedConfigRpcServices,
          Layer.mock(TaskFolders.TaskFolders)({
            createForProjectFolder: (_input, options) =>
              Effect.sync(() => seen.push(options.projectCommands)).pipe(
                Effect.as({ worktree: { path: "/repo-worktrees/feature", refName: "feature" } }),
              ),
            removeWorktree: (input) => Effect.sync(() => seen.push(input.projectCommands)),
          }),
          Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
            refreshStatus: () => Effect.die("unused"),
          }),
          Layer.mock(ExternalLauncher.ExternalLauncher)({}),
          Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          Layer.mock(UsageLimitSources.UsageLimitSources)({}),
          Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
          Layer.mock(DirectEndpoints.DirectEndpoints)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
          Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
          Layer.mock(ServerEnvironment.ServerEnvironment)({}),
          Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
        );
        const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Exit" ? Queue.offer(exits, response.exit._tag) : Effect.void,
        }).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make("worktree-test"),
                subject: "worktree-test",
                method: "browser-session-cookie",
                scopes: [...scopes],
              },
              browser,
              () => Effect.void,
              { secretReferences: true },
            ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
          ),
        );
        yield* server.write(0, {
          _tag: "Request",
          id: RpcMessage.RequestId("create"),
          tag: WS_METHODS.vcsCreateWorktree,
          payload: { cwd: "/repo", refName: "main", newRefName: "feature", path: null },
          headers: Headers.empty,
        });
        assert.equal(yield* Queue.take(exits), "Success");
        yield* server.write(0, {
          _tag: "Request",
          id: RpcMessage.RequestId("remove"),
          tag: WS_METHODS.vcsRemoveWorktree,
          payload: { cwd: "/repo", path: "/repo-worktrees/feature" },
          headers: Headers.empty,
        });
        assert.equal(yield* Queue.take(exits), "Success");
        return seen;
      }, Effect.scoped);

      assert.deepEqual(yield* requested([AuthSourceControlWriteScope]), [
        "request-not-permitted",
        "request-not-permitted",
      ]);
      assert.deepEqual(
        yield* requested([AuthSourceControlWriteScope, AuthOrchestrationOperateScope]),
        ["permitted", "permitted"],
      );
      assert.deepEqual(yield* requested([AuthSourceControlWriteScope, AuthTerminalOperateScope]), [
        "permitted",
        "permitted",
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);

it.effect(
  "a project's layout command is approved only from a session that may use the terminal",
  () =>
    Effect.gen(function* () {
      const browser = yield* ServerBrowser.ServerBrowser;
      const projectId = ProjectId.make("project:layout");
      const approval = { kind: "create", command: "make worktree" } as const;
      const requested = Effect.fnUntraced(function* (scopes: ReadonlyArray<AuthEnvironmentScope>) {
        const recorded: unknown[] = [];
        const exits = yield* Queue.unbounded<string>();
        const services = Layer.mergeAll(
          layerUnusedConfigRpcServices,
          Layer.mock(TaskFolders.TaskFolders)({
            layoutCommands: () => Effect.succeed({ commands: [{ ...approval, approved: true }] }),
          }),
          Layer.mock(LayoutCommandApprovalWrites.LayoutCommandApprovalWrites)({
            set: (input) => Effect.sync(() => void recorded.push(input)),
          }),
          Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
          Layer.mock(ExternalLauncher.ExternalLauncher)({}),
          Layer.mock(ProviderRegistry.ProviderRegistry)({}),
          Layer.mock(UsageLimitLogin.UsageLimitLoginService)({}),
          Layer.mock(UsageLimitSources.UsageLimitSources)({}),
          Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
          Layer.mock(DirectEndpoints.DirectEndpoints)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
          Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
          Layer.mock(ServerEnvironment.ServerEnvironment)({}),
          Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
        );
        const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Exit" ? Queue.offer(exits, response.exit._tag) : Effect.void,
        }).pipe(
          Effect.provide(
            layerWsRpc(
              {
                sessionId: AuthSessionId.make("layout-test"),
                subject: "layout-test",
                method: "browser-session-cookie",
                scopes: [...scopes],
              },
              browser,
              () => Effect.void,
              { secretReferences: true },
            ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
          ),
        );
        yield* server.write(0, {
          _tag: "Request",
          id: RpcMessage.RequestId("approve"),
          tag: WS_METHODS.workspaceApproveLayoutCommands,
          payload: { projectId, approvals: [approval] },
          headers: Headers.empty,
        });
        return { exit: yield* Queue.take(exits), recorded };
      }, Effect.scoped);

      // Everything the broadest agent session holds, and every other scope short of the terminal.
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
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);

it.effect("a git action that fails partway still refreshes the repository status", () =>
  Effect.gen(function* () {
    const failure = new GitManagerError({ operation: "test", cwd: "/repo", detail: "push failed" });
    const refreshFailure = new GitManagerError({
      operation: "refresh",
      cwd: "/repo",
      detail: "refresh failed",
    });
    const refreshed = yield* Deferred.make<string>();
    const exits = yield* Queue.unbounded<Exit.Exit<unknown, unknown>>();
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(GitWorkflowService.GitWorkflowService)({
        runStackedAction: () => Effect.fail(failure),
      }),
      Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
        refreshStatus: (cwd) =>
          Deferred.succeed(refreshed, cwd).pipe(Effect.andThen(Effect.fail(refreshFailure))),
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitLogin.UsageLimitLoginService)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Exit" ? Queue.offer(exits, response.exit) : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("git-test"),
            subject: "git-test",
            method: "browser-session-cookie",
            scopes: [AuthSourceControlWriteScope],
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(RpcAuthorization.layer([AuthSourceControlWriteScope])),
        ),
      ),
    );
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("git"),
      tag: WS_METHODS.gitRunStackedAction,
      payload: { actionId: "action", cwd: "/repo", action: "commit_push" },
      headers: Headers.empty,
    });
    const exit = yield* Queue.take(exits);
    assert.deepEqual(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit, failure);
    assert.equal(yield* Deferred.await(refreshed), "/repo");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("a publish whose push fails still refreshes the new remote", () =>
  Effect.gen(function* () {
    const refreshes = yield* Queue.unbounded<string>();
    const exits = yield* Queue.unbounded<string>();
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(WechatBridge.WechatBridge)({}),
      Layer.mock(DaxiangApproval.DaxiangApprovalService)({}),
      Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
        publishRepository: (input) =>
          Effect.fail(
            new SourceControlRepositoryError({
              provider: input.provider,
              operation: "publishRepository",
              detail: 'Created owner/repo and added it as remote "origin", but the push failed.',
            }),
          ),
      }),
      Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
        resolve: (cwd, options) =>
          Queue.offer(refreshes, `identity ${cwd} refresh=${options?.refresh === true}`).pipe(
            Effect.as(null),
          ),
      }),
      Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
        refreshStatus: (cwd) =>
          Queue.offer(refreshes, `status ${cwd}`).pipe(Effect.andThen(Effect.die("unused"))),
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitLogin.UsageLimitLoginService)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const server = yield* RpcServer.makeNoSerialization(WsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Exit" ? Queue.offer(exits, response.exit._tag) : Effect.void,
    }).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("publish-test"),
            subject: "publish-test",
            method: "browser-session-cookie",
            scopes: [AuthSourceControlWriteScope],
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(RpcAuthorization.layer([AuthSourceControlWriteScope])),
        ),
      ),
    );
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("publish"),
      tag: WS_METHODS.sourceControlPublishRepository,
      payload: {
        cwd: "/repo",
        provider: "github",
        repository: "owner/repo",
        visibility: "private",
      },
      headers: Headers.empty,
    });
    assert.equal(yield* Queue.take(exits), "Failure");
    assert.deepEqual(
      [yield* Queue.take(refreshes), yield* Queue.take(refreshes)],
      ["identity /repo refresh=true", "status /repo"],
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

// Pruned history cannot be replayed: a cursor below the boundary must resync from a snapshot,
// or, for a shell client that loads it over HTTP, be told to without the server building one.
it.effect.each([
  { scope: "thread", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: true },
] as const)(
  "$scope resume from a cursor below the pruned boundary (HTTP fallback: $httpSnapshotFallback)",
  ({ scope, httpSnapshotFallback }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:pruned");
      const insert = (version: number) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`pruned:${version}`}, 'thread', ${threadId}, ${version}, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:pruned", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      const [first] = yield* insert(0);
      const [second] = yield* insert(1);
      yield* insert(2);
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${second!.sequence}, ${now})
      `;
      const subscription = Effect.gen(function* () {
        const items: ReadonlyArray<unknown> =
          scope === "thread"
            ? yield* Stream.runCollect(
                yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first!.sequence }),
              )
            : yield* Stream.runCollect(
                yield* subscribeOrchestrationV2Shell({
                  afterSequence: first!.sequence,
                  ...(httpSnapshotFallback ? { httpSnapshotFallback: true as const } : {}),
                }),
              );
        return items;
      });
      const exit = yield* subscription.pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.die("replay"),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
        } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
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
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-10-13T00:00:00.000Z";
    const threadId = ThreadId.make("thread:deleted-resume");
    const insert = (version: number, type: string, payload: object) => sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`deleted-resume:${version}`}, 'thread', ${threadId}, ${version}, ${type},
        ${now}, 'server', ${JSON.stringify(payload)}, '{}', 2
      )
    `;
    const detached = { providerSessionId: "session:deleted-resume", detachedAt: now };
    yield* insert(0, "provider-session.detached", detached);
    yield* insert(1, "provider-session.detached", detached);
    yield* insert(2, "thread.deleted", {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: "project:deleted-resume",
      title: "Deleted",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "default" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: now,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
    });

    const items = yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: 0 }).pipe(
      Effect.flatMap(Stream.runCollect),
      Effect.provideService(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        streamStoredEventsFrom: () => Stream.empty,
      } as unknown as ThreadManagement.ThreadManagementService["Service"]),
    );
    assert.deepEqual(
      Array.from(items).map((item) => item.kind === "event" && item.event.type),
      ["thread.deleted"],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("subscribeOrchestrationV2Thread emits text-deltas only when opted in", () =>
  Effect.gen(function* () {
    const now = DateTime.makeUnsafe("2026-10-13T00:00:00.000Z");
    const later = DateTime.makeUnsafe("2026-10-13T00:00:01.000Z");
    const threadId = ThreadId.make("thread:text-deltas-opt-in");
    const messageId = MessageId.make("message:text-deltas");
    const itemId = TurnItemId.make("item:text-deltas");
    const stored = (
      sequence: number,
      event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">,
    ): OrchestrationV2StoredEvent => ({
      sequence,
      commandId: null,
      event: {
        id: EventId.make(`delta:${sequence}`),
        threadId,
        ...event,
      } as OrchestrationV2DomainEvent,
    });
    const makeMessage = (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
      id: messageId,
      threadId,
      runId: null,
      nodeId: null,
      role: "assistant" as const,
      text,
      attachments: [],
      streaming,
      createdBy: "agent" as const,
      creationSource: "provider" as const,
      createdAt: now,
      updatedAt,
    });
    const makeReplyItem = (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
      id: itemId,
      type: "assistant_message" as const,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: streaming ? ("running" as const) : ("completed" as const),
      title: null,
      startedAt: now,
      completedAt: streaming ? null : updatedAt,
      updatedAt,
      messageId,
      text,
      streaming,
    });
    const makeToolItem = (id: string, ordinal: number) => ({
      id: TurnItemId.make(id),
      type: "command_execution" as const,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: "Check",
      input: "pwd",
      exitCode: 0,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });
    const liveEvents: ReadonlyArray<OrchestrationV2StoredEvent> = [
      stored(1, {
        type: "message.updated",
        occurredAt: now,
        payload: makeMessage("Hel", true, now),
      }),
      stored(2, {
        type: "turn-item.updated",
        occurredAt: now,
        payload: makeReplyItem("Hel", true, now),
      }),
      // Non-coalescible completed tool flushes each streaming pair immediately without timers.
      stored(3, {
        type: "turn-item.updated",
        occurredAt: now,
        payload: makeToolItem("item:tool-1", 2),
      }),
      stored(4, {
        type: "message.updated",
        occurredAt: later,
        payload: makeMessage("Hello", true, later),
      }),
      stored(5, {
        type: "turn-item.updated",
        occurredAt: later,
        payload: makeReplyItem("Hello", true, later),
      }),
      stored(6, {
        type: "turn-item.updated",
        occurredAt: later,
        payload: makeToolItem("item:tool-2", 3),
      }),
      stored(7, {
        type: "message.updated",
        occurredAt: later,
        payload: makeMessage("Hello!", false, later),
      }),
      stored(8, {
        type: "turn-item.updated",
        occurredAt: later,
        payload: makeReplyItem("Hello!", false, later),
      }),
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
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: () => Stream.fromIterable(liveEvents),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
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
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.makeUnsafe("2026-10-13T00:00:00.000Z");
      const later = DateTime.makeUnsafe("2026-10-13T00:00:01.000Z");
      const threadId = ThreadId.make("thread:reasoning-compact-delta");
      const itemId = TurnItemId.make("item:reasoning-compact-delta");
      // Longer than the compaction threshold, so the settled body would become a preview.
      const streamedText = "Reasoning step that keeps going. ".repeat(10);
      const reasoning = (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
        id: itemId,
        type: "reasoning" as const,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: streaming ? ("running" as const) : ("completed" as const),
        title: null,
        startedAt: now,
        completedAt: streaming ? null : updatedAt,
        updatedAt,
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
          Effect.provideService(ThreadManagement.ThreadManagementService, {
            ensureLegacyTranscript: () => Effect.void,
            streamStoredEventsFrom: () => Stream.fromIterable(live),
          } as unknown as ThreadManagement.ThreadManagementService["Service"]),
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
        const [row] = yield* sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`reasoning-replay:${version}`}, 'thread', ${threadId}, ${version}, 'turn-item.updated',
          ${DateTime.formatIso(event.occurredAt)}, 'server',
          ${JSON.stringify(event.payload)}, '{}', 2
        ) RETURNING sequence
      `;
        lastSequence = row!.sequence;
      }
      const replayItems = yield* subscribe([]);
      assert.deepEqual(replayItems.at(-1), finalDelta(lastSequence));
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "mid-turn socket drop and afterSequence resume with text-deltas matches legacy projection",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const t0 = DateTime.makeUnsafe("2026-10-13T00:00:00.000Z");
      const t1 = DateTime.makeUnsafe("2026-10-13T00:00:01.000Z");
      const t2 = DateTime.makeUnsafe("2026-10-13T00:00:02.000Z");
      const t3 = DateTime.makeUnsafe("2026-10-13T00:00:03.000Z");
      const t4 = DateTime.makeUnsafe("2026-10-13T00:00:04.000Z");
      const threadId = ThreadId.make("thread:text-deltas-resume");
      const projectId = ProjectId.make("project:text-deltas-resume");
      const messageId = MessageId.make("message:text-deltas-resume");
      const itemId = TurnItemId.make("item:text-deltas-resume");
      const makeMessage = (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
        id: messageId,
        threadId,
        runId: null,
        nodeId: null,
        role: "assistant" as const,
        text,
        attachments: [],
        streaming,
        createdBy: "agent" as const,
        creationSource: "provider" as const,
        createdAt: t0,
        updatedAt,
      });
      const makeReplyItem = (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
        id: itemId,
        type: "assistant_message" as const,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: streaming ? ("running" as const) : ("completed" as const),
        title: null,
        startedAt: t0,
        completedAt: streaming ? null : updatedAt,
        updatedAt,
        messageId,
        text,
        streaming,
      });
      const makeToolItem = (id: string, ordinal: number, updatedAt: DateTime.Utc) => ({
        id: TurnItemId.make(id),
        type: "command_execution" as const,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: `Check ${ordinal}`,
        input: "pwd",
        exitCode: 0,
        startedAt: updatedAt,
        completedAt: updatedAt,
        updatedAt,
      });

      let streamVersion = 0;
      const persistEvent = (
        event:
          | {
              readonly type: "message.updated";
              readonly occurredAt: DateTime.Utc;
              readonly payload: ReturnType<typeof makeMessage>;
            }
          | {
              readonly type: "turn-item.updated";
              readonly occurredAt: DateTime.Utc;
              readonly payload: ReturnType<typeof makeReplyItem> | ReturnType<typeof makeToolItem>;
            },
      ) =>
        Effect.gen(function* () {
          const version = streamVersion++;
          const eventId = EventId.make(`resume-delta:${version}`);
          const [row] = yield* sql<{ sequence: number }>`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, actor_kind, payload_json, metadata_json, application_event_version
            ) VALUES (
              ${eventId}, 'thread', ${threadId}, ${version}, ${event.type},
              ${DateTime.formatIso(event.occurredAt)}, 'server',
              ${JSON.stringify(event.payload)}, '{}', 2
            ) RETURNING sequence
          `;
          return row!.sequence;
        });

      // Pre-drop turn: seq 1-3 already persisted, seq 4-5 arrive live as a fused text-delta before drop.
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t0,
        payload: makeMessage("Hel", true, t0),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t0,
        payload: makeReplyItem("Hel", true, t0),
      });
      const initialHighWater = yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t0,
        payload: makeToolItem("item:resume-tool-1", 2, t0),
      });
      const preDropLive: ReadonlyArray<OrchestrationV2StoredEvent> = [
        {
          sequence: initialHighWater + 1,
          commandId: null,
          event: {
            id: EventId.make("resume-delta:3"),
            threadId,
            type: "message.updated",
            occurredAt: t1,
            payload: makeMessage("Hello", true, t1),
          },
        },
        {
          sequence: initialHighWater + 2,
          commandId: null,
          event: {
            id: EventId.make("resume-delta:4"),
            threadId,
            type: "turn-item.updated",
            occurredAt: t1,
            payload: makeReplyItem("Hello", true, t1),
          },
        },
      ];

      const makeLiveTailService = (
        events: ReadonlyArray<OrchestrationV2StoredEvent>,
        onAfterSequence?: (afterSequence: number | undefined) => void,
      ) =>
        ({
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: (
            input: Parameters<
              ThreadManagement.ThreadManagementService["Service"]["streamStoredEventsFrom"]
            >[0],
          ) => {
            onAfterSequence?.(input?.afterSequence);
            const afterSequence = input?.afterSequence ?? 0;
            return Stream.fromIterable(events.filter((event) => event.sequence > afterSequence));
          },
        }) as unknown as ThreadManagement.ThreadManagementService["Service"];

      let preDropTailAfterSequence: number | undefined;
      const preDropItems = yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: 0,
        requestCompletionMarker: true,
        acceptDedupedBodies: true,
        acceptTextDeltas: true,
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        Effect.provideService(
          ThreadManagement.ThreadManagementService,
          makeLiveTailService(preDropLive, (afterSequence) => {
            preDropTailAfterSequence = afterSequence;
          }),
        ),
      );
      assert.equal(preDropTailAfterSequence, initialHighWater);

      // Persist the two pre-drop live events plus missed mid-turn events recorded while disconnected.
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t1,
        payload: makeMessage("Hello", true, t1),
      });
      const dropSequence = yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t1,
        payload: makeReplyItem("Hello", true, t1),
      });
      assert.equal(dropSequence, initialHighWater + 2);
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t2,
        payload: makeMessage("Hello, ", true, t2),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t2,
        payload: makeReplyItem("Hello, ", true, t2),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t2,
        payload: makeToolItem("item:resume-tool-2", 3, t2),
      });
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t3,
        payload: makeMessage("Hello, world", true, t3),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t3,
        payload: makeReplyItem("Hello, world", true, t3),
      });
      const replayEndSequence = yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t3,
        payload: makeToolItem("item:resume-tool-3", 4, t3),
      });

      // Live tail events arriving after resume completes the turn.
      const liveTail: ReadonlyArray<OrchestrationV2StoredEvent> = [
        {
          sequence: replayEndSequence + 1,
          commandId: null,
          event: {
            id: EventId.make("resume-delta:live-msg"),
            threadId,
            type: "message.updated",
            occurredAt: t4,
            payload: makeMessage("Hello, world!", false, t4),
          },
        },
        {
          sequence: replayEndSequence + 2,
          commandId: null,
          event: {
            id: EventId.make("resume-delta:live-item"),
            threadId,
            type: "turn-item.updated",
            occurredAt: t4,
            payload: makeReplyItem("Hello, world!", false, t4),
          },
        },
      ];

      let resumedTailAfterSequence: number | undefined;
      const resumedItems = yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: dropSequence,
        requestCompletionMarker: true,
        acceptDedupedBodies: true,
        acceptTextDeltas: true,
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        Effect.provideService(
          ThreadManagement.ThreadManagementService,
          makeLiveTailService(liveTail, (afterSequence) => {
            resumedTailAfterSequence = afterSequence;
          }),
        ),
      );
      assert.equal(resumedTailAfterSequence, replayEndSequence);

      // Unbroken legacy non-delta stream over the exact same sequence of events.
      let legacyTailAfterSequence: number | undefined;
      const legacyItems = yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: 0,
        requestCompletionMarker: true,
        acceptDedupedBodies: true,
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        Effect.provideService(
          ThreadManagement.ThreadManagementService,
          makeLiveTailService(liveTail, (afterSequence) => {
            legacyTailAfterSequence = afterSequence;
          }),
        ),
      );
      assert.equal(legacyTailAfterSequence, replayEndSequence);

      const codec = Schema.toCodecJson(OrchestrationV2ThreadStreamItem);
      const wireRoundTrip = (items: ReadonlyArray<OrchestrationV2ThreadStreamItem>) =>
        items.map((item) =>
          Schema.decodeSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(item)))),
        );

      const initialProjection: OrchestrationV2ThreadProjection = {
        thread: {
          id: threadId,
          projectId,
          title: "Resume delta test",
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdBy: "user",
          creationSource: "web",
          createdAt: t0,
          updatedAt: t0,
          archivedAt: null,
          deletedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
        },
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
        updatedAt: t0,
      };
      const seed = applyThreadStreamItem(initialThreadStreamState, {
        kind: "snapshot",
        snapshotSequence: 0,
        projection: initialProjection,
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
      const insert = (version: number) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`prune-race:${version}`}, 'thread', ${threadId}, ${version}, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:race", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      const [first] = yield* insert(0);
      const [second] = yield* insert(1);
      yield* insert(2);

      const readStarted = yield* Deferred.make<void>();
      const releaseRead = yield* Deferred.make<void>();
      let gated = false;
      const gateReplayRead: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        // The paged replay read (readApplicationRows), not the stats or high-water queries.
        if (!gated && /^\s*SELECT\s+sequence,\s+event_id,/.test(query)) {
          gated = true;
          return Deferred.succeed(readStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseRead)),
            Effect.as(statement),
          );
        }
        return Effect.succeed(statement);
      };
      const subscription = Effect.gen(function* () {
        const stream =
          scope === "thread"
            ? yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first!.sequence })
            : yield* subscribeOrchestrationV2Shell({
                afterSequence: first!.sequence,
                requestCompletionMarker: true,
              });
        return stream;
      }).pipe(
        Effect.provideService(Statement.CurrentTransformer, gateReplayRead),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.succeed([]),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
        } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
        Effect.exit,
        Effect.forkChild,
      );
      const fiber = yield* subscription;
      yield* Deferred.await(readStarted);
      // A pass publishes its boundary, then deletes the rows it covers.
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${second!.sequence}, ${now})
      `;
      yield* sql`DELETE FROM orchestration_events WHERE sequence = ${second!.sequence}`;
      yield* Deferred.succeed(releaseRead, undefined);
      const exit = yield* Fiber.join(fiber);
      assert.deepEqual(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit, "snapshot");
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// A cursor at the high-water missed nothing, even below the boundary; resuming must not resend
// a snapshot. The shell cases are a client that just loaded the HTTP snapshot of a pruned
// database: it gets the marker, and the project identities only when it does not name them.
it.effect.each([
  { scope: "thread", knowsIdentities: false, isRepository: true, kinds: [] },
  {
    scope: "shell",
    knowsIdentities: false,
    isRepository: true,
    kinds: ["snapshot", "synchronized"],
  },
  { scope: "shell", knowsIdentities: true, isRepository: true, kinds: ["synchronized"] },
  // The client keeps a cached identity over an absent one, so "resolved to none" still goes out.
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
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:idle");
      const [last] = yield* sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'idle:0', 'thread', ${threadId}, 0, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:idle", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${last!.sequence + 10}, ${now})
      `;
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
      const project = {
        id: ProjectId.make("project:idle"),
        title: "Idle",
        workspaceRoot: "/tmp/idle",
        defaultModelSelection: null,
        scripts: [],
        createdAt: now,
        updatedAt: now,
      } satisfies OrchestrationProjectShell;
      const subscription = Effect.gen(function* () {
        if (scope === "thread") {
          return yield* subscribeOrchestrationV2Thread({
            threadId,
            afterSequence: last!.sequence,
          }).pipe(Effect.as([]));
        }
        const events = yield* OrchestrationEventStore.OrchestrationEventStore;
        const stream = yield* subscribeOrchestrationV2Shell({
          afterSequence: last!.sequence,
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
      });
      const exit = yield* subscription.pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.succeed([]),
          streamStoredEventsFrom: () => Stream.empty,
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([project]),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
          subscribeChanges: PubSub.subscribe(yield* PubSub.unbounded()),
          getAvailable: () =>
            Effect.succeed({
              repositoryIdentity: identity,
              faviconPath: null,
              repositoryIdentityResolved: true,
            }),
        } as unknown as ProjectEnrichment.ProjectEnrichmentService["Service"]),
        Effect.exit,
      );
      // A snapshot load dies with "snapshot", so success means the resume replayed nothing.
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : Array.from(exit.value),
        kinds,
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

const acpDriver = ProviderDriverKind.make("acpRegistry");
const acpInstanceId = ProviderInstanceId.make("acpRegistry_test");
const acpProjectId = ProjectId.make("project:acp");
const acpThreadId = (sessionId: string) =>
  IdAllocator.deriveThreadFromProviderThread({
    driver: acpDriver,
    providerInstanceId: acpInstanceId,
    nativeThreadId: sessionId,
  });
const acpSessionTags = [
  WS_METHODS.serverListAcpRegistrySessions,
  WS_METHODS.serverImportAcpRegistrySession,
  WS_METHODS.serverDeleteAcpRegistrySession,
  WS_METHODS.serverPrepareAcpRegistryAgent,
] as const;
const acpSessionRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof acpSessionTags)[number]
    > => !(acpSessionTags as ReadonlyArray<string>).includes(tag),
  ),
);
const acpStores = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const seedAcpThread = Effect.fn(function* (
  sessionId: string,
  state: { readonly imported: boolean; readonly ran: boolean; readonly nativeId?: string },
) {
  const sink = yield* EventSink.EventSinkV2;
  const now = DateTime.makeUnsafe("2026-10-23T00:00:00.000Z");
  const threadId = acpThreadId(sessionId);
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: acpProjectId,
    title: sessionId,
    providerInstanceId: acpInstanceId,
    modelSelection: { instanceId: acpInstanceId, model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    ...(state.imported ? { historyOrigin: "v1_import" as const } : {}),
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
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
    const session = (sessionId: string) => ({
      sessionId,
      cwd: "/workspace/acp",
      additionalDirectories: [],
      title: null,
      updatedAt: null,
      importedThreadId: null,
    });
    const instance = {
      driverKind: acpDriver,
      snapshot: {
        getSnapshot: Effect.succeed({
          nativeSessions: { canList: true, canLoad: true, canDelete: true },
        }),
      },
      acpSessionManagement: {
        listSessions: ({ cwd }: { readonly cwd: string }) =>
          Effect.succeed({
            sessions:
              cwd === "/workspace/acp"
                ? ["new", "pending", "complete", "ran", "owned-session", "cross-project"].map(
                    session,
                  )
                : [],
            nextCursor: null,
            canLoad: true,
            canResume: true,
            canDelete: true,
          }),
        deleteSession: ({ sessionId }: { readonly sessionId: string }) =>
          Effect.sync(() => {
            deleted.push(sessionId);
          }),
      },
    } as unknown as ProviderInstance;
    const dependencies = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.fresh(layerConfigSources),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitLogin.UsageLimitLoginService)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
      Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          Effect.succeedSome({
            id,
            title: "ACP",
            workspaceRoot: id === acpProjectId ? ownerRoot : "/workspace/acp",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-23T00:00:00.000Z",
            updatedAt: "2026-10-23T00:00:00.000Z",
            deletedAt: null,
          }),
      }),
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        getInstance: () => Effect.succeed(instance),
      }),
      Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({
        withSessionMutation: (effect) => effect,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: (threadId) =>
          projections
            .getThreadShell(threadId)
            .pipe(
              Effect.mapError(
                (cause) => new Orchestrator.OrchestratorProjectionError({ threadId, cause }),
              ),
            ),
      }),
      // Repairing an existing thread must not launch another one.
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(AgentSessionImporter.AgentSessionImporter)({
        importNativeHistory: ({ threadId, workspaceRoot }) =>
          Effect.sync(() => repaired.push({ threadId, workspaceRoot })).pipe(Effect.as(1)),
      }),
      Layer.succeed(SqlClient.SqlClient, sql),
    );
    const services = AcpRegistrySessions.layer.pipe(Layer.provideMerge(dependencies));
    const client = yield* RpcTest.makeClient(acpSessionRpcs).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("acp-test"),
            subject: "acp-test",
            method: "browser-session-cookie",
            scopes: [],
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(
          Layer.provide(services),
          Layer.merge(
            RpcAuthorization.layer([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]),
          ),
        ),
      ),
    );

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

    const imported = yield* client[WS_METHODS.serverImportAcpRegistrySession]({
      instanceId: acpInstanceId,
      projectId: acpProjectId,
      sessionId: "pending",
    });
    assert.deepEqual(imported, { threadId: pending, imported: true });
    assert.deepEqual(repaired, [{ threadId: pending, workspaceRoot: "/workspace/acp" }]);
    const reopened = yield* client[WS_METHODS.serverImportAcpRegistrySession]({
      instanceId: acpInstanceId,
      projectId: acpProjectId,
      sessionId: "owned-session",
    });
    assert.deepEqual(reopened, { threadId: owned, imported: false });
    assert.deepEqual(repaired, [{ threadId: pending, workspaceRoot: "/workspace/acp" }]);
    const deletion = yield* client[WS_METHODS.serverDeleteAcpRegistrySession]({
      instanceId: acpInstanceId,
      projectId: acpProjectId,
      sessionId: "owned-session",
    }).pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(deletion));
    assert.deepEqual(deleted, []);

    // The owner project moved, and a new project now points to the session's original directory.
    ownerRoot = "/workspace/moved";
    const otherListing = yield* client[WS_METHODS.serverListAcpRegistrySessions]({
      instanceId: acpInstanceId,
      projectId: otherProjectId,
    });
    const pendingElsewhere = otherListing.sessions.find(
      ({ sessionId }) => sessionId === "cross-project",
    );
    assert.strictEqual(pendingElsewhere?.nativeHistoryPending, true);

    const retried = yield* client[WS_METHODS.serverImportAcpRegistrySession]({
      instanceId: acpInstanceId,
      projectId: otherProjectId,
      sessionId: "cross-project",
    });
    assert.strictEqual(retried.imported, true);
    assert.strictEqual(retried.threadId, crossProject);
    assert.deepEqual(repaired, [
      { threadId: pending, workspaceRoot: "/workspace/acp" },
      { threadId: crossProject, workspaceRoot: "/workspace/acp" },
    ]);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        EventSink.layer.pipe(Layer.provideMerge(acpStores)),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

const workflowTags = [
  WS_METHODS.workflowsGet,
  WS_METHODS.workflowsAnswer,
  WS_METHODS.workflowsResume,
  WS_METHODS.workflowsCancel,
] as const;
const workflowRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof workflowTags)[number]
    > => !(workflowTags as ReadonlyArray<string>).includes(tag),
  ),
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

/** A client for the workflow RPCs whose session holds `scopes`; `calls` records what reached the service. */
const makeWorkflowClient = Effect.fn("test.makeWorkflowClient")(function* (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  calls: Array<unknown>,
) {
  const services = Layer.mergeAll(
    layerUnusedConfigRpcServices,
    Layer.mock(ExternalLauncher.ExternalLauncher)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({}),
    Layer.mock(UsageLimitLogin.UsageLimitLoginService)({}),
    Layer.mock(UsageLimitSources.UsageLimitSources)({}),
    Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
    Layer.mock(DirectEndpoints.DirectEndpoints)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
    Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
    Layer.mock(ServerEnvironment.ServerEnvironment)({}),
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({
      // Another client's session beside this one: the answer names only the one that sent it.
      listClientSessions: () =>
        Effect.succeed([
          { current: false, client: { label: "Desktop", deviceType: "desktop" } },
          { current: true, client: { label: "Pixel 9", deviceType: "mobile" } },
        ] as never),
    }),
    Layer.mock(Workflows.Workflows)({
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
  );
  return yield* RpcTest.makeClient(workflowRpcs).pipe(
    Effect.provide(
      layerWsRpc(
        {
          sessionId: AuthSessionId.make("workflow-test"),
          subject: "workflow-test",
          method: "browser-session-cookie",
          scopes: [...scopes],
        },
        yield* ServerBrowser.ServerBrowser,
        () => Effect.void,
        { secretReferences: true },
      ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
    ),
  );
});
const layerWorkflowRpcTest = Layer.mergeAll(
  Layer.fresh(layerConfigSources),
  Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
  Layer.mock(ServerBrowser.ServerBrowser)({}),
);

/** A client for the ACP Registry RPCs; `calls` records what reached the agent or the catalog. */
const makeAcpRegistryClient = Effect.fn("test.makeAcpRegistryClient")(function* (
  calls: Array<string>,
  options: {
    readonly nativeSessions?: { readonly canList: boolean };
    readonly managedPolicy?: ManagedPolicySummary;
  },
) {
  const scopes = [AuthOrchestrationReadScope, AuthProvidersManageScope];
  const instance = {
    driverKind: acpDriver,
    snapshot: { getSnapshot: Effect.succeed({ nativeSessions: options.nativeSessions }) },
  } as unknown as ProviderInstance;
  const services = Layer.mergeAll(
    layerUnusedConfigRpcServices,
    Layer.mock(ExternalLauncher.ExternalLauncher)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({}),
    Layer.mock(UsageLimitLogin.UsageLimitLoginService)({}),
    Layer.mock(UsageLimitSources.UsageLimitSources)({}),
    Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
    Layer.mock(DirectEndpoints.DirectEndpoints)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
    Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
    Layer.mock(ServerEnvironment.ServerEnvironment)({}),
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    ServerSettings.layerTest({}, options.managedPolicy),
    Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({
      prepare: ({ agentId }) =>
        Effect.sync(() => calls.push(`prepare:${agentId}`)).pipe(
          Effect.as({ agentId, version: "1.0.0", distribution: "npx", prepared: true } as const),
        ),
    }),
    Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({
      project: () => Effect.succeed({ workspaceRoot: "/workspace/acp" } as never),
      sessionManager: () =>
        Effect.succeed({
          instance,
          manager: {
            listSessions: () =>
              Effect.sync(() => calls.push("listSessions")).pipe(
                Effect.as({ sessions: [], nextCursor: null }),
              ),
          } as unknown as NonNullable<ProviderInstance["acpSessionManagement"]>,
        }),
    }),
  );
  return yield* RpcTest.makeClient(acpSessionRpcs).pipe(
    Effect.provide(
      layerWsRpc(
        {
          sessionId: AuthSessionId.make("acp-test"),
          subject: "acp-test",
          method: "browser-session-cookie",
          scopes,
        },
        yield* ServerBrowser.ServerBrowser,
        () => Effect.void,
        { secretReferences: true },
      ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
    ),
  );
});

it.effect("preparing an ACP Registry agent follows the policy's allowed providers", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const policy = (...allowedDrivers: ReadonlyArray<string>): ManagedPolicySummary => ({
      organization: "Example Corp",
      lockedSettings: [],
      limits: {
        providers: {
          allowedDrivers: [
            ProviderDriverKind.make("codex"),
            ...allowedDrivers.map((driver) => ProviderDriverKind.make(driver)),
          ],
          lockedInstanceFields: {},
        },
      },
    });

    const excluded = yield* makeAcpRegistryClient(calls, { managedPolicy: policy() });
    const refused = yield* excluded[WS_METHODS.serverPrepareAcpRegistryAgent]({
      agentId: "example-agent",
    }).pipe(Effect.flip);
    assert.strictEqual(
      refused._tag === "AcpRegistryOperationError" ? refused.message : refused._tag,
      "Example Corp's policy does not allow the ACP Registry provider.",
    );
    assert.deepEqual(calls, []);

    const included = yield* makeAcpRegistryClient(calls, {
      managedPolicy: policy("acpRegistry"),
    });
    yield* included[WS_METHODS.serverPrepareAcpRegistryAgent]({ agentId: "example-agent" });
    const unmanaged = yield* makeAcpRegistryClient(calls, {});
    yield* unmanaged[WS_METHODS.serverPrepareAcpRegistryAgent]({ agentId: "example-agent" });
    assert.deepEqual(calls, ["prepare:example-agent", "prepare:example-agent"]);
  }).pipe(Effect.provide(layerWorkflowRpcTest)),
);

it.effect("a session that can only read sees a workflow run but cannot steer it", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    const client = yield* makeWorkflowClient([AuthOrchestrationReadScope], calls);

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
      Array.from({ length: 3 }, () => "EnvironmentAuthorizationError"),
    );
    assert.deepEqual(calls, []);
  }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

const omittableShellTags = [
  ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
  ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds,
] as const;
const omittableShellRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof omittableShellTags)[number]
    > => !(omittableShellTags as ReadonlyArray<string>).includes(tag),
  ),
);
const omittableShellStores = Layer.mergeAll(
  EventStore.layer,
  OrchestrationEventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
).pipe(Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)));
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
  const baseThread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: input.id,
    projectId: input.projectId,
    title: `Thread ${input.id}`,
    providerInstanceId: input.instanceId,
    modelSelection: { instanceId: input.instanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath ?? null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId,
      relationshipToParent: parentThreadId === null ? null : "subagent",
      rootThreadId: input.rootThreadId ?? input.id,
    },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
  const events: Array<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make(`${input.id}:created`),
      type: "thread.created",
      threadId: input.id,
      occurredAt: now,
      payload: baseThread,
    },
  ];
  if (input.archived === true) {
    events.push({
      id: EventId.make(`${input.id}:archived`),
      type: "thread.archived",
      threadId: input.id,
      occurredAt: now,
      payload: { ...baseThread, archivedAt: now },
    });
  }
  if (input.deleted === true) {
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

// Serves the omittable-shell RPCs through RpcServer JSON wire serialization against real SQLite stores.
const makeOmittableShellWireCaller = Effect.fn("test.makeOmittableShellWireCaller")(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
  const scopes = [AuthOrchestrationReadScope];
  const projectionError = (cause: unknown) =>
    new Orchestrator.OrchestratorProjectionError({
      threadId: ThreadId.make("thread:shell"),
      cause,
    });
  const services = Layer.mergeAll(
    layerUnusedConfigRpcServices,
    Layer.fresh(layerConfigSources),
    Layer.mock(ExternalLauncher.ExternalLauncher)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({}),
    Layer.mock(UsageLimitSources.UsageLimitSources)({}),
    Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
    Layer.mock(DirectEndpoints.DirectEndpoints)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
    Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
    Layer.mock(ServerEnvironment.ServerEnvironment)({}),
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      readShellSnapshot: (options) =>
        projections
          .readShellSnapshot(options)
          .pipe(Effect.mapError(projectionError), Effect.map(Effect.mapError(projectionError))),
    }),
    Layer.mock(TaskFolders.TaskFolders)({
      worktreeThreadIds: (worktreePath) =>
        projections.getThreadWorktreePaths({ includeArchived: true }).pipe(
          Effect.orDie,
          Effect.flatMap((bindings) => TaskFolders.findWorktreeThreadIds(bindings, worktreePath)),
          Effect.provide(NodeServices.layer),
        ),
    }),
    Layer.succeed(OrchestrationEventStore.OrchestrationEventStore, applicationEvents),
    Layer.succeed(SqlClient.SqlClient, sql),
  );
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

  yield* RpcServer.make(omittableShellRpcs, WS_RPC_SERVER_OPTIONS).pipe(
    Effect.provide(
      layerWsRpc(
        {
          sessionId: AuthSessionId.make("omittable-shell-test"),
          subject: "omittable-shell-test",
          method: "browser-session-cookie",
          scopes,
        },
        yield* ServerBrowser.ServerBrowser,
        () => Effect.void,
        { secretReferences: true },
      ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
    ),
    Effect.provideService(RpcServer.Protocol, protocol),
    Effect.forkScoped,
  );

  const write = yield* Deferred.await(receive);
  let nextRequestId = 1;
  return Effect.fn("test.callOmittableShellWire")(function* (
    tag: (typeof omittableShellTags)[number],
    payload: unknown,
  ) {
    const id = String(nextRequestId++);
    yield* write(0, { _tag: "Request", id, tag, payload, headers: [] });
    const response = yield* Queue.take(responses);
    assert.strictEqual(response._tag, "Exit");
    if (response._tag !== "Exit") throw new Error(`Unexpected RPC response: ${response._tag}`);
    assert.strictEqual(response.exit._tag, "Success");
    if (response.exit._tag !== "Success") {
      throw new Error(`RPC ${tag} failed: ${JSON.stringify(response.exit)}`);
    }
    return response.exit.value;
  });
});

const layerOmittableShellTest = Layer.mergeAll(
  EventSink.layer.pipe(Layer.provideMerge(Layer.fresh(omittableShellStores))),
  Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
  Layer.mock(ServerBrowser.ServerBrowser)({}),
);

it.effect(
  "getThreadFamily with compactShell and compactIds encodes active family threads compactly and excludes archived ones",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:family-compact");
      const instanceId = ProviderInstanceId.make("codex-family-instance");
      const rootId = ThreadId.make("thread:family-root");
      const activeChildId = ThreadId.make("thread:family-active-child");
      const archivedChildId = ThreadId.make("thread:family-archived-child");
      const unrelatedId = ThreadId.make("thread:unrelated-root");

      yield* seedOmittableShellThread({ id: rootId, projectId, instanceId });
      yield* seedOmittableShellThread({
        id: activeChildId,
        projectId,
        instanceId,
        parentThreadId: rootId,
        rootThreadId: rootId,
      });
      yield* seedOmittableShellThread({
        id: archivedChildId,
        projectId,
        instanceId,
        parentThreadId: rootId,
        rootThreadId: rootId,
        archived: true,
      });
      yield* seedOmittableShellThread({ id: unrelatedId, projectId, instanceId });

      const call = yield* makeOmittableShellWireCaller();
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
      assert.isTrue(ids.includes(projectId));
      assert.isTrue(ids.includes(rootId));
      assert.isTrue(ids.includes(instanceId));
      assert.isTrue(ids.includes("gpt-5.4"));
      const compactRows = compactWire.threads as ReadonlyArray<Record<string, unknown>>;
      assert.strictEqual(compactRows.length, 2);
      for (const row of compactRows) {
        assert.isFalse("runtimeMode" in row);
        assert.isFalse("interactionMode" in row);
        assert.isFalse("providerInstanceId" in row);
        assert.isFalse("archivedAt" in row);
        assert.strictEqual(typeof row.projectId, "number");
      }
      assert.isBelow(JSON.stringify(compactWire).length, JSON.stringify(plainWire).length);

      const plainDecoded = yield* decodeWireThreadFamily(plainWire);
      const compactDecoded = yield* decodeWireThreadFamily(compactWire);
      assert.deepEqual(compactDecoded, plainDecoded);
      assert.deepEqual(
        compactDecoded.threads.map((thread) => thread.id).toSorted(),
        [activeChildId, rootId].toSorted(),
      );
    }).pipe(Effect.provide(Layer.fresh(layerOmittableShellTest)), Effect.scoped),
);

it.effect("getWorktreeThreadIds returns both active and archived threads owning a worktree", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:worktree-owners");
    const instanceId = ProviderInstanceId.make("codex-worktree-instance");
    const sharedWorktree = "/worktrees/shared-feature";
    const archivedOnlyWorktree = "/worktrees/archived-only";
    const activeOwnerId = ThreadId.make("thread:worktree-active");
    const archivedOwnerId = ThreadId.make("thread:worktree-archived");
    const archivedOnlyOwnerId = ThreadId.make("thread:worktree-archived-only");
    const deletedThreadId = ThreadId.make("thread:worktree-deleted");
    const otherWorktreeId = ThreadId.make("thread:worktree-other");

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
      id: deletedThreadId,
      projectId,
      instanceId,
      worktreePath: sharedWorktree,
      deleted: true,
    });
    yield* seedOmittableShellThread({
      id: otherWorktreeId,
      projectId,
      instanceId,
      worktreePath: "/worktrees/other",
    });

    const call = yield* makeOmittableShellWireCaller();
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
  }).pipe(Effect.provide(Layer.fresh(layerOmittableShellTest)), Effect.scoped),
);

it.effect("getWorktreeThreadIds finds a thread that stores a symlink alias of the worktree", () =>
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

    const call = yield* makeOmittableShellWireCaller();
    const result = yield* decodeWireWorktreeThreadIds(
      yield* call(ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds, { worktreePath: worktree }),
    );
    assert.deepEqual(result.threadIds, [aliasOwnerId]);
  }).pipe(
    Effect.provide(Layer.mergeAll(Layer.fresh(layerOmittableShellTest), NodeServices.layer)),
    Effect.scoped,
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

const compactConfigTags = [
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.serverUpdateSettings,
  WS_METHODS.serverUpsertKeybinding,
  WS_METHODS.serverRemoveKeybinding,
] as const;
const compactConfigRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof compactConfigTags)[number]
    > => !(compactConfigTags as ReadonlyArray<string>).includes(tag),
  ),
);
type CompactConfigRpcError = Rpc.ErrorExit<RpcGroup.Rpcs<typeof compactConfigRpcs>>;

const makeCompactConfigResponseHandler =
  (
    streamQueues: ReadonlyMap<
      RpcMessage.RequestId,
      Queue.Queue<ServerConfigStreamEvent, CompactConfigRpcError>
    >,
    unaryReplies: Queue.Queue<readonly [string, unknown], CompactConfigRpcError>,
  ) =>
  (
    response: RpcMessage.FromServer<RpcGroup.Rpcs<typeof compactConfigRpcs>>,
  ): Effect.Effect<void> => {
    if (response._tag === "Chunk") {
      const target = streamQueues.get(response.requestId);
      return target
        ? Effect.forEach(
            response.values,
            (event) => Queue.offer(target, event as ServerConfigStreamEvent),
            { discard: true },
          )
        : Effect.void;
    }
    if (response._tag === "Exit") {
      const streamTarget = streamQueues.get(response.requestId);
      if (streamTarget) {
        return response.exit._tag === "Failure"
          ? Queue.failCause(streamTarget, response.exit.cause).pipe(Effect.asVoid)
          : Queue.failCause(
              streamTarget,
              Cause.die(`Subscription ${String(response.requestId)} ended unexpectedly`),
            ).pipe(Effect.asVoid);
      }
      return response.exit._tag === "Success"
        ? Queue.offer(unaryReplies, [String(response.requestId), response.exit.value]).pipe(
            Effect.asVoid,
          )
        : Queue.failCause(unaryReplies, response.exit.cause).pipe(Effect.asVoid);
    }
    if (response._tag === "Defect") {
      const cause = Cause.die(response.defect);
      return Effect.forEach(streamQueues.values(), (queue) => Queue.failCause(queue, cause), {
        discard: true,
      }).pipe(Effect.andThen(Queue.failCause(unaryReplies, cause)), Effect.asVoid);
    }
    return Effect.void;
  };

it.effect(
  "compact ServerConfig cuts bootstrap and settings-edit RX bytes while keeping exact parity with legacy clients",
  () =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;

      const claudeOptions: ReadonlyArray<ProviderOptionDescriptor> = [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          currentValue: "high",
          description: "Controls reasoning depth and response latency.",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High", isDefault: true },
            { id: "max", label: "Max" },
          ],
        },
        {
          id: "fastMode",
          label: "Fast mode",
          type: "boolean",
          currentValue: false,
          description: "Use lower-latency routing when available.",
        },
        {
          id: "contextWindow",
          label: "Context window",
          type: "select",
          currentValue: "200k",
          options: [
            { id: "200k", label: "200K", isDefault: true },
            { id: "1m", label: "1M" },
          ],
        },
      ];
      const codexOptions: ReadonlyArray<ProviderOptionDescriptor> = [
        {
          id: "reasoningEffort",
          label: "Reasoning effort",
          type: "select",
          currentValue: "medium",
          description: "Controls Codex reasoning token budget.",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra high" },
          ],
        },
        {
          id: "serviceTier",
          label: "Service tier",
          type: "select",
          currentValue: "default",
          options: [
            { id: "default", label: "Default", isDefault: true },
            { id: "fast", label: "Fast" },
          ],
        },
      ];
      const antigravityOptions: ReadonlyArray<ProviderOptionDescriptor> = [
        {
          id: "thought_level",
          label: "Thinking level",
          type: "select",
          currentValue: "medium",
          description: "Controls thinking budget for Antigravity models.",
          options: [
            { id: "minimal", label: "Minimal" },
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ];

      const makeProvider = (
        instanceId: string,
        driver: string,
        count: number,
        optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>,
        checkedAt = "2026-11-01T00:00:00.000Z",
      ): ServerProvider => ({
        instanceId: ProviderInstanceId.make(instanceId),
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt,
        models: Array.from({ length: count }, (_, index) => ({
          slug: `${driver}-model-${index}`,
          name: `${driver} Model ${index}`,
          isCustom: false,
          capabilities: { optionDescriptors },
        })),
        slashCommands: [],
        skills: [],
      });

      const initialProviders: ReadonlyArray<ServerProvider> = [
        makeProvider("claudeAgent", "claudeAgent", 10, claudeOptions),
        makeProvider("codex", "codex", 8, codexOptions),
        makeProvider("antigravity", "antigravity", 8, antigravityOptions),
      ];
      let currentProviders = initialProviders;
      const providerChanges = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
      const providerSubscribed = yield* Queue.unbounded<void>();
      const providerPulled = yield* Queue.unbounded<void>();
      const legacyEvents = yield* Queue.unbounded<ServerConfigStreamEvent, CompactConfigRpcError>();
      const compactEvents = yield* Queue.unbounded<
        ServerConfigStreamEvent,
        CompactConfigRpcError
      >();
      const unaryReplies = yield* Queue.unbounded<
        readonly [string, unknown],
        CompactConfigRpcError
      >();
      const legacyRequestId = RpcMessage.RequestId("legacy-config");
      const compactRequestId = RpcMessage.RequestId("compact-config");
      const streamQueues = new Map([
        [legacyRequestId, legacyEvents],
        [compactRequestId, compactEvents],
      ]);
      const scopes = [AuthOrchestrationReadScope, AuthSettingsWriteScope];
      const services = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () => Effect.succeed([]),
          resolveSettledAvailableEditors: () => Effect.succeed([]),
          resolveFileManagerRevealKind: () => Effect.undefined,
          resolveSettledFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.sync(() => currentProviders),
          streamChanges: Stream.unwrap(
            PubSub.subscribe(providerChanges).pipe(
              Effect.tap(() => Queue.offer(providerSubscribed, undefined)),
              Effect.map((subscription) =>
                Stream.fromSubscription(subscription).pipe(
                  Stream.tap(() => Queue.offer(providerPulled, undefined)),
                ),
              ),
            ),
          ),
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
          resolveSettledTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolve: () => Effect.succeed([]),
          resolveAvailable: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("compact-config-test"),
            label: "Compact Config Test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "1.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "compact-config-session",
            }),
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(compactConfigRpcs, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: makeCompactConfigResponseHandler(streamQueues, unaryReplies),
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("compact-test"),
              subject: "compact-test",
              method: "browser-session-cookie",
              scopes,
            },
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
        ),
      );

      yield* server.write(0, {
        _tag: "Request",
        id: legacyRequestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });
      yield* server.write(0, {
        _tag: "Request",
        id: compactRequestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {
          keybindingsOverridesOnly: true,
          keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
          modelCapabilityProfiles: true,
          sparseSettings: true,
          settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
          providerStatusDeltas: true,
        },
        headers: Headers.empty,
      });

      const legacyBootstrap = yield* Queue.take(legacyEvents);
      const compactBootstrap = yield* Queue.take(compactEvents);
      assert.equal(legacyBootstrap.type, "snapshot");
      assert.equal(compactBootstrap.type, "compactSnapshot");
      if (legacyBootstrap.type !== "snapshot" || compactBootstrap.type !== "compactSnapshot") {
        return yield* Effect.die("Missing initial bootstrap snapshots");
      }

      const legacyBootstrapWire = JSON.stringify(encodeServerConfigEventJson(legacyBootstrap));
      const compactBootstrapWire = JSON.stringify(encodeServerConfigEventJson(compactBootstrap));
      const decodedCompactBootstrap = decodeServerConfigEventJson(JSON.parse(compactBootstrapWire));
      assert.equal(decodedCompactBootstrap.type, "compactSnapshot");
      if (decodedCompactBootstrap.type !== "compactSnapshot") {
        return yield* Effect.die("Expected compactSnapshot after wire round-trip");
      }
      assert.deepEqual(decodedCompactBootstrap.config.keybindings, []);
      assert.equal(decodedCompactBootstrap.config.keybindingsOverridesOnly, true);
      assert.equal(
        Object.keys(decodedCompactBootstrap.config.modelCapabilityProfiles ?? {}).length,
        3,
      );
      assert.isDefined(decodedCompactBootstrap.config.sparseSettings);
      assert.equal(
        decodedCompactBootstrap.config.sparseSettings?.idleCompaction,
        "beforeCacheExpires",
      );
      // The model roles ride along as virtual models, so name the exact non-default keys
      // instead of a stale count; the 30% byte cut below still proves the payload stays compact.
      assert.deepEqual(Object.keys(decodedCompactBootstrap.config.sparseSettings ?? {}).sort(), [
        "defaultModelSelection",
        "fallbackModelSelection",
        "idleCompaction",
        "providerDisplayNamesMigrated",
        "reviewGuideModelSelection",
        "sourceControlWriterModelSelection",
        "speechPostProcessingModelSelection",
        "textGenerationModelSelection",
        "virtualModels",
      ]);

      const expandedBootstrap = {
        ...expandCompactServerConfig(decodedCompactBootstrap.config),
        keybindings: mergeWithDefaultKeybindings(decodedCompactBootstrap.config.keybindings),
      };
      assert.equal(expandedBootstrap.settings.idleCompaction, "beforeCacheExpires");
      const { serverTime: _expandedServerTime, ...expandedWithoutTime } = expandedBootstrap;
      const { serverTime: _legacyServerTime, ...legacyWithoutTime } = legacyBootstrap.config;
      assert.deepEqual(expandedWithoutTime, legacyWithoutTime);
      assert.isAtMost(
        Buffer.byteLength(compactBootstrapWire),
        Buffer.byteLength(legacyBootstrapWire) * 0.3,
      );

      yield* server.write(0, { _tag: "Ack", requestId: legacyRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: compactRequestId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-legacy"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: { patch: { defaultAutoPull: true } },
        headers: Headers.empty,
      });
      const [, legacyReplyValue] = yield* Queue.take(unaryReplies);
      const legacySettingsEvent = yield* Queue.take(legacyEvents);
      const compactSettingsEvent = yield* Queue.take(compactEvents);
      yield* server.write(0, { _tag: "Ack", requestId: legacyRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: compactRequestId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-compact"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: {
          patch: { enableProviderUpdateChecks: false },
          sparseResult: true,
          settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
        },
        headers: Headers.empty,
      });
      const [, compactReplyValue] = yield* Queue.take(unaryReplies);
      const legacySettingsEvent2 = yield* Queue.take(legacyEvents);
      const compactSettingsEvent2 = yield* Queue.take(compactEvents);
      yield* server.write(0, { _tag: "Ack", requestId: legacyRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: compactRequestId });

      assert.equal(legacySettingsEvent.type, "settingsUpdated");
      assert.equal(compactSettingsEvent.type, "settingsPatched");
      assert.equal(legacySettingsEvent2.type, "settingsUpdated");
      assert.equal(compactSettingsEvent2.type, "settingsPatched");
      if (
        legacySettingsEvent.type !== "settingsUpdated" ||
        compactSettingsEvent.type !== "settingsPatched" ||
        legacySettingsEvent2.type !== "settingsUpdated" ||
        compactSettingsEvent2.type !== "settingsPatched"
      ) {
        return yield* Effect.die("Expected settings update events");
      }

      const afterFirstPatch = applyServerSettingsWirePatch(
        expandedBootstrap.settings,
        compactSettingsEvent.payload,
      );
      assert.deepEqual(afterFirstPatch, legacySettingsEvent.payload.settings);
      const afterSecondPatch = applyServerSettingsWirePatch(
        afterFirstPatch,
        compactSettingsEvent2.payload,
      );
      assert.deepEqual(afterSecondPatch, legacySettingsEvent2.payload.settings);

      const legacyFirstReplyWire = JSON.stringify(
        encodeServerSettingsUpdateResultJson(legacyReplyValue as never),
      );
      assert.isUndefined((JSON.parse(legacyFirstReplyWire) as Record<string, unknown>)._tag);
      assert.deepEqual(
        decodeServerSettingsUpdateResultJson(JSON.parse(legacyFirstReplyWire)),
        legacySettingsEvent.payload.settings,
      );

      // Encode an unmarked full reply for the same second edit so the size ratio isolates compaction.
      const legacyReplyWire = JSON.stringify(
        encodeServerSettingsUpdateResultJson(legacySettingsEvent2.payload.settings),
      );
      assert.isUndefined((JSON.parse(legacyReplyWire) as Record<string, unknown>)._tag);
      const compactReplyWire = JSON.stringify(
        encodeServerSettingsUpdateResultJson(compactReplyValue as never),
      );
      assert.deepEqual(
        decodeServerSettingsUpdateResultJson(JSON.parse(compactReplyWire)),
        legacySettingsEvent2.payload.settings,
      );

      const legacyEditRxBytes =
        Buffer.byteLength(legacyReplyWire) +
        Buffer.byteLength(JSON.stringify(encodeServerConfigEventJson(legacySettingsEvent2)));
      const compactEditRxBytes =
        Buffer.byteLength(compactReplyWire) +
        Buffer.byteLength(JSON.stringify(encodeServerConfigEventJson(compactSettingsEvent2)));
      assert.isAtMost(compactEditRxBytes, legacyEditRxBytes * 0.25);

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("upsert-kb"),
        tag: WS_METHODS.serverUpsertKeybinding,
        payload: {
          key: "mod+d",
          command: "diff.toggle",
          when: "false",
          replace: { key: "mod+d", command: "diff.toggle", when: "!terminalFocus" },
          overridesOnly: true,
          keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
        },
        headers: Headers.empty,
      });
      const [, upsertReply] = yield* Queue.take(unaryReplies);
      const legacyKbEvent = yield* Queue.take(legacyEvents);
      const compactKbEvent = yield* Queue.take(compactEvents);
      yield* server.write(0, { _tag: "Ack", requestId: legacyRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: compactRequestId });

      assert.equal(legacyKbEvent.type, "keybindingsUpdated");
      assert.equal(compactKbEvent.type, "keybindingsUpdated");
      if (
        legacyKbEvent.type !== "keybindingsUpdated" ||
        compactKbEvent.type !== "keybindingsUpdated"
      ) {
        return yield* Effect.die("Expected keybindingsUpdated");
      }
      assert.equal(compactKbEvent.payload.keybindings.length, 1);
      assert.equal(compactKbEvent.payload.overridesOnly, true);
      assert.deepEqual(
        (upsertReply as { readonly keybindings: unknown }).keybindings,
        compactKbEvent.payload.keybindings,
      );
      assert.equal((upsertReply as { readonly overridesOnly?: boolean }).overridesOnly, true);
      assert.equal(
        mergeWithDefaultKeybindings(compactKbEvent.payload.keybindings).length,
        DEFAULT_RESOLVED_KEYBINDINGS.length,
      );
      assert.deepEqual(
        mergeWithDefaultKeybindings(compactKbEvent.payload.keybindings).filter(
          (rule) => rule.command === "diff.toggle",
        ),
        legacyKbEvent.payload.keybindings.filter((rule) => rule.command === "diff.toggle"),
      );

      yield* Queue.take(providerSubscribed);
      yield* Queue.take(providerSubscribed);
      const updatedProviders: ReadonlyArray<ServerProvider> = [
        makeProvider("claudeAgent", "claudeAgent", 11, claudeOptions, "2026-11-01T00:05:00.000Z"),
        initialProviders[1]!,
        initialProviders[2]!,
      ];
      currentProviders = updatedProviders;
      yield* PubSub.publish(providerChanges, updatedProviders);
      yield* Queue.take(providerPulled);
      yield* Queue.take(providerPulled);
      yield* TestClock.adjust("1 second");

      const legacyProviderEvent = yield* Queue.take(legacyEvents);
      const compactProviderEvent = yield* Queue.take(compactEvents);
      assert.equal(legacyProviderEvent.type, "providerStatuses");
      assert.equal(compactProviderEvent.type, "providerStatusDeltas");
      if (
        legacyProviderEvent.type !== "providerStatuses" ||
        compactProviderEvent.type !== "providerStatusDeltas"
      ) {
        return yield* Effect.die("Expected provider status events");
      }
      assert.isDefined(compactProviderEvent.payload.modelCapabilityProfiles);
      const expandedDeltaProviders = applyServerProviderDeltas(
        expandedBootstrap.providers,
        expandProviderModelCapabilities(
          compactProviderEvent.payload.providers,
          compactProviderEvent.payload.modelCapabilityProfiles,
        ),
      );
      assert.deepEqual(expandedDeltaProviders, legacyProviderEvent.payload.providers);

      yield* server.write(0, { _tag: "Interrupt", requestId: legacyRequestId, interruptors: [] });
      yield* server.write(0, { _tag: "Interrupt", requestId: compactRequestId, interruptors: [] });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
      Effect.scoped,
    ),
);

it.effect(
  "falls back to full settings and keybindings when defaults digests are missing or mismatched",
  () =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;

      const sharedOptions: ReadonlyArray<ProviderOptionDescriptor> = [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          currentValue: "high",
          options: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
          ],
        },
      ];
      const providers: ReadonlyArray<ServerProvider> = [
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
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
          slashCommands: [],
          skills: [],
        },
      ];

      const missingEvents = yield* Queue.unbounded<
        ServerConfigStreamEvent,
        CompactConfigRpcError
      >();
      const mismatchedEvents = yield* Queue.unbounded<
        ServerConfigStreamEvent,
        CompactConfigRpcError
      >();
      const unaryReplies = yield* Queue.unbounded<
        readonly [string, unknown],
        CompactConfigRpcError
      >();
      const missingRequestId = RpcMessage.RequestId("missing-digest-config");
      const mismatchedRequestId = RpcMessage.RequestId("mismatched-digest-config");
      const streamQueues = new Map([
        [missingRequestId, missingEvents],
        [mismatchedRequestId, mismatchedEvents],
      ]);
      const scopes = [AuthOrchestrationReadScope, AuthSettingsWriteScope];
      const services = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () => Effect.succeed([]),
          resolveSettledAvailableEditors: () => Effect.succeed([]),
          resolveFileManagerRevealKind: () => Effect.undefined,
          resolveSettledFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers),
          streamChanges: Stream.never,
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({ streamChanges: Stream.make([]) }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
          resolveSettledTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolve: () => Effect.succeed([]),
          resolveAvailable: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("digest-mismatch-test"),
            label: "Digest Mismatch Test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "1.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "digest-mismatch-session",
            }),
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(compactConfigRpcs, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: makeCompactConfigResponseHandler(streamQueues, unaryReplies),
      }).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("digest-mismatch"),
              subject: "digest-mismatch",
              method: "browser-session-cookie",
              scopes,
            },
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
        ),
      );

      yield* server.write(0, {
        _tag: "Request",
        id: missingRequestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {
          keybindingsOverridesOnly: true,
          sparseSettings: true,
        },
        headers: Headers.empty,
      });
      yield* server.write(0, {
        _tag: "Request",
        id: mismatchedRequestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {
          keybindingsOverridesOnly: true,
          keybindingsDefaultsDigest: "0000000000000000",
          modelCapabilityProfiles: true,
          sparseSettings: true,
          settingsDefaultsDigest: "ffffffffffffffff",
        },
        headers: Headers.empty,
      });

      const missingBootstrap = yield* Queue.take(missingEvents);
      const mismatchedBootstrap = yield* Queue.take(mismatchedEvents);
      assert.equal(missingBootstrap.type, "snapshot");
      assert.equal(mismatchedBootstrap.type, "compactSnapshot");
      if (missingBootstrap.type !== "snapshot" || mismatchedBootstrap.type !== "compactSnapshot") {
        return yield* Effect.die("Expected fallback bootstrap events");
      }
      assert.deepEqual(missingBootstrap.config.keybindings, DEFAULT_RESOLVED_KEYBINDINGS);
      assert.deepEqual(mismatchedBootstrap.config.keybindings, DEFAULT_RESOLVED_KEYBINDINGS);
      assert.isUndefined(mismatchedBootstrap.config.keybindingsOverridesOnly);
      assert.isUndefined(mismatchedBootstrap.config.sparseSettings);
      assert.deepEqual(mismatchedBootstrap.config.settings, missingBootstrap.config.settings);
      assert.isDefined(mismatchedBootstrap.config.modelCapabilityProfiles);

      yield* server.write(0, { _tag: "Ack", requestId: missingRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: mismatchedRequestId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-missing-digest"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: { patch: { defaultAutoPull: true }, sparseResult: true },
        headers: Headers.empty,
      });
      const [, missingUpdateReply] = yield* Queue.take(unaryReplies);
      const missingSettingsEvent = yield* Queue.take(missingEvents);
      const mismatchedSettingsEvent = yield* Queue.take(mismatchedEvents);
      yield* server.write(0, { _tag: "Ack", requestId: missingRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: mismatchedRequestId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-mismatched-digest"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: {
          patch: { enableProviderUpdateChecks: false },
          sparseResult: true,
          settingsDefaultsDigest: "ffffffffffffffff",
        },
        headers: Headers.empty,
      });
      const [, mismatchedUpdateReply] = yield* Queue.take(unaryReplies);
      const missingSettingsEvent2 = yield* Queue.take(missingEvents);
      const mismatchedSettingsEvent2 = yield* Queue.take(mismatchedEvents);
      yield* server.write(0, { _tag: "Ack", requestId: missingRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: mismatchedRequestId });

      assert.equal(missingSettingsEvent.type, "settingsUpdated");
      assert.equal(mismatchedSettingsEvent.type, "settingsUpdated");
      assert.equal(missingSettingsEvent2.type, "settingsUpdated");
      assert.equal(mismatchedSettingsEvent2.type, "settingsUpdated");

      const missingReplyWire = JSON.parse(
        JSON.stringify(encodeServerSettingsUpdateResultJson(missingUpdateReply as never)),
      ) as Record<string, unknown>;
      const mismatchedReplyWire = JSON.parse(
        JSON.stringify(encodeServerSettingsUpdateResultJson(mismatchedUpdateReply as never)),
      ) as Record<string, unknown>;
      assert.isUndefined(missingReplyWire._tag);
      assert.isUndefined(mismatchedReplyWire._tag);
      assert.equal(missingReplyWire.defaultAutoPull, true);
      assert.equal(mismatchedReplyWire.enableProviderUpdateChecks, false);

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("upsert-mismatched-digest"),
        tag: WS_METHODS.serverUpsertKeybinding,
        payload: {
          key: "mod+alt+y",
          command: "terminal.toggle",
          replace: { key: "mod+j", command: "terminal.toggle" },
          overridesOnly: true,
          keybindingsDefaultsDigest: "0000000000000000",
        },
        headers: Headers.empty,
      });
      const [, mismatchedUpsertReply] = yield* Queue.take(unaryReplies);
      const missingKbEvent = yield* Queue.take(missingEvents);
      const mismatchedKbEvent = yield* Queue.take(mismatchedEvents);
      yield* server.write(0, { _tag: "Ack", requestId: missingRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: mismatchedRequestId });

      assert.equal(missingKbEvent.type, "keybindingsUpdated");
      assert.equal(mismatchedKbEvent.type, "keybindingsUpdated");
      if (
        missingKbEvent.type !== "keybindingsUpdated" ||
        mismatchedKbEvent.type !== "keybindingsUpdated"
      ) {
        return yield* Effect.die("Expected full keybindingsUpdated events");
      }
      assert.isUndefined(missingKbEvent.payload.overridesOnly);
      assert.isUndefined(mismatchedKbEvent.payload.overridesOnly);
      assert.equal(missingKbEvent.payload.keybindings.length, DEFAULT_RESOLVED_KEYBINDINGS.length);
      assert.equal(
        mismatchedKbEvent.payload.keybindings.length,
        DEFAULT_RESOLVED_KEYBINDINGS.length,
      );
      const upsertResult = mismatchedUpsertReply as {
        readonly keybindings: ReadonlyArray<unknown>;
        readonly overridesOnly?: boolean;
      };
      assert.isUndefined(upsertResult.overridesOnly);
      assert.equal(upsertResult.keybindings.length, DEFAULT_RESOLVED_KEYBINDINGS.length);

      yield* server.write(0, { _tag: "Interrupt", requestId: missingRequestId, interruptors: [] });
      yield* server.write(0, {
        _tag: "Interrupt",
        requestId: mismatchedRequestId,
        interruptors: [],
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
      Effect.scoped,
    ),
);

const txCleanupTags = [
  ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
  ORCHESTRATION_V2_WS_METHODS.searchThread,
  ORCHESTRATION_V2_WS_METHODS.searchThreadStream,
  WS_METHODS.serverGetConfig,
] as const;
const txCleanupRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof txCleanupTags)[number]
    > => !(txCleanupTags as ReadonlyArray<string>).includes(tag),
  ),
);

it.effect(
  "getThreadProjection serves targeted slices without materializing full snapshots and keeps full legacy reads working",
  () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-11-05T00:00:00.000Z");
      const threadId = ThreadId.make("thread-targeted-projection");
      const projectId = ProjectId.make("project-targeted-projection");
      const providerInstanceId = ProviderInstanceId.make("claudeAgent");
      const thread: OrchestrationV2AppThread = {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId,
        title: "Targeted",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "claude-sonnet-4-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
      };
      const session: OrchestrationV2ProviderSession = {
        id: ProviderSessionId.make("session-targeted"),
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId,
        status: "ready",
        cwd: "/workspace/targeted",
        model: "claude-sonnet-4-5",
        capabilities: {
          sessions: {
            supportsMultipleProviderThreadsPerSession: false,
            supportsModelSwitchInSession: false,
            supportsProviderSwitchingViaHandoff: false,
            supportsRuntimeModeSwitchInSession: false,
            pendingRequestsSurviveRestart: false,
          },
          threads: {
            canCreateEmptyThread: false,
            canReadThreadSnapshot: false,
            canRollbackThread: false,
            canForkThread: false,
            canForkFromTurn: false,
            canForkFromSubagentThread: false,
            exposesNativeThreadId: false,
          },
          turns: {
            exposesNativeTurnId: false,
            emitsTurnStarted: false,
            emitsTurnCompleted: false,
            supportsInterrupt: false,
            supportsActiveSteering: false,
            supportsSteeringByInterruptRestart: false,
            supportsQueuedMessages: false,
            terminalStatusQuality: "none",
          },
          streaming: {
            streamsAssistantText: false,
            streamsReasoning: false,
            streamsToolOutput: false,
            streamsPlanText: false,
            emitsMessageCompleted: false,
          },
          tools: {
            exposesToolItemIds: false,
            emitsToolStarted: false,
            emitsToolCompleted: false,
            emitsToolOutput: false,
            supportsMcpTools: false,
            supportsDynamicToolCallbacks: false,
          },
          approvals: {
            supportsCommandApproval: false,
            supportsFileReadApproval: false,
            supportsFileChangeApproval: false,
            supportsApplyPatchApproval: false,
            approvalsHaveNativeRequestIds: false,
            approvalCallbacksAreLiveOnly: false,
            approvalsCanOriginateFromSubagents: false,
          },
          planning: {
            emitsPlanUpdated: false,
            emitsTodoList: false,
            emitsProposedPlan: false,
            supportsStructuredQuestions: false,
            planDeltasHaveItemIds: false,
          },
          subagents: {
            supportsSubagents: false,
            exposesSubagentThreadIds: false,
            emitsSubagentLifecycle: false,
            canWaitForSubagents: false,
            canCloseSubagents: false,
            canForkSubagentThread: false,
          },
          context: {
            acceptsSystemContext: false,
            acceptsDeveloperContext: false,
            acceptsSyntheticUserContext: false,
            canGenerateSummaries: false,
            canConsumeHandoffSummaries: false,
            supportsDeltaHandoff: false,
            supportsFullThreadHandoff: false,
            maxRecommendedHandoffChars: null,
          },
          checkpointing: {
            appCanCheckpointFilesystem: false,
            supportsNestedCheckpointScopes: false,
            providerCanRollbackConversation: false,
            providerRollbackReturnsSnapshot: false,
            providerCanReadConversationSnapshot: false,
          },
          identity: {
            nativeThreadIds: "none",
            nativeTurnIds: "none",
            nativeItemIds: "none",
            nativeRequestIds: "none",
          },
          runtimePolicy: { enforcement: "client-boundary" },
        },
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
        createdBy: "user",
        creationSource: "web",
        id: TurnItemId.make("item-msg-1"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "user_message",
        messageId,
        inputIntent: "turn_start",
        text: "Heavy history message",
        attachments: [],
      } as const;
      const checkpointTurnItem = {
        createdBy: "system",
        creationSource: "server",
        id: TurnItemId.make("item-checkpoint-1"),
        threadId,
        runId: null,
        nodeId: NodeId.make("node-root"),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "checkpoint",
        checkpointId: checkpoint.id,
        scopeId: scope.id,
        files: checkpoint.files,
      } as const;
      const fullProjection: OrchestrationV2ThreadProjection = {
        thread,
        runs: [],
        attempts: [],
        nodes: [],
        subagents: [subagentA, subagentB],
        providerSessions: [session],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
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
        plans: [],
        turnItems: [userTurnItem, checkpointTurnItem],
        checkpointScopes: [scope],
        checkpoints: [checkpoint],
        contextHandoffs: [],
        contextTransfers: [],
        visibleTurnItems: [
          {
            position: 0,
            visibility: "local",
            sourceThreadId: threadId,
            sourceItemId: userTurnItem.id,
            item: userTurnItem,
          },
          {
            position: 1,
            visibility: "local",
            sourceThreadId: threadId,
            sourceItemId: checkpointTurnItem.id,
            item: checkpointTurnItem,
          },
        ],
        updatedAt: now,
      };
      const recordCalls: Array<{
        readonly fields: ReadonlyArray<string>;
        readonly filter: unknown;
      }> = [];
      let snapshotWindowCalls = 0;
      const deletedThreadId = ThreadId.make("thread-targeted-deleted");

      const services = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(UsageLimitSources.UsageLimitSources)({}),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
        Layer.mock(DirectEndpoints.DirectEndpoints)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({}),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
        Layer.mock(ThreadManagement.ThreadManagementService)({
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
      );
      const client = yield* RpcTest.makeClient(txCleanupRpcs).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("targeted-projection-test"),
              subject: "targeted-projection-test",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope],
            },
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(
            Layer.provide(services),
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
          ),
        ),
      );

      const sessionsOnly = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["providerSessions"],
      });
      assert.deepEqual(
        sessionsOnly.providerSessions.map((entry) => entry.id),
        [session.id],
      );
      assert.deepEqual(sessionsOnly.messages, []);
      assert.deepEqual(sessionsOnly.checkpoints, []);

      const singleSubagent = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["subagents"],
        subagentId: subagentB.id,
      });
      assert.deepEqual(
        singleSubagent.subagents.map((entry) => entry.id),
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
        checkpointsLight.checkpoints.map((entry) => [entry.id, entry.files, entry.filesTotal]),
        [[checkpoint.id, [], expectedFilesTotal]],
      );
      assert.deepEqual(
        checkpointsLight.checkpointScopes.map((entry) => entry.id),
        [scope.id],
      );
      assert.equal(snapshotWindowCalls, 0);
      assert.deepEqual(recordCalls, [
        { fields: ["providerSessions"], filter: undefined },
        { fields: ["subagents"], filter: { subagentIds: [subagentB.id] } },
        { fields: ["checkpoints", "checkpointScopes"], filter: undefined },
      ]);

      const deletedError = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId: deletedThreadId,
        fields: [],
      }).pipe(Effect.flip);
      assert.strictEqual(deletedError._tag, "OrchestrationV2GetThreadProjectionError");

      const transcriptSlice = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["runs", "providerThreads", "turnItems"],
        omitCheckpointFiles: true,
      });
      assert.equal(snapshotWindowCalls, 1);
      assert.deepEqual(transcriptSlice.messages, []);
      assert.deepEqual(transcriptSlice.checkpoints, []);
      assert.deepEqual(transcriptSlice.providerSessions, []);
      const slicedCheckpointItem = transcriptSlice.turnItems.find(
        (item) => item.type === "checkpoint",
      );
      assert.deepEqual(slicedCheckpointItem?.files, []);
      assert.deepEqual(slicedCheckpointItem?.filesTotal, expectedFilesTotal);
      assert.strictEqual(slicedCheckpointItem?.filesOmitted, true);

      const legacyFull = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
      });
      assert.equal(snapshotWindowCalls, 2);
      assert.equal(legacyFull.messages.length, 1);
      const legacyFullCheckpointItem = legacyFull.turnItems.find(
        (item) => item.type === "checkpoint",
      );
      const legacyFullVisibleCheckpointItem = legacyFull.visibleTurnItems.find(
        (row) => row.item.type === "checkpoint",
      )?.item;
      assert.deepEqual(
        [
          legacyFull.checkpoints[0]?.files.length,
          legacyFullCheckpointItem?.files.length,
          legacyFullVisibleCheckpointItem?.type === "checkpoint"
            ? legacyFullVisibleCheckpointItem.files.length
            : -1,
        ],
        [1, 1, 1],
      );

      const legacyWithoutCheckpointFiles = yield* client[
        ORCHESTRATION_V2_WS_METHODS.getThreadProjection
      ]({
        threadId,
        omitCheckpointFiles: true,
      });
      assert.equal(snapshotWindowCalls, 3);
      assert.equal(legacyWithoutCheckpointFiles.messages.length, 1);
      const omittedTurnCheckpointItem = legacyWithoutCheckpointFiles.turnItems.find(
        (item) => item.type === "checkpoint",
      );
      const omittedVisibleCheckpointItem = legacyWithoutCheckpointFiles.visibleTurnItems.find(
        (row) => row.item.type === "checkpoint",
      )?.item;
      assert.deepEqual(
        [
          legacyWithoutCheckpointFiles.checkpoints[0]?.files.length,
          omittedTurnCheckpointItem?.files.length,
          omittedVisibleCheckpointItem?.type === "checkpoint"
            ? omittedVisibleCheckpointItem.files.length
            : -1,
        ],
        [0, 0, 0],
      );
      assert.deepEqual(legacyWithoutCheckpointFiles.checkpoints[0]?.filesTotal, expectedFilesTotal);
      assert.deepEqual(omittedTurnCheckpointItem?.filesTotal, expectedFilesTotal);
      assert.strictEqual(omittedTurnCheckpointItem?.filesOmitted, true);
      assert.strictEqual(omittedVisibleCheckpointItem?.type, "checkpoint");
      if (omittedVisibleCheckpointItem?.type === "checkpoint") {
        assert.deepEqual(omittedVisibleCheckpointItem.filesTotal, expectedFilesTotal);
        assert.strictEqual(omittedVisibleCheckpointItem.filesOmitted, true);
      }
    }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

it.effect(
  "searchThread and searchThreadStream resolve skills from ProviderRegistry when omitted and preserve explicit client skills",
  () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-11-05T00:00:00.000Z");
      const threadId = ThreadId.make("thread-search-skills");
      const projectId = ProjectId.make("project-search-skills");
      const defaultProviderId = ProviderInstanceId.make("claudeAgent");
      const overrideProviderId = ProviderInstanceId.make("codex");
      let worktreePath: string | null = "/workspace/worktree-a";
      const providers: ReadonlyArray<ServerProvider> = [
        {
          instanceId: defaultProviderId,
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-11-05T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [
            {
              name: "machine-skill",
              displayName: "Machine Skill",
              path: "/skills/machine/SKILL.md",
              enabled: true,
            },
          ],
          workspaceSnapshots: [
            {
              cwd: "/workspace/worktree-a",
              checkedAt: "2026-11-05T00:00:00.000Z",
              slashCommands: [],
              skills: [
                {
                  name: "worktree-skill",
                  displayName: "Worktree Skill",
                  path: "/workspace/worktree-a/.agents/skills/worktree-skill/SKILL.md",
                  enabled: true,
                },
              ],
            },
            {
              cwd: "/workspace/project-root",
              checkedAt: "2026-11-05T00:00:00.000Z",
              slashCommands: [],
              skills: [
                {
                  name: "project-skill",
                  displayName: "Project Skill",
                  path: "/workspace/project-root/.agents/skills/project-skill/SKILL.md",
                  enabled: true,
                },
              ],
            },
          ],
        },
        {
          instanceId: overrideProviderId,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-11-05T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [
            {
              name: "codex-skill",
              displayName: "Codex Skill",
              path: "/skills/codex/SKILL.md",
              enabled: true,
            },
          ],
        },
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
      const services = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.mock(ExternalLauncher.ExternalLauncher)({
          resolveAvailableEditors: () => Effect.succeed([]),
          resolveFileManagerRevealKind: () => Effect.undefined,
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(providers),
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({
          current: Effect.succeed([]),
        }),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({
          resolveTargets: () => Effect.succeed([]),
          resolveSettledTargets: () => Effect.succeed([]),
        }),
        Layer.mock(DirectEndpoints.DirectEndpoints)({
          resolve: () => Effect.succeed([]),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          scratchRoot: Effect.succeedNone,
          namedProjectsRoot: "/unused",
        }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("search-skills-test"),
            label: "Search skills test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({
          getDescriptor: () =>
            Effect.succeed({
              policy: "loopback-browser",
              bootstrapMethods: [],
              sessionMethods: ["browser-session-cookie"],
              sessionCookieName: "search-skills-session",
            }),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeedSome({
              id,
              title: "Search",
              workspaceRoot: "/workspace/project-root",
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-11-05T00:00:00.000Z",
              updatedAt: "2026-11-05T00:00:00.000Z",
              deletedAt: null,
            }),
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                createdBy: "user",
                creationSource: "web",
                id: threadId,
                projectId,
                title: "Search",
                providerInstanceId: defaultProviderId,
                modelSelection: { instanceId: defaultProviderId, model: "claude-sonnet-4-5" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath,
                activeProviderThreadId: null,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                deletedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
              },
            } as never),
          searchThread: (input) =>
            Effect.sync(() => {
              receivedSearchInputs.push(input);
              return emptyResult;
            }),
          searchThreadStream: (input) =>
            Stream.fromEffect(
              Effect.sync(() => {
                receivedStreamInputs.push(input);
                return emptyResult;
              }),
            ),
        }),
      );
      const client = yield* RpcTest.makeClient(txCleanupRpcs).pipe(
        Effect.provide(
          layerWsRpc(
            {
              sessionId: AuthSessionId.make("search-skills-test"),
              subject: "search-skills-test",
              method: "browser-session-cookie",
              scopes: [AuthOrchestrationReadScope],
            },
            yield* ServerBrowser.ServerBrowser,
            () => Effect.void,
            { secretReferences: true },
          ).pipe(
            Layer.provide(services),
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
          ),
        ),
      );

      const serverConfig = yield* client[WS_METHODS.serverGetConfig]({});
      assert.strictEqual(serverConfig.threadFindServerSkills, true);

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
    }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);

const vcsRefreshStatusRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      typeof WS_METHODS.vcsRefreshStatus
    > => tag !== WS_METHODS.vcsRefreshStatus,
  ),
);

it.effect("vcs.refreshStatus omits the full status payload when omitResult is true", () =>
  Effect.gen(function* () {
    const scopes = [AuthOrchestrationReadScope, AuthSourceControlWriteScope];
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
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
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
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({}),
    );
    const client = yield* RpcTest.makeClient(vcsRefreshStatusRpcs).pipe(
      Effect.provide(
        layerWsRpc(
          {
            sessionId: AuthSessionId.make("vcs-refresh-test"),
            subject: "vcs-refresh-test",
            method: "browser-session-cookie",
            scopes,
          },
          yield* ServerBrowser.ServerBrowser,
          () => Effect.void,
          { secretReferences: true },
        ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes))),
      ),
    );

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
  }).pipe(Effect.provide(layerWorkflowRpcTest), Effect.scoped),
);
