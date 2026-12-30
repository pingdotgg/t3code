import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  mcpClientScopes,
  AuthFilesystemWriteScope,
} from "./auth.ts";
import { extensionRpcScope, isExtensionRpcMethod } from "./extension.ts";
import { PeerLinkLinkPairingInput } from "./peerLink.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS } from "./rpc.ts";
import { TeamRelayAdminAction } from "./teamRelay.ts";

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  // An MCP sign-in stores a credential for the agent, as an account sign-in does.
  [WS_METHODS.providerMcpSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignOut]: AuthProvidersManageScope,
  [WS_METHODS.providerMcpSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  // Stopping a server signals its processes, as closing a terminal does.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  [WS_METHODS.serverSetTelemetryTier]: AuthSettingsWriteScope,
  [WS_METHODS.serverSnoozeTandemTelemetry]: AuthSettingsWriteScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // The agent's commands can read the stored key, as they can read what a sent message names.
  [WS_METHODS.secretsStorePasted]: AuthOrchestrationOperateScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.desktopOpenLauncher]: AuthOrchestrationOperateScope,
  [WS_METHODS.desktopUseThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.desktopTandemTasksList]: AuthOrchestrationReadScope,
  [WS_METHODS.desktopTandemTasksUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.desktopTandemBubblePop]: AuthOrchestrationOperateScope,
  [WS_METHODS.desktopTandemBubblePromote]: AuthOrchestrationOperateScope,
  [WS_METHODS.desktopTandemSessionStop]: AuthOrchestrationOperateScope,
  [WS_METHODS.desktopTandemVoicePreview]: AuthOrchestrationOperateScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdateComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSubmitReview]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsReplyToThread]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetThreadResolution]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetReaction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetFilesViewed]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsRequestReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetLabels]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesCreate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesComment]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesSetState]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesReact]: AuthSourceControlWriteScope,
  // A tracker credential and a project's binding are settings, saved under the same grant.
  [WS_METHODS.issueTrackersConnect]: AuthSettingsWriteScope,
  [WS_METHODS.issueTrackersBindProject]: AuthSettingsWriteScope,
  [WS_METHODS.teamRelayAdmin]: AuthSettingsWriteScope,
  // Whose key this server holds decides whose phones may connect to it.
  [WS_METHODS.teamRelayRotateKey]: AuthAccessWriteScope,
  [WS_METHODS.teamRelayStartTruSphereSignIn]: AuthAccessWriteScope,
  [WS_METHODS.teamRelayConnectTruSphere]: AuthAccessWriteScope,
  [WS_METHODS.teamRelayCompleteTruSphereSignIn]: AuthAccessWriteScope,
  [WS_METHODS.teamRelayCancelTruSphereSignIn]: AuthAccessWriteScope,
  [WS_METHODS.teamRelayPersonalSlack]: AuthSettingsWriteScope,
  [WS_METHODS.teamRelayCompliance]: AuthSettingsWriteScope,
  [WS_METHODS.teamRelayChatAction]: AuthSettingsWriteScope,
  [WS_METHODS.teamRelayThreadShareAction]: AuthSettingsWriteScope,
  [WS_METHODS.teamRelayUpdateMyProfile]: AuthSettingsWriteScope,
  [WS_METHODS.teamRelayPingStateUpdate]: AuthSettingsWriteScope,
  [WS_METHODS.teamRelayHuddleAction]: AuthSettingsWriteScope,
  [WS_METHODS.teamRelayPingLinkPreviewsHide]: AuthSettingsWriteScope,
  [WS_METHODS.teamRelayPingSummary]: AuthSettingsWriteScope,
  [WS_METHODS.teamRelayPingWebhooks]: AuthAccessWriteScope,
  [WS_METHODS.teamRelayPingInbox]: AuthSettingsWriteScope,
  [WS_METHODS.teamRelayPingInboxOlder]: AuthSettingsWriteScope,
  [WS_METHODS.teamRelayPingPinsSet]: AuthSettingsWriteScope,
  [WS_METHODS.teamRelayPingBookmarkAction]: AuthSettingsWriteScope,
  [WS_METHODS.teamRelayPingFileUploadUrl]: AuthSettingsWriteScope,
  [WS_METHODS.teamRelayPingFileShare]: AuthSettingsWriteScope,
  // Writing a guide runs a model on this environment's providers, which reading one does not.
  [WS_METHODS.pullRequestsGenerateReviewGuide]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateFromThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadsMoveWorkspace]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlStar]: AuthSourceControlWriteScope,
  // Signing in replaces the server's GitHub credential, as saving a token in Settings does.
  [WS_METHODS.sourceControlSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInCancel]: AuthSettingsWriteScope,
  [WS_METHODS.projectCloneStart]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneCancel]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneRetry]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsPull]: AuthSourceControlWriteScope,
  [WS_METHODS.gitRunStackedAction]: AuthSourceControlWriteScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceAddTaskFolderRepository]: AuthSourceControlWriteScope,
  // The server runs an approved layout command: approving one is running code there, as a terminal does.
  [WS_METHODS.workspaceApproveLayoutCommands]: AuthTerminalOperateScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.serverPrepareTriage]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsAnswerOwnerGatewayOffer]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsAnswerFullAccessOffer]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsAnswerConfigureTruHubOffer]: AuthOrchestrationOperateScope,
  // Undo restores settings; the server also checks the scopes the restored values need.
  [WS_METHODS.botsUndoConfigChange]: AuthSettingsWriteScope,
  [WS_METHODS.botsKillSwitch]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsEndWriteGrant]: AuthOrchestrationOperateScope,
  // Saving a credential a bot sends to a host is a settings-level write.
  [WS_METHODS.botsSecretRequestAnswer]: AuthSettingsWriteScope,
  [WS_METHODS.botsSecretRequestCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsBundleImport]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsMessage]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsPlanRoutineImport]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsApplyRoutineImport]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsSetRoutineLimits]: AuthOrchestrationOperateScope,
  // Approving makes routines that run as the owner, as saving a scheduled task does.
  [WS_METHODS.botsApproveRoutineProposal]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsDiscardRoutineProposal]: AuthOrchestrationOperateScope,
  // The cap is an Admin's to change, as access is.
  [WS_METHODS.botsSetRoutineCap]: AuthAccessWriteScope,
  [WS_METHODS.botsBrainFileWrite]: AuthOrchestrationOperateScope,
  [WS_METHODS.botSkillsSave]: AuthOrchestrationOperateScope,
  [WS_METHODS.botSkillsAccept]: AuthOrchestrationOperateScope,
  [WS_METHODS.botSkillsDiscard]: AuthOrchestrationOperateScope,
  [WS_METHODS.botSkillsRemove]: AuthOrchestrationOperateScope,
  [WS_METHODS.botBehavioursSet]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsRunProactiveNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsDelete]: AuthOrchestrationOperateScope,
  // Downloads an app build into this server's state directory.
  [WS_METHODS.studioInstallApp]: AuthOrchestrationOperateScope,
  // The URL it returns writes one workspace file.
  [WS_METHODS.studioCreateSaveUrl]: AuthFilesystemWriteScope,
  // Hands out a FigCraft server token signed in as this server's TruSphere person.
  [WS_METHODS.studioFigcraftSession]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsApplyEdits]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  // An answer, a resume and a cancel each decide what a run's agents do next.
  [WS_METHODS.workflowsAnswer]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsResume]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsCancel]: AuthOrchestrationOperateScope,
  // The server runs this file: saving it is running code there, as a terminal does.
  [WS_METHODS.workflowsSaveDefinition]: AuthTerminalOperateScope,
  [WS_METHODS.workflowsDeleteDefinition]: AuthTerminalOperateScope,
  // Force stop kills agent processes, as Stop on a terminal does.
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverMemoryStopRun]: AuthOrchestrationOperateScope,
  // A guest link hands thread access to someone outside, like a pairing link.
  [WS_METHODS.guestShareCreate]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  // A link lets every agent here reach the other environment: Settings' bar.
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairClient]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairLink]: AuthAccessWriteScope,
  // Moving a thread ends its work here and starts it on the linked environment.
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
  // Send stores and sends a report from a thread's turn: the bar of running that thread.
  [WS_METHODS.agentFeedbackAnswerRequest]: AuthOrchestrationOperateScope,
  [WS_METHODS.problemReportsSubmit]: AuthOrchestrationOperateScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
const decodeTeamRelayAdmin = Schema.decodeUnknownSync(TeamRelayAdminAction);
const decodeLinkPairing = Schema.decodeUnknownSync(PeerLinkLinkPairingInput);

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  if (method === WS_METHODS.gitPreparePullRequestThread && input !== undefined) {
    const payload = decodePrepareThread(input);
    if (payload.mode === "worktree" && payload.threadId !== undefined)
      return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitRunStackedAction && input !== undefined) {
    const payload = decodeStackedAction(input);
    if (
      payload.threadId !== undefined &&
      (payload.action === "create_pr" || payload.action === "commit_push_pr")
    )
      return [AuthSourceControlWriteScope, AuthOrchestrationReadScope];
  }
  // Handing out access takes holding it: the caller gets back a credential it can spend itself.
  if (method === WS_METHODS.peerLinksPairLink && input !== undefined) {
    const held = mcpClientScopes(decodeLinkPairing(input).access);
    return [AuthAccessWriteScope, ...held];
  }
  // These two add a key to someone's account; the rest of `teamRelayAdmin` runs the org.
  if (method === WS_METHODS.teamRelayAdmin && input !== undefined) {
    const { _tag } = decodeTeamRelayAdmin(input);
    if (_tag === "addKey" || _tag === "bindGoogle") return [AuthAccessWriteScope];
  }
  if (method === WS_METHODS.teamRelayPingWebhooks)
    return [AuthAccessWriteScope, AuthSettingsWriteScope];
  if (method === WS_METHODS.guestShareCreate) {
    return [AuthAccessWriteScope, AuthOrchestrationReadScope];
  }
  // Checking a secret source resolves a caller-named reference and applies it to providers.
  if (method === WS_METHODS.serverCheckSecretSource) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  // The extension acts as the TruSphere person bound to this server, so only a session that could
  // bind that person itself (settings:write) may use it: never a narrowed or shared client.
  if (isExtensionRpcMethod(method)) {
    const scope = extensionRpcScope(method);
    return scope === undefined ? [AuthSettingsWriteScope] : [scope, AuthSettingsWriteScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
