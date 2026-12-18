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
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  // Stopping a server signals its processes, as closing a terminal does.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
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
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  // The Linear agent's credentials and routing are settings; a test starts an agent run.
  [WS_METHODS.linearAgentSaveApp]: AuthSettingsWriteScope,
  [WS_METHODS.linearAgentCheckPublicUrl]: AuthSettingsWriteScope,
  [WS_METHODS.linearAgentStartInstall]: AuthSettingsWriteScope,
  [WS_METHODS.linearAgentDisconnectWorkspace]: AuthSettingsWriteScope,
  [WS_METHODS.linearAgentRemove]: AuthSettingsWriteScope,
  [WS_METHODS.linearAgentSetEnabled]: AuthSettingsWriteScope,
  [WS_METHODS.linearAgentListTeams]: AuthSettingsWriteScope,
  [WS_METHODS.linearAgentSaveRoute]: AuthSettingsWriteScope,
  [WS_METHODS.linearAgentStartTest]: AuthOrchestrationOperateScope,
  // The Jira agent mirrors the Linear agent: account, webhook and routing are settings; a test starts an agent run.
  [WS_METHODS.jiraAgentCheckPublicUrl]: AuthSettingsWriteScope,
  [WS_METHODS.jiraAgentListAccounts]: AuthSettingsWriteScope,
  [WS_METHODS.jiraAgentSelectAccount]: AuthSettingsWriteScope,
  [WS_METHODS.jiraAgentReconnect]: AuthSettingsWriteScope,
  [WS_METHODS.jiraAgentRemoveAccount]: AuthSettingsWriteScope,
  [WS_METHODS.jiraAgentSetEnabled]: AuthSettingsWriteScope,
  [WS_METHODS.jiraAgentRegisterWebhook]: AuthSettingsWriteScope,
  [WS_METHODS.jiraAgentShowWebhook]: AuthSettingsWriteScope,
  [WS_METHODS.jiraAgentChooseWebhook]: AuthSettingsWriteScope,
  [WS_METHODS.jiraAgentRemoveWebhook]: AuthSettingsWriteScope,
  [WS_METHODS.jiraAgentListProjects]: AuthSettingsWriteScope,
  [WS_METHODS.jiraAgentSaveRoute]: AuthSettingsWriteScope,
  [WS_METHODS.jiraAgentDeleteRoute]: AuthSettingsWriteScope,
  [WS_METHODS.jiraAgentFindUsers]: AuthSettingsWriteScope,
  [WS_METHODS.jiraAgentStartTest]: AuthOrchestrationOperateScope,
  // Mirroring a thread posts its transcript into Linear: the bar of running that thread.
  [WS_METHODS.linearAgentMirrorThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.linearAgentListProjects]: AuthSettingsWriteScope,
  [WS_METHODS.linearAgentSaveProjectDefault]: AuthSettingsWriteScope,
  [WS_METHODS.linearAgentSaveWorkers]: AuthSettingsWriteScope,
  [WS_METHODS.pipelinesUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.pipelinesDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.pipelineRunsStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.pipelineRunsContinue]: AuthOrchestrationOperateScope,
  [WS_METHODS.pipelineRunsRetryStep]: AuthOrchestrationOperateScope,
  [WS_METHODS.pipelineRunsSkipStep]: AuthOrchestrationOperateScope,
  [WS_METHODS.pipelineRunsRerunFromStep]: AuthOrchestrationOperateScope,
  [WS_METHODS.pipelineRunsRevise]: AuthOrchestrationOperateScope,
  [WS_METHODS.pipelineRunsCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.pipelineRunsSetPauseBefore]: AuthOrchestrationOperateScope,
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
  // Consent decides whether an agent may talk out loud in a chat: the bar of steering that thread.
  [WS_METHODS.voiceUpdatesSetThreadState]: AuthOrchestrationOperateScope,
  [WS_METHODS.voiceUpdatesAnswerConsent]: AuthOrchestrationOperateScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

// An issue agent's routing (runtime mode, allowed people), master switch, account or app and test
// decide what runs on this host when Linear or Jira asks: settings that run code, as a script is.
const ISSUE_AGENT_RUNS_CODE: ReadonlySet<string> = new Set([
  WS_METHODS.jiraAgentSelectAccount,
  WS_METHODS.jiraAgentSetEnabled,
  WS_METHODS.jiraAgentSaveRoute,
  WS_METHODS.jiraAgentStartTest,
  WS_METHODS.linearAgentSaveApp,
  WS_METHODS.linearAgentSetEnabled,
  WS_METHODS.linearAgentSaveRoute,
  WS_METHODS.linearAgentSaveProjectDefault,
  WS_METHODS.linearAgentSaveWorkers,
  WS_METHODS.linearAgentStartTest,
]);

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
  if (ISSUE_AGENT_RUNS_CODE.has(method)) {
    return [AuthSettingsWriteScope, AuthOrchestrationOperateScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
