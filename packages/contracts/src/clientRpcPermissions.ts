import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthAccessWriteScope,
  AuthDiagnosticsReadScope,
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
  [WS_METHODS.serverSetTelemetryTier]: AuthSettingsWriteScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // The agent's commands can read the stored key, as they can read what a sent message names.
  [WS_METHODS.secretsStorePasted]: AuthOrchestrationOperateScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.serverRefreshInferenceServers]: AuthOrchestrationReadScope,
  // Probing hosts and ports to register inference servers requires provider management scope.
  [WS_METHODS.serverDiscoverInferenceServers]: AuthProvidersManageScope,
  [WS_METHODS.serverCheckInferenceModelImages]: AuthSettingsWriteScope,
  [WS_METHODS.serverGetInferenceUsage]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetThreadInferenceRequest]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetThreadInferenceStop]: AuthOrchestrationReadScope,
  [WS_METHODS.trainingListCuratedThreads]: AuthOrchestrationReadScope,
  [WS_METHODS.trainingSetCuratedThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.trainingGetCapabilities]: AuthOrchestrationReadScope,
  [WS_METHODS.trainingListDatasets]: AuthOrchestrationReadScope,
  [WS_METHODS.trainingGetDataset]: AuthOrchestrationReadScope,
  [WS_METHODS.trainingPreviewDataset]: AuthOrchestrationOperateScope,
  [WS_METHODS.trainingCreateDataset]: AuthOrchestrationOperateScope,
  [WS_METHODS.trainingConvertDpoDatasetToSft]: AuthOrchestrationOperateScope,
  [WS_METHODS.trainingDeleteDataset]: AuthOrchestrationOperateScope,
  [WS_METHODS.trainingListJobs]: AuthOrchestrationReadScope,
  [WS_METHODS.trainingGetJob]: AuthOrchestrationReadScope,
  [WS_METHODS.trainingGetJobLogs]: AuthDiagnosticsReadScope,
  [WS_METHODS.trainingSubscribe]: AuthOrchestrationReadScope,
  // Training, fusing, serving, and evals spawn local MLX processes on the host.
  [WS_METHODS.trainingStartJob]: AuthTerminalOperateScope,
  [WS_METHODS.trainingCancelJob]: AuthTerminalOperateScope,
  [WS_METHODS.trainingFuseArtifact]: AuthTerminalOperateScope,
  [WS_METHODS.trainingServeArtifact]: AuthTerminalOperateScope,
  [WS_METHODS.trainingStopServedArtifact]: AuthTerminalOperateScope,
  [WS_METHODS.trainingRegisterArtifactInInference]: AuthProvidersManageScope,
  [WS_METHODS.trainingRunEval]: AuthTerminalOperateScope,
  [WS_METHODS.trainingGetEval]: AuthOrchestrationReadScope,
  [WS_METHODS.trainingListArtifacts]: AuthOrchestrationReadScope,
  [WS_METHODS.trainingListEvals]: AuthOrchestrationReadScope,
  [WS_METHODS.controlPlaneTreeUsage]: AuthOrchestrationReadScope,
  [WS_METHODS.controlPlaneAttentionList]: AuthOrchestrationReadScope,
  [WS_METHODS.controlPlaneAgentProfiles]: AuthOrchestrationReadScope,
  [WS_METHODS.controlPlaneStretchContinue]: AuthOrchestrationOperateScope,
  [WS_METHODS.controlPlaneMcpApprovalsList]: AuthDiagnosticsReadScope,
  [WS_METHODS.controlPlaneMcpApprovalDecide]: AuthAccessWriteScope,
  [WS_METHODS.controlPlaneMcpAuditList]: AuthDiagnosticsReadScope,
  [WS_METHODS.controlPlaneMemorySearch]: AuthOrchestrationReadScope,
  [WS_METHODS.controlPlaneMemoryNote]: AuthSettingsWriteScope,
  [WS_METHODS.controlPlaneMemoryRetract]: AuthSettingsWriteScope,
  [WS_METHODS.controlPlaneMemoryRestore]: AuthSettingsWriteScope,
  [WS_METHODS.controlPlanePreviewControlGet]: AuthOrchestrationReadScope,
  [WS_METHODS.controlPlanePreviewControlTake]: AuthPreviewOperateScope,
  [WS_METHODS.controlPlanePreviewControlRelease]: AuthPreviewOperateScope,
  [WS_METHODS.controlPlaneContinuitySnapshot]: AuthOrchestrationReadScope,
  [WS_METHODS.controlPlaneContinuityEvaluate]: AuthOrchestrationOperateScope,
  [WS_METHODS.controlPlaneContinuityContractUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.controlPlaneContinuityContractRevoke]: AuthOrchestrationOperateScope,
  [WS_METHODS.controlPlaneContinuityAdmitOnce]: AuthOrchestrationOperateScope,
  [WS_METHODS.controlPlaneContinuityAuditList]: AuthOrchestrationReadScope,
  [WS_METHODS.controlPlaneContinuityFeedbackRecord]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsSubscribe]: AuthOrchestrationReadScope,
  [WS_METHODS.botsList]: AuthOrchestrationReadScope,
  [WS_METHODS.botsGet]: AuthOrchestrationReadScope,
  [WS_METHODS.botsCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsEnsureMainThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsInboxList]: AuthOrchestrationReadScope,
  [WS_METHODS.botsInboxRespond]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsInboxDismiss]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsThreadsList]: AuthOrchestrationReadScope,
  [WS_METHODS.botsThreadsLaunch]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsMemoryList]: AuthOrchestrationReadScope,
  [WS_METHODS.botsMemoryRead]: AuthOrchestrationReadScope,
  [WS_METHODS.botsMemoryWrite]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsMemoryDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsPlaybooksList]: AuthOrchestrationReadScope,
  [WS_METHODS.botsPlaybooksSave]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsPlaybooksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsRoutinesList]: AuthOrchestrationReadScope,
  [WS_METHODS.botsRoutinesUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsRoutinesDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsRoutinesRunTest]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsHandoffsList]: AuthOrchestrationReadScope,
  [WS_METHODS.botsHandoffsCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsHandoffsCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.botsConnectedAppsCatalog]: AuthOrchestrationReadScope,
  [WS_METHODS.botsConnectedAppsSetupRecipe]: AuthOrchestrationReadScope,
  [WS_METHODS.botsConnectedAppsConfigure]: AuthSettingsWriteScope,
  [WS_METHODS.botsSettingsGet]: AuthOrchestrationReadScope,
  [WS_METHODS.botsSettingsUpdate]: AuthSettingsWriteScope,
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
  if (
    method === WS_METHODS.serverCheckSecretSource ||
    method === WS_METHODS.botsConnectedAppsConfigure
  ) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  if (method === WS_METHODS.guestShareCreate) {
    return [AuthAccessWriteScope, AuthOrchestrationReadScope];
  }
  if (
    method === WS_METHODS.trainingServeArtifact ||
    method === WS_METHODS.trainingStopServedArtifact ||
    method === WS_METHODS.trainingRegisterArtifactInInference
  ) {
    return [AuthTerminalOperateScope, AuthProvidersManageScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
