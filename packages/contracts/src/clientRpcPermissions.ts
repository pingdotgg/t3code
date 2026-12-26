import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  mcpClientScopes,
} from "./auth.ts";
import { PeerLinkLinkPairingInput } from "./peerLink.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS } from "./rpc.ts";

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
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // The agent's commands can read the stored key, as they can read what a sent message names.
  [WS_METHODS.secretsStorePasted]: AuthOrchestrationOperateScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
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
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsDelete]: AuthOrchestrationOperateScope,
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
  // A guest link hands thread access to someone outside, like a pairing link.
  [WS_METHODS.guestShareCreate]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  // A link lets every agent here reach the other environment: Settings' bar.
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
  // Accounts hold mail and social credentials, like the secrets Settings saves.
  [WS_METHODS.companyChannelsSaveAccount]: AuthSettingsWriteScope,
  [WS_METHODS.companyChannelsRemoveAccount]: AuthSettingsWriteScope,
  [WS_METHODS.companyChannelsMicrosoftSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.companyChannelsMicrosoftSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.companyChannelsMicrosoftSignInCancel]: AuthSettingsWriteScope,
  // Drafts are files in the project folder.
  [WS_METHODS.companyChannelsSaveDraft]: AuthFilesystemWriteScope,
  [WS_METHODS.companyChannelsDiscardDraft]: AuthFilesystemWriteScope,
  [WS_METHODS.companyBrainSaveRecord]: AuthFilesystemWriteScope,
  [WS_METHODS.companyBrainDeleteRecord]: AuthFilesystemWriteScope,
  [WS_METHODS.companyBrainSaveCollection]: AuthFilesystemWriteScope,
  // Connecting and syncing push to the repo with this machine's git credentials.
  [WS_METHODS.companyBrainConnect]: AuthSourceControlWriteScope,
  [WS_METHODS.companyBrainSync]: AuthSourceControlWriteScope,
  [WS_METHODS.companyBrainDisconnect]: AuthSourceControlWriteScope,
  // Sending acts as the account with its saved credentials: whoever may change them.
  [WS_METHODS.companyChannelsSend]: AuthSettingsWriteScope,
  // Connectors hold credentials every agent here acts with, like the secrets Settings saves.
  [WS_METHODS.connectorsSave]: AuthSettingsWriteScope,
  [WS_METHODS.connectorsRemove]: AuthSettingsWriteScope,
  [WS_METHODS.connectorsRefresh]: AuthSettingsWriteScope,
  [WS_METHODS.connectorsGoogleSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.connectorsOAuthSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.connectorsSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.artifactsSave]: AuthFilesystemWriteScope,
  [WS_METHODS.artifactsRestore]: AuthFilesystemWriteScope,
  [WS_METHODS.artifactsRename]: AuthFilesystemWriteScope,
  [WS_METHODS.artifactsKeep]: AuthFilesystemWriteScope,
  [WS_METHODS.artifactsRemove]: AuthFilesystemWriteScope,
  // A share link hands a file to someone outside, as a guest link does a thread. Ending one does
  // not: whoever may change artifacts may.
  [WS_METHODS.artifactsShare]: AuthAccessWriteScope,
  [WS_METHODS.artifactsShareLink]: AuthAccessWriteScope,
  [WS_METHODS.artifactsUnshare]: AuthFilesystemWriteScope,
  // Decision resolutions and boundary policies govern cross-company & external-action trust.
  [WS_METHODS.decisionQueueResolve]: AuthSettingsWriteScope,
  [WS_METHODS.decisionQueueSetPolicy]: AuthSettingsWriteScope,
  [WS_METHODS.decisionQueueRevokePolicy]: AuthSettingsWriteScope,
  // Website grants govern which agents may act inside signed-in browser sessions.
  [WS_METHODS.websiteAccessAddGrant]: AuthSettingsWriteScope,
  [WS_METHODS.websiteAccessUpdateGrant]: AuthSettingsWriteScope,
  [WS_METHODS.websiteAccessPauseGrant]: AuthSettingsWriteScope,
  [WS_METHODS.websiteAccessResumeGrant]: AuthSettingsWriteScope,
  [WS_METHODS.websiteAccessEnterHumanSignIn]: AuthSettingsWriteScope,
  [WS_METHODS.websiteAccessExitHumanSignIn]: AuthSettingsWriteScope,
  [WS_METHODS.websiteAccessRevokeGrant]: AuthSettingsWriteScope,
  // Muse acts as its owner, so talking to it is as privileged as driving an agent.
  [WS_METHODS.museCreateThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.museSend]: AuthOrchestrationOperateScope,
  [WS_METHODS.museCompanyChange]: AuthAccessWriteScope,
  [WS_METHODS.museBridgeTokenIssue]: AuthSettingsWriteScope,
  [WS_METHODS.museBridgeTokenRevoke]: AuthSettingsWriteScope,
  // Listing stays off this map: the query atom cannot call a guarded method, and the
  // server still requires settings:write. Imports and removals are settings writes.
  [WS_METHODS.browserCredentialsImport]: AuthSettingsWriteScope,
  [WS_METHODS.browserCredentialsSync]: AuthSettingsWriteScope,
  [WS_METHODS.browserCredentialsUnlockBitwarden]: AuthSettingsWriteScope,
  [WS_METHODS.browserCredentialsLockBitwarden]: AuthSettingsWriteScope,
  [WS_METHODS.browserCredentialsRemove]: AuthSettingsWriteScope,
  // Answering and handing a thread off decide what that run does next.
  [WS_METHODS.agentFeedbackAnswerRequest]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
  // Team mesh links, approvals, and machine policies hand out or change access.
  [WS_METHODS.teamJoinLinksCreate]: AuthAccessWriteScope,
  [WS_METHODS.teamJoinLinksRevoke]: AuthAccessWriteScope,
  [WS_METHODS.teamJoinRequestsResolve]: AuthAccessWriteScope,
  [WS_METHODS.teamMachineAccessSet]: AuthAccessWriteScope,
  [WS_METHODS.teamMachineAccessDelete]: AuthAccessWriteScope,
  [WS_METHODS.teamMeshCreateOnboardToken]: AuthOrchestrationOperateScope,
  // Multiplayer thread collaboration, notes, handoffs, and member BYOS credentials.
  [WS_METHODS.teamThreadSharingSet]: AuthOrchestrationOperateScope,
  [WS_METHODS.teamThreadNotesAdd]: AuthOrchestrationOperateScope,
  [WS_METHODS.teamThreadSendToTeammate]: AuthOrchestrationOperateScope,
  [WS_METHODS.teamThreadInboxResolve]: AuthOrchestrationOperateScope,
  [WS_METHODS.teamMemberProvidersSave]: AuthOrchestrationOperateScope,
  [WS_METHODS.teamMemberProvidersRemove]: AuthOrchestrationOperateScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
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
  if (method === WS_METHODS.guestShareCreate) {
    return [AuthAccessWriteScope, AuthOrchestrationReadScope];
  }
  if (method === WS_METHODS.artifactsShare || method === WS_METHODS.artifactsShareLink) {
    return [AuthAccessWriteScope, AuthFilesystemReadScope];
  }
  // Checking a secret source resolves a caller-named reference and applies it to providers.
  if (method === WS_METHODS.serverCheckSecretSource) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
