import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthAccessWriteScope,
  AuthDiagnosticsReadScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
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
  [WS_METHODS.sessionImportList]: AuthFilesystemReadScope,
  [WS_METHODS.sessionImportImport]: AuthOrchestrationOperateScope,
  [WS_METHODS.aiMemoryList]: AuthFilesystemReadScope,
  [WS_METHODS.aiMemoryRead]: AuthFilesystemReadScope,
  [WS_METHODS.aiMemoryWrite]: AuthTerminalOperateScope,
  [WS_METHODS.aiMemoryDelete]: AuthTerminalOperateScope,
  [WS_METHODS.serverScanHostDevCaches]: AuthFilesystemReadScope,
  [WS_METHODS.serverCleanHostDevCaches]: AuthTerminalOperateScope,
  [WS_METHODS.serverScanBuildArtifacts]: AuthFilesystemReadScope,
  [WS_METHODS.serverCleanBuildArtifacts]: AuthTerminalOperateScope,
  [WS_METHODS.doctorRun]: AuthDiagnosticsReadScope,
  [WS_METHODS.doctorApplyFix]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverWatchStorageAnalysis]: AuthFilesystemReadScope,
  [WS_METHODS.serverStartStorageAnalysis]: AuthFilesystemReadScope,
  [WS_METHODS.serverCancelStorageAnalysis]: AuthFilesystemReadScope,
  [WS_METHODS.serverClearStorageAnalysis]: AuthSettingsWriteScope,
  [WS_METHODS.serverAnalyzeStorage]: AuthFilesystemReadScope,
  [WS_METHODS.portsKill]: AuthTerminalOperateScope,
  [WS_METHODS.serverSetupSony]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverControlSony]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverManageStorage]: AuthTerminalOperateScope,
  [WS_METHODS.terminalOpen]: AuthTerminalOperateScope,
  [WS_METHODS.terminalWrite]: AuthTerminalOperateScope,
  [WS_METHODS.terminalClose]: AuthTerminalOperateScope,
  [WS_METHODS.serverMigrateTrack]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverMoveDataDirectory]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverInstallLinuxDesktopLauncher]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverInstallHeadlessRuntime]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverConfigureShellProgress]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverTokenmaxxing]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverDismissProgressTask]: AuthTerminalOperateScope,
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
  [WS_METHODS.vcsListWorktrees]: AuthOrchestrationReadScope,
  [WS_METHODS.vcsCleanupWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceAddTaskFolderRepository]: AuthSourceControlWriteScope,
  // The server runs an approved layout command: approving one is running code there, as a terminal does.
  [WS_METHODS.workspaceApproveLayoutCommands]: AuthTerminalOperateScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.serverPrepareTriage]: AuthOrchestrationOperateScope,
  [WS_METHODS.swarmPropose]: AuthOrchestrationOperateScope,
  [WS_METHODS.swarmControl]: AuthOrchestrationOperateScope,
  [WS_METHODS.issueAutoFixListRules]: AuthOrchestrationReadScope,
  [WS_METHODS.issueAutoFixUpsertRule]: AuthOrchestrationOperateScope,
  [WS_METHODS.issueAutoFixDeleteRule]: AuthOrchestrationOperateScope,
  [WS_METHODS.issueAutoFixSetRuleEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.issueAutoFixListRuns]: AuthOrchestrationReadScope,
  [WS_METHODS.issueAutoFixTestMatch]: AuthOrchestrationReadScope,
  [WS_METHODS.issueAutoFixTriggerRuleNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.issueAutoFixEnqueueIssues]: AuthOrchestrationOperateScope,
  [WS_METHODS.issueAutoFixCancelRun]: AuthOrchestrationOperateScope,
  [WS_METHODS.issueAutoFixRetryRun]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.homeWidgetsApplyEdits]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.prewarmDraft]: AuthOrchestrationOperateScope,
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
  [WS_METHODS.threadTakeover]: AuthOrchestrationOperateScope,
  [WS_METHODS.captainsMoveLinkedThread]: AuthOrchestrationOperateScope,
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
  if (
    method === WS_METHODS.serverWatchStorageAnalysis ||
    method === WS_METHODS.serverStartStorageAnalysis ||
    method === WS_METHODS.serverCancelStorageAnalysis
  )
    return [AuthFilesystemReadScope, AuthOrchestrationReadScope];
  if (method === WS_METHODS.serverSetupSony)
    return [AuthEnvironmentMaintainScope, AuthSettingsWriteScope];
  if (method === WS_METHODS.serverClearStorageAnalysis)
    return [AuthSettingsWriteScope, AuthFilesystemReadScope, AuthOrchestrationReadScope];
  if (method === WS_METHODS.sessionImportImport)
    return [AuthFilesystemReadScope, AuthOrchestrationOperateScope];
  // Moving files outside a project is a host operation, beyond workspace-scoped editing.
  if (
    method === WS_METHODS.aiMemoryWrite ||
    method === WS_METHODS.aiMemoryDelete ||
    method === WS_METHODS.serverManageStorage ||
    method === WS_METHODS.serverCleanHostDevCaches ||
    method === WS_METHODS.serverCleanBuildArtifacts
  ) {
    return [AuthTerminalOperateScope, AuthFilesystemWriteScope, AuthFilesystemReadScope];
  }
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
