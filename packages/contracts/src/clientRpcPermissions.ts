import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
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
import { SshBridgePeerPairingInput } from "./sshBridge.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS } from "./rpc.ts";

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  [WS_METHODS.usageLimitLogin]: AuthProvidersManageScope,
  [WS_METHODS.serverGetAgentActivity]: AuthOrchestrationReadScope,
  [WS_METHODS.assetsReadWorkspaceChunk]: AuthFilesystemReadScope,
  [WS_METHODS.attachmentsBeginUpload]: AuthOrchestrationOperateScope,
  [WS_METHODS.attachmentsWriteChunk]: AuthOrchestrationOperateScope,
  [WS_METHODS.attachmentsReadChunk]: AuthOrchestrationReadScope,
  [WS_METHODS.wechatSubscribe]: AuthAccessWriteScope,
  [WS_METHODS.wechatMutate]: AuthAccessWriteScope,
  [WS_METHODS.wechatSend]: AuthOrchestrationOperateScope,
  [WS_METHODS.daxiangApprovalMutate]: AuthSettingsWriteScope,
  [WS_METHODS.meituanOidcMutate]: AuthSettingsWriteScope,
  [WS_METHODS.providerEndpointValidate]: AuthProvidersManageScope,
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  [WS_METHODS.skillsMutate]: AuthProvidersManageScope,
  [WS_METHODS.skillsInspect]: AuthProvidersManageScope,
  [WS_METHODS.skillsExport]: AuthProvidersManageScope,
  [WS_METHODS.skillsPreviewCopy]: AuthProvidersManageScope,
  [WS_METHODS.skillsCopy]: AuthProvidersManageScope,
  [WS_METHODS.projectsImportFolders]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsExportConfiguration]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsImportConfiguration]: AuthSourceControlWriteScope,
  [WS_METHODS.projectsRetryImport]: AuthSourceControlWriteScope,
  [WS_METHODS.projectsForgetImport]: AuthOrchestrationOperateScope,
  // An MCP sign-in stores a credential for the agent, as an account sign-in does.
  [WS_METHODS.providerMcpSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignOut]: AuthProvidersManageScope,
  [WS_METHODS.providerMcpSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  [WS_METHODS.previewListBackends]: AuthOrchestrationReadScope,
  [WS_METHODS.previewProbeChromiumCdp]: AuthOrchestrationReadScope,
  [WS_METHODS.previewResolveHandoff]: AuthPreviewOperateScope,
  // Stopping a server signals its processes, as closing a terminal does.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  [WS_METHODS.serverSetSpotlightExclusion]: AuthSettingsWriteScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // The agent's commands can read the stored key, as they can read what a sent message names.
  [WS_METHODS.secretsStorePasted]: AuthOrchestrationOperateScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetAutoMergeSettle]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdateComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSubmitReview]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsReplyToThread]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetThreadResolution]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetReaction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetFilesViewed]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsRequestReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsAssignDefaultReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSendReviewLink]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlRepositoryReviewersSync]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlRepositoryReviewersUpdate]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlRepositoryReviewersDelete]: AuthSettingsWriteScope,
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
  [WS_METHODS.threadPredictMessage]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateFromThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadsMoveWorkspace]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.branchIssuesUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.requirementIssuesCreate]: AuthSourceControlWriteScope,
  [WS_METHODS.requirementIssuesSetState]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlStar]: AuthSourceControlWriteScope,
  // Signing in replaces the server's GitHub credential, as saving a token in Settings does.
  [WS_METHODS.sourceControlSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlToolStart]: AuthEnvironmentMaintainScope,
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
  [WS_METHODS.workspaceRecovery]: AuthOrchestrationOperateScope,
  [WS_METHODS.managedWorktreesRemoveResiduals]: AuthSourceControlWriteScope,
  [WS_METHODS.managedWorktreesRemove]: AuthSourceControlWriteScope,
  [WS_METHODS.managedWorktreesRestore]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceCheckout]: AuthOrchestrationOperateScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.serverPrepareTriage]: AuthOrchestrationOperateScope,
  [WS_METHODS.botEnsure]: AuthOrchestrationOperateScope,
  [WS_METHODS.botWatchdogAction]: AuthOrchestrationOperateScope,
  // Read-only Router overview is fetched as a reactive query; like `bot.lane.read`, the server
  // still authorizes it, but it needs no client pre-flight guard to mount the query atom.
  [WS_METHODS.botLaneEnsure]: AuthOrchestrationOperateScope,
  [WS_METHODS.botRouterDismissInboxItem]: AuthOrchestrationOperateScope,
  [WS_METHODS.botRouterDismissInboxItems]: AuthOrchestrationOperateScope,
  // Every triage action stays local: launch a thread, create a Todo, fill a prompt, or ignore.
  [WS_METHODS.botRouterActOnTriage]: AuthOrchestrationOperateScope,
  // Confirming a proposal creates an external issue, as `workItems.createIssue` does.
  [WS_METHODS.botRouterConfirmIssueCreate]: AuthSourceControlWriteScope,
  [WS_METHODS.botMemoryUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.workItemsGenerateDraft]: AuthOrchestrationOperateScope,
  [WS_METHODS.workItemsMutate]: AuthOrchestrationOperateScope,
  [WS_METHODS.workItemsCreateIssue]: AuthSourceControlWriteScope,
  [WS_METHODS.workItemsAssociateIssue]: AuthOrchestrationOperateScope,
  [WS_METHODS.workItemsRefreshDelivery]: AuthSourceControlWriteScope,
  [WS_METHODS.workItemsCreateMcmPlan]: AuthSourceControlWriteScope,
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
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
  [WS_METHODS.sshEnvironmentsAdd]: AuthAccessWriteScope,
  [WS_METHODS.sshEnvironmentsRemove]: AuthAccessWriteScope,
  [WS_METHODS.sshEnvironmentsSetBridgeEnabled]: AuthAccessWriteScope,
  [WS_METHODS.sshEnvironmentsConnect]: AuthAccessWriteScope,
  [WS_METHODS.sshEnvironmentsDisconnect]: AuthAccessWriteScope,
  [WS_METHODS.sshEnvironmentsMintBridgeClientPairing]: AuthAccessWriteScope,
  [WS_METHODS.sshEnvironmentsMintBridgePeerPairing]: AuthAccessWriteScope,
  [WS_METHODS.sshEnvironmentsRevokeBridgePeerToken]: AuthAccessWriteScope,
  // Moving a thread ends its work here and starts it on the linked environment.
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
const decodeLinkPairing = Schema.decodeUnknownSync(PeerLinkLinkPairingInput);
const decodeBridgePeerPairing = Schema.decodeUnknownSync(SshBridgePeerPairingInput);

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  if (method === WS_METHODS.usageLimitLogin)
    return [
      AuthProvidersManageScope,
      AuthSettingsWriteScope,
      AuthOrchestrationReadScope,
      AuthPreviewOperateScope,
    ];
  if (method === WS_METHODS.pullRequestsSetAutoMergeSettle) {
    if (
      typeof input === "object" &&
      input !== null &&
      "enabled" in input &&
      input.enabled === false
    ) {
      return [AuthOrchestrationOperateScope];
    }
    return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (
    method === WS_METHODS.workItemsCreateIssue ||
    method === WS_METHODS.workItemsRefreshDelivery ||
    method === WS_METHODS.workItemsCreateMcmPlan
  )
    return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  if (method === WS_METHODS.botRouterConfirmIssueCreate)
    return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  if (
    method === WS_METHODS.workItemsMutate &&
    typeof input === "object" &&
    input !== null &&
    "type" in input &&
    ["confirm_scope", "completion_state", "reopen_delivery", "skip_release"].includes(
      String(input.type),
    )
  )
    return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  if (method === WS_METHODS.wechatMutate)
    return [AuthAccessWriteScope, AuthOrchestrationOperateScope];
  if (
    method === WS_METHODS.daxiangApprovalMutate &&
    typeof input === "object" &&
    input !== null &&
    "type" in input &&
    input.type === "open_browser_login"
  )
    return [AuthSettingsWriteScope, AuthOrchestrationReadScope, AuthPreviewOperateScope];
  if (
    method === WS_METHODS.meituanOidcMutate &&
    typeof input === "object" &&
    input !== null &&
    "action" in input &&
    input.action === "start"
  )
    return [AuthSettingsWriteScope, AuthOrchestrationReadScope, AuthPreviewOperateScope];
  if (
    method === WS_METHODS.providerEndpointValidate &&
    typeof input === "object" &&
    input !== null &&
    "check" in input &&
    input.check === "model"
  )
    return [AuthProvidersManageScope, AuthOrchestrationOperateScope];
  if (method === WS_METHODS.managedWorktreesRestore)
    return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  if (method === WS_METHODS.projectsImportFolders)
    return [AuthOrchestrationOperateScope, AuthFilesystemReadScope];
  if (
    method === WS_METHODS.projectsImportConfiguration &&
    typeof input === "object" &&
    input !== null &&
    "projects" in input &&
    Array.isArray(input.projects) &&
    input.projects.some(
      (project: unknown) =>
        typeof project === "object" && project !== null && "virtualModels" in project,
    )
  )
    return [
      AuthSourceControlWriteScope,
      AuthOrchestrationOperateScope,
      AuthSettingsWriteScope,
      AuthProvidersManageScope,
    ];
  if (
    method === WS_METHODS.projectsImportConfiguration ||
    method === WS_METHODS.projectsRetryImport
  )
    return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope, AuthSettingsWriteScope];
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
  if (method === WS_METHODS.sshEnvironmentsMintBridgePeerPairing && input !== undefined) {
    const held = mcpClientScopes(decodeBridgePeerPairing(input).access);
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
