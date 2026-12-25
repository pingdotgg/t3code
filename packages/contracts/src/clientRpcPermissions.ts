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
  [WS_METHODS.spacesDriveStatus]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesDriveConfigureApp]: AuthProvidersManageScope,
  [WS_METHODS.spacesDriveClearApp]: AuthProvidersManageScope,
  [WS_METHODS.spacesDriveAccountsDisconnect]: AuthProvidersManageScope,
  [WS_METHODS.spacesDriveImportStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDriveImportSubmitCallback]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDriveLinksSubscribe]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesDriveLinksSyncNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDriveLinksPause]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDriveLinksResume]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDriveLinksStop]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDriveConflictsList]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesDriveConflictsResolve]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesSearch]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesAssetsUploadGet]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesAssetsGet]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesAssetsUploadCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesAssetsUploadFinalize]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesReferencesResolve]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesContextCapture]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesPinsAdd]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesPinsRemove]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesRecentsRecord]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesRename]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesSetDefault]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesPagesCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesPagesUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesPagesDuplicate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesPagesRevisions]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesPagesBacklinks]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesPagesRevisionDiff]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesPagesRestoreRevision]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesPageSessionsList]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesTemplatesSet]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesBlocksApply]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesBlocksUnsync]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesBlocksAppend]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesPagesCreateChild]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesPagesMove]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesBlocksMove]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesPagesTrash]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesPagesRestore]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesPagesPermanentlyDelete]: AuthOrchestrationOperateScope,
  // A page link hands page content to anyone holding it; operate scope can already trash pages.
  [WS_METHODS.spacesSharesCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesSharesStop]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesSharesGet]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesSharesSetResponses]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesFormLinksCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesFormLinksStop]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesFormLinksGet]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesCommentsCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesCommentsReply]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesCommentsEdit]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesCommentsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesCommentsResolve]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesCommentsReopen]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesCommentsDispatch]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesAgentAsk]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesAgentRunRow]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesBookmarksPreview]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDatabasesList]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesDatabasesGet]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesDatabasesQuery]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesDatabasesRowsGet]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesDatabasesRowsAgentRuns]: AuthOrchestrationReadScope,
  [WS_METHODS.spacesDatabasesCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDatabasesUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDatabasesDataSourcesCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDatabasesDataSourcesUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDatabasesDataSourcesDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDatabasesSchemaUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDatabasesViewsCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDatabasesViewsUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDatabasesViewsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDatabasesRowsCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDatabasesRowsUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.spacesDatabasesRowsMove]: AuthOrchestrationOperateScope,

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
  [WS_METHODS.peerLinksPairClient]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairLink]: AuthAccessWriteScope,
  // Moving a thread ends its work here and starts it on the linked environment.
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
  // Send stores and sends a report from a thread's turn: the bar of running that thread.
  [WS_METHODS.agentFeedbackAnswerRequest]: AuthOrchestrationOperateScope,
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
  // Checking a secret source resolves a caller-named reference and applies it to providers.
  if (method === WS_METHODS.serverCheckSecretSource) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
