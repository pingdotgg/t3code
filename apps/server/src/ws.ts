import {
  AgentToolsListError,
  GitCommandError,
  OrchestrationDispatchCommandError,
} from "@t3tools/contracts";
import { OpenConnectWsFirstFrameAuth } from "@t3tools/contracts/openconnect";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest inside the pure provider mapping.
import * as NodeCrypto from "node:crypto";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as HttpObservability from "@t3tools/shared/httpObservability";
import {
  KEYBINDINGS_DEFAULTS_DIGEST,
  extractKeybindingOverrides,
} from "@t3tools/shared/keybindings";
import * as Context from "effect/Context";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as AgentMcpServers from "./mcp/AgentMcpServers.ts";
import { listAgentTools } from "./mcp/resolveAgentTools.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import { CanRememberProjectApproval } from "./orchestration-v2/CommandPolicy.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as PeerLinkRequests from "./peer/PeerLinkRequests.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as ThreadHandoff from "./peer/handoff/ThreadHandoff.ts";

import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { rpcInitialItems } from "./rpcInitialItems.ts";
import { subscribeChatGptHandoff } from "./provider/CodexChatGptHandoff.ts";
import {
  AcpRegistryOperationError,
  CommandId,
  authScopeResponse,
  AuthAccessStreamError,
  type AuthAccessStreamEvent,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  ProviderDriverKind,
  type RpcScopeAuthorization,
  type ScheduledTaskListResult,
  WorkflowRequestError,
  AuthSessionId,
  ClientConnectionMethod,
  ClientDeviceType,
  ClientOs,
  CLIENT_LABS_SETTING_KEYS,
  ClientSurface,
  ClientWebDeployment,
  type DiscoveredLocalServerList,
  type EditorId,
  type ExecutionEnvironmentCapabilities,
  type FileManagerRevealKind,
  type InferenceServerSnapshot,
  type OrchestrationV2Command,
  type GitActionProgressEvent,
  type GitManagerServiceError,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type MessageId,
  type AcpRegistryDisableProviderInput,
  type AcpRegistryListProvidersInput,
  type AcpRegistrySetProviderInput,
  OrchestrationGetFullThreadDiffError,
  OrchestrationSearchThreadsError,
  OrchestrationV2SearchThreadError,
  type OrchestrationV2SearchThreadInput,
  type OrchestrationV2ThreadProjection,
  OrchestrationGetTurnDiffError,
  ORCHESTRATION_V2_WS_METHODS,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  CLIENT_CAPABILITIES_QUERY_PARAM,
  HTTP_USAGE_LIMIT_SOURCES_CAPABILITY,
  SETTINGS_SECRET_REFERENCES_CAPABILITY,
  ORCHESTRATION_PROTOCOL_VERSION,
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2GetShellSnapshotError,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2ThreadLaunchError,
  type OrchestrationProjectShell,
  type OrchestrationV2GetArchivedShellSnapshotInput,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadStreamItem,
  type ApplicationStoredEvent,
  type ProjectEntriesFailure,
  type ProjectFileFailure,
  type ProjectFileOperation,
  type ProjectMutation,
  ProjectListEntriesError,
  ProjectReadFileError,
  ProjectSearchContentsError,
  ProjectSearchEntriesError,
  ProjectWriteFileError,
  ProjectMutationError,
  ProviderUploadFeedbackError,
  ProviderSetupError,
  RelayClientInstallFailedError,
  type RelayClientInstallProgressEvent,
  type CompactServerConfig,
  type ResolvedKeybindingsConfig,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  type ServerConfig as ClientServerConfig,
  type ServerConfigStreamEvent,
  type ServerDirectEndpoint,
  type ServerTelemetryStatus,
  type ServerLifecycleStreamEvent,
  type ServerProvider,
  type ServerSettings as ContractServerSettings,
  compactProviderModelCapabilities,
  diffServerSettingsWire,
  encodeSparseServerSettings,
  serverConfigSnapshotDigest,
  serverConfigSnapshotUnchangedEvent,
  serverProviderCheckStamps,
  serverProviderDeltas,
  type UsageLimitSourceSnapshot,
  usageLimitSourceCheckStamps,
  type FilesystemBrowseFailure,
  FilesystemBrowseError,
  AssetWorkspaceContextNotFoundError,
  AssetWorkspaceContextResolutionError,
  SOURCE_CONTROL_MEDIA_ASSET,
  ChatAttachmentId,
  PersistChatAttachmentsError,
  RpcClientId,
  EnvironmentAuthorizationError,
  ControlPlaneOperationError,
  ThreadId,
  type TerminalMetadataStreamEvent,
  type PullRequestRef,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";
import { RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";

import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as CheckpointStore from "./checkpointing/CheckpointStore.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as ServerConfig from "./config.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as HomeWidgets from "./homeWidgets.ts";
import * as Keybindings from "./keybindings.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as McpAppRequests from "./mcpApps/McpAppRequests.ts";
import * as McpSignIn from "./mcpApps/McpSignIn.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "./orchestration-v2/ThreadMessageIntake.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";
import * as Workflows from "./workflows/Workflows.ts";
import * as WorkflowRuntime from "./workflows/WorkflowRuntime.ts";
import * as SecretRequests from "./secrets/SecretRequests.ts";
import * as FeedbackStore from "./feedback/FeedbackStore.ts";
import * as GuestShareService from "./guest/GuestShareService.ts";
import {
  SHELL_EVENT_BATCH_SIZE,
  applyShellStreamWireOptions,
  bufferShellLiveStream,
  coalesceShellApplicationEvents,
  composeShellStreamWithEnrichment,
  dedupeShellEnrichment,
  loadOlderSettledThreadsPage,
  loadShellSnapshotParts,
  guardShellChains,
  shellStreamItemFromEnrichmentRefresh,
  shellStreamItemFromThreadShell,
  shellStreamItemsFromInitialSnapshot,
  loadSubscriberShellSnapshot,
  planShellResume,
  resumeIdentityRoots,
  shellStreamItemsFromResumeSnapshot,
  shouldPublishShellApplicationEvent,
  skipUnchangedThreadShells,
  toShellApplicationEvent,
  type ShellApplicationEvent,
} from "./orchestration-v2/ShellStream.ts";
import { shellReplayFromChanges } from "./orchestration-v2/ShellChangeLog.ts";
import {
  ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
  ProjectionStoreThreadNotFoundError,
} from "./orchestration-v2/ProjectionStore.ts";
import {
  coalesceLiveUpdatedEvents,
  coalesceThreadLiveStream,
} from "./orchestration-v2/ThreadLiveEventCoalescer.ts";
import {
  buildBoundedThreadStreamSnapshot,
  decideThreadResume,
  isThreadReplayRawPayloadSafe,
  threadReplayEncodedBytes,
  THREAD_RESUME_MAX_REPLAY_EVENTS,
  withLiveTextDeltas,
} from "./orchestration-v2/ThreadStream.ts";
import {
  buildBoundedThreadProjection,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "./orchestration-v2/threadHistoryPaging.ts";
import {
  compactThreadStreamItemForWire,
  makeLiveBodyDeduper,
  omitProjectionCheckpointFilesForWire,
  projectDomainEventForWire,
  projectThreadProjectionForWire,
  threadStreamEventItem,
} from "./orchestration-v2/WireProjection.ts";
import { dedupeSnapshotBodies } from "@t3tools/shared/orchestrationV2DedupedBodies";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import { userFacingDispatchErrorMessage } from "./orchestration-v2/UserFacingErrors.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as AcpRegistrySessions from "./provider/AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as ProviderAuthService from "./provider/ProviderAuthService.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as NpmRelease from "./cloud/npmRelease.ts";
import * as RelayTracing from "./cloud/relayTracing.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as ManagedProviders from "./policy/managedProviders.ts";
import * as ServerSettings from "./serverSettings.ts";
import { invalidateSettingsSecrets } from "./sourceControl/sourceControlHostSecrets.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { makePrepareTerminalLaunch } from "./workspace/restoreMissingWorktree.ts";
import { terminalOutputStream, withOutputWindow } from "./terminal/OutputProtocol.ts";
import {
  SOCKET_HEARTBEAT_INTERVAL,
  SOCKET_HEARTBEAT_V2_INTERVAL,
  withSocketHeartbeat,
} from "./socketHeartbeat.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as DeviceService from "./device/DeviceService.ts";
import { remoteSshDeviceHosts } from "./device/localSshDeviceHost.ts";
import * as PreviewManager from "./preview/Manager.ts";
import { issueAssetUrl } from "./assets/AssetAccess.ts";
import {
  attachmentRelativePath,
  chatAttachmentStableKey,
  createDeterministicAttachmentId,
} from "./attachmentStore.ts";
import { parseBase64DataUrl } from "./imageMime.ts";
import { deletePendingAttachment, issueAttachmentUploadUrl } from "./assets/AttachmentUpload.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
import * as LayoutCommandApprovalWrites from "./workspace/LayoutCommandApprovalWrites.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import * as KnownWorkspaces from "./workspace/KnownWorkspaces.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import { readWorkflowScript } from "./orchestration-v2/workflowScriptQuery.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import { assertCheckoutIdle } from "./git/sharedCheckoutGuard.ts";
import { refreshPushedPullRequests } from "./git/refreshPushedPullRequests.ts";
import { linkCreatedPullRequest } from "./git/linkCreatedPullRequest.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import { threadWorkspaceRoot } from "./project/threadWorkspaceRoot.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as ThreadWorkspaceService from "./project/ThreadWorkspaceService.ts";
import { mutateProjectWithClone } from "./project/ProjectMutation.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as DefectReporter from "./observability/DefectReporter.ts";
import * as EventLoopMonitor from "./observability/EventLoopMonitor.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { requiredScopeForDeviceList, rpcAuthorizationError } from "./auth/RpcAuthorization.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as RpcInstrumentation from "./observability/RpcInstrumentation.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import { commandFeatureUsage, featureUsage } from "./telemetry/FeatureUsage.ts";
import type { TelemetryOwner } from "./telemetry/Identify.ts";
import * as UsageService from "./usage/UsageService.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import { listLinkedPullRequestThreads } from "./pullRequest/linkedThreads.ts";
import { pullRequestSyncKey } from "./pullRequest/pullRequestSyncKey.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as OtlpEndpointCheck from "./observability/OtlpEndpointCheck.ts";
import * as TextGenerators from "./textGeneration/TextGenerators.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import * as SourceControlBuiltInDrivers from "./sourceControl/builtInDrivers.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import { failEnvironmentAuthInvalid, failEnvironmentInternal } from "./auth/http.ts";
import { isDirectRouteRequest, isTailscalePeerRequest } from "./auth/utils.ts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import { isNetworkPath } from "@t3tools/shared/path";
import * as RelayClient from "@t3tools/shared/relayClient";
import {
  parseSocketAckWindow,
  SOCKET_ACK_WINDOW_QUERY_PARAM,
  SOCKET_FRAME_PARTS_QUERY_PARAM,
  splitLargeSocketFrames,
} from "@t3tools/shared/socketFrameParts";
import { isTelemetryIdHash } from "@t3tools/shared/telemetryId";
import {
  sameUsageLimitCommandCoverage,
  withUsageLimitsCommands,
} from "@t3tools/shared/usageLimits";
import { collectLocalUsageModels } from "@t3tools/shared/usageMerge";
import * as AgentSessionScanner from "./project/AgentSessionScanner.ts";
import * as AgentSessionImporter from "./project/AgentSessionImporter.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as InferenceDiscovery from "./inference/InferenceDiscovery.ts";
import * as InferenceImageChecks from "./inference/InferenceImageChecks.ts";
import * as InferenceStops from "./inference/InferenceStops.ts";
import * as InferenceServerRegistry from "./inference/InferenceServerRegistry.ts";
import * as InferenceRequests from "./persistence/InferenceRequests.ts";
import * as TrainingService from "./training/TrainingService.ts";
import * as AgentProfileService from "./agentProfiles/AgentProfileService.ts";
import * as AttentionProjectionService from "./attention/AttentionProjectionService.ts";
import * as ThreadContinuityService from "./continuity/ThreadContinuityService.ts";
import * as McpApprovalExecutor from "./mcpGovernance/McpApprovalExecutor.ts";
import * as McpApprovalService from "./mcpGovernance/McpApprovalService.ts";
import * as McpAuditStore from "./mcpGovernance/McpAuditStore.ts";
import * as AgentMemoryService from "./memory/AgentMemoryService.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as StretchBudgetService from "./stretchBudgets/StretchBudgetService.ts";
import * as TreeObservatoryService from "./usage/TreeObservatoryService.ts";
import * as BotConnectedAppsService from "./bots/BotConnectedAppsService.ts";
import * as BotEventRouter from "./bots/BotEventRouter.ts";
import * as BotHandoffService from "./bots/BotHandoffService.ts";
import * as BotMemoryService from "./bots/BotMemoryService.ts";
import * as BotService from "./bots/BotService.ts";
import * as BotStore from "./bots/BotStore.ts";
import { makeBotsWsHandlers } from "./ws/botsRpcHandlers.ts";
import { requestUrl } from "./requestUrl.ts";

const CONFIG_DISCOVERY_TIMEOUT = Duration.seconds(5);
const isProviderUploadFeedbackError = Schema.is(ProviderUploadFeedbackError);
const isOrchestratorThreadAlreadyExistsError = Schema.is(
  Orchestrator.OrchestratorThreadAlreadyExistsError,
);

const resolveDiscoveryForConfig = <A, E, R>(
  discovery: Effect.Effect<A, E, R>,
  onTimeout: () => A,
) =>
  discovery.pipe(
    Effect.timeoutOption(CONFIG_DISCOVERY_TIMEOUT),
    Effect.map(Option.getOrElse(onTimeout)),
  );

const resolveAvailableEditorsForConfig = <A, E, R>(
  discovery: Effect.Effect<ReadonlyArray<A>, E, R>,
) => resolveDiscoveryForConfig(discovery, () => []);

const resolveFileManagerRevealKindForConfig = <E, R>(
  discovery: Effect.Effect<FileManagerRevealKind | undefined, E, R>,
) => resolveDiscoveryForConfig(discovery, () => undefined);

type EditorDiscovery = Pick<
  ExternalLauncher.ExternalLauncher["Service"],
  "resolveAvailableEditors" | "resolveFileManagerRevealKind"
>;

const resolveEditorConfig = Effect.fn("ws.resolveEditorConfig")(function* <E, R>(
  availableEditors: ReadonlyArray<EditorId>,
  revealKind: Effect.Effect<FileManagerRevealKind | undefined, E, R>,
) {
  const fileManagerRevealKind = availableEditors.includes("file-manager")
    ? yield* revealKind
    : undefined;
  return {
    availableEditors,
    ...(fileManagerRevealKind === undefined
      ? {}
      : {
          shellRevealInFileManager: true,
          shellRevealInFileManagerKind: fileManagerRevealKind,
        }),
  };
});

const withLateConfigDiscovery = <E, R>(
  config: ClientServerConfig,
  liveUpdates: Stream.Stream<ServerConfigStreamEvent, E, R>,
  launcher: EditorDiscovery,
  remoteOpenTargets: Pick<RemoteOpenTargets.RemoteOpenTargets["Service"], "resolveTargets">,
  directEndpoints: Pick<DirectEndpoints.DirectEndpoints["Service"], "resolve">,
  environmentLabel: Effect.Effect<string>,
  scratchRoot: Effect.Effect<Option.Option<string>>,
  options?: { readonly discoveryDeltas?: boolean },
) => {
  const discoveryDeltas = options?.discoveryDeltas === true;
  // A settings change can rename the environment; its label rides along to the accumulator.
  const labelledUpdates = liveUpdates.pipe(
    Stream.mapEffect(
      (
        event,
      ): Effect.Effect<
        | ServerConfigStreamEvent
        | {
            readonly type: "settingsUpdatedWithLabel";
            readonly event: Extract<ServerConfigStreamEvent, { type: "settingsUpdated" }>;
            readonly label: string;
          }
      > =>
        event.type === "settingsUpdated"
          ? Effect.map(environmentLabel, (label) => ({
              type: "settingsUpdatedWithLabel" as const,
              event,
              label,
            }))
          : Effect.succeed(event),
    ),
  );
  const lateEditorConfig = Stream.fromEffect(launcher.resolveAvailableEditors()).pipe(
    Stream.filter(
      (editors) =>
        editors.join() !== config.availableEditors.join() ||
        (editors.includes("file-manager") && config.shellRevealInFileManagerKind === undefined),
    ),
    // Unbounded, unlike the snapshot: this exists to deliver a probe that
    // outlasts the snapshot's timeout.
    Stream.mapEffect((editors) =>
      resolveEditorConfig(editors, launcher.resolveFileManagerRevealKind()),
    ),
    Stream.filter(
      (editorConfig) =>
        editorConfig.availableEditors.join() !== config.availableEditors.join() ||
        editorConfig.shellRevealInFileManagerKind !== config.shellRevealInFileManagerKind,
    ),
    Stream.map((editorConfig) => ({ type: "editorsResolved" as const, editorConfig })),
  );

  const lateRemoteOpenTargets = Stream.fromEffect(remoteOpenTargets.resolveTargets()).pipe(
    Stream.filter(
      (targets) => JSON.stringify(targets) !== JSON.stringify(config.remoteOpenTargets ?? []),
    ),
    Stream.map((targets) => ({ type: "remoteOpenTargetsResolved" as const, targets })),
  );

  const lateDirectEndpoints = Stream.fromEffect(directEndpoints.resolve()).pipe(
    Stream.catchCause(() => Stream.empty),
    Stream.map((endpoints) => ({ type: "directEndpointsResolved" as const, endpoints })),
  );

  // A Git check that timed out during the snapshot left scratch off; deliver it once Git answers.
  const lateScratchRoot =
    config.scratchWorkspaceRoot === undefined
      ? Stream.fromEffect(scratchRoot).pipe(
          Stream.catchCause(() => Stream.empty),
          Stream.filter(Option.isSome),
          Stream.map((root) => ({ type: "scratchRootResolved" as const, root: root.value })),
        )
      : Stream.empty;

  return Stream.merge(
    labelledUpdates,
    Stream.merge(
      lateEditorConfig,
      Stream.merge(lateRemoteOpenTargets, Stream.merge(lateDirectEndpoints, lateScratchRoot)),
    ),
  ).pipe(
    Stream.mapAccum(
      (): ClientServerConfig => config,
      (current, event): readonly [ClientServerConfig, ReadonlyArray<ServerConfigStreamEvent>] => {
        switch (event.type) {
          case "editorsResolved": {
            const {
              availableEditors: _editors,
              shellRevealInFileManager: _reveal,
              shellRevealInFileManagerKind: _revealKind,
              ...rest
            } = current;
            const next = { ...rest, ...event.editorConfig };
            return [
              next,
              [
                discoveryDeltas
                  ? { version: 1, type: "discoveryUpdated", payload: event.editorConfig }
                  : { version: 1, type: "snapshot", config: next },
              ],
            ];
          }
          case "remoteOpenTargetsResolved": {
            const next = { ...current, remoteOpenTargets: event.targets };
            return [
              next,
              [
                discoveryDeltas
                  ? {
                      version: 1,
                      type: "discoveryUpdated",
                      payload: { remoteOpenTargets: event.targets },
                    }
                  : { version: 1, type: "snapshot", config: next },
              ],
            ];
          }
          case "directEndpointsResolved": {
            if (JSON.stringify(current.directEndpoints ?? []) === JSON.stringify(event.endpoints)) {
              return [current, []];
            }
            const next = { ...current, directEndpoints: event.endpoints };
            return [
              next,
              [
                discoveryDeltas
                  ? {
                      version: 1,
                      type: "discoveryUpdated",
                      payload: { directEndpoints: event.endpoints },
                    }
                  : { version: 1, type: "snapshot", config: next },
              ],
            ];
          }
          case "scratchRootResolved": {
            const next = { ...current, scratchWorkspaceRoot: event.root };
            return [next, [{ version: 1, type: "snapshot", config: next }]];
          }
          case "keybindingsUpdated":
            return [{ ...current, ...event.payload }, [event]];
          case "providerStatuses":
            return [
              {
                ...current,
                providers: event.payload.providers,
                ...(event.payload.inferenceServers === undefined
                  ? {}
                  : { inferenceServers: event.payload.inferenceServers }),
              },
              [event],
            ];
          case "settingsUpdatedWithLabel": {
            const { settings, ...telemetryStatus } = event.event.payload;
            const updated = {
              ...current,
              settings,
              observability: { ...current.observability, ...telemetryStatus },
            };
            if (event.label === current.environment.label) return [updated, [event.event]];
            // Clients read the environment's label from snapshots, so a rename resends one.
            const next = {
              ...updated,
              environment: { ...current.environment, label: event.label },
            };
            return [next, [{ version: 1, type: "snapshot", config: next }]];
          }
          // Themes and usage-limit sources survive snapshots because snapshots never include them.
          default:
            return [current, [event]];
        }
      },
    ),
  );
};

// Discoveries run side by side so the slowest one, not their sum, bounds the
// server config snapshot. Each degrades on timeout rather than failing it.
const resolveOpenDiscoveryForConfig = <T, D, E1, R1, E2, R2, E3, R3, E4, R4>(discovery: {
  readonly editors: Effect.Effect<ReadonlyArray<EditorId>, E1, R1>;
  readonly fileManagerRevealKind: Effect.Effect<FileManagerRevealKind | undefined, E2, R2>;
  readonly remoteOpenTargets: Effect.Effect<ReadonlyArray<T>, E3, R3>;
  readonly directEndpoints: Effect.Effect<ReadonlyArray<D>, E4, R4>;
}) =>
  Effect.all(
    {
      editorConfig: resolveAvailableEditorsForConfig(discovery.editors).pipe(
        Effect.flatMap((availableEditors) =>
          resolveEditorConfig(
            availableEditors,
            resolveFileManagerRevealKindForConfig(discovery.fileManagerRevealKind),
          ),
        ),
      ),
      // Same discovery-with-timeout treatment as editors: a slow probe must
      // not stall server.getConfig, so it degrades to an empty list.
      remoteOpenTargets: resolveAvailableEditorsForConfig(discovery.remoteOpenTargets),
      directEndpoints: resolveAvailableEditorsForConfig(discovery.directEndpoints),
    },
    { concurrency: "unbounded" },
  ).pipe(Effect.map(({ editorConfig, ...endpoints }) => ({ ...editorConfig, ...endpoints })));
// A failed scan leaves no cwd snapshot, so a client without the machine catalog gets it
// as a pending snapshot, which it shows while it retries the scan.
function workspaceSnapshotOrCatalog(
  provider: ServerProvider,
  cwd: string,
  catalogOnDemand: boolean,
) {
  const snapshots = (provider.workspaceSnapshots ?? []).filter((snapshot) => snapshot.cwd === cwd);
  if (snapshots.length > 0 || !catalogOnDemand) return snapshots;
  return [
    {
      cwd,
      checkedAt: provider.checkedAt,
      slashCommands: provider.slashCommands,
      slashCommandsPending: true,
      skills: provider.skills,
    },
  ];
}

// What an on-demand catalog client keeps of the machine catalog: full entries come from the
// cwd snapshot it fetches, and skill names and labels keep skill links working without one.
function machineCatalogNames(provider: Pick<ServerProvider, "slashCommands" | "skills">) {
  return {
    slashCommands: provider.slashCommands.map(({ name }) => ({ name })),
    skills: provider.skills.map(({ description: _d, shortDescription: _s, ...skill }) => skill),
  };
}

// Stable across restarts, so a client's cached lists stay current until the catalog changes.
// It covers the full entries: a changed description or input hint must reach the client too.
const machineCatalogDigests = new WeakMap<
  ServerProvider["slashCommands"],
  WeakMap<ServerProvider["skills"], string>
>();
function machineCatalogDigest({
  slashCommands,
  skills,
}: Pick<ServerProvider, "slashCommands" | "skills">) {
  let bySkills = machineCatalogDigests.get(slashCommands);
  if (bySkills === undefined) {
    bySkills = new WeakMap();
    machineCatalogDigests.set(slashCommands, bySkills);
  }
  const cached = bySkills.get(skills);
  if (cached !== undefined) return cached;
  const digest = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([slashCommands, skills]))
    .digest("hex")
    .slice(0, 16);
  bySkills.set(skills, digest);
  return digest;
}

// Names, or the digest that stands for them, still change the config when the machine catalog
// does, so the client refetches its cwd snapshot.
function withoutWorkspaceSnapshots(
  providers: ReadonlyArray<ServerProvider>,
  catalogsPerCwd: ReadonlySet<string> = new Set(),
  catalogDigests = false,
): ServerProvider[] {
  return providers.map(({ workspaceSnapshots: _workspaceSnapshots, ...provider }) => {
    if (!catalogsPerCwd.has(provider.instanceId)) return provider;
    return catalogDigests
      ? {
          ...provider,
          // Kept so clients can offer compaction before they load the catalog.
          slashCommands: provider.slashCommands
            .filter(({ name }) => name === "compact")
            .map(({ name }) => ({ name })),
          skills: [],
          catalogDigest: machineCatalogDigest(provider),
        }
      : { ...provider, ...machineCatalogNames(provider) };
  });
}

// A probe that finds nothing new still restamps `checkedAt`. Clients that opt into deltas without
// `checkStampDeltas` get that stamp only once the one they hold is this old, so a quiet provider
// costs a push per interval instead of one per probe.
const CHECKED_AT_ONLY_REFRESH_MS = 5 * 60_000;

const onlyCheckedAtChanged = (
  held: ReadonlyArray<ServerProvider>,
  next: ReadonlyArray<ServerProvider>,
) =>
  held.length === next.length &&
  next.every((provider, index) => {
    const base = held[index];
    if (base === undefined || base.instanceId !== provider.instanceId) return false;
    const elapsed = Date.parse(provider.checkedAt) - Date.parse(base.checkedAt);
    if (!(elapsed >= 0 && elapsed < CHECKED_AT_ONLY_REFRESH_MS)) {
      return false;
    }
    return (
      JSON.stringify({ ...base, checkedAt: "" }) === JSON.stringify({ ...provider, checkedAt: "" })
    );
  });

// Deltas are taken from the state this client last received, which a late snapshot replaces for providers.
const withConfigDeltas = (
  sentProviders: ReadonlyArray<ServerProvider>,
  sentInferenceServers: ReadonlyArray<InferenceServerSnapshot>,
  options: {
    readonly providerStatusDeltas: boolean;
    readonly checkStampDeltas: boolean;
  },
) =>
  Stream.mapAccum(
    () => ({
      providers: sentProviders,
      inferenceServersJson: JSON.stringify(sentInferenceServers),
      usageLimitSources: undefined as ReadonlyArray<UsageLimitSourceSnapshot> | undefined,
    }),
    (
      state,
      event: ServerConfigStreamEvent,
    ): readonly [
      {
        readonly providers: ReadonlyArray<ServerProvider>;
        readonly inferenceServersJson: string;
        readonly usageLimitSources: ReadonlyArray<UsageLimitSourceSnapshot> | undefined;
      },
      ReadonlyArray<ServerConfigStreamEvent>,
    ] => {
      switch (event.type) {
        case "snapshot":
          return [
            {
              ...state,
              providers: event.config.providers,
              inferenceServersJson: JSON.stringify(event.config.inferenceServers ?? []),
            },
            [event],
          ];
        case "providerStatuses": {
          const { providers, inferenceServers } = event.payload;
          const nextInferenceServersJson =
            inferenceServers === undefined
              ? state.inferenceServersJson
              : JSON.stringify(inferenceServers);
          if (nextInferenceServersJson !== state.inferenceServersJson) {
            return [
              { ...state, providers, inferenceServersJson: nextInferenceServersJson },
              [event],
            ];
          }
          if (
            options.checkStampDeltas &&
            sameProvidersIgnoringCheckedAt(state.providers, providers)
          ) {
            const stamps = serverProviderCheckStamps(state.providers, providers);
            return [
              { ...state, providers },
              stamps.length === 0
                ? []
                : [{ version: 1, type: "checkStampsUpdated", payload: { providers: stamps } }],
            ];
          }
          if (options.providerStatusDeltas) {
            if (!options.checkStampDeltas && onlyCheckedAtChanged(state.providers, providers)) {
              return [state, []];
            }
            return [
              { ...state, providers },
              [
                {
                  version: 1,
                  type: "providerStatusDeltas",
                  payload: { providers: serverProviderDeltas(state.providers, providers) },
                },
              ],
            ];
          }
          return [{ ...state, providers }, [event]];
        }
        case "usageLimitSourcesUpdated": {
          const { sources } = event.payload;
          if (
            options.checkStampDeltas &&
            state.usageLimitSources !== undefined &&
            sameUsageLimitSourcesIgnoringCheckedAt(state.usageLimitSources, sources)
          ) {
            const stamps = usageLimitSourceCheckStamps(state.usageLimitSources, sources);
            return [
              { ...state, usageLimitSources: sources },
              stamps.length === 0
                ? []
                : [
                    {
                      version: 1,
                      type: "checkStampsUpdated",
                      payload: { usageLimitSources: stamps },
                    },
                  ],
            ];
          }
          return [{ ...state, usageLimitSources: sources }, [event]];
        }
        default:
          return [state, [event]];
      }
    },
  );

const compactKeybindingsResult = <T extends { readonly keybindings: ResolvedKeybindingsConfig }>(
  result: T,
  input: {
    readonly overridesOnly?: boolean;
    readonly keybindingsDefaultsDigest?: string;
  },
) => {
  if (
    input.overridesOnly !== true ||
    input.keybindingsDefaultsDigest !== KEYBINDINGS_DEFAULTS_DIGEST
  ) {
    return result;
  }
  const extracted = extractKeybindingOverrides(result.keybindings);
  return extracted === result.keybindings
    ? result
    : { ...result, keybindings: extracted, overridesOnly: true as const };
};

// Runs outermost after discovery and provider deltas so internal comparisons stay uncompacted.
const withCompactServerConfigStream = (options: {
  readonly keybindingsOverridesOnly: boolean;
  readonly modelCapabilityProfiles: boolean;
  readonly sparseSettings: boolean;
  readonly initialSettings?: ContractServerSettings;
}) =>
  Stream.mapAccum(
    (): ContractServerSettings | undefined => options.initialSettings,
    (
      lastSentSettings,
      event: ServerConfigStreamEvent,
    ): readonly [ContractServerSettings | undefined, ReadonlyArray<ServerConfigStreamEvent>] => {
      switch (event.type) {
        case "snapshot": {
          const nextSettings = event.config.settings;
          const extractedKeybindings = options.keybindingsOverridesOnly
            ? extractKeybindingOverrides(event.config.keybindings)
            : event.config.keybindings;
          const keybindingsCompacted =
            options.keybindingsOverridesOnly && extractedKeybindings !== event.config.keybindings;
          const compactedProviders = options.modelCapabilityProfiles
            ? compactProviderModelCapabilities(event.config.providers)
            : { providers: event.config.providers };
          if (
            !keybindingsCompacted &&
            compactedProviders.modelCapabilityProfiles === undefined &&
            !options.sparseSettings
          ) {
            return [nextSettings, [event]];
          }
          const { settings, ...restConfig } = event.config;
          const compactConfig: CompactServerConfig = {
            ...restConfig,
            keybindings: extractedKeybindings,
            ...(keybindingsCompacted ? { keybindingsOverridesOnly: true as const } : {}),
            providers: compactedProviders.providers,
            ...(options.sparseSettings
              ? { sparseSettings: encodeSparseServerSettings(settings) }
              : { settings }),
            ...(compactedProviders.modelCapabilityProfiles === undefined
              ? {}
              : { modelCapabilityProfiles: compactedProviders.modelCapabilityProfiles }),
          };
          return [nextSettings, [{ version: 1, type: "compactSnapshot", config: compactConfig }]];
        }
        case "keybindingsUpdated": {
          if (!options.keybindingsOverridesOnly) return [lastSentSettings, [event]];
          const extracted = extractKeybindingOverrides(event.payload.keybindings);
          if (extracted === event.payload.keybindings) {
            return [lastSentSettings, [event]];
          }
          return [
            lastSentSettings,
            [
              {
                version: 1,
                type: "keybindingsUpdated",
                payload: {
                  keybindings: extracted,
                  issues: event.payload.issues,
                  overridesOnly: true as const,
                },
              },
            ],
          ];
        }
        case "providerStatuses": {
          if (!options.modelCapabilityProfiles) return [lastSentSettings, [event]];
          const compacted = compactProviderModelCapabilities(event.payload.providers);
          return [
            lastSentSettings,
            [
              compacted.modelCapabilityProfiles === undefined
                ? event
                : {
                    version: 1,
                    type: "providerStatuses",
                    payload: {
                      providers: compacted.providers,
                      modelCapabilityProfiles: compacted.modelCapabilityProfiles,
                    },
                  },
            ],
          ];
        }
        case "providerStatusDeltas": {
          if (!options.modelCapabilityProfiles) return [lastSentSettings, [event]];
          const compacted = compactProviderModelCapabilities(event.payload.providers);
          return [
            lastSentSettings,
            [
              compacted.modelCapabilityProfiles === undefined
                ? event
                : {
                    version: 1,
                    type: "providerStatusDeltas",
                    payload: {
                      providers: compacted.providers,
                      modelCapabilityProfiles: compacted.modelCapabilityProfiles,
                    },
                  },
            ],
          ];
        }
        case "settingsUpdated": {
          const { settings: nextSettings, ...telemetryStatus } = event.payload;
          if (!options.sparseSettings || lastSentSettings === undefined) {
            return [nextSettings, [event]];
          }
          return [
            nextSettings,
            [
              {
                version: 1,
                type: "settingsPatched",
                payload: {
                  ...diffServerSettingsWire(lastSentSettings, nextSettings),
                  ...telemetryStatus,
                },
              },
            ],
          ];
        }
        default:
          return [lastSentSettings, [event]];
      }
    },
  );

function sameJsonValue(left: unknown, right: unknown, ignoreCheckedAt = false): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index += 1) {
      if (!sameJsonValue(left[index], right[index], ignoreCheckedAt)) return false;
    }
    return true;
  }
  const before = left as Record<string, unknown>;
  const after = right as Record<string, unknown>;
  for (const key of Object.keys(before)) {
    if (ignoreCheckedAt && key === "checkedAt") continue;
    if (
      !sameJsonValue(
        before[key],
        Object.hasOwn(after, key) ? after[key] : undefined,
        ignoreCheckedAt,
      )
    ) {
      return false;
    }
  }
  for (const key of Object.keys(after)) {
    if (ignoreCheckedAt && key === "checkedAt") continue;
    if (!Object.hasOwn(before, key) && after[key] !== undefined) {
      return false;
    }
  }
  return true;
}

function sameUsageLimitSourcesIgnoringCheckedAt(
  previous: ReadonlyArray<UsageLimitSourceSnapshot>,
  next: ReadonlyArray<UsageLimitSourceSnapshot>,
): boolean {
  return sameJsonValue(previous, next, true);
}

const PROVIDER_CHECKED_AT_ONLY_KEYS = new Set(["usageLimits", "versionAdvisory"]);

// Keep workspaceSnapshots[].checkedAt sensitive so legacy non-on-demand clients still observe rescans.
function sameProviderObjectIgnoringCheckedAt(
  left: object,
  right: object,
  nested: boolean,
): boolean {
  if (Object.is(left, right)) return true;
  const before = left as Record<string, unknown>;
  const after = right as Record<string, unknown>;
  const compareKey = (key: string): boolean => {
    if (key === "checkedAt") return true;
    const prevValue = Object.hasOwn(before, key) ? before[key] : undefined;
    const nextValue = Object.hasOwn(after, key) ? after[key] : undefined;
    if (Object.is(prevValue, nextValue)) return true;
    if (
      !nested &&
      PROVIDER_CHECKED_AT_ONLY_KEYS.has(key) &&
      typeof prevValue === "object" &&
      typeof nextValue === "object" &&
      prevValue !== null &&
      nextValue !== null &&
      !Array.isArray(prevValue) &&
      !Array.isArray(nextValue)
    ) {
      return sameProviderObjectIgnoringCheckedAt(prevValue, nextValue, true);
    }
    return sameJsonValue(prevValue, nextValue);
  };
  for (const key of Object.keys(before)) {
    if (!compareKey(key)) return false;
  }
  for (const key of Object.keys(after)) {
    if (!Object.hasOwn(before, key) && !compareKey(key)) return false;
  }
  return true;
}

export function sameProvidersIgnoringCheckedAt(
  previous: ReadonlyArray<ServerProvider>,
  next: ReadonlyArray<ServerProvider>,
): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index += 1) {
    if (!sameProviderObjectIgnoringCheckedAt(previous[index]!, next[index]!, false)) {
      return false;
    }
  }
  return true;
}

function unexpectedCompatibilityError(error: never): never {
  throw new Error(`Unhandled compatibility error: ${String(error)}`);
}

const persistChatAttachments = Effect.fn("ws.assets.persistChatAttachments")(function* (input: {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly attachments: ReadonlyArray<{
    readonly type: "image";
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly dataUrl: string;
  }>;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* Effect.forEach(
    input.attachments.map((attachment, index) => ({ attachment, index })),
    Effect.fn("ws.assets.persistChatAttachment")(function* ({ attachment, index }) {
      const parsed = parseBase64DataUrl(attachment.dataUrl);
      if (parsed === null || parsed.mimeType !== attachment.mimeType.toLowerCase()) {
        return yield* new PersistChatAttachmentsError({
          message: `Attachment ${attachment.name} has an invalid image payload.`,
        });
      }
      const bytes = yield* Effect.fromResult(Base64.decode(parsed.base64)).pipe(
        Effect.mapError(
          (cause) =>
            new PersistChatAttachmentsError({
              message: `Attachment ${attachment.name} is not valid base64.`,
              cause,
            }),
        ),
      );
      if (bytes.byteLength !== attachment.sizeBytes) {
        return yield* new PersistChatAttachmentsError({
          message: `Attachment ${attachment.name} size does not match its payload.`,
        });
      }
      const rawId = createDeterministicAttachmentId(
        input.threadId,
        chatAttachmentStableKey(input.messageId, index, bytes),
      );
      if (rawId === null) {
        return yield* new PersistChatAttachmentsError({
          message: "Could not allocate an attachment identifier.",
        });
      }
      const persisted = {
        type: "image" as const,
        id: ChatAttachmentId.make(rawId),
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      };
      yield* fileSystem
        .writeFile(path.join(config.attachmentsDir, attachmentRelativePath(persisted)!), bytes)
        .pipe(
          Effect.mapError(
            (cause) =>
              new PersistChatAttachmentsError({
                message: `Could not persist attachment ${attachment.name}.`,
                cause,
              }),
          ),
        );
      return persisted;
    }),
    { concurrency: 2 },
  );
});

function projectEntriesFailureContext(error: WorkspaceEntries.WorkspaceEntriesError): {
  readonly failure: ProjectEntriesFailure;
  readonly normalizedCwd?: string;
  readonly timeout?: string;
  readonly detail?: string;
} {
  switch (error._tag) {
    case "WorkspaceRootNotExistsError":
      return {
        failure: "workspace_root_not_found",
        normalizedCwd: error.normalizedWorkspaceRoot,
      };
    case "WorkspaceRootCreateFailedError":
      return {
        failure: "workspace_root_create_failed",
        normalizedCwd: error.normalizedWorkspaceRoot,
      };
    case "WorkspaceRootStatFailedError":
      return {
        failure: "workspace_root_stat_failed",
        normalizedCwd: error.normalizedWorkspaceRoot,
        detail: error.phase,
      };
    case "WorkspaceRootNotDirectoryError":
      return {
        failure: "workspace_root_not_directory",
        normalizedCwd: error.normalizedWorkspaceRoot,
      };
    case "WorkspaceEntriesReadDirectoryError":
      return {
        failure: "directory_list_failed",
        ...(error.cwd !== undefined ? { normalizedCwd: error.cwd } : {}),
        detail: error.message,
      };
    case "WorkspaceSearchIndexCreateFailed":
      return {
        failure: "search_index_create_failed",
        normalizedCwd: error.cwd,
        detail: error.reason,
      };
    case "WorkspaceSearchIndexScanTimedOut":
      return {
        failure: "search_index_scan_timed_out",
        normalizedCwd: error.cwd,
        timeout: error.timeout,
      };
    case "WorkspaceSearchIndexSearchFailed":
      return {
        failure: "search_index_search_failed",
        normalizedCwd: error.cwd,
        detail: error.reason,
      };
    default:
      return unexpectedCompatibilityError(error);
  }
}

function filesystemBrowseFailureContext(error: WorkspaceEntries.WorkspaceEntriesBrowseError): {
  readonly failure: FilesystemBrowseFailure;
  readonly parentPath?: string;
  readonly platform?: string;
  readonly pathMissing?: boolean;
} {
  switch (error._tag) {
    case "WorkspaceEntriesWindowsPathUnsupportedError":
      return { failure: "windows_path_unsupported", platform: error.platform };
    case "WorkspaceEntriesCurrentProjectRequiredError":
      return { failure: "current_project_required" };
    case "WorkspaceEntriesReadDirectoryError":
      return {
        failure: "read_directory_failed",
        parentPath: error.parentPath,
        ...(error.pathMissing ? { pathMissing: true } : {}),
      };
    default:
      return unexpectedCompatibilityError(error);
  }
}

function projectFileFailureContext(
  error:
    | WorkspaceFileSystem.WorkspaceFileSystemError
    | WorkspaceFileSystem.WorkspaceFileChangedError
    | WorkspacePaths.WorkspacePathOutsideRootError
    | KnownWorkspaces.UnknownWorkspaceError,
): {
  readonly failure: ProjectFileFailure;
  readonly resolvedPath?: string;
  readonly resolvedWorkspaceRoot?: string;
  readonly operation?: ProjectFileOperation;
  readonly operationPath?: string;
} {
  switch (error._tag) {
    case "WorkspacePathOutsideRootError":
    case "UnknownWorkspaceError":
      return { failure: "workspace_path_outside_root" };
    case "WorkspaceFileSystemOperationError":
      return {
        failure: "operation_failed",
        resolvedPath: error.resolvedPath,
        operation: error.operation,
        operationPath: error.operationPath,
      };
    case "WorkspaceFilePathEscapeError":
      return {
        failure: "resolved_path_outside_root",
        resolvedPath: error.resolvedPath,
        resolvedWorkspaceRoot: error.resolvedWorkspaceRoot,
      };
    case "WorkspacePathNotFileError":
      return { failure: "path_not_file", resolvedPath: error.resolvedPath };
    case "WorkspaceBinaryFileError":
      return { failure: "binary_file", resolvedPath: error.resolvedPath };
    case "WorkspaceFileChangedError":
      return { failure: "changed_on_disk", resolvedPath: error.resolvedPath };
    default:
      return unexpectedCompatibilityError(error);
  }
}

const PROVIDER_STATUS_DEBOUNCE_MS = 200;

// Middleware added later wraps middleware added earlier, so instrumentation wraps authorization.
const ServerWsRpcGroup = WsRpcGroup.middleware(RpcInstrumentation.RpcInstrumentation);

type ServerWsRpc = RpcGroup.Rpcs<typeof ServerWsRpcGroup>;
const serverWsRpcs = Array.from(ServerWsRpcGroup.requests.values());

const pickServerWsRpcGroup = <const Tags extends ReadonlyArray<ServerWsRpc["_tag"]>>(
  tags: Tags,
) => {
  const tagSet = new Set<string>(tags);
  return RpcGroup.make(
    ...serverWsRpcs.filter((rpc): rpc is Extract<ServerWsRpc, { readonly _tag: Tags[number] }> =>
      tagSet.has(rpc._tag),
    ),
  );
};

const SERVER_CONFIG_WS_RPC_TAGS = [
  WS_METHODS.serverGetConfig,
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.serverGetSettings,
  WS_METHODS.serverUpdateSettings,
  WS_METHODS.serverSetTelemetryTier,
  WS_METHODS.serverUpsertKeybinding,
  WS_METHODS.serverRemoveKeybinding,
  WS_METHODS.serverRefreshProviders,
  WS_METHODS.serverGetProviderRuntimeModeLimits,
] as const;
export const ServerConfigWsRpcGroup = pickServerWsRpcGroup(SERVER_CONFIG_WS_RPC_TAGS);

const SERVER_LIFECYCLE_TELEMETRY_WS_RPC_TAGS = [
  WS_METHODS.serverProbe,
  WS_METHODS.serverReportClientActivity,
  WS_METHODS.serverReportClientError,
  WS_METHODS.subscribeServerLifecycle,
  WS_METHODS.serverGetResourceTelemetryHistory,
  WS_METHODS.serverRetryResourceTelemetry,
  WS_METHODS.subscribeResourceTelemetry,
] as const;
export const ServerLifecycleAndTelemetryWsRpcGroup = pickServerWsRpcGroup(
  SERVER_LIFECYCLE_TELEMETRY_WS_RPC_TAGS,
);

const AUTH_ACCESS_WS_RPC_TAGS = [WS_METHODS.subscribeAuthAccess] as const;
export const AuthAccessWsRpcGroup = pickServerWsRpcGroup(AUTH_ACCESS_WS_RPC_TAGS);

const ORCHESTRATION_READ_WS_RPC_TAGS = [
  ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
  ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
  ORCHESTRATION_V2_WS_METHODS.subscribeShell,
  ORCHESTRATION_V2_WS_METHODS.subscribeThread,
  ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput,
] as const;
export const OrchestrationReadWsRpcGroup = pickServerWsRpcGroup(ORCHESTRATION_READ_WS_RPC_TAGS);

const ORCHESTRATION_DISPATCH_WS_RPC_TAGS = [ORCHESTRATION_V2_WS_METHODS.dispatchCommand] as const;
export const OrchestrationDispatchWsRpcGroup = pickServerWsRpcGroup(
  ORCHESTRATION_DISPATCH_WS_RPC_TAGS,
);

const VCS_STATUS_AND_WORKSPACE_WS_RPC_TAGS = [
  WS_METHODS.subscribeVcsStatus,
  WS_METHODS.reviewGetDiffPreview,
  WS_METHODS.projectsListEntries,
] as const;
export const VcsStatusAndWorkspaceWsRpcGroup = pickServerWsRpcGroup(
  VCS_STATUS_AND_WORKSPACE_WS_RPC_TAGS,
);

const TERMINAL_WS_RPC_TAGS = [
  WS_METHODS.terminalOpen,
  WS_METHODS.terminalAttach,
  WS_METHODS.terminalWrite,
  WS_METHODS.terminalResize,
  WS_METHODS.terminalClear,
  WS_METHODS.terminalClose,
  WS_METHODS.terminalObserve,
  WS_METHODS.subscribeTerminalMetadata,
] as const;
export const TerminalWsRpcGroup = pickServerWsRpcGroup(TERMINAL_WS_RPC_TAGS);

const EXTRACTED_WS_RPC_TAGS = new Set<string>([
  ...SERVER_CONFIG_WS_RPC_TAGS,
  ...SERVER_LIFECYCLE_TELEMETRY_WS_RPC_TAGS,
  ...AUTH_ACCESS_WS_RPC_TAGS,
  ...ORCHESTRATION_READ_WS_RPC_TAGS,
  ...ORCHESTRATION_DISPATCH_WS_RPC_TAGS,
  ...VCS_STATUS_AND_WORKSPACE_WS_RPC_TAGS,
  ...TERMINAL_WS_RPC_TAGS,
]);
type ExtractedWsRpcTag =
  | (typeof SERVER_CONFIG_WS_RPC_TAGS)[number]
  | (typeof SERVER_LIFECYCLE_TELEMETRY_WS_RPC_TAGS)[number]
  | (typeof AUTH_ACCESS_WS_RPC_TAGS)[number]
  | (typeof ORCHESTRATION_READ_WS_RPC_TAGS)[number]
  | (typeof ORCHESTRATION_DISPATCH_WS_RPC_TAGS)[number]
  | (typeof VCS_STATUS_AND_WORKSPACE_WS_RPC_TAGS)[number]
  | (typeof TERMINAL_WS_RPC_TAGS)[number];
type RemainingWsRpc = Exclude<ServerWsRpc, { readonly _tag: ExtractedWsRpcTag }>;

// RpcGroup.toLayer derives each handler's requirements by scanning every RPC in
// the group, so its type cost grows with handlers × RPCs. Register remaining
// handlers in two disjoint groups to stay below TypeScript's instantiation limit.
const SPLIT_WS_RPC_PREFIXES = [
  "server",
  "pullRequests",
  "issues",
  "issueTrackers",
  "provider",
  "orchestration",
] as const;
type SplitWsRpc = Extract<
  RemainingWsRpc,
  { readonly _tag: `${(typeof SPLIT_WS_RPC_PREFIXES)[number]}.${string}` }
>;
type TrainingWsRpc = Extract<RemainingWsRpc, { readonly _tag: `training.${string}` }>;
type ControlPlaneWsRpc = Extract<RemainingWsRpc, { readonly _tag: `controlPlane.${string}` }>;
type BotsWsRpc = Extract<RemainingWsRpc, { readonly _tag: `bots.${string}` }>;
type OtherWsRpc = Exclude<
  RemainingWsRpc,
  SplitWsRpc | TrainingWsRpc | ControlPlaneWsRpc | BotsWsRpc
>;
const isRemainingWsRpc = (rpc: ServerWsRpc): rpc is RemainingWsRpc =>
  !EXTRACTED_WS_RPC_TAGS.has(rpc._tag);
const isSplitWsRpc = (rpc: RemainingWsRpc): rpc is SplitWsRpc =>
  SPLIT_WS_RPC_PREFIXES.some((prefix) => rpc._tag.startsWith(`${prefix}.`));
const isTrainingWsRpc = (rpc: RemainingWsRpc): rpc is TrainingWsRpc =>
  rpc._tag.startsWith("training.");
const isControlPlaneWsRpc = (rpc: RemainingWsRpc): rpc is ControlPlaneWsRpc =>
  rpc._tag.startsWith("controlPlane.");
const isBotsWsRpc = (rpc: RemainingWsRpc): rpc is BotsWsRpc => rpc._tag.startsWith("bots.");
const isOtherWsRpc = (rpc: RemainingWsRpc): rpc is OtherWsRpc =>
  !isSplitWsRpc(rpc) && !isTrainingWsRpc(rpc) && !isControlPlaneWsRpc(rpc) && !isBotsWsRpc(rpc);
const remainingWsRpcs = serverWsRpcs.filter(isRemainingWsRpc);
const SplitWsRpcGroup = RpcGroup.make(...remainingWsRpcs.filter(isSplitWsRpc));
const TrainingWsRpcGroup = RpcGroup.make(...remainingWsRpcs.filter(isTrainingWsRpc));
const ControlPlaneWsRpcGroup = RpcGroup.make(...remainingWsRpcs.filter(isControlPlaneWsRpc));
const BotsWsRpcGroup = RpcGroup.make(...remainingWsRpcs.filter(isBotsWsRpc));
const OtherWsRpcGroup = RpcGroup.make(...remainingWsRpcs.filter(isOtherWsRpc));
const RemainingWsRpcGroup = RpcGroup.make(...remainingWsRpcs);
function toAuthAccessStreamEvent(
  change: Exclude<
    PairingGrantStore.BootstrapCredentialChange | SessionStore.SessionCredentialChange,
    { readonly type: "connectDevicesChanged" }
  >,
  revision: number,
  currentSessionId: AuthSessionId,
): AuthAccessStreamEvent {
  switch (change.type) {
    case "pairingLinkUpserted":
      return {
        version: 1,
        revision,
        type: "pairingLinkUpserted",
        payload: { ...change.pairingLink, ...authScopeResponse(change.pairingLink.scopes) },
      };
    case "pairingLinkRemoved":
      return {
        version: 1,
        revision,
        type: "pairingLinkRemoved",
        payload: { id: change.id },
      };
    case "clientUpserted":
      return {
        version: 1,
        revision,
        type: "clientUpserted",
        payload: {
          ...change.clientSession,
          ...authScopeResponse(change.clientSession.scopes),
          current: change.clientSession.sessionId === currentSessionId,
        },
      };
    case "clientRemoved":
      return {
        version: 1,
        revision,
        type: "clientRemoved",
        payload: { sessionId: change.sessionId },
      };
  }
}

const isClientSurface = Schema.is(ClientSurface);
const isClientLabsSettingKey = Schema.is(Schema.Literals(CLIENT_LABS_SETTING_KEYS));
const isClientConnectionMethod = Schema.is(ClientConnectionMethod);
const isClientDeviceType = Schema.is(ClientDeviceType);
const isClientOs = Schema.is(ClientOs);
const isClientWebDeployment = Schema.is(ClientWebDeployment);
const MAX_CLIENT_APP_VERSION_LENGTH = 64;
const MAX_CLIENT_BROWSER_LENGTH = 64;
const MAX_CLIENT_DEVICE_MODEL_LENGTH = 80;

function hasCompatibleOrchestrationProtocol(url: URL): boolean {
  return (
    url.searchParams.get(ORCHESTRATION_PROTOCOL_QUERY_PARAM) ===
    String(ORCHESTRATION_PROTOCOL_VERSION)
  );
}

function readSettingsClient(url: URL) {
  const capabilities = url.searchParams.get(CLIENT_CAPABILITIES_QUERY_PARAM)?.split(",") ?? [];
  return {
    secretReferences: capabilities.includes(SETTINGS_SECRET_REFERENCES_CAPABILITY),
    httpUsageLimitSources: capabilities.includes(HTTP_USAGE_LIMIT_SOURCES_CAPABILITY),
  };
}

function shouldUseBoundedThreadSnapshot(input: {
  readonly acceptBoundedSnapshot?: boolean;
  readonly acceptDeferredWork?: boolean;
  readonly compactWire?: boolean;
}): boolean {
  return (input.acceptBoundedSnapshot ?? input.compactWire === true) === true;
}

// Keep telemetry per socket; several client types can connect simultaneously.
function readClientAnalyticsProps(request: HttpServerRequest.HttpServerRequest) {
  const url = requestUrl(request);
  if (Option.isNone(url)) {
    return {};
  }

  const surface = url.value.searchParams.get("clientSurface");
  const appVersion = url.value.searchParams.get("clientAppVersion")?.trim() ?? "";
  const deviceType = url.value.searchParams.get("clientDeviceType");
  const os = url.value.searchParams.get("clientOs");
  const webDeployment = url.value.searchParams.get("clientWebDeployment");
  const browser = url.value.searchParams.get("clientBrowser")?.trim() ?? "";
  const connectionMethod = url.value.searchParams.get("connectionMethod");
  // Sent by a client at Full only. Names from the closed list, never a value.
  const clientLabs = (url.value.searchParams.get("clientLabs") ?? "")
    .split(",")
    .filter(isClientLabsSettingKey);
  const rawOsMajorVersion = url.value.searchParams.get("clientOsMajorVersion") ?? "";
  const osMajorVersion = Number(rawOsMajorVersion);
  const deviceModel = url.value.searchParams.get("clientDeviceModel")?.trim() ?? "";
  const isMobile = surface === "mobile";
  const hasOsMajorVersion =
    isMobile && rawOsMajorVersion !== "" && Number.isInteger(osMajorVersion) && osMajorVersion > 0;
  const hasDeviceModel =
    isMobile && deviceModel !== "" && deviceModel.length <= MAX_CLIENT_DEVICE_MODEL_LENGTH;

  return {
    ...(isClientSurface(surface) ? { surface } : {}),
    ...(appVersion !== "" && appVersion.length <= MAX_CLIENT_APP_VERSION_LENGTH
      ? { appVersion, clientAppVersion: appVersion }
      : {}),
    ...(isClientOs(os)
      ? {
          clientOs: os,
          ...(isMobile && (os === "iOS" || os === "Android") ? { os } : {}),
        }
      : {}),
    ...(isClientDeviceType(deviceType) ? { clientDeviceType: deviceType } : {}),
    ...(surface === "web" && isClientWebDeployment(webDeployment) ? { webDeployment } : {}),
    ...(surface === "web" && browser !== "" && browser.length <= MAX_CLIENT_BROWSER_LENGTH
      ? { clientBrowser: browser }
      : {}),
    ...(hasOsMajorVersion ? { osMajorVersion, clientOsMajorVersion: osMajorVersion } : {}),
    ...(hasDeviceModel ? { deviceModel, clientDeviceModel: deviceModel } : {}),
    ...(isClientConnectionMethod(connectionMethod) ? { connectionMethod } : {}),
    ...(clientLabs.length > 0 ? { clientLabs } : {}),
  };
}

/**
 * Owners a connecting client reports: its hashed OpenConnect account and its
 * hashed device id. Only hashes are accepted, so a raw id never reaches analytics.
 */
function readClientOwners(
  request: HttpServerRequest.HttpServerRequest,
): ReadonlyArray<TelemetryOwner> {
  const url = requestUrl(request);
  if (Option.isNone(url)) {
    return [];
  }
  const params = url.value.searchParams;
  return (
    [
      ["connect", params.get("clientOwner")],
      ["device", params.get("clientDevice")],
    ] as const
  ).flatMap(([source, ownerId]) =>
    ownerId !== null && isTelemetryIdHash(ownerId) ? [{ source, ownerId }] : [],
  );
}

const enrichProjectShells = Effect.fn("ws.orchestrationV2.enrichProjectShells")(
  (projects: ReadonlyArray<OrchestrationProjectShell>) =>
    Effect.flatMap(ProjectEnrichmentService.ProjectEnrichmentService, (projectEnrichment) =>
      Effect.forEach(
        projects,
        (project) =>
          projectEnrichment.getAvailable(project.workspaceRoot).pipe(
            Effect.map((enrichment) => ({
              project: {
                ...project,
                repositoryIdentity: enrichment.repositoryIdentity,
              },
              repositoryIdentityResolved: enrichment.repositoryIdentityResolved,
            })),
          ),
        { concurrency: 16 },
      ).pipe(
        Effect.map((enriched) => ({
          projects: enriched.map((entry) => entry.project),
          resolvedRepositoryIdentityRoots: enriched
            .filter((entry) => entry.repositoryIdentityResolved)
            .map((entry) => entry.project.workspaceRoot),
        })),
      ),
    ),
);

export const subscribeOrchestrationV2Thread = Effect.fn("ws.orchestrationV2.subscribeThread")(
  function* (
    input: {
      readonly threadId: ThreadId;
      readonly afterSequence?: number;
      readonly requestCompletionMarker?: boolean;
      readonly acceptBoundedSnapshot?: boolean;
      readonly acceptDeferredWork?: boolean;
      readonly acceptDeferredTurns?: boolean;
      readonly acceptCompactTurnItems?: boolean;
      readonly acceptDedupedBodies?: boolean;
      readonly acceptCompactIds?: boolean;
      readonly compactWire?: boolean;
      readonly acceptTextDeltas?: boolean;
      readonly acceptCompactItemBodies?: boolean;
      readonly acceptPrunedOffWindowMessages?: boolean;
      readonly acceptHistoryGap?: boolean;
    },
    preloadAdapter?: ProviderRegistry.ProviderRegistry["Service"]["preloadAdapter"],
  ) {
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const v2 = input.compactWire === true;
    const requestCompletionMarker = input.requestCompletionMarker ?? v2;
    const acceptBoundedSnapshot = input.acceptBoundedSnapshot ?? v2;
    const acceptDeferredWork = input.acceptDeferredWork ?? v2;
    const acceptDeferredTurns = input.acceptDeferredTurns ?? v2;
    const acceptCompactTurnItems = input.acceptCompactTurnItems ?? v2;
    const dedupeBodies = input.acceptDedupedBodies ?? v2;
    const acceptCompactIds = input.acceptCompactIds ?? v2;
    const textDeltas = input.acceptTextDeltas ?? v2;
    const compactItemBodies = input.acceptCompactItemBodies ?? v2;
    const pruneOffWindowMessages =
      acceptBoundedSnapshot && (input.acceptPrunedOffWindowMessages ?? v2);
    const acceptHistoryGap = input.acceptHistoryGap ?? v2;
    // Replay, snapshot, and live tail share one encoder and deduper: each must see every delivered record.
    // Compact after delta encoding: a settling item's final chunk must match its full streamed text.
    const withLiveDedupe = <E, R>(stream: Stream.Stream<OrchestrationV2ThreadStreamItem, E, R>) => {
      const withDeltas = textDeltas ? withLiveTextDeltas(stream, { compactDeltas: v2 }) : stream;
      const compacted = compactItemBodies
        ? Stream.map(withDeltas, compactThreadStreamItemForWire)
        : withDeltas;
      return dedupeBodies
        ? Stream.suspend(() => Stream.map(compacted, makeLiveBodyDeduper()))
        : compacted;
    };
    const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;

    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.thread_id": input.threadId,
    });
    yield* threadManagement.ensureLegacyTranscript(input.threadId).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestrationV2GetThreadProjectionError({
            threadId: input.threadId,
            message: `Failed to hydrate migrated thread ${input.threadId}`,
            cause,
          }),
      ),
    );

    const eventStreamFrom = (afterSequence: number) =>
      threadManagement
        .streamStoredEventsFrom({
          threadId: input.threadId,
          afterSequence,
        })
        .pipe(
          Stream.map(threadStreamEventItem),
          coalesceThreadLiveStream,
          Stream.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed while streaming orchestration V2 thread ${input.threadId}`,
                cause,
              }),
          ),
        );

    const loadReplayThrough = (afterSequence: number, throughSequence: number) =>
      applicationEvents
        .readAgentEvents({
          threadId: input.threadId,
          afterSequence,
          throughSequence,
          limit: THREAD_RESUME_MAX_REPLAY_EVENTS + 1,
          // Downgrades can leave unknown rows; skip them and resume live from highWater so later events survive.
          skipUnknownEventTypes: true,
        })
        .pipe(
          Stream.map((stored) => ({
            kind: "event" as const,
            sequence: stored.sequence,
            event: projectDomainEventForWire(stored.event),
          })),
          Stream.runCollect,
          Effect.map((items) => Array.from(items)),
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed while replaying orchestration V2 thread ${input.threadId}`,
                cause,
              }),
          ),
        );

    // The marker shares the initial chunk, so RPC sends it without waiting for an Ack.
    const initialThenLive = (
      items: ReadonlyArray<OrchestrationV2ThreadStreamItem>,
      liveAfterSequence: number,
    ) =>
      rpcInitialItems(
        requestCompletionMarker ? [...items, { kind: "synchronized" as const }] : items,
      ).pipe(Stream.concat(eventStreamFrom(liveAfterSequence)), withLiveDedupe);

    const snapshotThenLive = Effect.fn("ws.orchestrationV2.threadSnapshotThenLive")(function* () {
      const useBoundedSnapshot = shouldUseBoundedThreadSnapshot(input);
      const snapshot = yield* (
        useBoundedSnapshot
          ? threadManagement.getThreadSnapshotWindow(input.threadId, {
              rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
              deferWork: acceptDeferredWork ? (acceptDeferredTurns ? "turn" : true) : false,
              pruneOffWindowMessages,
              detachPrompt: acceptHistoryGap,
              userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
            })
          : threadManagement.getThreadSnapshot(input.threadId)
      ).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestrationV2GetThreadProjectionError({
              threadId: input.threadId,
              message: `Failed to load orchestration V2 thread ${input.threadId}`,
              cause,
            }),
        ),
      );
      if (preloadAdapter)
        yield* preloadAdapter(snapshot.projection.thread.modelSelection.instanceId);
      const { snapshotSequence } = snapshot;
      const snapshotItem = useBoundedSnapshot
        ? buildBoundedThreadStreamSnapshot({
            ...snapshot,
            compactTurnItems: acceptCompactTurnItems,
            dedupeBodies,
            compactIds: acceptCompactIds,
            compactItemFields: v2,
            compactRecords: v2,
            compactItemBodies,
            pruneOffWindowMessages,
          })
        : (() => {
            const projection = projectThreadProjectionForWire(snapshot.projection, {
              compactItemBodies,
            });
            return {
              kind: "snapshot" as const,
              snapshotSequence,
              projection: dedupeBodies ? dedupeSnapshotBodies(projection) : projection,
            };
          })();
      return initialThenLive([snapshotItem], snapshotSequence);
    });

    // Subscribe before reading persisted events to retain concurrent publishes; clients dedupe overlap by sequence.
    if (input.afterSequence !== undefined) {
      const highWater = yield* applicationEvents.latestAgentSequence(input.threadId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestrationV2GetThreadProjectionError({
              threadId: input.threadId,
              message: `Failed to prepare orchestration V2 thread ${input.threadId} replay`,
              cause,
            }),
        ),
      );
      const prunedThrough = yield* applicationEvents.prunedThroughSequence.pipe(
        Effect.mapError(
          (cause) =>
            new OrchestrationV2GetThreadProjectionError({
              threadId: input.threadId,
              message: `Failed to prepare orchestration V2 thread ${input.threadId} replay`,
              cause,
            }),
        ),
      );
      // An idle thread's cursor sits at its own high-water: nothing was missed, so replay nothing.
      if (
        input.afterSequence > highWater ||
        (input.afterSequence < highWater && input.afterSequence < prunedThrough)
      ) {
        return yield* snapshotThenLive();
      }
      const stats = yield* applicationEvents
        .getAgentReplayStats({
          threadId: input.threadId,
          afterSequence: input.afterSequence,
          throughSequence: highWater,
          maxEvents: THREAD_RESUME_MAX_REPLAY_EVENTS,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed to measure orchestration V2 thread ${input.threadId} replay`,
                cause,
              }),
          ),
        );
      // Bound stored and projected payload bytes separately; neither bounds process memory.
      if (
        stats.eventCount > THREAD_RESUME_MAX_REPLAY_EVENTS ||
        !isThreadReplayRawPayloadSafe(stats.rawPayloadBytes)
      ) {
        return yield* snapshotThenLive();
      }
      if (stats.hasCreateEvent) {
        const shell = yield* threadManagement.getThreadShell(input.threadId).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetThreadProjectionError({
                threadId: input.threadId,
                message: `Failed to locate recreated orchestration V2 thread ${input.threadId}`,
                cause,
              }),
          ),
        );
        // Retained creation events may describe deleted threads; replace replay only if a snapshot exists.
        if (shell !== null) return yield* snapshotThenLive();
      }
      const replayed = yield* loadReplayThrough(input.afterSequence, highWater);
      // Pruning publishes its boundary before deleting, so a pass during the read shows up here.
      if (
        input.afterSequence < highWater &&
        input.afterSequence <
          (yield* applicationEvents.prunedThroughSequence.pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationV2GetThreadProjectionError({
                  threadId: input.threadId,
                  message: `Failed to prepare orchestration V2 thread ${input.threadId} replay`,
                  cause,
                }),
            ),
          ))
      ) {
        return yield* snapshotThenLive();
      }
      // A deleted thread reads as gone: its replay starts at the deletion.
      const deletion = replayed.findLastIndex((item) => item.event.type === "thread.deleted");
      const replay = coalesceLiveUpdatedEvents(
        deletion === -1 ? replayed : replayed.slice(deletion),
      );
      const plan = decideThreadResume({
        afterSequence: input.afterSequence,
        highWater,
        replayEventCount: replay.length,
        replayEncodedBytes: threadReplayEncodedBytes(replay),
      });
      if (plan.mode === "snapshot") {
        return yield* snapshotThenLive();
      }
      return initialThenLive(replay, highWater);
    }

    return yield* snapshotThenLive();
  },
);

// Subscribers receive the same committed object. Share the compact identity, so
// neither slow consumers nor reads waiting on SQLite keep transcript bodies alive.
const liveShellEvents = new WeakMap<ApplicationStoredEvent, ShellApplicationEvent>();
const projectLiveShellEvent = (stored: ApplicationStoredEvent) => {
  const existing = liveShellEvents.get(stored);
  if (existing) return existing;
  const compact = toShellApplicationEvent(stored);
  liveShellEvents.set(stored, compact);
  return compact;
};
type ShellRead = ReturnType<
  ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"]
>;
const shellReads = new WeakMap<
  Extract<ShellApplicationEvent, { event: unknown }>["event"],
  ShellRead
>();

export const subscribeOrchestrationV2Shell = Effect.fn("ws.orchestrationV2.subscribeShell")(
  function* (input: {
    readonly afterSequence?: number;
    readonly httpSnapshotFallback?: true;
    readonly knownProjectIdentities?: string;
    readonly requestCompletionMarker?: boolean;
    readonly omitIdleSubagents?: boolean;
    readonly omitOlderSettled?: boolean;
    readonly compactShell?: boolean;
    readonly compactIds?: boolean;
    readonly acceptShellDeltas?: boolean;
  }) {
    const sql = yield* SqlClient.SqlClient;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const projectService = yield* ProjectService.ProjectService;
    const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
    let subagentThreadIds = new Set<string>();
    const filterSubagentTranscript = (stored: ApplicationStoredEvent) =>
      shouldPublishShellApplicationEvent(stored, subagentThreadIds);

    const enrichmentChanges = yield* projectEnrichment.subscribeChanges;
    const loadProjectMetadataSnapshot = Effect.fn("ws.orchestrationV2.loadProjectMetadataSnapshot")(
      function* (snapshotSequence: number) {
        const enriched = yield* enrichProjectShells(yield* projects.listShells());
        return {
          snapshot: {
            schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
            snapshotSequence,
            projects: enriched.projects,
            threads: [],
            archivedThreads: [],
          } as OrchestrationV2ShellSnapshot,
          resolvedRepositoryIdentityRoots: enriched.resolvedRepositoryIdentityRoots,
        };
      },
    );
    const loadSnapshot = Effect.fn("ws.orchestrationV2.loadShellSnapshot")(function* () {
      const forSubscriber = yield* loadSubscriberShellSnapshot({
        sql,
        listShellIndex: threadManagement.listActiveShellIndex(),
        readThreads: (threadIds) =>
          threadManagement.readShellSnapshot({
            location: "active",
            ...(threadIds === undefined ? {} : { threadIds }),
          }),
        listProjects: projects.listShells(),
        latestSequence: applicationEvents.latestApplicationSequence,
        options: {
          omitIdleSubagents: input.omitIdleSubagents === true,
          omitOlderSettled: input.omitOlderSettled === true,
        },
      });
      subagentThreadIds = forSubscriber.subagentThreadIds;
      const enriched = yield* enrichProjectShells(forSubscriber.snapshot.projects);
      return {
        snapshot: {
          ...forSubscriber.snapshot,
          projects: enriched.projects,
        } as OrchestrationV2ShellSnapshot,
        resolvedRepositoryIdentityRoots: enriched.resolvedRepositoryIdentityRoots,
      };
    });
    const projectItem = Effect.fn("ws.orchestrationV2.projectShellItem")(function* (
      stored: Extract<ShellApplicationEvent, { readonly aggregateKind: "project" }>,
    ) {
      if (stored.type === "project.deleted") {
        return {
          kind: "project.removed" as const,
          sequence: stored.sequence,
          projectId: stored.aggregateId,
        };
      }
      const project = yield* projectService.getShell(stored.aggregateId);
      return Option.match(project, {
        onNone: () => ({
          kind: "project.removed" as const,
          sequence: stored.sequence,
          projectId: stored.aggregateId,
        }),
        onSome: (value) => ({
          kind: "project.updated" as const,
          sequence: stored.sequence,
          project: value,
        }),
      });
    });

    const projectShellItems = Effect.fn("ws.orchestrationV2.projectShellItems")(function* (
      events: ReadonlyArray<ShellApplicationEvent>,
    ) {
      const coalesced = coalesceShellApplicationEvents(events);
      const missing = coalesced.flatMap((stored) =>
        "event" in stored && !shellReads.has(stored.event) ? [stored.event] : [],
      );
      // Share work only for this exact commit. Each socket still filters and
      // coalesces independently, and a new commit gets its own read immediately.
      if (missing.length > 0) {
        const threadIds = missing.map(({ threadId }) => threadId);
        const readBatch = yield* Effect.cached(
          threadIds.length > 1
            ? threadManagement.getShellSnapshot({ threadIds }).pipe(
                Effect.map(
                  (batch) =>
                    new Map(
                      [...batch.threads, ...batch.archivedThreads].map(
                        (shell) => [shell.id, shell] as const,
                      ),
                    ),
                ),
                Effect.orElseSucceed(() => null),
              )
            : Effect.succeed(null),
        );
        for (const key of missing) {
          if (shellReads.has(key)) continue;
          const read = yield* Effect.cached(
            readBatch.pipe(
              Effect.flatMap((batch) =>
                batch === null
                  ? threadManagement.getThreadShell(key.threadId)
                  : Effect.succeed(batch.get(key.threadId) ?? null),
              ),
            ),
          );
          shellReads.set(key, read);
        }
      }
      return yield* Effect.forEach(
        coalesced,
        (stored) =>
          Effect.gen(function* () {
            if ("aggregateKind" in stored) {
              return yield* projectItem(stored);
            }
            const shell = yield* shellReads.get(stored.event)!;
            return shellStreamItemFromThreadShell({ stored, shell });
          }),
        { concurrency: 8 },
      );
    });

    const toShellStream = <E, R>(stream: Stream.Stream<ShellApplicationEvent, E, R>) =>
      stream.pipe(
        Stream.groupedWithin(SHELL_EVENT_BATCH_SIZE, Duration.millis(50)),
        Stream.mapEffect((events) => projectShellItems(Array.from(events))),
        Stream.flatMap(Stream.fromIterable),
      );

    const liveFrom = (afterSequence: number) =>
      bufferShellLiveStream(
        toShellStream(
          applicationEvents.streamProjectedApplicationEvents({
            afterSequence,
            project: projectLiveShellEvent,
            filter: filterSubagentTranscript,
          }),
        ),
      );

    const enrichmentRefreshes = Stream.fromSubscription(enrichmentChanges).pipe(
      Stream.filter((change) => change.repositoryIdentityResolved),
      Stream.groupedWithin(64, Duration.millis(25)),
      Stream.mapEffect((changes) =>
        Effect.gen(function* () {
          const identities = new Map(
            Array.from(changes, (change) => [
              change.workspaceRoot,
              change.enrichment.repositoryIdentity,
            ]),
          );
          const snapshotSequence = yield* applicationEvents.latestApplicationSequence;
          const changedProjects = (yield* projects.listShells({
            workspaceRoots: [...identities.keys()],
          })).map((project) => ({
            ...project,
            repositoryIdentity: identities.get(project.workspaceRoot) ?? null,
          }));
          return shellStreamItemFromEnrichmentRefresh({
            snapshot: {
              schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
              snapshotSequence,
              projects: changedProjects,
              threads: [],
              archivedThreads: [],
            } as OrchestrationV2ShellSnapshot,
            changes: Array.from(changes),
          });
        }),
      ),
    );

    // Subscribe before loading for racing enrichments; initial refresh covers pre-subscription completions and cold HTTP snapshots.
    const completionMarker = (throughSequence?: number) =>
      input.requestCompletionMarker === true
        ? Stream.make({
            kind: "synchronized" as const,
            ...(throughSequence === undefined ? {} : { throughSequence }),
          })
        : Stream.empty;
    const initialSnapshotItems = (loaded: {
      readonly snapshot: OrchestrationV2ShellSnapshot;
      readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
    }) =>
      rpcInitialItems(
        shellStreamItemsFromInitialSnapshot({
          snapshot: loaded.snapshot,
          resolvedRepositoryIdentityRoots: loaded.resolvedRepositoryIdentityRoots,
        }),
      );
    const initialEnrichmentItems = (loaded: {
      readonly snapshot: OrchestrationV2ShellSnapshot;
      readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
    }) =>
      rpcInitialItems(
        shellStreamItemsFromResumeSnapshot({
          snapshot: loaded.snapshot,
          resolvedRepositoryIdentityRoots: loaded.resolvedRepositoryIdentityRoots,
        }),
      );
    // Drain initial frames before merging enrichment with live events so marked refreshes cannot precede the initial frame.
    const completionThenLive = (
      afterSequence: number,
      replayed?: ReadonlyArray<ShellApplicationEvent>,
    ) => {
      // A verified replay advances the cursor even when every event was filtered out.
      const marker = completionMarker(replayed === undefined ? undefined : afterSequence);
      const live = liveFrom(afterSequence);
      if (!replayed?.length) return Stream.concat(marker, live);

      // Batch only the finite replay and its marker. Waiting for a live event would stall sync.
      const initial = Stream.concat(toShellStream(Stream.fromIterable(replayed)), marker);
      return Stream.concat(
        input.requestCompletionMarker === true && replayed.length <= SHELL_EVENT_BATCH_SIZE
          ? Stream.rechunk(initial, SHELL_EVENT_BATCH_SIZE + 1)
          : initial,
        live,
      );
    };

    const stream = yield* Effect.gen(function* () {
      if (input.afterSequence === undefined) {
        const loaded = yield* loadSnapshot();
        return composeShellStreamWithEnrichment({
          initial: initialSnapshotItems(loaded),
          tail: completionThenLive(loaded.snapshot.snapshotSequence),
          enrichment: enrichmentRefreshes,
        });
      }

      const snapshotRequired: Stream.Stream<OrchestrationV2ShellStreamItem> = Stream.make({
        kind: "snapshot-required",
      });
      const fromSnapshot =
        input.httpSnapshotFallback === true
          ? Effect.succeed(snapshotRequired)
          : Effect.gen(function* () {
              const loaded = yield* loadSnapshot();
              return composeShellStreamWithEnrichment({
                initial: initialSnapshotItems(loaded),
                tail: completionThenLive(loaded.snapshot.snapshotSequence),
                enrichment: enrichmentRefreshes,
              });
            });
      const resume = yield* planShellResume(
        applicationEvents,
        input.afterSequence,
        yield* applicationEvents.latestApplicationSequence,
      );
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.shell_resume": resume.kind,
        ...(resume.kind === "changes" && {
          "orchestration_v2.shell_resume_changes": resume.changes.length,
        }),
      });
      if (resume.kind === "snapshot") {
        return yield* fromSnapshot;
      }

      const highWater = resume.throughSequence;
      const projectMetadata = yield* Effect.forkChild(loadProjectMetadataSnapshot(highWater), {
        startImmediately: true,
      });
      subagentThreadIds = new Set(yield* threadManagement.listActiveSubagentThreadIds());
      let replayed: ReadonlyArray<ShellApplicationEvent> | undefined;
      if (input.afterSequence < highWater) {
        if (resume.kind === "changes") {
          replayed = shellReplayFromChanges(resume.changes, input.afterSequence, subagentThreadIds);
        } else {
          // Read before replying: the range is budgeted above, and a prune pass during the read
          // publishes its boundary first, so the recheck below catches deleted rows.
          const events = yield* applicationEvents
            .readApplicationEvents({
              afterSequence: input.afterSequence,
              throughSequence: highWater,
              // A row a newer build wrote (e.g. after a downgrade) must not fail every
              // resubscribe. The live tail resumes from highWater regardless.
              skipUnknownEventTypes: true,
            })
            .pipe(Stream.filter(filterSubagentTranscript), Stream.runCollect);
          if (input.afterSequence < (yield* applicationEvents.prunedThroughSequence)) {
            yield* Fiber.interrupt(projectMetadata);
            return yield* fromSnapshot;
          }
          replayed = events.map(toShellApplicationEvent);
        }
      }
      const loaded = yield* Fiber.join(projectMetadata);
      return composeShellStreamWithEnrichment({
        initial: initialEnrichmentItems({
          snapshot: loaded.snapshot,
          resolvedRepositoryIdentityRoots: resumeIdentityRoots({
            projects: loaded.snapshot.projects,
            resolvedRepositoryIdentityRoots: loaded.resolvedRepositoryIdentityRoots,
            knownProjectIdentities: input.knownProjectIdentities,
          }),
        }),
        tail: completionThenLive(highWater, replayed),
        enrichment: enrichmentRefreshes,
      });
    }).pipe(
      Effect.mapError(
        (cause) =>
          new OrchestrationV2GetShellSnapshotError({
            message: "Failed to prepare the application shell stream",
            cause,
          }),
      ),
    );

    // Trimmed snapshots leave out chains that a child waking later needs again.
    const guarded =
      input.omitIdleSubagents === true || input.omitOlderSettled === true
        ? stream.pipe(
            guardShellChains(
              loadSnapshot().pipe(
                Effect.map((loaded) => loaded.snapshot),
                Effect.provideService(
                  ProjectEnrichmentService.ProjectEnrichmentService,
                  projectEnrichment,
                ),
              ),
            ),
          )
        : stream;
    const deduped = (
      input.acceptShellDeltas === true ? guarded : skipUnchangedThreadShells(guarded)
    ).pipe(dedupeShellEnrichment);
    return applyShellStreamWireOptions(deduped, {
      compactShell: input.compactShell === true,
      compactIds: input.compactIds === true,
      acceptShellDeltas: input.acceptShellDeltas === true,
    }).pipe(
      Stream.mapError(
        (cause) =>
          new OrchestrationV2GetShellSnapshotError({
            message: "Failed while streaming the application shell",
            cause,
          }),
      ),
    );
  },
);

// A project's layout command is its owner's code: only a session that may already run
// commands on the host has it run from a worktree request.
export const projectCommandsForScopes = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
): TaskFolders.ProjectCommands =>
  scopes.includes(AuthOrchestrationOperateScope) || scopes.includes(AuthTerminalOperateScope)
    ? "permitted"
    : "request-not-permitted";

export const resolveSearchThreadInput = Effect.fn("ws.orchestrationV2.resolveSearchThreadInput")(
  function* (input: OrchestrationV2SearchThreadInput) {
    if (input.skills !== undefined) return input;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const projectService = yield* ProjectService.ProjectService;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const records = yield* threadManagement
      .getThreadRecords(input.threadId, [])
      .pipe(Effect.option);
    if (Option.isNone(records)) return input;
    const thread = records.value.thread;
    const cwd =
      thread.worktreePath ??
      Option.match(
        yield* projectService
          .getById(thread.projectId)
          .pipe(Effect.orElseSucceed(() => Option.none())),
        {
          onNone: () => null,
          onSome: (project) => project.workspaceRoot,
        },
      );
    const providers = yield* providerRegistry.getProviders;
    const targetInstanceId = input.providerInstanceId ?? thread.providerInstanceId;
    const provider = providers.find((candidate) => candidate.instanceId === targetInstanceId);
    if (provider === undefined) return input;
    const rawSkills =
      (cwd === null
        ? undefined
        : provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd)?.skills) ??
      provider.skills;
    const skills = rawSkills.slice(0, 1_000).map((skill) => ({
      name: skill.name.slice(0, 200),
      ...(skill.displayName === undefined ? {} : { displayName: skill.displayName.slice(0, 200) }),
    }));
    return { ...input, skills };
  },
);

export const refreshGitStatus = (
  vcsStatusBroadcaster: Pick<VcsStatusBroadcaster.VcsStatusBroadcaster["Service"], "refreshStatus">,
  cwd: string,
) =>
  vcsStatusBroadcaster
    .refreshStatus(cwd)
    .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid);

const captureBeforeCheckout = (operation: string, cwd: string) =>
  Effect.context<Effect.Services<ReturnType<typeof assertCheckoutIdle>>>().pipe(
    Effect.map((services) => assertCheckoutIdle(operation, cwd).pipe(Effect.provide(services))),
  );

export const runGitStackedActionStream = (
  input: GitRunStackedActionInput,
  deps: {
    readonly gitWorkflow: Pick<
      GitWorkflowService.GitWorkflowService["Service"],
      "runStackedAction"
    >;
    readonly refreshStatus: (cwd: string) => Effect.Effect<void>;
    readonly beforeCheckout: Effect.Effect<void, GitManagerServiceError>;
    readonly onSuccess: (result: GitRunStackedActionResult) => Effect.Effect<void>;
  },
) =>
  Stream.callback<GitActionProgressEvent, GitManagerServiceError>((queue) =>
    deps.gitWorkflow
      .runStackedAction(input, {
        actionId: input.actionId,
        progressReporter: {
          publish: (event) => Queue.offer(queue, event).pipe(Effect.asVoid),
        },
        // Checked once the branch name is ready: preparing it can take a while.
        beforeCheckout: deps.beforeCheckout,
      })
      .pipe(
        Effect.tap(deps.onSuccess),
        // A branch or commit can land before a later step fails or the client stops the stream.
        Effect.ensuring(deps.refreshStatus(input.cwd)),
        Effect.andThen(Queue.end(queue)),
      ),
  );

export const layerServerConfigWsRpc = (options: {
  readonly currentSession: EnvironmentAuth.AuthenticatedSession;
  readonly settingsClient: ServerSettings.SettingsClient;
  /** A direct connection can upload files above the usual limit. */
  readonly directFileAttachments?: ExecutionEnvironmentCapabilities["fileAttachments"] | undefined;
}) =>
  ServerConfigWsRpcGroup.toLayer(
    Effect.gen(function* () {
      const { currentSession, settingsClient, directFileAttachments } = options;
      const checkpointStore = yield* CheckpointStore.CheckpointStore;
      const connectionScope = yield* Effect.scope;
      const keybindings = yield* Keybindings.Keybindings;
      const featureFlags = yield* FeatureFlags.FeatureFlags;
      const environmentTheme = yield* EnvironmentTheme.EnvironmentThemeService;
      const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
      const remoteOpenTargets = yield* RemoteOpenTargets.RemoteOpenTargets;
      const directEndpoints = yield* DirectEndpoints.DirectEndpoints;
      const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
      const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
      const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const config = yield* ServerConfig.ServerConfig;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const hostEnvironment = yield* HostProcess.Environment;
      const analytics = yield* AnalyticsService.AnalyticsService;
      // Relay tracing has additional OTel switches that the client cannot read.
      const telemetryObservability = (telemetry: ServerTelemetryStatus) => ({
        telemetry,
        relayTracingAllowed: RelayTracing.allowedFor(
          hostEnvironment,
          serverSettings.managedPolicy,
          telemetry.configuredTier,
        ),
      });
      const secretResolver = yield* SecretResolver.SecretResolver;
      const projectService = yield* ProjectService.ProjectService;
      const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
      // Provider probes run in the scanned folder and load its config, so clients name only known workspaces.
      const knownWorkspaceScanDirectory = (cwd: string) =>
        knownWorkspaces
          .containsPath(cwd)
          .pipe(
            Effect.flatMap((known) =>
              known
                ? Effect.asSome(projectService.workspaceScanDirectory(cwd))
                : Effect.succeedNone,
            ),
          );
      const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
      const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const eventLoopMonitor = yield* EventLoopMonitor.EventLoopMonitor;
      const hostResources = yield* HostResources.HostResources;
      const deviceHostContext =
        yield* Effect.context<Effect.Services<ReturnType<typeof remoteSshDeviceHosts>>>();
      const canManageProviders = currentSession.scopes.includes(AuthProvidersManageScope);
      const withMcpFailures = (
        providers: ReadonlyArray<ServerProvider>,
        failures: Effect.Success<typeof mcpSessions.startupFailures>,
      ) =>
        failures.length === 0
          ? providers
          : providers.map((provider) => {
              const mcpStartupFailures = failures.flatMap(({ instanceId, ...failure }) =>
                instanceId === provider.instanceId ? [failure] : [],
              );
              return mcpStartupFailures.length === 0
                ? provider
                : { ...provider, mcpStartupFailures };
            });
      const inferenceServers = yield* InferenceServerRegistry.InferenceServerRegistry;

      const loadServerConfig = Effect.fn("ws.loadServerConfig")(function* (loadOptions: {
        readonly usageLimitsCommand: boolean;
        readonly workspaceSnapshotsOnDemand: boolean;
        readonly deferOpenDiscovery: boolean;
        readonly omitKeybindings?: boolean;
        readonly catalogsPerCwd?: ReadonlySet<string>;
        readonly catalogDigests?: boolean;
        readonly directEndpoints?: Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
      }) {
        const {
          keybindingsConfig,
          currentProviders,
          currentSettings,
          environment,
          auth,
          scratchWorkspaceRoot,
          lastEventLoopStall,
        } = yield* Effect.all(
          {
            keybindingsConfig: loadOptions.omitKeybindings
              ? Effect.succeed({ keybindings: [], issues: [] })
              : keybindings.loadConfigState,
            currentProviders: canManageProviders
              ? Effect.zipWith(
                  providerRegistry.getProviders,
                  mcpSessions.startupFailures,
                  withMcpFailures,
                )
              : providerRegistry.getProviders,
            currentSettings: serverSettings.getSettings,
            environment: serverEnvironment.getDescriptor,
            auth: serverAuth.getDescriptor(),
            scratchWorkspaceRoot: managedFolders.scratchRoot,
            lastEventLoopStall: eventLoopMonitor.latestNoticeableStall,
          },
          { concurrency: "unbounded" },
        );
        const commandProviders = loadOptions.usageLimitsCommand
          ? withUsageLimitsCommands(currentProviders, yield* usageLimitSources.current)
          : currentProviders;
        const providers = loadOptions.workspaceSnapshotsOnDemand
          ? withoutWorkspaceSnapshots(
              commandProviders,
              loadOptions.catalogsPerCwd,
              loadOptions.catalogDigests,
            )
          : commandProviders;
        const settings = ServerSettings.redactServerSettingsForClient(
          currentSettings,
          settingsClient,
        );
        const discovery = yield* resolveOpenDiscoveryForConfig({
          editors: loadOptions.deferOpenDiscovery
            ? Effect.succeed([])
            : externalLauncher.resolveAvailableEditors(),
          fileManagerRevealKind: externalLauncher.resolveFileManagerRevealKind(),
          remoteOpenTargets: loadOptions.deferOpenDiscovery
            ? Effect.succeed([])
            : remoteOpenTargets.resolveTargets(),
          directEndpoints:
            loadOptions.directEndpoints ??
            (loadOptions.deferOpenDiscovery
              ? directEndpoints.resolveAvailable()
              : directEndpoints.resolve()),
        });

        return {
          environment:
            directFileAttachments && environment.capabilities.fileAttachments !== undefined
              ? {
                  ...environment,
                  capabilities: {
                    ...environment.capabilities,
                    fileAttachments: directFileAttachments,
                  },
                }
              : environment,
          auth,
          cwd: config.cwd,
          hostname: yield* HostProcess.Hostname,
          homeDirectory: yield* HostProcess.HomeDirectory,
          keybindingsConfigPath: config.keybindingsConfigPath,
          keybindings: keybindingsConfig.keybindings,
          issues: keybindingsConfig.issues,
          providers,
          inferenceServers: yield* inferenceServers.current,
          ...discovery,
          observability: {
            logsDirectoryPath: config.logsDir,
            localTracingEnabled: true,
            browserTraceUpload: {
              gzip: true,
              sampleRoutineSpans:
                config.otlpTracesUrl === undefined && ServerConfig.sampleRoutineSpans(config),
            },
            ...(config.otlpTracesUrl !== undefined
              ? {
                  otlpTracesUrl: HttpObservability.redactConfiguredUrl(config.otlpTracesUrl),
                  otlpTracesSource: config.otlpTracesSource,
                  otlpTracesVariable: config.otlpTracesVariable,
                }
              : {}),
            otlpTracesEnabled: config.otlpTracesUrl !== undefined,
            ...(config.otlpMetricsUrl !== undefined
              ? {
                  otlpMetricsUrl: HttpObservability.redactConfiguredUrl(config.otlpMetricsUrl),
                  otlpMetricsSource: config.otlpMetricsSource,
                  otlpMetricsVariable: config.otlpMetricsVariable,
                }
              : {}),
            otlpMetricsEnabled: config.otlpMetricsUrl !== undefined,
            ...(config.otlpLogsUrl !== undefined
              ? {
                  otlpLogsUrl: HttpObservability.redactConfiguredUrl(config.otlpLogsUrl),
                  otlpLogsSource: config.otlpLogsSource,
                  otlpLogsVariable: config.otlpLogsVariable,
                }
              : {}),
            otlpLogsEnabled: config.otlpLogsUrl !== undefined,
            ...telemetryObservability(yield* analytics.status),
          },
          settings,
          ...(serverSettings.managedPolicy === undefined
            ? {}
            : { managedPolicy: serverSettings.managedPolicy }),
          shellResumeCompletionMarker: true,
          shellThreadFamilies: true,
          threadLinkMetadata: true,
          shellOlderSettled: true,
          archivedThreadSearch: true,
          threadResumeCompletionMarker: true,
          threadSnapshotPagination: true,
          threadFind: true,
          threadFindProgressive: true,
          bots: true,
          threadFindServerSkills: true,
          secretProviderSettings: true,
          secretReferences: true,
          secretRequestReferences: true,
          pastedSecretFiles: true,
          pastedSecretReferences: true,
          featureFlags: {
            secretProviders: featureFlags.secretProviders,
          },
          ...Option.match(scratchWorkspaceRoot, {
            onNone: () => ({}),
            onSome: (root) => ({ scratchWorkspaceRoot: root }),
          }),
          newProjectsRoot: managedFolders.namedProjectsRoot,
          ...(lastEventLoopStall === undefined ? {} : { lastEventLoopStall }),
          serverTime: DateTime.formatIso(yield* DateTime.now),
        };
      });

      return ServerConfigWsRpcGroup.of({
        [WS_METHODS.serverGetConfig]: (_input) =>
          loadServerConfig({
            usageLimitsCommand: false,
            workspaceSnapshotsOnDemand: false,
            deferOpenDiscovery: false,
          }),
        [WS_METHODS.serverGetSettings]: (_input) =>
          Effect.map(serverSettings.getSettings, (settings) =>
            ServerSettings.redactServerSettingsForClient(settings, settingsClient),
          ),
        [WS_METHODS.serverSetTelemetryTier]: (input) => analytics.setTier(input),
        [WS_METHODS.serverUpdateSettings]:
          /* Request instrumentation already owns the span; keep this helper in that context. */
          Effect.fnUntraced(function* ({
            patch,
            providerInstanceMutation,
            sparseResult,
            settingsDefaultsDigest,
          }) {
            const deviceHosts = patch.deviceHosts
              ? yield* remoteSshDeviceHosts(patch.deviceHosts).pipe(
                  Effect.provide(deviceHostContext),
                )
              : undefined;
            const nextPatch = { ...patch, ...(deviceHosts ? { deviceHosts } : {}) };
            const settings = yield* providerInstanceMutation === undefined
              ? serverSettings.updateSettings(nextPatch)
              : serverSettings.updateProviderInstance(providerInstanceMutation, nextPatch);
            const redacted = ServerSettings.redactServerSettingsForClient(settings, settingsClient);
            return sparseResult === true &&
              settingsDefaultsDigest === SERVER_SETTINGS_DEFAULTS_DIGEST
              ? { ...redacted, sparseWire: true as const }
              : redacted;
          }),
        [WS_METHODS.serverUpsertKeybinding]:
          /* Request instrumentation already owns the span; keep this helper in that context. */
          Effect.fnUntraced(function* (rule) {
            return compactKeybindingsResult(yield* keybindings.upsertKeybindingRule(rule), rule);
          }),
        [WS_METHODS.serverRemoveKeybinding]:
          /* Request instrumentation already owns the span; keep this helper in that context. */
          Effect.fnUntraced(function* (rule) {
            return compactKeybindingsResult(yield* keybindings.removeKeybindingRule(rule), rule);
          }),
        [WS_METHODS.serverRefreshProviders]:
          /* Request instrumentation already owns the span; keep this helper in that context. */
          Effect.fnUntraced(function* (input) {
            if (input.modelCatalogOnly === true) {
              yield* providerRegistry.refreshModelCatalog;
              return { providers: [] };
            }
            if (input.limitsOnly === true) {
              yield* Effect.all(
                [
                  input.instanceId === undefined ? usageLimitSources.refresh : Effect.void,
                  providerRegistry.refreshUsageLimits(input.instanceId, {
                    fresh: input.fresh === true,
                  }),
                ],
                { concurrency: "unbounded", discard: true },
              );
              return { providers: [] };
            }
            if (input.refreshModels) {
              yield* providerRegistry.invalidateModelCaches({
                instanceId: input.instanceId,
                cwd: input.cwd,
                fresh: input.fresh,
              });
            }
            if (input.reloadSecrets === true && input.instanceId === undefined) {
              yield* invalidateSettingsSecrets(secretResolver, serverSettings.getSettings);
            }
            // Composers refresh the workspace on open and while typing. Never block skill
            // discovery or accept a read-only session as intent to start a turn.
            if (
              input.workspaceSnapshotsOnDemand &&
              input.cwd &&
              input.instanceId &&
              !input.fresh &&
              currentSession.scopes.includes(AuthOrchestrationOperateScope)
            ) {
              yield* Effect.forkIn(
                checkpointStore.prepareProjectCheckpoint(input.cwd),
                connectionScope,
              );
            }
            // Await refresh; RPC scope closure would interrupt a fork before the hub answered.
            if (input.instanceId === undefined) {
              yield* usageLimitSources.refresh;
            }
            const { cwd, instanceId } = input;
            let providers = yield* cwd !== undefined && instanceId !== undefined
              ? knownWorkspaceScanDirectory(cwd).pipe(
                  Effect.flatMap(
                    Option.match({
                      onNone: () =>
                        Effect.fail(
                          new ProviderSetupError({
                            instanceId,
                            operation: "workspace-scan",
                            detail: "Only a project, worktree or tracked folder can be scanned.",
                          }),
                        ),
                      onSome: (scanCwd) =>
                        providerRegistry.refreshWorkspaceSnapshot({
                          instanceId,
                          cwd,
                          scanCwd,
                          fresh: input.fresh === true,
                        }),
                    }),
                  ),
                )
              : input.reloadSecrets === true
                ? providerRegistry.reloadSecretsAndRefresh(input.instanceId)
                : input.instanceId !== undefined
                  ? providerRegistry.refreshInstance(input.instanceId)
                  : providerRegistry.refresh();
            if (input.refreshModels) {
              const instances = yield* providerInstances.listInstances;
              for (const instance of instances) {
                if (
                  !instance.refreshModels ||
                  (input.instanceId !== undefined && input.instanceId !== instance.instanceId) ||
                  !providers.some(
                    (provider) =>
                      provider.instanceId === instance.instanceId &&
                      provider.enabled &&
                      provider.installed,
                  )
                )
                  continue;
                yield* instance.refreshModels().pipe(
                  Effect.mapError(
                    (error) =>
                      new ProviderSetupError({
                        instanceId: instance.instanceId,
                        operation: "refresh-models",
                        detail: error.detail,
                      }),
                  ),
                );
                providers = yield* providerRegistry.refreshInstance(instance.instanceId);
              }
            }
            if (input.omitProviders === true && (instanceId === undefined || cwd === undefined)) {
              return { providers: [] };
            }
            if (input.workspaceSnapshotsOnDemand !== true) return { providers };
            const commandProviders =
              input.usageLimitsCommand === true
                ? withUsageLimitsCommands(providers, yield* usageLimitSources.current)
                : providers;
            if (instanceId === undefined || cwd === undefined) {
              return { providers: withoutWorkspaceSnapshots(commandProviders) };
            }
            const catalogOnDemand =
              input.providerCatalogsOnDemand === true &&
              (yield* providerInstances.getInstance(instanceId))?.snapshotForCwd !== undefined;
            return {
              providers: commandProviders
                .filter((provider) => provider.instanceId === instanceId)
                .map((provider) => {
                  const catalog =
                    catalogOnDemand && input.machineCatalog === true
                      ? machineCatalogNames(provider)
                      : undefined;
                  return {
                    ...provider,
                    // Callers read only the cwd snapshot; the config stream carries the rest.
                    models: [],
                    slashCommands: catalog?.slashCommands ?? [],
                    skills: catalog?.skills ?? [],
                    ...(catalog === undefined
                      ? {}
                      : { catalogDigest: machineCatalogDigest(provider) }),
                    workspaceSnapshots: workspaceSnapshotOrCatalog(provider, cwd, catalogOnDemand),
                  };
                }),
            };
          }),
        [WS_METHODS.subscribeServerConfig]: (input) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const omitKeybindings = input.omitKeybindings === true;
              const keybindingsOverridesOnly =
                !omitKeybindings &&
                input.keybindingsOverridesOnly === true &&
                input.keybindingsDefaultsDigest === KEYBINDINGS_DEFAULTS_DIGEST;
              const modelCapabilityProfiles = input.modelCapabilityProfiles === true;
              const sparseSettings =
                input.sparseSettings === true &&
                input.settingsDefaultsDigest === SERVER_SETTINGS_DEFAULTS_DIGEST;
              const usageLimitsCommand = input.usageLimitsCommand === true;
              const workspaceSnapshotsOnDemand = input.workspaceSnapshotsOnDemand === true;
              // Only providers that can scan a cwd answer the client's on-demand catalog fetch.
              // Read per update, since a replaced instance can change that.
              const currentCatalogsPerCwd =
                workspaceSnapshotsOnDemand && input.providerCatalogsOnDemand === true
                  ? providerInstances.listInstances.pipe(
                      Effect.map(
                        (instances) =>
                          new Set(
                            instances
                              .filter((instance) => instance.snapshotForCwd !== undefined)
                              .map((instance) => instance.instanceId),
                          ),
                      ),
                    )
                  : Effect.succeed(new Set<string>());
              const catalogDigests = input.providerCatalogDigests === true;
              // Buffer changes through discovery and the initial snapshot's send.
              const keybindingsChanges = omitKeybindings
                ? Stream.empty
                : yield* keybindings.subscribeChanges;
              const settingsChanges = yield* serverSettings.subscribeChanges;
              const remoteTargets = yield* Effect.forkScoped(remoteOpenTargets.resolveTargets(), {
                startImmediately: true,
              });
              const directDiscovery = yield* DirectEndpoints.startDiscovery(directEndpoints);
              const editorResult = yield* externalLauncher.resolveAvailableEditors().pipe(
                Effect.flatMap((editors) =>
                  resolveEditorConfig(editors, externalLauncher.resolveFileManagerRevealKind()),
                ),
                Effect.forkScoped({ startImmediately: true }),
              );
              const serverConfig = yield* loadServerConfig({
                usageLimitsCommand,
                workspaceSnapshotsOnDemand,
                deferOpenDiscovery: true,
                omitKeybindings,
                catalogsPerCwd: yield* currentCatalogsPerCwd,
                catalogDigests,
                directEndpoints: directDiscovery.initial,
              });
              const keybindingsUpdates = keybindingsChanges.pipe(
                Stream.map((event) => ({
                  version: 1 as const,
                  type: "keybindingsUpdated" as const,
                  payload: {
                    keybindings: event.keybindings,
                    issues: event.issues,
                  },
                })),
              );
              const providerStatuses = Stream.zipLatestWith(
                // Seed the changes-only stream so early source refreshes pair with current providers.
                Stream.concat(
                  Stream.fromEffect(providerRegistry.getProviders),
                  providerRegistry.streamChanges,
                ),
                usageLimitSources.streamChanges.pipe(
                  Stream.changesWith(
                    usageLimitsCommand ? sameUsageLimitCommandCoverage : () => true,
                  ),
                ),
                (providers, sources) =>
                  usageLimitsCommand ? withUsageLimitsCommands(providers, sources) : providers,
              ).pipe(
                (updates) =>
                  canManageProviders
                    ? Stream.zipLatestWith(
                        updates,
                        mcpSessions.startupFailureChanges,
                        withMcpFailures,
                      )
                    : updates,
                // Stripped before the de-dupe below, so snapshot-only changes send nothing.
                Stream.mapEffect((commandProviders) =>
                  workspaceSnapshotsOnDemand
                    ? currentCatalogsPerCwd.pipe(
                        Effect.map((catalogsPerCwd) =>
                          withoutWorkspaceSnapshots(
                            commandProviders,
                            catalogsPerCwd,
                            catalogDigests,
                          ),
                        ),
                      )
                    : Effect.succeed(commandProviders),
                ),
                (providerUpdates) =>
                  Stream.zipLatestWith(
                    providerUpdates,
                    inferenceServers.streamChanges,
                    (providers, servers) => ({ providers, inferenceServers: servers }),
                  ),
                // Compare initial paired values with the snapshot; blindly dropping them loses changes between snapshot and subscription.
                (updates) =>
                  Stream.concat(
                    rpcInitialItems([
                      {
                        providers: serverConfig.providers,
                        inferenceServers: serverConfig.inferenceServers ?? [],
                      },
                    ]),
                    updates,
                  ),
                Stream.changesWith((previous, next) => sameJsonValue(previous, next)),
                Stream.drop(1),
                Stream.map((payload) => ({
                  version: 1 as const,
                  type: "providerStatuses" as const,
                  payload,
                })),
                Stream.debounce(Duration.millis(PROVIDER_STATUS_DEBOUNCE_MS)),
              );
              // Gate capability-specific events; older clients reject them and lose their config subscription.
              const environmentThemeUpdates =
                input.environmentThemes === true
                  ? environmentTheme.streamChanges.pipe(
                      Stream.map((themes) => ({
                        version: 1 as const,
                        type: "environmentThemesUpdated" as const,
                        payload: { themes },
                      })),
                    )
                  : Stream.empty;
              const usageLimitSourceUpdates =
                input.usageLimitSources === true
                  ? usageLimitSources.streamChanges.pipe(
                      Stream.map((sources) => ({
                        version: 1 as const,
                        type: "usageLimitSourcesUpdated" as const,
                        payload: { sources },
                      })),
                    )
                  : Stream.empty;
              const hostPressureUpdates =
                input.hostPressure === true
                  ? hostResources.pressure.pipe(
                      Stream.map((payload) => ({
                        version: 1 as const,
                        type: "hostPressureUpdated" as const,
                        payload,
                      })),
                    )
                  : Stream.empty;
              // A telemetry status change rides on a settings push, so every client version
              // reads it. The stream starts with the current status, compared with the snapshot
              // above: a change between the two, such as a shell that answered, is not lost.
              const snapshotObservability = telemetryObservability(
                serverConfig.observability.telemetry,
              );
              // Seeded from the snapshot this subscription sent first, so it always has a value.
              const lastSettings = yield* Ref.make(serverConfig.settings);
              const telemetryUpdates = analytics.statusChanges.pipe(
                Stream.map(telemetryObservability),
                Stream.dropWhile((extra) => Equal.equals(extra, snapshotObservability)),
                // A status change still reaches the client when the settings read fails: it goes
                // out with the last settings this subscription saw.
                Stream.mapEffect((extra) =>
                  serverSettings.getSettings.pipe(
                    Effect.tap((settings) => Ref.set(lastSettings, settings)),
                    Effect.catch(() => Ref.get(lastSettings)),
                    Effect.map((settings) => ({ settings, extra })),
                  ),
                ),
              );
              const settingsUpdates = Stream.merge(
                settingsChanges.pipe(
                  Stream.tap((settings) => Ref.set(lastSettings, settings)),
                  Stream.map((settings) => ({ settings, extra: {} })),
                ),
                telemetryUpdates,
              ).pipe(
                Stream.map(({ settings, extra }) => ({
                  version: 1 as const,
                  type: "settingsUpdated" as const,
                  payload: {
                    settings: ServerSettings.redactServerSettingsForClient(
                      settings,
                      settingsClient,
                    ),
                    ...extra,
                  },
                })),
              );

              const liveUpdates = Stream.merge(
                keybindingsUpdates,
                Stream.merge(
                  providerStatuses,
                  Stream.merge(
                    settingsUpdates,
                    Stream.merge(
                      environmentThemeUpdates,
                      Stream.merge(usageLimitSourceUpdates, hostPressureUpdates),
                    ),
                  ),
                ),
              );

              const editors = editorResult.pollUnsafe();
              const remoteResult = remoteTargets.pollUnsafe();
              const initialConfig = {
                ...serverConfig,
                ...(editors?._tag === "Success" ? editors.value : {}),
                ...(remoteResult?._tag === "Success"
                  ? { remoteOpenTargets: remoteResult.value }
                  : {}),
              };
              const updates = withLateConfigDiscovery(
                initialConfig,
                liveUpdates,
                {
                  // The snapshot may hold stale editors or targets from an expired cache; deliver its refresh.
                  resolveAvailableEditors: () => externalLauncher.resolveSettledAvailableEditors(),
                  resolveFileManagerRevealKind: () =>
                    externalLauncher.resolveSettledFileManagerRevealKind(),
                },
                { resolveTargets: () => remoteOpenTargets.resolveSettledTargets() },
                { resolve: () => directDiscovery.settled },
                serverEnvironment.getDescriptor.pipe(Effect.map((descriptor) => descriptor.label)),
                managedFolders.settledScratchRoot,
                { discoveryDeltas: input.discoveryDeltas === true },
              );
              const knownConfigMatched =
                input.knownConfigDigest !== undefined &&
                input.knownConfigDigest === serverConfigSnapshotDigest(initialConfig);
              const initialEvent: ServerConfigStreamEvent = knownConfigMatched
                ? serverConfigSnapshotUnchangedEvent(initialConfig)
                : { version: 1 as const, type: "snapshot" as const, config: initialConfig };
              const events = Stream.concat(
                rpcInitialItems([initialEvent]),
                input.providerStatusDeltas === true || input.checkStampDeltas === true
                  ? updates.pipe(
                      withConfigDeltas(
                        initialConfig.providers,
                        initialConfig.inferenceServers ?? [],
                        {
                          providerStatusDeltas: input.providerStatusDeltas === true,
                          checkStampDeltas: input.checkStampDeltas === true,
                        },
                      ),
                    )
                  : updates,
              );
              return keybindingsOverridesOnly || modelCapabilityProfiles || sparseSettings
                ? events.pipe(
                    withCompactServerConfigStream({
                      keybindingsOverridesOnly,
                      modelCapabilityProfiles,
                      sparseSettings,
                      ...(knownConfigMatched ? { initialSettings: initialConfig.settings } : {}),
                    }),
                  )
                : events;
            }),
          ),
        [WS_METHODS.serverGetProviderRuntimeModeLimits]: Effect.fnUntraced(function* (input) {
          const scanCwd = yield* knownWorkspaceScanDirectory(input.cwd);
          // No limits is the reply's "no known reason", so an unknown folder reads like one.
          return {
            limits: Option.isNone(scanCwd)
              ? []
              : yield* providerRegistry.runtimeModeLimits({
                  instanceId: input.instanceId,
                  scanCwd: scanCwd.value,
                }),
          };
        }),
      });
    }),
  );

export const layerServerLifecycleAndTelemetryWsRpc = (currentSessionId: AuthSessionId) =>
  ServerLifecycleAndTelemetryWsRpcGroup.toLayer(
    Effect.gen(function* () {
      const analytics = yield* AnalyticsService.AnalyticsService;
      const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
      const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
      const resourceTelemetry = yield* ResourceTelemetry.ResourceTelemetry;
      const rpcClientIds = yield* Ref.make(new Set<RpcClientId>());
      yield* Effect.addFinalizer(() =>
        Ref.get(rpcClientIds).pipe(
          Effect.flatMap((clientIds) =>
            Effect.forEach(
              clientIds,
              (clientId) => backgroundPolicy.removeRpcClient(currentSessionId, clientId),
              { discard: true },
            ),
          ),
          Effect.ignore,
        ),
      );
      return ServerLifecycleAndTelemetryWsRpcGroup.of({
        [WS_METHODS.serverReportClientError]: (input) => analytics.recordError(input),
        [WS_METHODS.serverProbe]: (_input) =>
          Effect.map(DateTime.now, (now) => ({ serverTime: DateTime.formatIso(now) })),
        [WS_METHODS.serverGetResourceTelemetryHistory]: (input) =>
          resourceTelemetry.readHistory(input),
        [WS_METHODS.serverRetryResourceTelemetry]: (_input) => resourceTelemetry.retry,
        [WS_METHODS.serverReportClientActivity]: (input, metadata) =>
          Ref.update(rpcClientIds, (clientIds) => {
            const next = new Set(clientIds);
            next.add(RpcClientId.make(metadata.client.id));
            return next;
          }).pipe(
            Effect.andThen(
              backgroundPolicy.reportClientActivity(
                currentSessionId,
                RpcClientId.make(metadata.client.id),
                input,
              ),
            ),
          ),
        [WS_METHODS.subscribeServerLifecycle]: (_input) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const liveBuffer = yield* Queue.unbounded<ServerLifecycleStreamEvent>();
              yield* Effect.forkScoped(
                lifecycleEvents.stream.pipe(
                  Stream.runForEach((event) => Queue.offer(liveBuffer, event)),
                ),
                { startImmediately: true },
              );
              const snapshot = yield* lifecycleEvents.snapshot;
              const snapshotEvents = Array.from(snapshot.events).toSorted(
                (left, right) => left.sequence - right.sequence,
              );
              const liveEvents = Stream.fromQueue(liveBuffer).pipe(
                Stream.filter((event) => event.sequence > snapshot.sequence),
              );
              return Stream.concat(rpcInitialItems(snapshotEvents), liveEvents);
            }),
          ),
        [WS_METHODS.subscribeResourceTelemetry]: (_input) =>
          Stream.unwrap(
            Effect.map(resourceTelemetry.subscribe, ({ latest, changes }) =>
              Stream.concat(Stream.make(latest), changes),
            ),
          ),
      });
    }),
  );

export const layerAuthAccessWsRpc = (currentSessionId: AuthSessionId) =>
  AuthAccessWsRpcGroup.toLayer(
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
      const sessions = yield* SessionStore.SessionStore;
      const loadAuthAccessSnapshot = () =>
        Effect.all({
          pairingLinks: serverAuth.listPairingLinks(),
          clientSessions: serverAuth.listClientSessions(currentSessionId),
          connectDevices: serverAuth.listConnectDevices(),
        }).pipe(
          Effect.mapError(
            (error) =>
              new AuthAccessStreamError({
                message: error.message,
              }),
          ),
        );
      return AuthAccessWsRpcGroup.of({
        [WS_METHODS.subscribeAuthAccess]: (_input) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const liveBuffer = yield* Queue.unbounded<
                PairingGrantStore.BootstrapCredentialChange | SessionStore.SessionCredentialChange
              >();
              // Each store subscribes only when consumed, so start both before the snapshot read.
              yield* Effect.forkScoped(
                Stream.runForEach(bootstrapCredentials.streamChanges, (change) =>
                  Queue.offer(liveBuffer, change),
                ),
                { startImmediately: true },
              );
              yield* Effect.forkScoped(
                Stream.runForEach(sessions.streamChanges, (change) =>
                  Queue.offer(liveBuffer, change),
                ),
                { startImmediately: true },
              );
              const initialSnapshot = yield* loadAuthAccessSnapshot();
              const revisionRef = yield* Ref.make(1);

              const liveEvents: Stream.Stream<AuthAccessStreamEvent, AuthAccessStreamError> =
                Stream.fromQueue(liveBuffer).pipe(
                  Stream.mapEffect((change) =>
                    Ref.updateAndGet(revisionRef, (revision) => revision + 1).pipe(
                      Effect.flatMap((revision) =>
                        // Device trust has no incremental event older clients could decode.
                        change.type === "connectDevicesChanged"
                          ? loadAuthAccessSnapshot().pipe(
                              Effect.map((payload): AuthAccessStreamEvent => ({
                                version: 1,
                                revision,
                                type: "snapshot",
                                payload,
                              })),
                            )
                          : Effect.succeed(
                              toAuthAccessStreamEvent(change, revision, currentSessionId),
                            ),
                      ),
                    ),
                  ),
                );

              return Stream.concat(
                rpcInitialItems([
                  {
                    version: 1 as const,
                    revision: 1,
                    type: "snapshot" as const,
                    payload: initialSnapshot,
                  },
                ]),
                liveEvents,
              );
            }),
          ),
      });
    }),
  );

export const layerOrchestrationReadWsRpc = OrchestrationReadWsRpcGroup.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
    const threadViewers = yield* ThreadViewers.ThreadViewers;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const commandOutputHub = yield* CommandOutputHub.CommandOutputHub;
    // Rows the shell can omit, read with the same snapshot sequence the shell uses.
    const readOmittableShellRows = Effect.fn("ws.orchestrationV2.readOmittableShellRows")(
      function* (
        options: { readonly location: "active"; readonly familyOf: ThreadId },
        message: string,
      ) {
        const { threads, snapshotSequence } = yield* loadShellSnapshotParts({
          sql,
          readThreads: threadManagement.readShellSnapshot(options),
          listProjects: Effect.succeed([]),
          latestSequence: applicationEvents.latestApplicationSequence,
        }).pipe(
          Effect.mapError((cause) => new OrchestrationV2GetShellSnapshotError({ message, cause })),
        );
        return { snapshotSequence, threads: [...threads.threads, ...threads.archivedThreads] };
      },
    );
    return OrchestrationReadWsRpcGroup.of({
      [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: (input) =>
        readOmittableShellRows(
          { location: "active", familyOf: input.threadId },
          "Failed to load the thread family",
        ).pipe(
          Effect.map((family) => ({
            ...family,
            ...(input.compactShell === true ? { compactShell: true as const } : {}),
            ...(input.compactIds === true ? { idTable: true as const } : {}),
          })),
        ),
      [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: (input) => {
        const pruneOffWindowMessages = input.acceptPrunedOffWindowMessages === true;
        const omitCheckpointFiles = input.omitCheckpointFiles === true;
        const sliceProjection = (
          records: Pick<OrchestrationV2ThreadProjection, "thread"> &
            Partial<OrchestrationV2ThreadProjection>,
        ): OrchestrationV2ThreadProjection => {
          const requested = new Set(input.fields);
          const rawSubagents = requested.has("subagents") ? (records.subagents ?? []) : [];
          return {
            thread: records.thread,
            runs: requested.has("runs") ? (records.runs ?? []) : [],
            attempts: requested.has("attempts") ? (records.attempts ?? []) : [],
            nodes: requested.has("nodes") ? (records.nodes ?? []) : [],
            subagents:
              input.subagentId === undefined
                ? rawSubagents
                : rawSubagents.filter((subagent) => subagent.id === input.subagentId),
            providerSessions: requested.has("providerSessions")
              ? (records.providerSessions ?? [])
              : [],
            providerThreads: requested.has("providerThreads")
              ? (records.providerThreads ?? [])
              : [],
            providerTurns: requested.has("providerTurns") ? (records.providerTurns ?? []) : [],
            runtimeRequests: requested.has("runtimeRequests")
              ? (records.runtimeRequests ?? [])
              : [],
            messages: requested.has("messages") ? (records.messages ?? []) : [],
            plans: requested.has("plans") ? (records.plans ?? []) : [],
            turnItems: requested.has("turnItems") ? (records.turnItems ?? []) : [],
            checkpointScopes: requested.has("checkpointScopes")
              ? (records.checkpointScopes ?? [])
              : [],
            checkpoints: requested.has("checkpoints") ? (records.checkpoints ?? []) : [],
            contextHandoffs: requested.has("contextHandoffs")
              ? (records.contextHandoffs ?? [])
              : [],
            contextTransfers: requested.has("contextTransfers")
              ? (records.contextTransfers ?? [])
              : [],
            visibleTurnItems: [],
            updatedAt: records.thread.updatedAt,
          };
        };
        // Keep transcript-bearing slices behind the bounded snapshot window so callers cannot
        // materialize unbounded messages or turn items.
        const fields = input.fields;
        const canReadRecordSlice =
          fields !== undefined && !fields.includes("turnItems") && !fields.includes("messages");
        return Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
          Effect.andThen(
            (canReadRecordSlice
              ? threadManagement
                  .getThreadRecords(
                    input.threadId,
                    fields,
                    input.subagentId !== undefined
                      ? { subagentIds: [input.subagentId] }
                      : undefined,
                  )
                  .pipe(
                    Effect.flatMap((records) => {
                      if (records.thread.deletedAt !== null) {
                        return Effect.fail(
                          new ProjectionStoreThreadNotFoundError({ threadId: input.threadId }),
                        );
                      }
                      const sliced = sliceProjection(records);
                      return Effect.succeed(
                        projectThreadProjectionForWire(
                          omitCheckpointFiles
                            ? omitProjectionCheckpointFilesForWire(sliced)
                            : sliced,
                        ),
                      );
                    }),
                  )
              : // Bound compatibility snapshots so pre-pagination clients cannot materialize unlimited transcripts.
                threadManagement
                  .getThreadSnapshotWindow(input.threadId, {
                    rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
                    pruneOffWindowMessages,
                  })
                  .pipe(
                    Effect.map((snapshot) => {
                      const projected = projectThreadProjectionForWire(snapshot.projection);
                      const bounded = buildBoundedThreadProjection({
                        projection: omitCheckpointFiles
                          ? omitProjectionCheckpointFilesForWire(projected)
                          : projected,
                        snapshotSequence: snapshot.snapshotSequence,
                        pruneOffWindowMessages,
                      }).projection;
                      return input.fields !== undefined ? sliceProjection(bounded) : bounded;
                    }),
                  )
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationV2GetThreadProjectionError({
                    threadId: input.threadId,
                    message: `Failed to load orchestration V2 thread ${input.threadId}`,
                    cause,
                  }),
              ),
            ),
          ),
        );
      },
      [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input) =>
        Stream.unwrap(subscribeOrchestrationV2Shell(input)),
      [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: (input) =>
        Stream.unwrap(
          Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
            Effect.andThen(threadViewers.view(input.threadId)),
            Effect.andThen(subscribeOrchestrationV2Thread(input, providers.preloadAdapter)),
          ),
        ),
      [ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput]: (input) =>
        Stream.unwrap(
          Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
            Effect.as(commandOutputHub.subscribe(input)),
          ),
        ),
    });
  }),
);

export const layerOrchestrationDispatchWsRpc = (options: {
  readonly currentSession: EnvironmentAuth.AuthenticatedSession;
  readonly clientAnalyticsProps: Readonly<Record<string, unknown>>;
}) =>
  OrchestrationDispatchWsRpcGroup.toLayer(
    Effect.gen(function* () {
      const { currentSession, clientAnalyticsProps: originProps } = options;
      const intakeContext = yield* Effect.context<
        | ThreadManagementService.ThreadManagementService
        | ThreadLaunchService.ThreadLaunchService
        | FileSystem.FileSystem
        | ServerConfig.ServerConfig
        | ServerSettings.ServerSettingsService
        | DocumentText.DocumentText
      >();
      const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
      const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
      const analytics = yield* AnalyticsService.AnalyticsService;
      const recordClientCommandAnalytics = (command: OrchestrationV2Command) => {
        const usage = commandFeatureUsage(command);
        return Effect.all(
          [
            command.type === "message.dispatch"
              ? analytics.record("client.turn.requested", originProps)
              : Effect.void,
            usage === undefined
              ? Effect.void
              : analytics.record("feature.used", {
                  ...usage,
                  ...(originProps.surface === undefined ? {} : { surface: originProps.surface }),
                }),
          ],
          { discard: true },
        ).pipe(Effect.ignore);
      };
      return OrchestrationDispatchWsRpcGroup.of({
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command) =>
          Effect.annotateCurrentSpan({
            "orchestration_v2.command_id": command.commandId,
            "orchestration_v2.command_type": command.type,
            "orchestration_v2.thread_id":
              command.type === "thread.fork" || command.type === "thread.merge_back"
                ? command.targetThreadId
                : command.type === "delegated_task.request" ||
                    command.type === "delegated_task.wake-policy" ||
                    command.type === "delegated_task.completion-delivery.acknowledge" ||
                    command.type === "delegated_task.completion-delivery.dispose" ||
                    command.type === "thread.created.record"
                  ? command.parentThreadId
                  : command.threadId,
            ...(command.type === "thread.fork" || command.type === "thread.merge_back"
              ? { "orchestration_v2.source_thread_id": command.sourceThreadId }
              : {}),
          }).pipe(
            Effect.andThen(
              startup
                .enqueueCommand(
                  (command.type === "prepared-run.retry"
                    ? threadLaunch.retryPreparation(command)
                    : ThreadMessageIntake.dispatchCommand(
                        ThreadManagementService.withCreationProvenance(command, {
                          createdBy: "user",
                          creationSource:
                            ("creationSource" in command ? command.creationSource : undefined) ??
                            "web",
                        }),
                        {
                          managesProviders:
                            currentSession.scopes.includes(AuthProvidersManageScope),
                        },
                      )
                  ).pipe(
                    Effect.provide(intakeContext),
                    Effect.provideService(
                      CanRememberProjectApproval,
                      currentSession.scopes.includes(AuthSettingsWriteScope),
                    ),
                  ),
                )
                .pipe(
                  Effect.tap((result) =>
                    result.replayed ? Effect.void : recordClientCommandAnalytics(command),
                  ),
                  Effect.map((result) => ({ sequence: result.sequence })),
                  Effect.mapError((cause) => {
                    if (cause._tag === "EnvironmentAuthorizationError") return cause;
                    const detail = userFacingDispatchErrorMessage(cause);
                    return new OrchestrationV2DispatchCommandError({
                      commandId: command.commandId,
                      commandType: command.type,
                      message: detail ?? "Failed to dispatch orchestration V2 command",
                      ...(detail === undefined ? {} : { detail }),
                      cause,
                    });
                  }),
                ),
            ),
          ),
      });
    }),
  );

export const layerVcsStatusAndWorkspaceWsRpc = VcsStatusAndWorkspaceWsRpcGroup.toLayer(
  Effect.gen(function* () {
    const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const review = yield* ReviewService.ReviewService;
    const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
    return VcsStatusAndWorkspaceWsRpcGroup.of({
      [WS_METHODS.subscribeVcsStatus]: (input) => vcsStatusBroadcaster.streamStatus(input),
      [WS_METHODS.reviewGetDiffPreview]: (input) => review.getDiffPreview(input),
      [WS_METHODS.projectsListEntries]: (input) =>
        workspaceEntries.list(input).pipe(
          Effect.mapError(
            (cause) =>
              new ProjectListEntriesError({
                ...input,
                ...projectEntriesFailureContext(cause),
                cause,
              }),
          ),
        ),
    });
  }),
);

export const layerTerminalWsRpc = TerminalWsRpcGroup.toLayer(
  Effect.gen(function* () {
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const terminalManager = yield* TerminalManager.TerminalManager;
    const random = yield* SecureRandom.SecureRandom;
    // RPC client ids are only unique within one socket; terminals share viewers across sockets.
    const terminalViewerPrefix = yield* random.uuidV4();
    const terminalViewerId = (metadata: { readonly client: { readonly id: number } }) =>
      `${terminalViewerPrefix}:${metadata.client.id}`;
    const prepareTerminalLaunch = yield* makePrepareTerminalLaunch(threadManagement.getThreadShell);
    return TerminalWsRpcGroup.of({
      [WS_METHODS.terminalOpen]: (input) =>
        prepareTerminalLaunch(input).pipe(
          Effect.flatMap((launch) =>
            terminalManager
              .open(launch.input)
              .pipe(Effect.provideService(TerminalManager.TerminalCwdRecovery, launch.recover)),
          ),
        ),
      [WS_METHODS.terminalAttach]: (input, metadata) =>
        Stream.unwrap(
          prepareTerminalLaunch(input).pipe(
            Effect.map((launch) =>
              terminalManager
                .attachOutputStream(launch.input, terminalViewerId(metadata))
                .pipe(Stream.provideService(TerminalManager.TerminalCwdRecovery, launch.recover)),
            ),
          ),
        ),
      [WS_METHODS.terminalWrite]: (input, metadata) =>
        terminalManager.write(input, terminalViewerId(metadata)),
      [WS_METHODS.terminalResize]: (input, metadata) =>
        terminalManager.resize(input, terminalViewerId(metadata)),
      [WS_METHODS.terminalClear]: (input) => terminalManager.clear(input),
      [WS_METHODS.terminalClose]: (input) => terminalManager.close(input),
      [WS_METHODS.terminalObserve]: (input) =>
        terminalOutputStream(
          (listener, registerCleanup) =>
            terminalManager.observeStream(input, listener, registerCleanup),
          (listener, registerCleanup) =>
            terminalManager.resyncStream(input, listener, registerCleanup),
        ),
      [WS_METHODS.subscribeTerminalMetadata]: (_input) =>
        Stream.callback<TerminalMetadataStreamEvent>((queue) =>
          Effect.acquireRelease(
            terminalManager.subscribeMetadata((event) => Queue.offer(queue, event)),
            (unsubscribe) => Effect.sync(unsubscribe),
          ),
        ),
    });
  }),
);

const layerWsRpc = (
  currentSession: EnvironmentAuth.AuthenticatedSession,
  clientAnalyticsProps: Readonly<Record<string, unknown>>,
  serverBrowser: ServerBrowser.ServerBrowser["Service"],
  reportProfiles: ServerBrowser.ProfileReporter,
  settingsClient: ServerSettings.SettingsClient,
  /** A direct connection can upload files above the usual limit. */
  directFileAttachments?: ExecutionEnvironmentCapabilities["fileAttachments"],
) =>
  Layer.mergeAll(
    layerServerConfigWsRpc({
      currentSession,
      settingsClient,
      directFileAttachments,
    }),
    layerServerLifecycleAndTelemetryWsRpc(currentSession.sessionId),
    layerAuthAccessWsRpc(currentSession.sessionId),
    layerOrchestrationReadWsRpc,
    layerOrchestrationDispatchWsRpc({
      currentSession,
      clientAnalyticsProps,
    }),
    layerVcsStatusAndWorkspaceWsRpc,
    layerTerminalWsRpc,
    Layer.effectContext(
      Effect.gen(function* () {
        const currentSessionId = currentSession.sessionId;
        const sql = yield* SqlClient.SqlClient;
        const threadManagement = yield* ThreadManagementService.ThreadManagementService;
        const intakeContext = yield* Effect.context<
          | ThreadManagementService.ThreadManagementService
          | ThreadLaunchService.ThreadLaunchService
          | FileSystem.FileSystem
          | ServerConfig.ServerConfig
          | ServerSettings.ServerSettingsService
          | DocumentText.DocumentText
        >();
        const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
        const projectStore = yield* ProjectStore.ProjectStoreV2;
        const projectService = yield* ProjectService.ProjectService;
        const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
        const threadWorkspace = yield* ThreadWorkspaceService.ThreadWorkspaceService;
        const threadSearch = yield* ThreadSearch.ThreadSearch;

        const providerSessionsV2 = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const mcpAppRequests = yield* McpAppRequests.McpAppRequests;
        const mcpSignIn = yield* McpSignIn.McpSignIn;
        const agentMcpServers = yield* AgentMcpServers.AgentMcpServers;
        const analytics = yield* AnalyticsService.AnalyticsService;
        const originProps = clientAnalyticsProps;
        const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
        const threadViewers = yield* ThreadViewers.ThreadViewers;
        const providerSessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const scheduledTasks = yield* ScheduledTasks.ScheduledTaskService;
        const homeWidgets = yield* HomeWidgets.HomeWidgetService;
        const workflows = yield* Workflows.Workflows;
        const workflowDefinitions = yield* WorkflowRuntime.WorkflowDefinitions;
        // The service's messages are built from its own attributes, so they are safe to send.
        const toWorkflowRequestError = (error: Workflows.WorkflowError) =>
          new WorkflowRequestError({ message: error.message });
        const secretRequests = yield* SecretRequests.SecretRequests;
        const feedbackStore = yield* FeedbackStore.FeedbackStore;
        const guestShares = yield* GuestShareService.GuestShareService;
        const pullRequests = yield* PullRequestService.PullRequestService;
        const issues = yield* IssueService.IssueService;
        const threadIssues = yield* ThreadIssueService.ThreadIssueService;
        const issueTrackers = yield* IssueTrackerConnections.IssueTrackerConnections;
        const reviewGuides = yield* PullRequestReviewGuideService.PullRequestReviewGuideService;
        const pullRequestSync = yield* PullRequestSyncReactor.PullRequestSyncReactor;
        const deviceService = yield* DeviceService.DeviceService;
        const orchestrationEngine = yield* Orchestrator.OrchestratorV2;
        const random = yield* SecureRandom.SecureRandom;
        const serverCommandId = (tag: string) =>
          random.uuidV4().pipe(
            Effect.orDie,
            Effect.map((id) => CommandId.make(`server:${tag}:${id}`)),
          );
        const resolvePullRequestSyncKey = (reference: PullRequestRef) =>
          reference.host !== undefined && reference.repository.includes("/")
            ? Effect.succeed(pullRequestSyncKey(reference))
            : projectService.getShell(reference.projectId).pipe(
                Effect.map((project) =>
                  pullRequestSyncKey(reference, Option.getOrUndefined(project)?.repositoryIdentity),
                ),
                Effect.orElseSucceed(() => null),
              );
        const usage = yield* UsageService.UsageService;
        const worktreeSetupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const projectCloneTracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        const repositoryIdentityResolver =
          yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        const agentSessionScanner = yield* AgentSessionScanner.AgentSessionScanner;
        const agentSessionImporter = yield* AgentSessionImporter.AgentSessionImporter;
        const checkpointDiffQuery = yield* CheckpointDiffQuery.CheckpointDiffQuery;
        const nativeChildWork = yield* NativeChildWorkQuery.NativeChildWorkQuery;
        const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
        const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
        const review = yield* ReviewService.ReviewService;
        const vcsProvisioning = yield* VcsProvisioningService.VcsProvisioningService;
        const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
        const previewManager = yield* PreviewManager.PreviewManager;
        const portDiscovery = yield* PortScanner.PortDiscovery;
        const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
        const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
        const acpRegistryCatalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
        const acpRegistryRuntimeCoordinator =
          yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
        const acpRegistrySessions = yield* AcpRegistrySessions.AcpRegistrySessions;
        const providerMaintenanceRunner =
          yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
        const providerAuth = yield* ProviderAuthService.ProviderAuthService;
        const providerInstallation = yield* ProviderInstallation.ProviderInstallation;
        const serverSelfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
        const npmRelease = yield* NpmRelease.NpmRelease;
        const config = yield* ServerConfig.ServerConfig;
        const storageCleanup = yield* StorageCleanup.StorageCleanup;
        const databaseStorage = yield* DatabaseStorage.DatabaseStorage;
        const serverSettings = yield* ServerSettings.ServerSettingsService;
        const peerLinks = yield* PeerLinks.PeerLinks;
        const peerLinkRequests = yield* PeerLinkRequests.PeerLinkRequests;
        const peerThreadRelay = yield* PeerThreadRelay.PeerThreadRelay;
        const peerClientPairing = yield* PeerClientPairing.PeerClientPairing;
        const threadHandoff = yield* ThreadHandoff.ThreadHandoff;
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
        const taskFolders = yield* TaskFolders.TaskFolders;
        const layoutCommandApprovalWrites =
          yield* LayoutCommandApprovalWrites.LayoutCommandApprovalWrites;
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
        const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;
        const inferenceServers = yield* InferenceServerRegistry.InferenceServerRegistry;
        const inferenceDiscovery = yield* InferenceDiscovery.InferenceDiscovery;
        const inferenceStops = yield* InferenceStops.InferenceStops;
        const inferenceImageChecks = yield* InferenceImageChecks.InferenceImageChecks;
        const inferenceRequests = yield* InferenceRequests.InferenceRequestLog;
        const trainingService = yield* TrainingService.TrainingService;
        const treeObservatory = yield* TreeObservatoryService.TreeObservatoryService;
        const attentionProjection = yield* AttentionProjectionService.AttentionProjectionService;
        const agentProfiles = yield* AgentProfileService.AgentProfileService;
        const stretchBudgets = yield* StretchBudgetService.StretchBudgetService;
        const mcpApprovals = yield* McpApprovalService.McpApprovalService;
        const mcpApprovalExecutor = yield* Effect.serviceOption(
          McpApprovalExecutor.McpApprovalExecutor,
        );
        const mcpAuditStore = yield* McpAuditStore.McpAuditStore;
        const agentMemory = yield* AgentMemoryService.AgentMemoryService;
        const previewAutomationBroker = yield* Effect.serviceOption(
          PreviewAutomationBroker.PreviewAutomationBroker,
        );
        const threadContinuity = yield* Effect.serviceOption(
          ThreadContinuityService.ThreadContinuityService,
        );
        const requireThreadContinuity = Effect.fromOption(threadContinuity).pipe(
          Effect.catchTags({
            NoSuchElementError: () =>
              Effect.fail(
                new ControlPlaneOperationError({
                  code: "internal_error",
                  message: "Thread continuity service is unavailable.",
                }),
              ),
          }),
        );
        const toControlPlaneError = (error: {
          readonly _tag?: string;
          readonly code?: ControlPlaneOperationError["code"];
          readonly message?: string;
        }) =>
          error._tag === "ControlPlaneOperationError" && error.code !== undefined
            ? (error as ControlPlaneOperationError)
            : new ControlPlaneOperationError({
                code:
                  error._tag === "ThreadContinuityError" && error.code !== undefined
                    ? error.code
                    : error._tag === "McpApprovalNotFoundError" ||
                        error._tag === "AgentMemoryNotFoundError"
                      ? "not_found"
                      : error._tag === "AgentMemoryUntrustedWriteError" ||
                          error._tag === "AgentMemorySecretRejectedError"
                        ? "policy_denied"
                        : error._tag === "McpApprovalValidationError" ||
                            error._tag === "McpApprovalStateError" ||
                            error._tag === "AgentMemoryInvalidInputError"
                          ? "invalid_request"
                          : "internal_error",
                message: error.message ?? "Control plane operation failed.",
              });
        const botService = yield* BotService.BotService;
        const botStore = yield* BotStore.BotStore;
        const botMemory = yield* BotMemoryService.BotMemoryService;
        const botHandoffs = yield* BotHandoffService.BotHandoffService;
        const botConnectedApps = yield* BotConnectedAppsService.BotConnectedAppsService;
        const botEventRouter = yield* BotEventRouter.BotEventRouter;
        const sourceControlDiscovery = yield* SourceControlDiscovery.SourceControlDiscovery;
        const secretCheck = yield* SecretCheck.SecretCheck;
        const otlpEndpointCheck = yield* OtlpEndpointCheck.OtlpEndpointCheck;
        const textGenerators = yield* TextGenerators.TextGenerators;
        const sourceControlRepositories =
          yield* SourceControlRepositoryService.SourceControlRepositoryService;
        const sourceControlSignIn = yield* SourceControlSignIn.SourceControlSignIn;
        const withPullRequestViewer = pullRequests.withRoutingCredential;
        // The panel's reads for a pull request the user opened go out during a rate-limit pause.
        const openedPullRequestRead = Effect.provideService(
          SourceControlRateLimit.Interactive,
          true,
        );
        const processDiagnostics = yield* ProcessDiagnostics.ProcessDiagnostics;
        const triage = yield* TriageService.TriageService;
        const hostResources = yield* HostResources.HostResources;
        const processResourceMonitor = yield* ProcessResourceMonitor.ProcessResourceMonitor;
        const relayClient = yield* RelayClient.RelayClient;
        // Webhook URLs start agents; expose them only to operate-scoped sessions while keeping tasks readable.
        const withVisibleWebhookUrls = (result: ScheduledTaskListResult): ScheduledTaskListResult =>
          currentSession.scopes.includes(AuthOrchestrationOperateScope)
            ? result
            : {
                ...result,
                tasks: result.tasks.map(({ webhook: _webhook, ...task }) => task),
              };
        const projectCommands = projectCommandsForScopes(currentSession.scopes);
        const authorizeEffect = <A, E, R>(
          requiredScope: AuthEnvironmentScope,
          effect: Effect.Effect<A, E, R>,
        ): Effect.Effect<A, E | EnvironmentAuthorizationError, R> =>
          currentSession.scopes.includes(requiredScope)
            ? effect
            : Effect.fail(rpcAuthorizationError(requiredScope));

        const listAcpRegistryProviders = Effect.fn("ws.acpRegistry.listProviders")(function* (
          input: AcpRegistryListProvidersInput,
        ) {
          const project = yield* acpRegistrySessions.project(input.projectId);
          const { instance, manager } = yield* acpRegistrySessions.sessionManager(input.instanceId);
          const snapshot = yield* instance.snapshot.getSnapshot;
          if (snapshot.configurableProviders !== true) {
            return yield* new AcpRegistryOperationError({
              reason: "providers_unsupported",
              message: "The ACP agent does not advertise provider configuration.",
            });
          }
          return yield* manager.listProviders(project.workspaceRoot);
        });

        const setAcpRegistryProvider = Effect.fn("ws.acpRegistry.setProvider")(function* (
          input: AcpRegistrySetProviderInput,
        ) {
          const project = yield* acpRegistrySessions.project(input.projectId);
          const { manager } = yield* acpRegistrySessions.sessionManager(input.instanceId);
          if (input.headers !== undefined && Object.keys(input.headers).length > 32) {
            return yield* new AcpRegistryOperationError({
              reason: "provider_configuration_failed",
              message: "ACP provider configuration accepts at most 32 headers.",
            });
          }
          const listed = yield* manager.listProviders(project.workspaceRoot);
          const provider = listed.providers.find(
            (candidate) => candidate.providerId === input.providerId,
          );
          if (provider === undefined || !provider.supported.includes(input.apiType)) {
            return yield* new AcpRegistryOperationError({
              reason: "provider_configuration_failed",
              message: `Provider ${input.providerId} does not support ${input.apiType}.`,
            });
          }
          yield* providerSessionManager.closeInstance(input.instanceId).pipe(
            Effect.mapError(
              (cause) =>
                new AcpRegistryOperationError({
                  reason: "provider_configuration_failed",
                  message: "Could not stop live sessions before updating the ACP provider.",
                  cause,
                }),
            ),
          );
          yield* manager.setProvider({
            cwd: project.workspaceRoot,
            providerId: input.providerId,
            apiType: input.apiType,
            baseUrl: input.baseUrl,
            ...(input.headers === undefined ? {} : { headers: input.headers }),
          });
          yield* providerRegistry.refreshInstance(input.instanceId);
          return { configured: true } as const;
        });

        const disableAcpRegistryProvider = Effect.fn("ws.acpRegistry.disableProvider")(function* (
          input: AcpRegistryDisableProviderInput,
        ) {
          const project = yield* acpRegistrySessions.project(input.projectId);
          const { manager } = yield* acpRegistrySessions.sessionManager(input.instanceId);
          const listed = yield* manager.listProviders(project.workspaceRoot);
          const provider = listed.providers.find(
            (candidate) => candidate.providerId === input.providerId,
          );
          if (provider === undefined || provider.required) {
            return yield* new AcpRegistryOperationError({
              reason: "provider_configuration_failed",
              message:
                provider === undefined
                  ? `Provider ${input.providerId} was not advertised by the ACP agent.`
                  : `Provider ${input.providerId} is required and cannot be disabled.`,
            });
          }
          yield* providerSessionManager.closeInstance(input.instanceId).pipe(
            Effect.mapError(
              (cause) =>
                new AcpRegistryOperationError({
                  reason: "provider_configuration_failed",
                  message: "Could not stop live sessions before disabling the ACP provider.",
                  cause,
                }),
            ),
          );
          yield* manager.disableProvider({
            cwd: project.workspaceRoot,
            providerId: input.providerId,
          });
          yield* providerRegistry.refreshInstance(input.instanceId);
          return { disabled: true } as const;
        });
        const refreshStatusForCwd = (cwd: string) => refreshGitStatus(vcsStatusBroadcaster, cwd);

        const getOrchestrationV2ArchivedShellSnapshot = Effect.fn(
          "ws.orchestrationV2.getArchivedShellSnapshot",
        )(
          function* (input: OrchestrationV2GetArchivedShellSnapshotInput) {
            const { threads, projects, snapshotSequence } = yield* loadShellSnapshotParts({
              sql,
              readThreads: threadManagement.readShellSnapshot({ location: "archive" }),
              listProjects: projectStore.listShells(),
              latestSequence: applicationEvents.latestApplicationSequence,
            });
            const enriched = yield* enrichProjectShells(projects);
            return {
              schemaVersion: threads.schemaVersion,
              snapshotSequence,
              projects: enriched.projects,
              threads: threads.archivedThreads,
              ...(input.compactShell === true ? { compactShell: true as const } : {}),
              ...(input.compactIds === true ? { idTable: true as const } : {}),
            } as const;
          },
          Effect.mapError(
            (cause) =>
              new OrchestrationV2GetShellSnapshotError({
                message: "Failed to load archived thread snapshot",
                cause,
              }),
          ),
        );

        const mutateProject = Effect.fn("ws.projects.mutate")(function* (
          mutation: ProjectMutation,
        ) {
          return yield* mutateProjectWithClone(projectService, projectCloneTracker, mutation);
        });

        const handlers = RemainingWsRpcGroup.of({
          [WS_METHODS.issuesList]: (input) => issues.list(input),
          [WS_METHODS.issuesSummaries]: (input) => issues.summaries(input),
          [WS_METHODS.issuesDetail]: (input) => issues.detail(input),
          [WS_METHODS.issuesComments]: (input) => issues.comments(input),
          [WS_METHODS.issuesTemplates]: (input) => issues.templates(input),
          [WS_METHODS.issuesCandidates]: (input) => issues.candidates(input),
          [WS_METHODS.issuesLinkedThreads]: (input) => threadIssues.linkedThreads(input),
          [WS_METHODS.issuesCreate]: (input) => issues.create(input),
          [WS_METHODS.issuesComment]: (input) => issues.comment(input),
          [WS_METHODS.issuesUpdate]: (input) => issues.update(input),
          [WS_METHODS.issuesSetState]: (input) => issues.setState(input),
          [WS_METHODS.issuesReact]: (input) => issues.react(input),
          [WS_METHODS.issueTrackersList]: () => issueTrackers.list,
          [WS_METHODS.issueTrackersConnect]: (input) => issueTrackers.connect(input),
          [WS_METHODS.issueTrackersBindProject]: (input) => issueTrackers.bindProject(input),
          [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: (input) =>
            threadManagement.stopWorkflow(input),
          [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: (input) =>
            threadManagement.forceStopThread(input),
          [ORCHESTRATION_V2_WS_METHODS.getWorkflowScript]: (input) =>
            readWorkflowScript({ scriptPath: input.scriptPath }),
          [ORCHESTRATION_V2_WS_METHODS.getNativeChildWork]: (input) =>
            nativeChildWork.getNativeChildWork(input),
          [ORCHESTRATION_V2_WS_METHODS.getTurnItem]: (input) =>
            threadManagement.getTurnItem(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationV2GetThreadProjectionError({
                    threadId: input.threadId,
                    message: "Failed to load turn item",
                    cause,
                  }),
              ),
            ),
          [ORCHESTRATION_V2_WS_METHODS.getTurnDiff]: (input) =>
            checkpointDiffQuery.getTurnDiff(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetTurnDiffError({
                    message: "Failed to load turn diff",
                    cause,
                  }),
              ),
            ),
          [ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff]: (input) =>
            checkpointDiffQuery.getFullThreadDiff(input).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetFullThreadDiffError({
                    message: "Failed to load full thread diff",
                    cause,
                  }),
              ),
            ),
          [ORCHESTRATION_V2_WS_METHODS.searchThread]: (input) =>
            resolveSearchThreadInput(input).pipe(
              Effect.flatMap((resolved) => threadManagement.searchThread(resolved)),
              Effect.mapError((cause) => new OrchestrationV2SearchThreadError({ cause })),
            ),
          [ORCHESTRATION_V2_WS_METHODS.searchThreadStream]: (input) =>
            Stream.unwrap(
              resolveSearchThreadInput(input).pipe(
                Effect.map((resolved) => threadManagement.searchThreadStream(resolved)),
              ),
            ).pipe(Stream.mapError((cause) => new OrchestrationV2SearchThreadError({ cause }))),
          [ORCHESTRATION_V2_WS_METHODS.searchThreads]: (input) =>
            ThreadSearch.searchThreadsWithOlderSettledRows({
              request: input,
              search: threadSearch.search,
              searchOlderSettled: threadSearch.searchOlderSettled,
              searchArchived: threadSearch.searchArchived,
              sql,
              readThreads: (threadIds) =>
                threadManagement.readShellSnapshot({ location: "active", threadIds }),
              readArchivedThreads: (threadIds) =>
                threadManagement.readShellSnapshot({ location: "archive", threadIds }),
              latestSequence: applicationEvents.latestApplicationSequence,
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationSearchThreadsError({
                    message: "Failed to search threads",
                    cause,
                  }),
              ),
            ),
          [ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot]: (input) =>
            getOrchestrationV2ArchivedShellSnapshot(input),
          [ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata]: (input) =>
            threadManagement.getThreadLinkMetadata(input.threadIds).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationV2GetShellSnapshotError({
                    message: "Failed to load thread link metadata",
                    cause,
                  }),
              ),
            ),
          [ORCHESTRATION_V2_WS_METHODS.getThreadTitles]: (input) =>
            threadManagement.getThreadTitles(input.threadIds).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationV2GetShellSnapshotError({
                    message: "Failed to load thread titles",
                    cause,
                  }),
              ),
            ),
          [ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads]: (input) =>
            loadOlderSettledThreadsPage({
              sql,
              listThreads: threadManagement.listOlderSettledThreads(input),
              readThreads: (threadIds) =>
                threadManagement.readShellSnapshot({ location: "active", threadIds }),
              latestSequence: applicationEvents.latestApplicationSequence,
            }).pipe(
              Effect.map((page) => ({
                ...page,
                ...(input.compactShell === true ? { compactShell: true as const } : {}),
                ...(input.compactIds === true ? { idTable: true as const } : {}),
              })),
              Effect.mapError(
                (cause) =>
                  new OrchestrationV2GetShellSnapshotError({
                    message: "Failed to load older settled threads",
                    cause,
                  }),
              ),
            ),
          [ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds]: (input) =>
            taskFolders.worktreeThreadIds(input.worktreePath).pipe(
              Effect.map((threadIds) => ({ threadIds })),
              Effect.mapError(
                (cause) =>
                  new OrchestrationV2GetShellSnapshotError({
                    message: "Failed to load the worktree's threads",
                    cause,
                  }),
              ),
            ),
          [ORCHESTRATION_V2_WS_METHODS.launchThread]: (input) =>
            Effect.annotateCurrentSpan({
              "orchestration_v2.command_id": input.commandId,
              "orchestration_v2.project_id": input.projectId,
            }).pipe(
              Effect.andThen(
                startup
                  .enqueueCommand(
                    Effect.gen(function* () {
                      const projectCheckStartedAt =
                        input.workspaceStrategy.type === "worktree" &&
                        input.workspaceStrategy.baseRef === undefined
                          ? DateTime.formatIso(yield* DateTime.now)
                          : undefined;
                      const workspaceStrategy =
                        yield* threadLaunch.resolveClientWorkspaceStrategy(input);
                      yield* threadLaunch.checkWorktreeBase({
                        commandId: input.commandId,
                        projectId: input.projectId,
                        workspaceStrategy,
                      });
                      return yield* ThreadMessageIntake.launchThread({
                        ...(projectCheckStartedAt && { projectCheckStartedAt }),
                        commandId: input.commandId,
                        ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
                        ...(input.reuseExistingThread === undefined
                          ? {}
                          : { reuseExistingThread: input.reuseExistingThread }),
                        projectId: input.projectId,
                        title: input.title,
                        ...(input.generateTitle === undefined
                          ? {}
                          : { generateTitle: input.generateTitle }),
                        modelSelection: input.modelSelection,
                        runtimeMode: input.runtimeMode,
                        interactionMode: input.interactionMode,
                        workspaceStrategy,
                        ...(input.group === undefined ? {} : { group: input.group }),
                        ...(input.initialMessage === undefined
                          ? {}
                          : {
                              initialMessage: {
                                ...(input.initialMessage.messageId === undefined
                                  ? {}
                                  : { messageId: input.initialMessage.messageId }),
                                text: input.initialMessage.text,
                                attachments: input.initialMessage.attachments,
                                ...(input.initialMessage.context === undefined
                                  ? {}
                                  : { context: input.initialMessage.context }),
                              },
                            }),
                        createdBy: "user",
                        creationSource: input.creationSource ?? "web",
                      });
                    }).pipe(Effect.provide(intakeContext)),
                  )
                  .pipe(
                    // A resumed launch is a retry of one already counted.
                    Effect.tap((result) =>
                      result.resumed
                        ? Effect.void
                        : analytics
                            .record("client.thread.started", {
                              ...originProps,
                              workspaceStrategy: input.workspaceStrategy.type,
                            })
                            .pipe(
                              Effect.andThen(
                                input.initialMessage === undefined
                                  ? Effect.void
                                  : analytics.record("client.turn.requested", originProps),
                              ),
                              Effect.ignore,
                            ),
                    ),
                    Effect.map((result) => ({
                      ...result,
                      projection: projectThreadProjectionForWire(result.projection),
                    })),
                    Effect.catchTags({
                      AttachmentClaimError: (cause) =>
                        new OrchestrationV2ThreadLaunchError({
                          commandId: input.commandId,
                          projectId: input.projectId,
                          message: cause.message,
                          cause,
                        }),
                      ThreadLaunchError: (cause) =>
                        new OrchestrationV2ThreadLaunchError({
                          commandId: input.commandId,
                          projectId: input.projectId,
                          message: "Failed to launch thread",
                          cause,
                          ...(isOrchestratorThreadAlreadyExistsError(cause.cause)
                            ? { threadIdTaken: true as const }
                            : {}),
                        }),
                      ServerRuntimeStartupError: (cause) =>
                        new OrchestrationV2ThreadLaunchError({
                          commandId: input.commandId,
                          projectId: input.projectId,
                          message: "Failed to launch thread",
                          cause,
                        }),
                      ThreadManagementProviderInstanceDisabledError: (cause) =>
                        new OrchestrationV2ThreadLaunchError({
                          commandId: input.commandId,
                          projectId: input.projectId,
                          message: cause.message,
                          cause,
                        }),
                      ThreadLaunchBaseRefError: (cause) =>
                        new OrchestrationV2ThreadLaunchError({
                          commandId: input.commandId,
                          projectId: input.projectId,
                          message: cause.message,
                          cause,
                        }),
                      ThreadLaunchBaseRefRequiredError: (cause) =>
                        new OrchestrationV2ThreadLaunchError({
                          commandId: input.commandId,
                          projectId: input.projectId,
                          message: cause.message,
                          cause,
                        }),
                      ThreadLaunchBranchExistsError: (cause) =>
                        new OrchestrationV2ThreadLaunchError({
                          commandId: input.commandId,
                          projectId: input.projectId,
                          message: cause.message,
                          cause,
                        }),
                      ThreadLaunchBranchConflictError: (cause) =>
                        new OrchestrationV2ThreadLaunchError({
                          commandId: input.commandId,
                          projectId: input.projectId,
                          message: cause.message,
                          cause,
                        }),
                      ThreadLaunchNotRepositoryError: (cause) =>
                        new OrchestrationV2ThreadLaunchError({
                          commandId: input.commandId,
                          projectId: input.projectId,
                          message: cause.message,
                          cause,
                        }),
                      ThreadLaunchRepositoryUnusableError: (cause) =>
                        new OrchestrationV2ThreadLaunchError({
                          commandId: input.commandId,
                          projectId: input.projectId,
                          message: cause.message,
                          cause,
                        }),
                      TaskFolderError: (cause) =>
                        new OrchestrationV2ThreadLaunchError({
                          commandId: input.commandId,
                          projectId: input.projectId,
                          message: cause.message,
                          cause,
                        }),
                    }),
                  ),
              ),
            ),
          [ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion]: (input) =>
            providerSessionManager.subscribePromptSuggestion(input.threadId),
          [WS_METHODS.workflowsSubscribe]: (input) =>
            input.changes === true ? workflows.watch : Workflows.wholeLists(workflows.watch),
          [WS_METHODS.workflowsCounts]: (_input) => workflows.counts,
          [WS_METHODS.workflowsGet]: (input) =>
            workflows.get(input.runId).pipe(Effect.mapError(toWorkflowRequestError)),
          [WS_METHODS.workflowsAbout]: (input) =>
            workflows.about(input).pipe(Effect.mapError(toWorkflowRequestError)),
          [WS_METHODS.workflowsAnswer]: (input) =>
            serverAuth.listClientSessions(currentSessionId).pipe(
              Effect.map((sessions) =>
                EnvironmentAuth.clientSessionLabel(
                  sessions.find((session) => session.current)?.client,
                ),
              ),
              Effect.orElseSucceed(() => EnvironmentAuth.clientSessionLabel(undefined)),
              // The label names it to others; the session tells its own client the answer is its own.
              Effect.map((label) => ({ label, sessionId: currentSessionId })),
              Effect.flatMap((answeredBy) =>
                workflows.answer(
                  input.runId,
                  input.name,
                  {
                    choice: input.choice,
                    ...(input.reason === undefined ? {} : { reason: input.reason }),
                  },
                  answeredBy,
                ),
              ),
              Effect.mapError(toWorkflowRequestError),
            ),
          [WS_METHODS.workflowsResume]: (input) =>
            workflows.resume(input.runId).pipe(Effect.mapError(toWorkflowRequestError)),
          [WS_METHODS.workflowsCancel]: (input) =>
            workflows
              .cancel(input.runId, input.reason)
              .pipe(Effect.mapError(toWorkflowRequestError)),
          [WS_METHODS.workflowsGetDefinition]: (_input) => workflowDefinitions.read,
          [WS_METHODS.workflowsSaveDefinition]: (input) =>
            workflowDefinitions.save(input.name, input.source),
          [WS_METHODS.workflowsDeleteDefinition]: (input) => workflowDefinitions.remove(input.name),
          [WS_METHODS.scheduledTasksSubscribe]: (_input) =>
            scheduledTasks.subscribeList().pipe(Stream.map(withVisibleWebhookUrls)),
          [WS_METHODS.scheduledTasksUpsert]: (input) => scheduledTasks.upsert(input),
          [WS_METHODS.scheduledTasksSetEnabled]: (input) =>
            Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
              Effect.andThen(scheduledTasks.setEnabled(input)),
            ),
          [WS_METHODS.homeWidgetsSubscribe]: (_input) => homeWidgets.subscribeList(),
          [WS_METHODS.homeWidgetsApplyEdits]: (input) =>
            Effect.annotateCurrentSpan({ "home_widget.id": input.id }).pipe(
              Effect.andThen(homeWidgets.applyEdits(input)),
            ),
          [WS_METHODS.homeWidgetsDelete]: (input) =>
            Effect.annotateCurrentSpan({ "home_widget.id": input.id }).pipe(
              Effect.andThen(homeWidgets.delete(input.id)),
            ),
          [WS_METHODS.scheduledTasksDelete]: (input) =>
            Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
              Effect.andThen(scheduledTasks.delete(input)),
            ),
          [WS_METHODS.scheduledTasksRunNow]: (input) =>
            Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
              Effect.andThen(scheduledTasks.runNow(input)),
            ),
          [WS_METHODS.scheduledTasksRotateWebhookToken]: (input) =>
            Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
              Effect.andThen(scheduledTasks.rotateWebhookToken(input)),
            ),
          [WS_METHODS.guestShareCreate]: (input) =>
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
              Effect.andThen(guestShares.create(input)),
            ),
          [WS_METHODS.secretsAnswerRequest]: (input) =>
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
              Effect.andThen(secretRequests.answer(input)),
            ),
          [WS_METHODS.secretsStorePasted]: (input) =>
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
              Effect.andThen(random.uuidV4().pipe(Effect.orDie)),
              Effect.flatMap((requestKey) =>
                secretRequests.savePasted({
                  threadId: input.threadId,
                  requestNamespace: "composer",
                  requestKey,
                  ...("reference" in input
                    ? { reference: input.reference }
                    : { value: input.value }),
                }),
              ),
              Effect.map((file) => ({ file })),
            ),
          [WS_METHODS.agentFeedbackAnswerRequest]: (input) => feedbackStore.answer(input),
          [WS_METHODS.scheduledTasksListWebhookDeliveries]: (input) =>
            Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
              Effect.andThen(scheduledTasks.listWebhookDeliveries(input)),
            ),
          [WS_METHODS.scheduledTasksGetWebhookDelivery]: (input) =>
            Effect.annotateCurrentSpan({ "scheduled_task.id": input.id }).pipe(
              Effect.andThen(scheduledTasks.getWebhookDelivery(input)),
            ),
          [WS_METHODS.serverSearchAcpRegistry]: (input) =>
            acpRegistryCatalog
              .search(input)
              .pipe(Effect.mapError(AcpRegistrySupport.toAcpRegistryOperationError)),
          [WS_METHODS.serverPrepareAcpRegistryAgent]: (input) =>
            Effect.annotateCurrentSpan({ "acp_registry.agent_id": input.agentId }).pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  const blocked = ManagedProviders.disallowedDriverReason(
                    serverSettings.managedPolicy,
                    ProviderDriverKind.make("acpRegistry"),
                  );
                  return blocked === undefined
                    ? acpRegistryCatalog
                        .prepare(input)
                        .pipe(Effect.mapError(AcpRegistrySupport.toAcpRegistryOperationError))
                    : Effect.fail(
                        new AcpRegistryOperationError({
                          reason: "install_failed",
                          message: blocked,
                        }),
                      );
                }),
              ),
            ),
          [WS_METHODS.serverUninstallAcpRegistryManagedBinary]: (input) =>
            Effect.annotateCurrentSpan({ "acp_registry.agent_id": input.agentId }).pipe(
              Effect.andThen(
                acpRegistryCatalog
                  .uninstallManagedBinary(input)
                  .pipe(Effect.mapError(AcpRegistrySupport.toAcpRegistryOperationError)),
              ),
            ),
          [WS_METHODS.serverAcceptAcpRegistryUrlAuth]: (input) =>
            Effect.annotateCurrentSpan({ "provider.instance_id": input.instanceId }).pipe(
              Effect.andThen(
                acpRegistryRuntimeCoordinator
                  .acceptUrlAuthentication(input)
                  .pipe(Effect.map((accepted) => ({ accepted }))),
              ),
            ),
          [WS_METHODS.serverListAcpRegistrySessions]: (input) =>
            Effect.annotateCurrentSpan({
              "provider.instance_id": input.instanceId,
              "project.id": input.projectId,
            }).pipe(Effect.andThen(acpRegistrySessions.listSessions(input))),
          [WS_METHODS.serverImportAcpRegistrySession]: (input) =>
            Effect.annotateCurrentSpan({
              "provider.instance_id": input.instanceId,
              "project.id": input.projectId,
            }).pipe(Effect.andThen(acpRegistrySessions.importSession(input))),
          [WS_METHODS.serverDeleteAcpRegistrySession]: (input) =>
            Effect.annotateCurrentSpan({
              "provider.instance_id": input.instanceId,
              "project.id": input.projectId,
            }).pipe(Effect.andThen(acpRegistrySessions.deleteSession(input))),
          [WS_METHODS.serverListAcpRegistryProviders]: (input) =>
            Effect.annotateCurrentSpan({
              "provider.instance_id": input.instanceId,
              "project.id": input.projectId,
            }).pipe(Effect.andThen(listAcpRegistryProviders(input))),
          [WS_METHODS.serverSetAcpRegistryProvider]: (input) =>
            Effect.annotateCurrentSpan({
              "provider.instance_id": input.instanceId,
              "project.id": input.projectId,
            }).pipe(Effect.andThen(setAcpRegistryProvider(input))),
          [WS_METHODS.serverDisableAcpRegistryProvider]: (input) =>
            Effect.annotateCurrentSpan({
              "provider.instance_id": input.instanceId,
              "project.id": input.projectId,
            }).pipe(Effect.andThen(disableAcpRegistryProvider(input))),
          [WS_METHODS.serverLogoutAcpRegistry]: (input) =>
            Effect.annotateCurrentSpan({ "provider.instance_id": input.instanceId }).pipe(
              Effect.andThen(
                Effect.gen(function* () {
                  const { instance, manager } = yield* acpRegistrySessions.sessionManager(
                    input.instanceId,
                  );
                  const snapshot = yield* instance.snapshot.getSnapshot;
                  if (snapshot.auth.canLogout !== true) {
                    return yield* new AcpRegistryOperationError({
                      reason: "logout_unsupported",
                      message: "The ACP agent does not advertise logout.",
                    });
                  }
                  if (instance.auth) {
                    yield* providerAuth.logout(input).pipe(
                      Effect.mapError(
                        (cause) =>
                          new AcpRegistryOperationError({
                            reason: "logout_failed",
                            message: "Could not sign out of the ACP agent.",
                            cause,
                          }),
                      ),
                    );
                  } else {
                    yield* providerSessionManager.closeInstance(input.instanceId).pipe(
                      Effect.mapError(
                        (cause) =>
                          new AcpRegistryOperationError({
                            reason: "logout_failed",
                            message: "Could not stop live sessions before ACP logout.",
                            cause,
                          }),
                      ),
                    );
                    yield* manager.logout(config.cwd);
                  }
                  yield* providerRegistry.refreshInstance(input.instanceId);
                  return { loggedOut: true } as const;
                }),
              ),
            ),
          [WS_METHODS.mcpAppsCallTool]: (input) => mcpAppRequests.callTool(input),
          [WS_METHODS.mcpAppsToolInfo]: (input) => mcpAppRequests.toolInfo(input),
          [WS_METHODS.mcpAppsUpdateModelContext]: (input) =>
            mcpAppRequests.updateModelContext(input),
          [WS_METHODS.mcpAppsReadResource]: (input) => mcpAppRequests.readResource(input),
          [WS_METHODS.providerMcpSignInStart]: (input) => mcpSignIn.start(input),
          [WS_METHODS.providerMcpSignInComplete]: (input) => mcpSignIn.complete(input),
          [WS_METHODS.mcpGatewayServers]: (input) => mcpSignIn.gatewayServers(input),
          [WS_METHODS.mcpServerIcons]: () => mcpSignIn.serverIcons,
          [WS_METHODS.mcpGatewaySignInStart]: (input) => mcpSignIn.gatewaySignInStart(input),
          [WS_METHODS.mcpGatewaySignInComplete]: (input) => mcpSignIn.gatewaySignInComplete(input),
          [WS_METHODS.mcpGatewaySignOut]: (input) => mcpSignIn.gatewaySignOut(input),
          [WS_METHODS.providerUploadFeedback]:
            /* Request instrumentation already owns the span; keep this helper in that context. */
            Effect.fnUntraced(
              function* (input) {
                const projection = yield* threadManagement.getThreadRecords(input.threadId, [
                  "providerThreads",
                ]);
                const providerThread =
                  projection.providerThreads.find(
                    (candidate) => candidate.id === projection.thread.activeProviderThreadId,
                  ) ?? projection.providerThreads.at(-1);
                const providerSessionId = providerThread?.providerSessionId ?? null;
                if (providerThread === undefined || providerSessionId === null) {
                  return yield* new ProviderUploadFeedbackError({
                    threadId: input.threadId,
                    cause: "No provider session has run in this thread yet.",
                  });
                }
                const runtime = Option.getOrNull(yield* providerSessionsV2.get(providerSessionId));
                if (runtime === null) {
                  return yield* new ProviderUploadFeedbackError({
                    threadId: input.threadId,
                    cause: "The provider session is no longer running. Send a message first.",
                  });
                }
                if (runtime.uploadFeedback === undefined) {
                  return yield* new ProviderUploadFeedbackError({
                    threadId: input.threadId,
                    cause: `Provider '${runtime.driver}' does not support feedback uploads.`,
                  });
                }
                return yield* runtime.uploadFeedback({
                  providerThread,
                  ...(input.reason === undefined ? {} : { reason: input.reason }),
                });
              },
              (effect, input) =>
                effect.pipe(
                  Effect.mapError((cause) =>
                    isProviderUploadFeedbackError(cause)
                      ? cause
                      : new ProviderUploadFeedbackError({
                          threadId: input.threadId,
                          cause,
                        }),
                  ),
                ),
            ),
          [WS_METHODS.serverUpdateProvider]: (input) =>
            providerMaintenanceRunner.updateProvider(input),
          [WS_METHODS.providerConsumeResetCredit]:
            /* Request instrumentation already owns the span; keep this helper in that context. */
            Effect.fnUntraced(function* (input) {
              if ("sourceId" in input) return yield* usageLimitSources.consumeResetCredit(input);
              const instance = yield* providerInstances.getInstance(input.instanceId);
              if (instance === undefined || !instance.enabled) {
                return yield* new ProviderSetupError({
                  instanceId: input.instanceId,
                  operation: "consume-reset-credit",
                  detail: instance ? "This provider is disabled." : "Provider instance not found.",
                });
              }
              if (instance.consumeResetCredit === undefined) {
                return yield* new ProviderSetupError({
                  instanceId: input.instanceId,
                  operation: "consume-reset-credit",
                  detail: "This provider does not bank reset credits.",
                });
              }
              const outcome = yield* instance.consumeResetCredit(input.creditId).pipe(
                Effect.mapError(
                  (error) =>
                    new ProviderSetupError({
                      instanceId: input.instanceId,
                      operation: "consume-reset-credit",
                      detail: error.detail,
                      cause: error,
                    }),
                ),
              );
              return { outcome };
            }),
          [WS_METHODS.providerAuthStart]: (input) => providerAuth.start(input, currentSessionId),
          [WS_METHODS.providerAuthRespond]: (input) =>
            Effect.annotateCurrentSpan({ instanceId: input.instanceId }).pipe(
              Effect.andThen(providerAuth.respond(input, currentSessionId)),
            ),
          [WS_METHODS.providerAuthComplete]: (input) =>
            providerAuth.complete(input, currentSessionId),
          [WS_METHODS.chatGptReconnectProfile]: (input) => providerAuth.reconnectProfile(input),
          [WS_METHODS.chatGptImportProfile]: (input) => providerAuth.importProfile(input),
          [WS_METHODS.chatGptHandoffSubscribe]: (input) =>
            subscribeChatGptHandoff(input, currentSessionId),
          [WS_METHODS.providerAuthCancel]: (input) => providerAuth.cancel(input, currentSessionId),
          [WS_METHODS.providerAuthRemoveMethod]: (input) => providerAuth.removeMethod(input),
          [WS_METHODS.providerAuthLogout]: (input) => providerAuth.logout(input),
          [WS_METHODS.providerAuthSubscribe]: (input) =>
            providerAuth.subscribe(input, currentSessionId),
          [WS_METHODS.providerInstallStart]: (input) => providerInstallation.start(input),
          [WS_METHODS.providerInstallCancel]: (input) => providerInstallation.cancel(input),
          [WS_METHODS.providerInstallSubscribe]: (input) => providerInstallation.subscribe(input),
          [WS_METHODS.providerInstallRemove]: (input) => providerInstallation.remove(input),
          [WS_METHODS.serverUpdateServer]: (input) => serverSelfUpdate.update(input),
          [WS_METHODS.serverGetNpmRelease]: (input) => npmRelease.get(input),
          [WS_METHODS.serverUpdateServerWithProgress]: (input) =>
            ServerSelfUpdate.updateProgressStream(serverSelfUpdate, input),
          [WS_METHODS.serverCommitDesktopUpdate]: (input) =>
            serverSelfUpdate.commitDesktopUpdate(input.requestId),
          [WS_METHODS.serverRunStorageCleanup]: () => storageCleanup.runNow,
          [WS_METHODS.serverGetStorageCleanupReport]: () => storageCleanup.reports,
          [WS_METHODS.serverGetDatabaseStorage]: () => databaseStorage.status,
          [WS_METHODS.serverReclaimDatabaseSpace]: () => databaseStorage.requestReclaim,
          [WS_METHODS.peerLinksList]: (_input) =>
            peerLinks.list.pipe(Effect.map((links) => ({ links }))),
          [WS_METHODS.peerLinksNames]: (_input) =>
            peerLinks.names.pipe(Effect.map((links) => ({ links }))),
          [WS_METHODS.peerLinksLink]: (input) => peerLinks.link(input),
          [WS_METHODS.peerLinksUnlink]: ({ environmentId }) => peerLinks.unlink(environmentId),
          [WS_METHODS.peerLinksSubscribeThread]: (input) => peerThreadRelay.subscribe(input),
          [WS_METHODS.peerLinksThreadHistoryPage]: (input) =>
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
              Effect.andThen(peerThreadRelay.historyPage(input)),
            ),
          [WS_METHODS.peerLinksThreadItem]: (input) =>
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
              Effect.andThen(peerThreadRelay.item(input)),
            ),
          [WS_METHODS.peerLinksPairClient]: (input) =>
            peerClientPairing.request(input, currentSession),
          [WS_METHODS.peerLinksPairLink]: (input) =>
            peerClientPairing.requestForLink(input, currentSession),
          [WS_METHODS.peerLinksAnswerRequest]: (input) =>
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
              Effect.andThen(peerLinkRequests.answer(input)),
            ),
          [WS_METHODS.toolsAgentMcpServers]: () => agentMcpServers.list,
          [WS_METHODS.toolsList]: Effect.fnUntraced(function* (input) {
            const thread =
              input.threadId === undefined
                ? undefined
                : (yield* threadManagement.getThreadRecords(input.threadId, []).pipe(
                    Effect.mapError(
                      (cause) =>
                        new AgentToolsListError({
                          message: `Couldn't read thread ${input.threadId}.`,
                          cause,
                        }),
                    ),
                  )).thread;
            const projectId = thread?.projectId ?? input.projectId ?? null;
            // Some providers (Claude) scan skills per folder: the thread's worktree or project root.
            const cwd =
              thread?.worktreePath ??
              (projectId === null
                ? undefined
                : Option.getOrUndefined(
                    Option.map(
                      yield* projectService
                        .getById(projectId)
                        .pipe(Effect.orElseSucceed(() => Option.none())),
                      (project) => project.workspaceRoot,
                    ),
                  ));
            if (cwd !== undefined) {
              const scanCwd = yield* projectService.workspaceScanDirectory(cwd);
              yield* Effect.forEach(
                (yield* providerRegistry.getProviders).filter((provider) => provider.enabled),
                (provider) =>
                  providerRegistry.refreshWorkspaceSnapshot({
                    instanceId: provider.instanceId,
                    cwd,
                    scanCwd,
                  }),
                { concurrency: "unbounded", discard: true },
              );
            }
            return listAgentTools({
              settings: yield* serverSettings.getSettings,
              projectId,
              overrides: thread?.toolOverrides,
              providers: yield* providerRegistry.getProviders,
              cwd,
            });
          }),
          [WS_METHODS.threadHandoffOptions]: ({ threadId }) =>
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": threadId }).pipe(
              Effect.andThen(threadHandoff.options(threadId)),
            ),
          [WS_METHODS.threadHandoffStart]: (input) =>
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
              Effect.andThen(threadHandoff.start(input)),
            ),
          [WS_METHODS.threadHandoffAdopt]: ({ threadId }) =>
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": threadId }).pipe(
              Effect.andThen(threadHandoff.adopt(threadId)),
              Effect.as({}),
            ),
          [WS_METHODS.threadHandoffCancel]: (input) =>
            Effect.annotateCurrentSpan({ "orchestration_v2.thread_id": input.threadId }).pipe(
              Effect.andThen(threadHandoff.cancel(input)),
              Effect.as({}),
            ),
          [WS_METHODS.serverDiscoverSourceControl]: (_input) => sourceControlDiscovery.discover,
          [WS_METHODS.serverCheckSecretSource]: (input) => secretCheck.check(input.source),
          [WS_METHODS.serverGetTraceDiagnostics]: (_input) =>
            TraceDiagnostics.readTraceDiagnostics({
              traceFilePath: config.serverTracePath,
              maxFiles: config.traceMaxFiles,
            }),
          [WS_METHODS.serverGetProcessDiagnostics]: (_input) => processDiagnostics.read,
          [WS_METHODS.serverGetHostResources]: (_input) => hostResources.read,
          [WS_METHODS.serverGetProcessResourceHistory]: (input) =>
            processResourceMonitor.readHistory(input),
          [WS_METHODS.serverGetUsageSummary]: (input) =>
            Effect.all([providerRegistry.getProviders, inferenceServers.current]).pipe(
              Effect.flatMap(([providers, servers]) =>
                usage.readSummary(input, collectLocalUsageModels(providers, servers)),
              ),
            ),
          [WS_METHODS.serverRefreshUsageRates]: (_input) => usage.refreshRates,
          [WS_METHODS.serverCheckOtlpEndpoint]: (input) => otlpEndpointCheck.check(input),
          [WS_METHODS.serverListTextGeneratorModels]: (input) => textGenerators.listModels(input),
          [WS_METHODS.serverPrepareTriage]: (input) => triage.prepare(input),
          [WS_METHODS.serverSignalProcess]: (input) => processDiagnostics.signal(input),
          [WS_METHODS.cloudGetRelayClientStatus]: (_input) => relayClient.resolve,
          [WS_METHODS.cloudInstallRelayClient]: (_input) =>
            Stream.callback<RelayClientInstallProgressEvent, RelayClientInstallFailedError>(
              (queue) =>
                relayClient
                  .installWithProgress((event) => Queue.offer(queue, event).pipe(Effect.asVoid))
                  .pipe(
                    Effect.flatMap((status) =>
                      Queue.offer(queue, {
                        type: "complete",
                        status,
                      }),
                    ),
                    Effect.catchTags({
                      RelayClientInstallError: (error) =>
                        Queue.fail(
                          queue,
                          new RelayClientInstallFailedError({
                            reason: error.reason,
                            message: error.message,
                          }),
                        ),
                    }),
                    Effect.andThen(Queue.end(queue)),
                    Effect.forkScoped,
                  ),
            ),
          [WS_METHODS.pullRequestsList]: (input) => pullRequests.list(input),
          [WS_METHODS.pullRequestsListStats]: (input) => pullRequests.listStats(input),
          [WS_METHODS.pullRequestsFilterOptions]: (input) => pullRequests.filterOptions(input),
          [WS_METHODS.pullRequestsRoutingIdentity]: (input) => pullRequests.routingIdentity(input),
          [WS_METHODS.pullRequestsRouting]: (input) => pullRequests.routing(input),
          [WS_METHODS.pullRequestsSummary]: (input) =>
            withPullRequestViewer(input, pullRequests.summary(input)),
          [WS_METHODS.pullRequestsStack]: (input) =>
            withPullRequestViewer(input, pullRequests.stack(input)),
          [WS_METHODS.pullRequestsLinkedThreads]: (input) =>
            resolvePullRequestSyncKey(input).pipe(
              Effect.flatMap((key) =>
                key === null
                  ? Effect.succeed({ threads: [] })
                  : listLinkedPullRequestThreads(key).pipe(
                      Effect.provideService(SqlClient.SqlClient, sql),
                    ),
              ),
            ),
          [WS_METHODS.pullRequestsDetail]: (input) =>
            withPullRequestViewer(input, openedPullRequestRead(pullRequests.detail(input))),
          [WS_METHODS.pullRequestsPreview]: (input) =>
            withPullRequestViewer(input, pullRequests.preview(input)),
          [WS_METHODS.pullRequestsChecks]: (input) =>
            withPullRequestViewer(input, pullRequests.checks(input)),
          [WS_METHODS.pullRequestsActivity]: (input) =>
            withPullRequestViewer(input, openedPullRequestRead(pullRequests.activity(input))),
          [WS_METHODS.pullRequestsArtifacts]: (input) =>
            withPullRequestViewer(input, pullRequests.artifacts(input)).pipe(
              Effect.map(({ items, hasNextPage }) => {
                const requested = input.html;
                if (requested) {
                  const report = items.find(
                    (item) =>
                      item.number === requested.number && item.updatedAt === requested.updatedAt,
                  );
                  return { items: [], hasNextPage, html: report?.html };
                }
                return {
                  items: items.map(
                    ({ number, name, author, commitSha, markdown, html, updatedAt }) => ({
                      number,
                      name,
                      author,
                      commitSha,
                      markdown,
                      htmlUpdatedAt: html === undefined ? undefined : updatedAt,
                    }),
                  ),
                  hasNextPage,
                };
              }),
            ),
          [WS_METHODS.pullRequestsReviewGuide]: (input) =>
            withPullRequestViewer(input, reviewGuides.get(input)),
          [WS_METHODS.pullRequestsGenerateReviewGuide]: (input) =>
            withPullRequestViewer(input, reviewGuides.generate(input)),
          [WS_METHODS.pullRequestsThreadComments]: (input) =>
            withPullRequestViewer(input, pullRequests.threadComments(input)),
          [WS_METHODS.pullRequestsDiffFileContents]: (input) =>
            withPullRequestViewer(input, pullRequests.diffFileContents(input)),
          [WS_METHODS.pullRequestsFilesViewed]: (input) =>
            withPullRequestViewer(input, pullRequests.filesViewed(input)),
          [WS_METHODS.pullRequestsChangeBreakdown]: (input) =>
            withPullRequestViewer(input, pullRequests.changeBreakdown(input)),
          [WS_METHODS.pullRequestsSetFilesViewed]: (input) =>
            withPullRequestViewer(input, pullRequests.setFilesViewed(input)),
          [WS_METHODS.pullRequestsRunAction]: (input) =>
            withPullRequestViewer(input, pullRequests.runAction(input)).pipe(
              Effect.tap(() =>
                resolvePullRequestSyncKey(input).pipe(
                  Effect.flatMap((key) =>
                    key === null ? Effect.void : pullRequestSync.requestSync(key),
                  ),
                ),
              ),
            ),
          [WS_METHODS.pullRequestsUpdate]: (input) =>
            withPullRequestViewer(input, pullRequests.update(input)),
          [WS_METHODS.pullRequestsComment]: (input) =>
            withPullRequestViewer(input, pullRequests.comment(input)),
          [WS_METHODS.pullRequestsUpdateComment]: (input) =>
            withPullRequestViewer(input, pullRequests.updateComment(input)),
          [WS_METHODS.pullRequestsSubmitReview]: (input) =>
            withPullRequestViewer(input, pullRequests.submitReview(input)),
          [WS_METHODS.pullRequestsReplyToThread]: (input) =>
            withPullRequestViewer(input, pullRequests.replyToThread(input)),
          [WS_METHODS.pullRequestsSetThreadResolution]: (input) =>
            withPullRequestViewer(input, pullRequests.setThreadResolution(input)),
          [WS_METHODS.pullRequestsSetReaction]: (input) =>
            withPullRequestViewer(input, pullRequests.setReaction(input)),
          [WS_METHODS.pullRequestsReportState]: (input) => pullRequests.reportState(input),
          [WS_METHODS.pullRequestsInvalidate]: (input) =>
            pullRequests
              .invalidate(input, { notifyReaders: true })
              .pipe(
                Effect.andThen(
                  input.reference === undefined || input.filesViewedOnly === true
                    ? Effect.void
                    : resolvePullRequestSyncKey(input.reference).pipe(
                        Effect.flatMap((key) =>
                          key === null ? Effect.void : pullRequestSync.requestSync(key),
                        ),
                      ),
                ),
              ),
          [WS_METHODS.pullRequestsSubscribeRefreshes]: (input) =>
            input.scoped === true
              ? pullRequests.subscribeRefreshEvents
              : pullRequests.subscribeRefreshes,
          [WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes]: () =>
            pullRequests.subscribeLinkedThreadRefreshes,
          [WS_METHODS.pullRequestsReviewerCandidates]: (input) =>
            withPullRequestViewer(input, pullRequests.reviewerCandidates(input)),
          [WS_METHODS.pullRequestsRequestReviewers]: (input) =>
            withPullRequestViewer(input, pullRequests.requestReviewers(input)),
          [WS_METHODS.pullRequestsLabelCandidates]: (input) =>
            withPullRequestViewer(input, pullRequests.labelCandidates(input)),
          [WS_METHODS.pullRequestsSetLabels]: (input) =>
            withPullRequestViewer(input, pullRequests.setLabels(input)),
          [WS_METHODS.sourceControlLookupRepository]: (input) =>
            sourceControlRepositories.lookupRepository(input),
          [WS_METHODS.sourceControlCloneRepository]: (input) =>
            sourceControlRepositories.cloneRepository(input),
          [WS_METHODS.sourceControlPublishHost]: (input) =>
            sourceControlRepositories.publishHost(input),
          [WS_METHODS.sourceControlSignInStart]: (input) => sourceControlSignIn.start(input),
          [WS_METHODS.sourceControlSignInWait]: (input) => sourceControlSignIn.wait(input),
          [WS_METHODS.sourceControlSignInCancel]: (input) => sourceControlSignIn.cancel(input),
          [WS_METHODS.sourceControlAppAccess]: (input) => sourceControlSignIn.access(input),
          [WS_METHODS.sourceControlStarred]: (input) => sourceControlSignIn.starred(input),
          [WS_METHODS.sourceControlStar]: (input) => sourceControlSignIn.star(input),
          [WS_METHODS.projectCloneStart]: (input) =>
            projectCloneTracker.start(input, {
              createProject: (project) =>
                projectService
                  .create({
                    commandId: CommandId.make(`project-clone-create:${project.projectId}`),
                    projectId: project.projectId,
                    title: project.title,
                    workspaceRoot: project.workspaceRoot,
                    createWorkspaceRootIfMissing: true,
                  })
                  .pipe(
                    Effect.asVoid,
                    Effect.mapError((cause) =>
                      cause._tag === "ProjectConflictError"
                        ? cause
                        : new OrchestrationDispatchCommandError({
                            message: "Failed to create clone project.",
                            cause,
                          }),
                    ),
                  ),
              onCloned: (clone) =>
                projectService.finishClone(clone).pipe(
                  Effect.flatMap((project) => refreshStatusForCwd(project.workspaceRoot)),
                  Effect.ignoreCause({ log: true }),
                ),
            }),
          [WS_METHODS.projectsEnsureScratch]: () =>
            managedFolders.ensureScratchProject.pipe(
              Effect.mapError(
                (cause) => new OrchestrationDispatchCommandError({ message: cause.message, cause }),
              ),
            ),
          [WS_METHODS.projectsCreateNew]: (input) =>
            managedFolders
              .createNamedProject(input)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationDispatchCommandError({ message: cause.message, cause }),
                ),
              ),
          [WS_METHODS.threadsMoveWorkspace]: (input) =>
            threadWorkspace
              .moveWorkspace(input)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationDispatchCommandError({ message: cause.message, cause }),
                ),
              ),
          [WS_METHODS.projectsCreateFromThread]: (input) =>
            threadWorkspace
              .promote(input)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationDispatchCommandError({ message: cause.message, cause }),
                ),
              ),
          [WS_METHODS.projectCloneCancel]: (input) =>
            projectCloneTracker
              .cancel(input.projectId)
              .pipe(Effect.map((applied) => ({ applied }))),
          [WS_METHODS.projectCloneRetry]: (input) =>
            projectCloneTracker.retry(input.projectId).pipe(Effect.map((applied) => ({ applied }))),
          [WS_METHODS.subscribeProjectClones]: () => projectCloneTracker.stream,
          [WS_METHODS.sourceControlPublishRepository]: (input) =>
            sourceControlRepositories.publishRepository(input).pipe(
              // A failed push still leaves the new remote added.
              Effect.ensuring(
                repositoryIdentityResolver
                  .resolve(input.cwd, { refresh: true })
                  .pipe(Effect.ignore, Effect.andThen(refreshStatusForCwd(input.cwd))),
              ),
            ),
          [WS_METHODS.projectsSearchEntries]: (input) =>
            workspaceEntries.search(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectSearchEntriesError({
                    cwd: input.cwd,
                    queryLength: input.query.length,
                    limit: input.limit,
                    ...projectEntriesFailureContext(cause),
                    cause,
                  }),
              ),
            ),
          [WS_METHODS.projectsSearchContents]: (input) =>
            workspaceEntries.searchContents(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectSearchContentsError({
                    cwd: input.cwd,
                    queryLength: input.query.length,
                    limit: input.limit,
                    ...projectEntriesFailureContext(cause),
                    cause,
                  }),
              ),
            ),
          [WS_METHODS.projectsListIgnoredFiles]: (input) =>
            workspaceEntries.listIgnoredFiles(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectListEntriesError({
                    ...input,
                    ...projectEntriesFailureContext(cause),
                    cause,
                  }),
              ),
            ),
          [WS_METHODS.projectsReadFile]: (input) =>
            workspaceFileSystem.readFile(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectReadFileError({
                    ...input,
                    ...projectFileFailureContext(cause),
                    cause,
                  }),
              ),
            ),
          [WS_METHODS.projectsWriteFile]: (input) =>
            workspaceFileSystem.writeFile(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectWriteFileError({
                    cwd: input.cwd,
                    relativePath: input.relativePath,
                    ...projectFileFailureContext(cause),
                    cause,
                  }),
              ),
            ),
          [WS_METHODS.projectsMutate]: (mutation) =>
            startup.enqueueCommand(mutateProject(mutation)).pipe(
              Effect.mapError(
                (cause) =>
                  new ProjectMutationError({
                    commandId: mutation.commandId,
                    message:
                      cause._tag === "ProjectNotEmptyError" || cause._tag === "ProjectInvalidError"
                        ? cause.message
                        : "Failed to mutate project.",
                    cause,
                  }),
              ),
            ),
          [WS_METHODS.shellOpenInEditor]: (input) => externalLauncher.launchEditor(input),
          [WS_METHODS.filesystemGetMetadata]: (input) => workspaceFileSystem.getMetadata(input),
          [WS_METHODS.filesystemBrowse]: (input) =>
            workspaceEntries.browse(input).pipe(
              Effect.mapError(
                (cause) =>
                  new FilesystemBrowseError({
                    ...input,
                    ...filesystemBrowseFailureContext(cause),
                    cause,
                  }),
              ),
            ),
          [WS_METHODS.workspaceListFolders]: (input) => workspaceFolders.list(input),
          [WS_METHODS.workspaceScanFolders]: (input) => workspaceFolders.scan(input),
          [WS_METHODS.workspaceTaskFolder]: (input) =>
            taskFolders.find(input.worktreePath).pipe(Effect.map((taskFolder) => ({ taskFolder }))),
          [WS_METHODS.workspaceAddTaskFolderRepository]: (input) =>
            taskFolders.addRepository(input),
          [WS_METHODS.workspaceLayoutCommands]: (input) =>
            taskFolders.layoutCommands(input.projectId),
          // The one place an approval is recorded: a person's client session, behind the scope.
          [WS_METHODS.workspaceApproveLayoutCommands]: (input) =>
            Effect.forEach(
              input.approvals,
              (approval) =>
                layoutCommandApprovalWrites.set({ projectId: input.projectId, ...approval }),
              { discard: true },
            ).pipe(Effect.andThen(taskFolders.layoutCommands(input.projectId))),
          [WS_METHODS.attachmentsCreateUploadUrl]: (input) => issueAttachmentUploadUrl(input),
          [WS_METHODS.attachmentsDelete]: (input) => deletePendingAttachment(input.attachmentId),
          [WS_METHODS.agentSessionsScan]: () => agentSessionScanner.scan,
          [WS_METHODS.agentSessionsImport]: (input) =>
            agentSessionImporter.importRecentAgentThreads(input),
          [WS_METHODS.assetsCreateUrl]:
            /* Request instrumentation already owns the span; keep this helper in that context. */
            Effect.fnUntraced(function* (input) {
              const path = yield* Path.Path;
              if (
                input.resource._tag === "attachment" ||
                input.resource._tag === "native-app-icon" ||
                input.resource._tag === "environment-theme-background" ||
                input.resource._tag === "tool-output-image" ||
                input.resource._tag === SOURCE_CONTROL_MEDIA_ASSET ||
                // A network path is served only from the thread's project, looked up below.
                (input.resource._tag === "media-file" &&
                  path.isAbsolute(input.resource.path) &&
                  !isNetworkPath(input.resource.path))
              ) {
                return yield* issueAssetUrl({ resource: input.resource });
              }
              if (input.resource._tag === "draft-workspace-file") {
                return yield* issueAssetUrl({
                  resource: input.resource,
                  workspaceRoot: input.resource.cwd,
                });
              }
              if (input.resource._tag === "project-favicon") {
                const project = yield* projectStore
                  .findActiveByWorkspaceRoot(input.resource.cwd)
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new AssetWorkspaceContextResolutionError({
                          resource: input.resource,
                          cause,
                        }),
                    ),
                  );
                if (Option.isNone(project)) {
                  return yield* new AssetWorkspaceContextNotFoundError({
                    resource: input.resource,
                  });
                }
                // Clone projects precede their files; clients retry asset URLs after clone completion.
                const clone = yield* projectCloneTracker.get(project.value.projectId);
                return yield* issueAssetUrl({
                  resource: input.resource,
                  ...(project.value.faviconPath
                    ? { projectFaviconPath: project.value.faviconPath }
                    : {}),
                  ...(clone !== null && clone.destinationPath === project.value.workspaceRoot
                    ? { projectCheckout: clone.phase === "done" ? "cloned" : "pending" }
                    : {}),
                });
              }
              const thread = yield* threadManagement
                .getThreadRecords(input.resource.threadId, [])
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new AssetWorkspaceContextResolutionError({
                        resource: input.resource,
                        cause,
                      }),
                  ),
                );
              const project = yield* projectService.getById(thread.thread.projectId).pipe(
                Effect.mapError(
                  (cause) =>
                    new AssetWorkspaceContextResolutionError({
                      resource: input.resource,
                      cause,
                    }),
                ),
              );
              if (Option.isNone(project)) {
                return yield* new AssetWorkspaceContextNotFoundError({
                  resource: input.resource,
                });
              }
              return yield* issueAssetUrl({
                resource: input.resource,
                workspaceRoot: thread.thread.worktreePath ?? project.value.workspaceRoot,
              });
            }),
          [WS_METHODS.assetsPersistChatAttachments]: (input) =>
            persistChatAttachments(input).pipe(Effect.map((attachments) => ({ attachments }))),
          [WS_METHODS.subscribeVcsBranch]: (input) =>
            vcsStatusBroadcaster.streamBranchStatus(input),
          [WS_METHODS.vcsRefreshBranch]: (input) =>
            vcsStatusBroadcaster.refreshBranchStatus(input).pipe(Effect.asVoid),
          [WS_METHODS.subscribeWorktreeSetup]: (input) => worktreeSetupTracker.stream(input),
          [WS_METHODS.worktreeSetupCancel]: (input) =>
            worktreeSetupTracker
              .cancel(input.threadId)
              .pipe(Effect.map((cancelled) => ({ cancelled }))),
          [WS_METHODS.vcsRefreshStatus]: (input) =>
            vcsStatusBroadcaster
              .refreshStatus(input.cwd, { localOnly: input.localOnly ?? false })
              .pipe(
                Effect.map((result) =>
                  input.omitResult === true
                    ? {
                        omitted: true as const,
                        ...(result.refsDigest === undefined
                          ? {}
                          : { refsDigest: result.refsDigest }),
                      }
                    : result,
                ),
              ),
          [WS_METHODS.vcsPull]: (input) =>
            gitWorkflow.pullCurrentBranch(input.cwd).pipe(
              Effect.matchCauseEffect({
                onFailure: (cause) => Effect.failCause(cause),
                onSuccess: (result) =>
                  refreshStatusForCwd(input.cwd).pipe(
                    Effect.ignore({ log: true }),
                    Effect.as(result),
                  ),
              }),
            ),
          [WS_METHODS.gitRunStackedAction]: (input) =>
            Stream.unwrap(
              Effect.context<Effect.Services<ReturnType<typeof assertCheckoutIdle>>>().pipe(
                Effect.map((services) =>
                  runGitStackedActionStream(input, {
                    gitWorkflow,
                    refreshStatus: refreshStatusForCwd,
                    beforeCheckout: assertCheckoutIdle(
                      "GitWorkflowService.runStackedAction",
                      input.cwd,
                    ).pipe(Effect.provide(services)),
                    onSuccess: (result) =>
                      (input.threadId === undefined
                        ? Effect.void
                        : linkCreatedPullRequest({
                            threadId: input.threadId,
                            cwd: input.cwd,
                            result,
                            commandId: serverCommandId("pr-created-link"),
                          }).pipe(
                            Effect.provideService(Orchestrator.OrchestratorV2, orchestrationEngine),
                            Effect.provideService(ProjectService.ProjectService, projectService),
                            Effect.provideService(
                              RepositoryIdentityResolver.RepositoryIdentityResolver,
                              repositoryIdentityResolver,
                            ),
                          )
                      ).pipe(
                        Effect.andThen(
                          refreshPushedPullRequests(input, result).pipe(
                            Effect.provideService(Orchestrator.OrchestratorV2, orchestrationEngine),
                            Effect.provideService(ProjectStore.ProjectStoreV2, projectStore),
                            Effect.provideService(
                              PullRequestService.PullRequestService,
                              pullRequests,
                            ),
                          ),
                        ),
                      ),
                  }),
                ),
              ),
            ),
          [WS_METHODS.gitResolvePullRequest]: (input) => gitWorkflow.resolvePullRequest(input),
          [WS_METHODS.gitPreparePullRequestThread]: (input) =>
            (input.mode === "local"
              ? captureBeforeCheckout(
                  "GitWorkflowService.preparePullRequestThread",
                  input.cwd,
                ).pipe(
                  Effect.flatMap((beforeCheckout) =>
                    gitWorkflow.preparePullRequestThread(input, { beforeCheckout }),
                  ),
                )
              : gitWorkflow.preparePullRequestThread(input)
            ).pipe(Effect.tap(() => refreshStatusForCwd(input.cwd))),
          [WS_METHODS.vcsListRefs]: (input) => gitWorkflow.listRefs(input),
          [WS_METHODS.vcsCreateWorktree]: (input) =>
            // A project that tracks repositories gets a task folder, as its new worktree threads do.
            taskFolders.createForProjectFolder(input, { projectCommands }).pipe(
              Effect.mapError(
                (cause) =>
                  new GitCommandError({
                    operation: "TaskFolders.create",
                    command: "git worktree add",
                    cwd: input.cwd,
                    detail: cause.detail,
                  }),
              ),
              Effect.filterOrElse(
                (created) => created !== null,
                () => gitWorkflow.createWorktree(input),
              ),
              Effect.tap(() => refreshStatusForCwd(input.cwd)),
            ),
          [WS_METHODS.vcsRemoveWorktree]: (input) =>
            taskFolders
              .removeWorktree({
                cwd: input.cwd,
                path: input.path,
                force: input.force === true,
                projectCommands,
              })
              .pipe(
                Effect.mapError((cause) =>
                  cause._tag === "TaskFolderError"
                    ? new GitCommandError({
                        operation: "TaskFolders.remove",
                        command: "git worktree remove",
                        cwd: input.cwd,
                        detail: cause.detail,
                      })
                    : cause,
                ),
                // No project-root refresh here: the client awaits vcs.refreshStatus right after, and a
                // second refresh would queue behind this one and reread an unchanged repository.
                // Subscribers of the removed checkout learn it is no longer a repository.
                Effect.tap(() =>
                  vcsStatusBroadcaster
                    .refreshLocalStatus(input.path)
                    .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid),
                ),
              ),
          [WS_METHODS.vcsCreateRef]: (input) =>
            (input.switchRef
              ? captureBeforeCheckout("GitWorkflowService.createRef", input.cwd).pipe(
                  Effect.flatMap((beforeCheckout) =>
                    gitWorkflow.createRef(input, { beforeCheckout }),
                  ),
                )
              : gitWorkflow.createRef(input)
            ).pipe(
              Effect.tap(() =>
                input.switchRef
                  ? vcsStatusBroadcaster.refreshAfterCheckout(input.cwd)
                  : refreshStatusForCwd(input.cwd),
              ),
            ),
          [WS_METHODS.vcsSwitchRef]: (input) =>
            captureBeforeCheckout("GitWorkflowService.switchRef", input.cwd).pipe(
              Effect.flatMap((beforeCheckout) => gitWorkflow.switchRef(input, { beforeCheckout })),
              Effect.tap(() => vcsStatusBroadcaster.refreshAfterCheckout(input.cwd)),
            ),
          [WS_METHODS.vcsInit]: (input) =>
            vcsProvisioning
              .initRepository(input)
              .pipe(Effect.tap(() => refreshStatusForCwd(input.cwd))),
          [WS_METHODS.reviewGetBranchCommits]: (input) => review.getBranchCommits(input),
          [WS_METHODS.reviewGetDiffFileContents]: (input) => review.getDiffFileContents(input),
          [WS_METHODS.previewOpen]: (input) => previewManager.open(input),
          [WS_METHODS.previewResize]: (input) => previewManager.resize(input),
          [WS_METHODS.previewAdjust]: (input) => previewManager.adjust(input),
          [WS_METHODS.previewClose]: (input) => previewManager.close(input),
          [WS_METHODS.previewList]: (input) => previewManager.list(input),
          [WS_METHODS.previewClearProfile]: (input) => serverBrowser.clearProfile(input.profileId),
          [WS_METHODS.previewReportProfiles]: (input) => reportProfiles(input),
          [WS_METHODS.previewReportStatus]: (input) => previewManager.reportStatus(input),
          [WS_METHODS.subscribePreviewEvents]: (_input) => previewManager.events,
          [WS_METHODS.subscribeHtmlPreviewTheme]: ({ threadId, theme }) =>
            threadViewers.watchPreviewTheme(threadId, theme),
          [WS_METHODS.deviceConfigure]: (input) => deviceService.configure(input),
          [WS_METHODS.deviceTestHost]: (input) => deviceService.testHost(input),
          [WS_METHODS.deviceEasAccount]: (input) => deviceService.easAccount(input),
          [WS_METHODS.deviceSimlockIdentity]: (input) => deviceService.simlockIdentity(input),
          [WS_METHODS.deviceList]: (input) =>
            input.inspectOnly && !input.updateTool
              ? deviceService.inspect
              : authorizeEffect(
                  requiredScopeForDeviceList(input),
                  input.updateTool
                    ? deviceService.updateTool(input.updateTool)
                    : input.retryHostId
                      ? deviceService.retryHost(input.retryHostId)
                      : deviceService.list,
                ),
          [WS_METHODS.deviceOpen]: (input) =>
            threadWorkspaceRoot(input.threadId).pipe(
              Effect.flatMap((workspaceRoot) => deviceService.open(input, { workspaceRoot })),
            ),
          [WS_METHODS.deviceClose]: (input) => deviceService.close(input),
          [WS_METHODS.deviceShutdown]: (input) => deviceService.shutdown(input),
          [WS_METHODS.deviceDetail]: (input) => deviceService.detail(input),
          [WS_METHODS.deviceAction]: (input) => deviceService.action(input),
          [WS_METHODS.subscribeDeviceState]: (_input) => DeviceService.stateStream(deviceService),
          [WS_METHODS.previewStopLocalServer]: (input) => portDiscovery.stopServer(input),
          [WS_METHODS.subscribeDiscoveredLocalServers]: (input) =>
            Stream.callback<DiscoveredLocalServerList>((queue) =>
              Effect.gen(function* () {
                const configuredUrls = input.configuredUrls ?? [];
                yield* portDiscovery.retain;
                const initial = yield* portDiscovery.scan(configuredUrls);
                const initialScannedAt = DateTime.formatIso(yield* DateTime.now);
                yield* Queue.offer(queue, {
                  servers: initial,
                  scannedAt: initialScannedAt,
                  configuredUrlProbing: true,
                });
                yield* portDiscovery.subscribe(
                  { configuredUrls, initialSnapshot: initial },
                  (servers) =>
                    Effect.gen(function* () {
                      const scannedAt = DateTime.formatIso(yield* DateTime.now);
                      yield* Queue.offer(queue, {
                        servers,
                        scannedAt,
                        configuredUrlProbing: true,
                      });
                    }),
                );
              }),
            ),
          [WS_METHODS.serverGetInferenceUsage]: (input) =>
            inferenceRequests.summarize(input.window),
          [WS_METHODS.serverGetThreadInferenceRequest]: (input) =>
            inferenceRequests
              .latestForThread(input.threadId)
              .pipe(Effect.map((last) => ({ last }))),
          [WS_METHODS.serverRefreshInferenceServers]: (input) =>
            inferenceServers
              .refresh(input.id)
              .pipe(Effect.map((snapshots) => ({ inferenceServers: snapshots }))),
          [WS_METHODS.serverDiscoverInferenceServers]: (input) =>
            inferenceDiscovery.discover(input),
          [WS_METHODS.serverGetThreadInferenceStop]: (input) =>
            inferenceStops.latest(input.threadId).pipe(Effect.map((stop) => ({ stop }))),
          [WS_METHODS.serverCheckInferenceModelImages]: (input) =>
            inferenceImageChecks.check(input),
          [WS_METHODS.trainingListCuratedThreads]: (input) =>
            trainingService.listCuratedThreads(input),
          [WS_METHODS.trainingSetCuratedThread]: (input) => trainingService.setCuratedThread(input),
          [WS_METHODS.trainingGetCapabilities]: (_input) => trainingService.getCapabilities,
          [WS_METHODS.trainingListDatasets]: (_input) => trainingService.listDatasets,
          [WS_METHODS.trainingGetDataset]: (input) => trainingService.getDataset(input),
          [WS_METHODS.trainingPreviewDataset]: (input) => trainingService.previewDataset(input),
          [WS_METHODS.trainingCreateDataset]: (input) => trainingService.createDataset(input),
          [WS_METHODS.trainingConvertDpoDatasetToSft]: (input) =>
            trainingService.convertDpoDatasetToSft(input),
          [WS_METHODS.trainingDeleteDataset]: (input) => trainingService.deleteDataset(input),
          [WS_METHODS.trainingListJobs]: (_input) => trainingService.listJobs,
          [WS_METHODS.trainingGetJob]: (input) => trainingService.getJob(input),
          [WS_METHODS.trainingGetJobLogs]: (input) => trainingService.getJobLogs(input),
          [WS_METHODS.trainingSubscribe]: (_input) => trainingService.subscribe,
          [WS_METHODS.trainingStartJob]: (input) => trainingService.startJob(input),
          [WS_METHODS.trainingCancelJob]: (input) => trainingService.cancelJob(input),
          [WS_METHODS.trainingFuseArtifact]: (input) => trainingService.fuseArtifact(input),
          [WS_METHODS.trainingServeArtifact]: (input) => trainingService.serveArtifact(input),
          [WS_METHODS.trainingStopServedArtifact]: (input) =>
            trainingService.stopServedArtifact(input),
          [WS_METHODS.trainingRegisterArtifactInInference]: (input) =>
            trainingService.registerArtifactInInference(input),
          [WS_METHODS.trainingRunEval]: (input) => trainingService.runEval(input),
          [WS_METHODS.trainingGetEval]: (input) => trainingService.getEval(input),
          [WS_METHODS.trainingListArtifacts]: (_input) => trainingService.listArtifacts,
          [WS_METHODS.trainingListEvals]: (input) => trainingService.listEvals(input),
          [WS_METHODS.controlPlaneTreeUsage]: (input) =>
            treeObservatory
              .getTreeSummary(input.rootThreadId)
              .pipe(Effect.mapError(toControlPlaneError)),
          [WS_METHODS.controlPlaneAttentionList]: (input) =>
            attentionProjection
              .listAttentionItems(input.limit === undefined ? undefined : { limit: input.limit })
              .pipe(
                Effect.map((items) => {
                  const canOperate = currentSession.scopes.includes(AuthOrchestrationOperateScope);
                  return {
                    items: items.map((item) =>
                      canOperate ? item : { ...item, actionPayloadJson: null },
                    ),
                  };
                }),
                Effect.mapError(toControlPlaneError),
              ),
          [WS_METHODS.controlPlaneAgentProfiles]: (_input) =>
            agentProfiles.listProfiles().pipe(
              Effect.map((profiles) => ({
                profiles: [...profiles],
                providerGovernance: AgentProfileService.PROVIDER_GOVERNANCE_CAPABILITIES,
              })),
              Effect.mapError(toControlPlaneError),
            ),
          [WS_METHODS.controlPlaneStretchContinue]: Effect.fn("ws.controlPlane.stretchContinue")(
            function* (input) {
              const newStretchId = input.newStretchId ?? `stretch:${yield* random.uuidV4()}`;
              return yield* stretchBudgets.continuePausedStretch({
                stretchId: input.stretchId,
                pauseToken: input.pauseToken,
                newStretchId,
              });
            },
            Effect.mapError(toControlPlaneError),
          ),
          [WS_METHODS.controlPlaneMcpApprovalsList]: (input) =>
            mcpApprovals.listPendingApprovals(input.limit).pipe(
              Effect.map((approvals) => ({ approvals: [...approvals] })),
              Effect.mapError(toControlPlaneError),
            ),
          [WS_METHODS.controlPlaneMcpApprovalDecide]: Effect.fn(
            "ws.controlPlane.mcpApprovalDecide",
          )(function* (input) {
            if (
              input.decision === "approve" &&
              !currentSession.scopes.includes(AuthOrchestrationOperateScope)
            ) {
              return yield* new ControlPlaneOperationError({
                code: "policy_denied",
                message:
                  "Approving and executing MCP approval requests requires orchestration:operate scope.",
              });
            }
            const decided = yield* mcpApprovals.decideApproval({
              approvalId: input.approvalId,
              decision: input.decision,
              ...(input.note === undefined ? {} : { note: input.note }),
            });
            if (input.decision !== "approve" || Option.isNone(mcpApprovalExecutor)) {
              return decided;
            }
            const canReplay = yield* mcpApprovalExecutor.value.hasTool(decided.toolName);
            if (!canReplay) {
              return decided;
            }
            const replayResult = yield* Effect.uninterruptible(
              mcpApprovalExecutor.value.executeApproved(decided.approvalId),
            ).pipe(Effect.result);
            if (replayResult._tag === "Success") {
              return replayResult.success.approval;
            }
            const latest = yield* mcpApprovals
              .getApproval(decided.approvalId)
              .pipe(Effect.orElseSucceed(() => null));
            if (latest !== null && latest.status === "refused_at_execution") {
              return latest;
            }
            if (latest !== null && latest.status === "executed") {
              return yield* new ControlPlaneOperationError({
                code: "internal_error",
                message: `Your approval was recorded and used, but ${decided.toolName} failed: ${replayResult.failure.message}`,
              });
            }
            return yield* replayResult.failure;
          }, Effect.mapError(toControlPlaneError)),
          [WS_METHODS.controlPlaneMcpAuditList]: (input) =>
            mcpAuditStore
              .queryAudit({
                ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
                ...(input.toolName === undefined ? {} : { toolName: input.toolName }),
                ...(input.limit === undefined ? {} : { limit: input.limit }),
              })
              .pipe(
                Effect.map((records) => ({ records: [...records] })),
                Effect.mapError(toControlPlaneError),
              ),
          [WS_METHODS.controlPlaneMemorySearch]: (input) =>
            agentMemory
              .searchEntries({
                query: input.query,
                ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
                ...(input.agentProfileId === undefined
                  ? {}
                  : { agentProfileId: input.agentProfileId }),
                ...(input.includeRetracted === undefined
                  ? {}
                  : { includeRetracted: input.includeRetracted }),
                ...(input.limit === undefined ? {} : { limit: input.limit }),
              })
              .pipe(
                Effect.map((entries) => ({ entries: [...entries] })),
                Effect.mapError(toControlPlaneError),
              ),
          [WS_METHODS.controlPlaneMemoryNote]: (input) =>
            agentMemory
              .writeEntry({
                title: input.title,
                body: input.body,
                kind: input.kind ?? "fact",
                trust: input.trust ?? "owner",
                ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
                ...(input.agentProfileId === undefined
                  ? {}
                  : { agentProfileId: input.agentProfileId }),
                ...(input.sourceThreadId === undefined
                  ? {}
                  : { sourceThreadId: input.sourceThreadId }),
                ...(input.sourceRunId === undefined ? {} : { sourceRunId: input.sourceRunId }),
                ...(input.shared === undefined ? {} : { sharedScope: input.shared }),
              })
              .pipe(Effect.mapError(toControlPlaneError)),
          [WS_METHODS.controlPlaneMemoryRetract]: (input) =>
            agentMemory.retractEntry(input.entryId).pipe(Effect.mapError(toControlPlaneError)),
          [WS_METHODS.controlPlaneMemoryRestore]: (input) =>
            agentMemory.restoreEntry(input.entryId).pipe(Effect.mapError(toControlPlaneError)),
          [WS_METHODS.controlPlanePreviewControlGet]: Effect.fn(
            "ws.controlPlane.previewControlGet",
          )(function* (input) {
            if (Option.isNone(previewAutomationBroker)) {
              return {
                holder: "agent" as const,
                takenAt: null,
                releasedAt: null,
                humanNote: null,
                requiresFreshSnapshot: false,
              };
            }
            const environment = yield* serverEnvironment.getDescriptor;
            return yield* previewAutomationBroker.value.getControlState({
              environmentId: environment.environmentId,
              threadId: input.threadId,
            });
          }),
          [WS_METHODS.controlPlanePreviewControlTake]: Effect.fn(
            "ws.controlPlane.previewControlTake",
          )(function* (input) {
            if (Option.isNone(previewAutomationBroker)) {
              return yield* new ControlPlaneOperationError({
                code: "internal_error",
                message: "Preview automation broker is unavailable.",
              });
            }
            const shell = yield* threadManagement
              .getThreadShell(input.threadId)
              .pipe(Effect.orElseSucceed(() => null));
            if (shell === null || shell.deletedAt !== null) {
              return yield* new ControlPlaneOperationError({
                code: "not_found",
                message: "Thread not found.",
              });
            }
            const environment = yield* serverEnvironment.getDescriptor;
            return yield* previewAutomationBroker.value.takeControl({
              environmentId: environment.environmentId,
              threadId: input.threadId,
            });
          }),
          [WS_METHODS.controlPlanePreviewControlRelease]: Effect.fn(
            "ws.controlPlane.previewControlRelease",
          )(function* (input) {
            if (Option.isNone(previewAutomationBroker)) {
              return yield* new ControlPlaneOperationError({
                code: "internal_error",
                message: "Preview automation broker is unavailable.",
              });
            }
            const shell = yield* threadManagement
              .getThreadShell(input.threadId)
              .pipe(Effect.orElseSucceed(() => null));
            if (shell === null || shell.deletedAt !== null) {
              return yield* new ControlPlaneOperationError({
                code: "not_found",
                message: "Thread not found.",
              });
            }
            const environment = yield* serverEnvironment.getDescriptor;
            return yield* previewAutomationBroker.value.releaseControl({
              environmentId: environment.environmentId,
              threadId: input.threadId,
              ...(input.note === undefined ? {} : { humanNote: input.note }),
            });
          }),
          [WS_METHODS.controlPlaneContinuitySnapshot]: (input) =>
            requireThreadContinuity.pipe(
              Effect.flatMap((continuity) => continuity.getSnapshot(input)),
              Effect.mapError(toControlPlaneError),
            ),
          [WS_METHODS.controlPlaneContinuityEvaluate]: (input) =>
            requireThreadContinuity.pipe(
              Effect.flatMap((continuity) => continuity.evaluateAll(input)),
              Effect.mapError(toControlPlaneError),
            ),
          [WS_METHODS.controlPlaneContinuityContractUpsert]: (input) =>
            requireThreadContinuity.pipe(
              Effect.flatMap((continuity) => continuity.upsertContract(input)),
              Effect.mapError(toControlPlaneError),
            ),
          [WS_METHODS.controlPlaneContinuityContractRevoke]: (input) =>
            requireThreadContinuity.pipe(
              Effect.flatMap((continuity) => continuity.revokeContract(input)),
              Effect.mapError(toControlPlaneError),
            ),
          [WS_METHODS.controlPlaneContinuityAdmitOnce]: (input) =>
            requireThreadContinuity.pipe(
              Effect.flatMap((continuity) => continuity.admitOnce(input)),
              Effect.mapError(toControlPlaneError),
            ),
          [WS_METHODS.controlPlaneContinuityAuditList]: (input) =>
            requireThreadContinuity.pipe(
              Effect.flatMap((continuity) => continuity.listAudit(input)),
              Effect.mapError(toControlPlaneError),
            ),
          [WS_METHODS.controlPlaneContinuityFeedbackRecord]: (input) =>
            requireThreadContinuity.pipe(
              Effect.flatMap((continuity) => continuity.recordFeedback(input)),
              Effect.mapError(toControlPlaneError),
            ),
          ...makeBotsWsHandlers({
            botService,
            botStore,
            botMemory,
            botHandoffs,
            botConnectedApps,
            botEventRouter,
            canViewRoutineWebhooks: currentSession.scopes.includes(AuthOrchestrationOperateScope),
          }),
        });
        const splitHandlers: Pick<typeof handlers, SplitWsRpc["_tag"]> = handlers;
        const trainingHandlers: Pick<typeof handlers, TrainingWsRpc["_tag"]> = handlers;
        const controlPlaneHandlers: Pick<typeof handlers, ControlPlaneWsRpc["_tag"]> = handlers;
        const botsHandlers: Pick<typeof handlers, BotsWsRpc["_tag"]> = handlers;
        const otherHandlers: Pick<typeof handlers, OtherWsRpc["_tag"]> = handlers;
        return Context.merge(
          Context.merge(
            Context.merge(
              Context.merge(
                yield* SplitWsRpcGroup.toHandlers(splitHandlers),
                yield* TrainingWsRpcGroup.toHandlers(trainingHandlers),
              ),
              yield* ControlPlaneWsRpcGroup.toHandlers(controlPlaneHandlers),
            ),
            yield* BotsWsRpcGroup.toHandlers(botsHandlers),
          ),
          yield* OtherWsRpcGroup.toHandlers(otherHandlers),
        );
      }),
    ),
  );

// Default socket-level Defect frames end every pending client request.
export const WS_RPC_SERVER_OPTIONS = {
  disableTracing: true,
  disableFatalDefects: true,
} as const;

const OPENCONNECT_WS_SUBPROTOCOL = "t3-rpc-v2";
const WS_V2_FIRST_FRAME_AUTH_TIMEOUT = Duration.seconds(5);
const decodeWsFirstFrameAuth = Schema.decodeUnknownOption(
  Schema.fromJsonString(OpenConnectWsFirstFrameAuth),
);

function hasV2RpcSubprotocol(request: HttpServerRequest.HttpServerRequest): boolean {
  const header = request.headers["sec-websocket-protocol"];
  if (typeof header !== "string") return false;
  return header
    .split(",")
    .map((entry) => entry.trim())
    .includes(OPENCONNECT_WS_SUBPROTOCOL);
}

function firstFrameToString(frame: Uint8Array | string): string {
  return typeof frame === "string" ? frame : new TextDecoder().decode(frame);
}

export interface WsConnectionContext {
  readonly session: EnvironmentAuth.AuthenticatedSession;
  readonly clientAnalyticsProps: Readonly<Record<string, unknown>>;
  readonly settingsClient: ServerSettings.SettingsClient;
  readonly directFileAttachments?: ExecutionEnvironmentCapabilities["fileAttachments"] | undefined;
  readonly middleware: Layer.Layer<RpcScopeAuthorization | RpcInstrumentation.RpcInstrumentation>;
}

export const makeWsRoute = <E, R>(
  startRpcServer: (
    connection: WsConnectionContext,
  ) => Effect.Effect<
    unknown,
    E,
    R | RpcServer.Protocol | RpcSerialization.RpcSerialization | Scope.Scope
  >,
) =>
  HttpRouter.add(
    "GET",
    "/ws",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = requestUrl(request);
      if (Option.isNone(url) || !hasCompatibleOrchestrationProtocol(url.value)) {
        return HttpServerResponse.jsonUnsafe(
          {
            code: "orchestration_protocol_incompatible",
            message: `Update this client to one that supports orchestration protocol ${ORCHESTRATION_PROTOCOL_VERSION}.`,
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          },
          { status: 426 },
        );
      }
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const analytics = yield* AnalyticsService.AnalyticsService;
      const isV2Protocol = hasV2RpcSubprotocol(request);
      const hasUpgradeAuth =
        url.value.searchParams.has("wsTicket") || typeof request.headers.authorization === "string";

      let session: EnvironmentAuth.AuthenticatedSession;
      let upgradeSocketEffect: typeof request.upgrade = request.upgrade;

      if (isV2Protocol && !hasUpgradeAuth) {
        const rawSocket = yield* Effect.orDie(request.upgrade);
        const rawReader = yield* Effect.orDie(rawSocket.reader);
        const rawWriter = yield* rawSocket.writer;
        const firstBatch = yield* rawReader.pull.pipe(
          Effect.timeoutOption(WS_V2_FIRST_FRAME_AUTH_TIMEOUT),
          Effect.orElseSucceed(() => Option.none()),
        );
        if (Option.isNone(firstBatch)) {
          yield* rawWriter
            .write(new Socket.CloseEvent(4401, "WebSocket authentication timeout"))
            .pipe(Effect.ignore);
          return HttpServerResponse.empty();
        }
        const [firstFrame, ...trailingFrames] = firstBatch.value;
        const parsedAuth = decodeWsFirstFrameAuth(firstFrameToString(firstFrame));
        if (Option.isNone(parsedAuth)) {
          yield* rawWriter
            .write(new Socket.CloseEvent(4401, "Invalid t3-rpc-v2 authentication frame"))
            .pipe(Effect.ignore);
          return HttpServerResponse.empty();
        }
        const authUrl = new URL(url.value.toString());
        authUrl.searchParams.set("wsTicket", parsedAuth.value.wsTicket);
        if (parsedAuth.value.dpop) {
          authUrl.searchParams.set("dpop", parsedAuth.value.dpop);
        }
        const syntheticUrl = `${authUrl.pathname}${authUrl.search}`;
        const authRequest = request.modify({ url: syntheticUrl });
        const verified = yield* serverAuth
          .authenticateWebSocketUpgrade(authRequest, "rpc")
          .pipe(Effect.result);
        if (verified._tag === "Failure") {
          if (EnvironmentAuth.isServerAuthInternalError(verified.failure)) {
            yield* rawWriter
              .write(new Socket.CloseEvent(1011, "Authentication error"))
              .pipe(Effect.ignore);
            return yield* failEnvironmentInternal("internal_error", verified.failure);
          }
          yield* rawWriter.write(new Socket.CloseEvent(4401, "Unauthorized")).pipe(Effect.ignore);
          return HttpServerResponse.empty();
        }
        session = verified.success;
        let remainder: ReadonlyArray<Uint8Array | string> = trailingFrames;
        const replayReader: Socket.Reader = {
          pull: Effect.suspend(() => {
            const [head, ...tail] = remainder;
            if (head !== undefined) {
              remainder = [];
              return Effect.succeed([head, ...tail] as const);
            }
            return rawReader.pull;
          }),
          upgrade: rawReader.upgrade,
        };
        upgradeSocketEffect = Effect.succeed(
          Socket.make({
            reader: Effect.succeed(replayReader),
            writer: Effect.succeed(rawWriter),
          }),
        );
      } else {
        session = yield* serverAuth.authenticateWebSocketUpgrade(request, "rpc").pipe(
          Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
            failEnvironmentAuthInvalid(
              EnvironmentAuth.serverAuthCredentialReason(error),
              EnvironmentAuth.serverAuthDpopFailureReason(error),
              EnvironmentAuth.serverAuthCredentialFailureReason(error),
            ),
          ),
          Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
            failEnvironmentInternal("internal_error", error),
          ),
        );
        // Desktop bootstrap sessions connect to their own backend, including same-machine WSL.
        if (session.subject === "desktop-bootstrap") {
          delete NodeHttpServerRequest.toIncomingMessage(request).headers[
            "sec-websocket-extensions"
          ];
        }
      }
      const clientAnalyticsProps = readClientAnalyticsProps(request);
      yield* analytics.watchOwners(readClientOwners(request), "client");
      const ackWindow = parseSocketAckWindow(
        url.value.searchParams.get(SOCKET_ACK_WINDOW_QUERY_PARAM),
      );
      const middleware = Layer.merge(
        RpcAuthorization.layer(session.scopes, (method, payload) => {
          // Usage event with the feature and its enum variant,
          // credited to the connecting client's surface only.
          const usage = featureUsage(method, payload);
          return usage === undefined
            ? Effect.void
            : analytics
                .record("feature.used", {
                  ...usage,
                  ...(clientAnalyticsProps.surface === undefined
                    ? {}
                    : { surface: clientAnalyticsProps.surface }),
                })
                .pipe(Effect.ignore);
        }),
        RpcInstrumentation.makeRpcInstrumentationLayer({
          userAgent: request.headers["user-agent"],
          surface: clientAnalyticsProps.surface,
        }),
      );
      const connection: WsConnectionContext = {
        session,
        clientAnalyticsProps,
        settingsClient: readSettingsClient(url.value),
        directFileAttachments: isDirectRouteRequest(request)
          ? {
              maxUploadBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
              ...(isTailscalePeerRequest(request) ? { tailscalePeer: true as const } : {}),
            }
          : undefined,
        middleware,
      };
      const rpcWebSocketHttpEffect = yield* Effect.gen(function* () {
        const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
        yield* startRpcServer(connection).pipe(
          Effect.provideService(RpcServer.Protocol, withOutputWindow(protocol, { ackWindow })),
          Effect.forkScoped,
        );
        return httpEffect;
      }).pipe(Effect.provide(RpcSerialization.layerJson));
      const splitFrames = url.value.searchParams.has(SOCKET_FRAME_PARTS_QUERY_PARAM);
      const heartbeatInterval = isV2Protocol
        ? SOCKET_HEARTBEAT_V2_INTERVAL
        : SOCKET_HEARTBEAT_INTERVAL;
      const framedRpcWebSocketHttpEffect = rpcWebSocketHttpEffect.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          // The RPC server upgrades the request itself, so its socket is
          // wrapped through the request it reads.
          Object.create(request, {
            upgrade: {
              value: Effect.map(upgradeSocketEffect, (socket) =>
                withSocketHeartbeat(splitFrames ? splitLargeSocketFrames(socket) : socket, {
                  interval: heartbeatInterval,
                }),
              ),
            },
          }),
        ),
      );
      return yield* Effect.acquireUseRelease(
        sessions.markConnected(session.sessionId),
        () =>
          Effect.raceFirst(
            framedRpcWebSocketHttpEffect,
            sessions.awaitInvalidation(session.sessionId, session.proofKeyThumbprint).pipe(
              Effect.as(HttpServerResponse.empty()),
              Effect.catchTags({
                SessionCredentialVerificationError: (error) =>
                  failEnvironmentInternal("internal_error", error),
              }),
            ),
          ),
        () => sessions.markDisconnected(session.sessionId),
      );
    }).pipe(
      Effect.catchTags({
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
      }),
    ),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const serverBrowser = yield* ServerBrowser.ServerBrowser;
    const serverSelfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
    const providerMaintenanceRunner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
    const npmRelease = yield* NpmRelease.NpmRelease;
    const pullRequests = yield* PullRequestService.PullRequestService;
    const issues = yield* IssueService.IssueService;
    const threadIssues = yield* ThreadIssueService.ThreadIssueService;
    const issueTrackers = yield* IssueTrackerConnections.IssueTrackerConnections;
    const reviewGuides = yield* PullRequestReviewGuideService.PullRequestReviewGuideService;
    const peerLinks = yield* PeerLinks.PeerLinks;
    const peerLinkRequests = yield* PeerLinkRequests.PeerLinkRequests;
    const peerThreadRelay = yield* PeerThreadRelay.PeerThreadRelay;
    const peerClientPairing = yield* PeerClientPairing.PeerClientPairing;
    const threadHandoff = yield* ThreadHandoff.ThreadHandoff;
    const sql = yield* SqlClient.SqlClient;
    return makeWsRoute((connection) =>
      RpcServer.make(ServerWsRpcGroup, WS_RPC_SERVER_OPTIONS).pipe(
        Effect.provide(
          Layer.merge(
            connection.middleware,
            Layer.unwrap(
              Effect.map(serverBrowser.profileReporter, (reportProfiles) =>
                layerWsRpc(
                  connection.session,
                  connection.clientAnalyticsProps,
                  serverBrowser,
                  reportProfiles,
                  connection.settingsClient,
                  connection.directFileAttachments,
                ),
              ),
            ).pipe(
              // Handler-context reporters see only request defects, not server-wide defects.
              Layer.provide(DefectReporter.layer),
              Layer.provide(AcpRegistrySessions.layer),
              Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
              // Installs outlive the connection that started them and lock across clients.
              Layer.provide(
                Layer.succeed(
                  ProviderMaintenanceRunner.ProviderMaintenanceRunner,
                  providerMaintenanceRunner,
                ),
              ),
              Layer.provide(Layer.succeed(NpmRelease.NpmRelease, npmRelease)),
              Layer.provide(Layer.succeed(ServerSelfUpdate.ServerSelfUpdate, serverSelfUpdate)),
              // Share server-lifetime PR caches so WS mutations invalidate every client's HTTP diffs.
              Layer.provide(Layer.succeed(PullRequestService.PullRequestService, pullRequests)),
              Layer.provide(Layer.succeed(IssueService.IssueService, issues)),
              Layer.provide(Layer.succeed(ThreadIssueService.ThreadIssueService, threadIssues)),
              Layer.provide(
                Layer.succeed(IssueTrackerConnections.IssueTrackerConnections, issueTrackers),
              ),
              Layer.provide(OtlpEndpointCheck.layer),
              Layer.provide(
                Layer.succeed(
                  PullRequestReviewGuideService.PullRequestReviewGuideService,
                  reviewGuides,
                ),
              ),
              Layer.provide(Layer.succeed(PeerLinks.PeerLinks, peerLinks)),
              Layer.provide(Layer.succeed(PeerLinkRequests.PeerLinkRequests, peerLinkRequests)),
              Layer.provide(Layer.succeed(PeerThreadRelay.PeerThreadRelay, peerThreadRelay)),
              Layer.provide(Layer.succeed(PeerClientPairing.PeerClientPairing, peerClientPairing)),
              Layer.provide(Layer.succeed(ThreadHandoff.ThreadHandoff, threadHandoff)),
              Layer.provide(
                SourceControlDiscovery.layer.pipe(
                  Layer.provide(
                    SourceControlProviderRegistry.layer.pipe(
                      Layer.provide(SourceControlBuiltInDrivers.layer),
                      Layer.provideMerge(GitVcsDriver.layer),
                      Layer.provide(
                        VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer)),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }),
).pipe(Layer.provide(NpmRelease.layer));
