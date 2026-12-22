import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import {
  reconciledV2PreviewHistory,
  reconcileV2PreviewMigration,
} from "./reconcileV2PreviewMigration.ts";

import Migration0001 from "./Migrations/001_OrchestrationEvents.ts";
import Migration0002 from "./Migrations/002_OrchestrationCommandReceipts.ts";
import Migration0003 from "./Migrations/003_CheckpointDiffBlobs.ts";
import Migration0004 from "./Migrations/004_ProviderSessionRuntime.ts";
import Migration0005 from "./Migrations/005_Projections.ts";
import Migration0006 from "./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts";
import Migration0007 from "./Migrations/007_ProjectionThreadMessageAttachments.ts";
import Migration0008 from "./Migrations/008_ProjectionThreadActivitySequence.ts";
import Migration0009 from "./Migrations/009_ProviderSessionRuntimeMode.ts";
import Migration0010 from "./Migrations/010_ProjectionThreadsRuntimeMode.ts";
import Migration0011 from "./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts";
import Migration0012 from "./Migrations/012_ProjectionThreadsInteractionMode.ts";
import Migration0013 from "./Migrations/013_ProjectionThreadProposedPlans.ts";
import Migration0014 from "./Migrations/014_ProjectionThreadProposedPlanImplementation.ts";
import Migration0015 from "./Migrations/015_ProjectionTurnsSourceProposedPlan.ts";
import Migration0016 from "./Migrations/016_CanonicalizeModelSelections.ts";
import Migration0017 from "./Migrations/017_ProjectionThreadsArchivedAt.ts";
import Migration0018 from "./Migrations/018_ProjectionThreadsArchivedAtIndex.ts";
import Migration0019 from "./Migrations/019_ProjectionSnapshotLookupIndexes.ts";
import Migration0020 from "./Migrations/020_AuthAccessManagement.ts";
import Migration0021 from "./Migrations/021_AuthSessionClientMetadata.ts";
import Migration0022 from "./Migrations/022_AuthSessionLastConnectedAt.ts";
import Migration0023 from "./Migrations/023_ProjectionThreadShellSummary.ts";
import Migration0024 from "./Migrations/024_BackfillProjectionThreadShellSummary.ts";
import Migration0025 from "./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts";
import Migration0026 from "./Migrations/026_CanonicalizeModelSelectionOptions.ts";
import Migration0027 from "./Migrations/027_ProviderSessionRuntimeInstanceId.ts";
import Migration0028 from "./Migrations/028_ProjectionThreadSessionInstanceId.ts";
import Migration0029 from "./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts";
import Migration0030 from "./Migrations/030_ProjectionThreadShellArchiveIndexes.ts";
import Migration0031 from "./Migrations/031_AuthAuthorizationScopes.ts";
import Migration0032 from "./Migrations/032_AuthPairingProofKeyThumbprint.ts";
import Migration0033 from "./Migrations/033_ProjectionThreadsSettled.ts";
import Migration0034 from "./Migrations/034_ProjectionThreadsSnoozed.ts";
import Migration0035 from "./Migrations/035_ProjectionThreadTitleRegeneration.ts";
import Migration0036 from "./Migrations/036_ProjectionThreadsPinned.ts";
import Migration0037 from "./Migrations/037_ProjectionTurnsKeysetIndex.ts";
import Migration0038 from "./Migrations/038_ProjectionThreadsPinOrderKey.ts";
import Migration0039 from "./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts";
import Migration0040 from "./Migrations/040_ProjectionProjectFaviconPath.ts";
import Migration0041 from "./Migrations/041_AuthSessionClientConnection.ts";
import Migration0042 from "./Migrations/042_ProjectionThreadLinkedPullRequest.ts";
import Migration0043 from "./Migrations/043_ProjectionThreadsUnsettledAt.ts";
import Migration0044 from "./Migrations/044_ClearAutomaticProjectModelDefaults.ts";
import Migration0045 from "./Migrations/045_ProjectionProjectsAutoPull.ts";
import Migration0046 from "./Migrations/046_RepairAutomaticSettlementTimestamps.ts";
import Migration0047 from "./Migrations/047_ProjectionProjectIcon.ts";
import Migration0048 from "./Migrations/048_ProjectionThreadBranchPullRequest.ts";
import Migration0049 from "./Migrations/049_ProjectionThreadsActiveOrderKey.ts";
import Migration0050 from "./Migrations/050_ProjectionThreadPullRequests.ts";
import Migration0051 from "./Migrations/051_ProjectionThreadMessageContext.ts";
import Migration0052 from "./Migrations/052_ProjectionThreadTitleState.ts";
import Migration0053 from "./Migrations/053_PullRequestFilesViewed.ts";
import Migration0054 from "./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts";
import Migration0055 from "./Migrations/055_OrchestrationV2.ts";
import Migration0056 from "./Migrations/056_RemoveRedundantProjectionIndexes.ts";
import Migration0057 from "./Migrations/057_ScheduledTaskWebhooks.ts";
import Migration0058 from "./Migrations/058_WebhookRelayDeliveries.ts";
import Migration0059 from "./Migrations/059_McpAppModelContext.ts";
import Migration0060 from "./Migrations/060_ThreadSnapshotWindowIndexes.ts";
import Migration0061 from "./Migrations/061_PullRequestReviewGuides.ts";
import Migration0062 from "./Migrations/062_ThreadFailureLookupIndex.ts";
import Migration0063 from "./Migrations/063_DropUnusedV1Projections.ts";
import Migration0064 from "./Migrations/064_CanonicalizeThreadPullRequestLinks.ts";
import Migration0065 from "./Migrations/065_CodexUsageNativeTurnIndex.ts";
import Migration0066 from "./Migrations/066_RepairClientSettlementTimestamps.ts";
import Migration0067 from "./Migrations/067_WebhookDedupe.ts";
import Migration0068 from "./Migrations/068_ShellStopRequestIndex.ts";
import Migration0069 from "./Migrations/069_ThreadMessageSearch.ts";
import Migration0070 from "./Migrations/070_PeerLinks.ts";
import Migration0071 from "./Migrations/071_PeerLinkFence.ts";
import Migration0072 from "./Migrations/072_WaitingLinkRequestIndex.ts";
import Migration0073 from "./Migrations/073_ProjectWorkspaceConfiguration.ts";
import Migration0074 from "./Migrations/074_WorkspaceRevisions.ts";
import Migration0075 from "./Migrations/075_WorkspacePreparation.ts";
import Migration0076 from "./Migrations/076_WorkspaceRestoreJournal.ts";
import Migration0077 from "./Migrations/077_WorkspaceCleanupJournal.ts";
import Migration0078 from "./Migrations/078_ManagedWorktreeSnapshots.ts";
import Migration0079 from "./Migrations/079_SkillCatalog.ts";
import Migration0080 from "./Migrations/080_ActiveTurnItemIndexes.ts";
import Migration0081 from "./Migrations/081_ExcludeAttachmentPlaceholdersFromSearch.ts";
import Migration0082 from "./Migrations/082_SubagentDeliveryState.ts";
import Migration0083 from "./Migrations/083_ProjectionProjectsPinArchive.ts";
import Migration0084 from "./Migrations/084_RepairBooleanSettledOverride.ts";
import Migration0085 from "./Migrations/085_DropOrchestrationEventCorrelationIndex.ts";
import Migration0086 from "./Migrations/086_DelegatedRecoveryIndexes.ts";
import Migration0087 from "./Migrations/087_Wechat.ts";
import Migration0088 from "./Migrations/088_ScheduledTaskThreadMode.ts";
import Migration0089 from "./Migrations/089_WorkItems.ts";
import Migration0090 from "./Migrations/090_WorkItemCallerLimits.ts";
import Migration0091 from "./Migrations/091_WechatDeliveryRequests.ts";
import Migration0092 from "./Migrations/092_ProjectionMessageSearchText.ts";
import Migration0093 from "./Migrations/093_TurnItemConversationIndex.ts";
import Migration0094 from "./Migrations/094_CommandReadIndexes.ts";
import Migration0095 from "./Migrations/095_LastExecutedRunIndex.ts";
import Migration0096 from "./Migrations/096_TurnItemCounts.ts";
import Migration0097 from "./Migrations/097_QueuedTurnInputIndex.ts";
import Migration0098 from "./Migrations/098_ProjectionProjectsCustomTitle.ts";
import Migration0099 from "./Migrations/099_TurnItemTypeStatusIndex.ts";
import Migration0100 from "./Migrations/100_ShellThreadReadIndexes.ts";
import Migration0101 from "./Migrations/101_WorkItemDeliveryActions.ts";
import Migration0102 from "./Migrations/102_AuthConnectDevices.ts";
import Migration0103 from "./Migrations/103_AuthConnectDeniedRequests.ts";
import Migration0104 from "./Migrations/104_QueuedTurnInputIndexJsonValid.ts";
import Migration0105 from "./Migrations/105_ProviderTurnAttemptIndex.ts";
import Migration0106 from "./Migrations/106_TurnItemMessageOrdinalIndex.ts";
import Migration0107 from "./Migrations/107_AuthSessionProofKeyIndex.ts";
import Migration0108 from "./Migrations/108_TurnItemInlineWorkOutput.ts";
import Migration0109 from "./Migrations/109_RepairStaleTitleRegeneration.ts";
import Migration0110 from "./Migrations/110_IssueTrackerBindings.ts";
import Migration0111 from "./Migrations/111_ActiveShellIndexIndexes.ts";
import Migration0112 from "./Migrations/112_BackgroundRecoveryIndexes.ts";
import Migration0113 from "./Migrations/113_TurnStartReadIndexes.ts";
import Migration0114 from "./Migrations/114_DelegatedTaskReadIndexes.ts";
import Migration0115 from "./Migrations/115_ThreadItemCounts.ts";
import Migration0116 from "./Migrations/116_UsageOutputThroughputIndex.ts";
import Migration0117 from "./Migrations/117_IssueTrackerAdditionalScopes.ts";
import Migration0118 from "./Migrations/118_ProjectionProjectsTrackedFolders.ts";
import Migration0119 from "./Migrations/119_TaskFolders.ts";
import Migration0120 from "./Migrations/120_WorkItemCandidateRecencyIndexes.ts";
import Migration0121 from "./Migrations/121_WorktreePathKeyIndex.ts";
import Migration0122 from "./Migrations/122_DeferredSlashCommandIndex.ts";
import Migration0123 from "./Migrations/123_AgentFeedback.ts";
import Migration0124 from "./Migrations/124_IssueTrackerAccounts.ts";
import Migration0125 from "./Migrations/125_Workflows.ts";
import Migration0126 from "./Migrations/126_RemoveAgentFeedback.ts";
import Migration0127 from "./Migrations/127_ConnectNoiseApproval.ts";
import Migration0128 from "./Migrations/128_PeerNoisePin.ts";
import Migration0129 from "./Migrations/129_SupersededRunAttemptIndex.ts";
import Migration0130 from "./Migrations/130_LayoutCommandApprovals.ts";
import Migration0131 from "./Migrations/131_WorkflowSkippedRuns.ts";
import Migration0132 from "./Migrations/132_WorkflowRunIndexes.ts";
import Migration0133 from "./Migrations/133_WorkflowRunTags.ts";
import Migration0134 from "./Migrations/134_ForkHistoryMembership.ts";
import Migration0135 from "./Migrations/135_WorkflowMailSender.ts";
import Migration0136 from "./Migrations/136_WorkflowPools.ts";
import Migration0137 from "./Migrations/137_WorkflowRunSubject.ts";
import Migration0138 from "./Migrations/138_ProjectNotes.ts";
import Migration0139 from "./Migrations/139_PeerLinkReachabilityErrors.ts";
import Migration0140 from "./Migrations/140_EffectOutboxPruneIndex.ts";
import Migration0141 from "./Migrations/141_WorkflowOpenedRunReceipts.ts";
import Migration0142 from "./Migrations/142_WorkflowRunTagIndex.ts";
import Migration0143 from "./Migrations/143_PullRequestThreadIndex.ts";
import Migration0144 from "./Migrations/144_WorkflowRunReferenceLookup.ts";
import Migration0145 from "./Migrations/145_ScheduledTaskPendingOutcome.ts";
import Migration0146 from "./Migrations/146_LimitRecoveryWakeIndex.ts";
import Migration0147 from "./Migrations/147_SkillJobs.ts";
import Migration0148 from "./Migrations/148_ScheduledRunPromptIndex.ts";
import Migration0149 from "./Migrations/149_RunRestartContinuationIndex.ts";
import Migration0150 from "./Migrations/150_PendingSettleScripts.ts";
import Migration0151 from "./Migrations/151_CleanMessageSearchIndex.ts";

import Migration0152 from "./Migrations/152_WorkflowRunResultPreviews.ts";
import Migration0153 from "./Migrations/153_DropCommandReceiptSequenceIndex.ts";
import Migration0154 from "./Migrations/154_StripStoredToolOutputImageBytes.ts";
import Migration0155 from "./Migrations/155_SubagentOwedDeliveryIndex.ts";
import Migration0156 from "./Migrations/156_ScheduledTaskGateScript.ts";
import Migration0157 from "./Migrations/157_RefreshLinkLabelSearchText.ts";
import Migration0158 from "./Migrations/158_DropUnusedNodeAndTurnItemIndexes.ts";
import Migration0159 from "./Migrations/159_MeituanExternalStatusCache.ts";
import Migration0160 from "./Migrations/160_EffectClaimIndex.ts";
import Migration0161 from "./Migrations/161_ActiveShellIndexDelegatedFrom.ts";
import Migration0162 from "./Migrations/162_TurnItemFoldPlanningIndexes.ts";
import Migration0163 from "./Migrations/163_LimitRecoveryWakeIndex.ts";
import Migration0164 from "./Migrations/164_PendingHandoffIndex.ts";
import Migration0165 from "./Migrations/165_ThreadWorktreeLookupIndex.ts";
import Migration0166 from "./Migrations/166_IssueThreadIndex.ts";
import Migration0167 from "./Migrations/167_SubagentResultTransferIndex.ts";
import Migration0168 from "./Migrations/168_WorkflowStepThreadIndex.ts";
import Migration0169 from "./Migrations/169_ScheduledTaskSendMode.ts";
import Migration0170 from "./Migrations/170_WorkspaceCheckoutRootAndDeliveryIndexes.ts";
import Migration0171 from "./Migrations/171_EventPromptSequenceIndex.ts";
import Migration0172 from "./Migrations/172_SshEnvironmentsAndBridge.ts";
import Migration0173 from "./Migrations/173_ThreadMessageCjkSearch.ts";
import Migration0174 from "./Migrations/174_TimelineHistoryReadIndexes.ts";
import Migration0175 from "./Migrations/175_TurnPlanningIndexes.ts";
import Migration0176 from "./Migrations/176_LiveWindowReadIndexes.ts";
import Migration0177 from "./Migrations/177_TaskFolderBaseBranch.ts";
import Migration0178 from "./Migrations/178_DeletedThreadWorktreeIndex.ts";
import Migration0179 from "./Migrations/179_PullRequestWatchCandidateIndex.ts";
import Migration0180 from "./Migrations/180_RemoteResultIndex.ts";
import Migration0181 from "./Migrations/181_SourceControlRepositoryReviewers.ts";
import Migration0182 from "./Migrations/182_ActiveThreadGroupIndex.ts";
import Migration0183 from "./Migrations/183_WebhookTaskDueIndex.ts";
import Migration0184 from "./Migrations/184_GuestShareLookupIndex.ts";
import Migration0185 from "./Migrations/185_RunUpdatedEventIndex.ts";
import Migration0186 from "./Migrations/186_WorkflowRunsByWorkflowIndex.ts";
import Migration0187 from "./Migrations/187_WorkflowExpiryIndexes.ts";
import Migration0188 from "./Migrations/188_WorkflowRunningStepIndex.ts";
import Migration0189 from "./Migrations/189_FreshContextRunIndex.ts";
import Migration0190 from "./Migrations/190_WorkflowRunsParentWaitIndex.ts";
import Migration0191 from "./Migrations/191_LiveRunForkIndex.ts";
import Migration0192 from "./Migrations/192_LegacyCommandReceiptsIndex.ts";
import Migration0193 from "./Migrations/193_ProviderThreadNativeIdIndex.ts";
import Migration0194 from "./Migrations/194_PendingMergeBackTransferIndex.ts";
import Migration0195 from "./Migrations/195_RemoteDelegatedTaskIndex.ts";
import Migration0196 from "./Migrations/196_DeletedThreadIndex.ts";
import Migration0197 from "./Migrations/197_RunProviderInstanceIndex.ts";
import Migration0198 from "./Migrations/198_WorkflowStepThreadIndexes.ts";

const outboxPruneMigration = [140, "EffectOutboxPruneIndex", Migration0140] as const;

const migrationEntries = [
  [1, "OrchestrationEvents", Migration0001],
  [2, "OrchestrationCommandReceipts", Migration0002],
  [3, "CheckpointDiffBlobs", Migration0003],
  [4, "ProviderSessionRuntime", Migration0004],
  [5, "Projections", Migration0005],
  [6, "ProjectionThreadSessionRuntimeModeColumns", Migration0006],
  [7, "ProjectionThreadMessageAttachments", Migration0007],
  [8, "ProjectionThreadActivitySequence", Migration0008],
  [9, "ProviderSessionRuntimeMode", Migration0009],
  [10, "ProjectionThreadsRuntimeMode", Migration0010],
  [11, "OrchestrationThreadCreatedRuntimeMode", Migration0011],
  [12, "ProjectionThreadsInteractionMode", Migration0012],
  [13, "ProjectionThreadProposedPlans", Migration0013],
  [14, "ProjectionThreadProposedPlanImplementation", Migration0014],
  [15, "ProjectionTurnsSourceProposedPlan", Migration0015],
  [16, "CanonicalizeModelSelections", Migration0016],
  [17, "ProjectionThreadsArchivedAt", Migration0017],
  [18, "ProjectionThreadsArchivedAtIndex", Migration0018],
  [19, "ProjectionSnapshotLookupIndexes", Migration0019],
  [20, "AuthAccessManagement", Migration0020],
  [21, "AuthSessionClientMetadata", Migration0021],
  [22, "AuthSessionLastConnectedAt", Migration0022],
  [23, "ProjectionThreadShellSummary", Migration0023],
  [24, "BackfillProjectionThreadShellSummary", Migration0024],
  [25, "CleanupInvalidProjectionPendingApprovals", Migration0025],
  [26, "CanonicalizeModelSelectionOptions", Migration0026],
  [27, "ProviderSessionRuntimeInstanceId", Migration0027],
  [28, "ProjectionThreadSessionInstanceId", Migration0028],
  [29, "ProjectionThreadDetailOrderingIndexes", Migration0029],
  [30, "ProjectionThreadShellArchiveIndexes", Migration0030],
  [31, "AuthAuthorizationScopes", Migration0031],
  [32, "AuthPairingProofKeyThumbprint", Migration0032],
  [33, "ProjectionThreadsSettled", Migration0033],
  [34, "ProjectionThreadsSnoozed", Migration0034],
  [35, "ProjectionThreadTitleRegeneration", Migration0035],
  [36, "ProjectionThreadsPinned", Migration0036],
  [37, "ProjectionTurnsKeysetIndex", Migration0037],
  [38, "ProjectionThreadsPinOrderKey", Migration0038],
  [39, "ProjectionProjectsDefaultThreadEnvMode", Migration0039],
  [40, "ProjectionProjectFaviconPath", Migration0040],
  [41, "AuthSessionClientConnection", Migration0041],
  [42, "ProjectionThreadLinkedPullRequest", Migration0042],
  [43, "ProjectionThreadsUnsettledAt", Migration0043],
  [44, "ClearAutomaticProjectModelDefaults", Migration0044],
  [45, "ProjectionProjectsAutoPull", Migration0045],
  [46, "RepairAutomaticSettlementTimestamps", Migration0046],
  [47, "ProjectionProjectIcon", Migration0047],
  [48, "ProjectionThreadBranchPullRequest", Migration0048],
  [49, "ProjectionThreadsActiveOrderKey", Migration0049],
  [50, "ProjectionThreadPullRequests", Migration0050],
  [51, "ProjectionThreadMessageContext", Migration0051],
  [52, "ProjectionThreadTitleState", Migration0052],
  [53, "PullRequestFilesViewed", Migration0053],
  [54, "ProjectionThreadsAutoSettleDisabledAt", Migration0054],
  // Preserve this migration's schema. Future V2 schema changes need new migrations.
  [55, "OrchestrationV2", Migration0055],
  [56, "RemoveRedundantProjectionIndexes", Migration0056],
  [57, "ScheduledTaskWebhooks", Migration0057],
  [58, "WebhookRelayDeliveries", Migration0058],
  [59, "McpAppModelContext", Migration0059],
  [60, "ThreadSnapshotWindowIndexes", Migration0060],
  [61, "PullRequestReviewGuides", Migration0061],
  [62, "ThreadFailureLookupIndex", Migration0062],
  [63, "DropUnusedV1Projections", Migration0063],
  [64, "CanonicalizeThreadPullRequestLinks", Migration0064],
  [65, "CodexUsageNativeTurnIndex", Migration0065],
  [66, "RepairClientSettlementTimestamps", Migration0066],
  [67, "WebhookDedupe", Migration0067],
  [68, "ShellStopRequestIndex", Migration0068],
  [69, "ThreadMessageSearch", Migration0069],
  [70, "PeerLinks", Migration0070],
  [71, "PeerLinkFence", Migration0071],
  [72, "WaitingLinkRequestIndex", Migration0072],
  [73, "ProjectWorkspaceConfiguration", Migration0073],
  [74, "WorkspaceRevisions", Migration0074],
  [75, "WorkspacePreparation", Migration0075],
  [76, "WorkspaceRestoreJournal", Migration0076],
  [77, "WorkspaceCleanupJournal", Migration0077],
  [78, "ManagedWorktreeSnapshots", Migration0078],
  [79, "SkillCatalog", Migration0079],
  [80, "ActiveTurnItemIndexes", Migration0080],
  [81, "ExcludeAttachmentPlaceholdersFromSearch", Migration0081],
  [82, "SubagentDeliveryState", Migration0082],
  [83, "ProjectionProjectsPinArchive", Migration0083],
  [84, "RepairBooleanSettledOverride", Migration0084],
  [85, "DropOrchestrationEventCorrelationIndex", Migration0085],
  [86, "DelegatedRecoveryIndexes", Migration0086],
  [87, "Wechat", Migration0087],
  [88, "ScheduledTaskThreadMode", Migration0088],
  [89, "WorkItems", Migration0089],
  [90, "WorkItemCallerLimits", Migration0090],
  [91, "WechatDeliveryRequests", Migration0091],
  [92, "ProjectionMessageSearchText", Migration0092],
  [93, "TurnItemConversationIndex", Migration0093],
  [94, "CommandReadIndexes", Migration0094],
  [95, "LastExecutedRunIndex", Migration0095],
  [96, "TurnItemCounts", Migration0096],
  [97, "QueuedTurnInputIndex", Migration0097],
  [98, "ProjectionProjectsCustomTitle", Migration0098],
  [99, "TurnItemTypeStatusIndex", Migration0099],
  [100, "ShellThreadReadIndexes", Migration0100],
  [101, "WorkItemDeliveryActions", Migration0101],
  [102, "AuthConnectDevices", Migration0102],
  [103, "AuthConnectDeniedRequests", Migration0103],
  [104, "QueuedTurnInputIndexJsonValid", Migration0104],
  [105, "ProviderTurnAttemptIndex", Migration0105],
  [106, "TurnItemMessageOrdinalIndex", Migration0106],
  [107, "AuthSessionProofKeyIndex", Migration0107],
  [108, "TurnItemInlineWorkOutput", Migration0108],
  [109, "RepairStaleTitleRegeneration", Migration0109],
  [110, "IssueTrackerBindings", Migration0110],
  [111, "ActiveShellIndexIndexes", Migration0111],
  [112, "BackgroundRecoveryIndexes", Migration0112],
  [113, "TurnStartReadIndexes", Migration0113],
  [114, "DelegatedTaskReadIndexes", Migration0114],
  [115, "ThreadItemCounts", Migration0115],
  [116, "UsageOutputThroughputIndex", Migration0116],
  [117, "IssueTrackerAdditionalScopes", Migration0117],
  [118, "ProjectionProjectsTrackedFolders", Migration0118],
  [119, "TaskFolders", Migration0119],
  [120, "WorkItemCandidateRecencyIndexes", Migration0120],
  [121, "WorktreePathKeyIndex", Migration0121],
  [122, "DeferredSlashCommandIndex", Migration0122],
  [123, "AgentFeedback", Migration0123],
  [124, "IssueTrackerAccounts", Migration0124],
  [125, "Workflows", Migration0125],
  [126, "RemoveAgentFeedback", Migration0126],
  [127, "ConnectNoiseApproval", Migration0127],
  [128, "PeerNoisePin", Migration0128],
  [129, "SupersededRunAttemptIndex", Migration0129],
  [130, "LayoutCommandApprovals", Migration0130],
  [131, "WorkflowSkippedRuns", Migration0131],
  [132, "WorkflowRunIndexes", Migration0132],
  [133, "WorkflowRunTags", Migration0133],
  [134, "ForkHistoryMembership", Migration0134],
  [135, "WorkflowMailSender", Migration0135],
  [136, "WorkflowPools", Migration0136],
  [137, "WorkflowRunSubject", Migration0137],
  [138, "ProjectNotes", Migration0138],
  [139, "PeerLinkReachabilityErrors", Migration0139],
  outboxPruneMigration,
  [141, "WorkflowOpenedRunReceipts", Migration0141],
  [142, "WorkflowRunTagIndex", Migration0142],
  [143, "PullRequestThreadIndex", Migration0143],
  [144, "WorkflowRunReferenceLookup", Migration0144],
  [145, "ScheduledTaskPendingOutcome", Migration0145],
  [146, "LimitRecoveryWakeIndex", Migration0146],
  [147, "SkillJobs", Migration0147],
  [148, "ScheduledRunPromptIndex", Migration0148],
  [149, "RunRestartContinuationIndex", Migration0149],
  [150, "PendingSettleScripts", Migration0150],
  [151, "CleanMessageSearchIndex", Migration0151],
  [152, "WorkflowRunResultPreviews", Migration0152],
  [153, "DropCommandReceiptSequenceIndex", Migration0153],
  [154, "StripStoredToolOutputImageBytes", Migration0154],
  [155, "SubagentOwedDeliveryIndex", Migration0155],
  [156, "ScheduledTaskGateScript", Migration0156],
  [157, "RefreshLinkLabelSearchText", Migration0157],
  [158, "DropUnusedNodeAndTurnItemIndexes", Migration0158],
  [159, "MeituanExternalStatusCache", Migration0159],
  [160, "EffectClaimIndex", Migration0160],
  [161, "ActiveShellIndexDelegatedFrom", Migration0161],
  [162, "TurnItemFoldPlanningIndexes", Migration0162],
  [163, "LimitRecoveryWakeIndex", Migration0163],
  [164, "PendingHandoffIndex", Migration0164],
  [165, "ThreadWorktreeLookupIndex", Migration0165],
  [166, "IssueThreadIndex", Migration0166],
  [167, "SubagentResultTransferIndex", Migration0167],
  [168, "WorkflowStepThreadIndex", Migration0168],
  [169, "ScheduledTaskSendMode", Migration0169],
  [170, "WorkspaceCheckoutRootAndDeliveryIndexes", Migration0170],
  [171, "EventPromptSequenceIndex", Migration0171],
  [172, "SshEnvironmentsAndBridge", Migration0172],
  [173, "ThreadMessageCjkSearch", Migration0173],
  [174, "TimelineHistoryReadIndexes", Migration0174],
  [175, "TurnPlanningIndexes", Migration0175],
  [176, "LiveWindowReadIndexes", Migration0176],
  [177, "TaskFolderBaseBranch", Migration0177],
  [178, "DeletedThreadWorktreeIndex", Migration0178],
  [179, "PullRequestWatchCandidateIndex", Migration0179],
  [180, "RemoteResultIndex", Migration0180],
  [181, "SourceControlRepositoryReviewers", Migration0181],
  [182, "ActiveThreadGroupIndex", Migration0182],
  [183, "WebhookTaskDueIndex", Migration0183],
  [184, "GuestShareLookupIndex", Migration0184],
  [185, "RunUpdatedEventIndex", Migration0185],
  [186, "WorkflowRunsByWorkflowIndex", Migration0186],
  [187, "WorkflowExpiryIndexes", Migration0187],
  [188, "WorkflowRunningStepIndex", Migration0188],
  [189, "FreshContextRunIndex", Migration0189],
  [190, "WorkflowRunsParentWaitIndex", Migration0190],
  [191, "LiveRunForkIndex", Migration0191],
  [192, "LegacyCommandReceiptsIndex", Migration0192],
  [193, "ProviderThreadNativeIdIndex", Migration0193],
  [194, "PendingMergeBackTransferIndex", Migration0194],
  [195, "RemoteDelegatedTaskIndex", Migration0195],
  [196, "DeletedThreadIndex", Migration0196],
  [197, "RunProviderInstanceIndex", Migration0197],
  [198, "WorkflowStepThreadIndexes", Migration0198],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

// Each of these scans or rewrites every turn item, event, or message: 162 took 38s on a 10 GB
// database while the rest took milliseconds. Startup screens warn before these, so tag new ones.
const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([
  60, 62, 64, 66, 68, 69, 72, 80, 92, 93, 96, 97, 99, 104, 106, 108, 112, 151, 154, 157, 162, 171,
  173, 174, 175, 185,
]);

const makeMigrationLoader = (throughId?: number) =>
  Migrator.fromRecord(
    Object.fromEntries(
      migrationEntries
        .filter(([id]) => throughId === undefined || id <= throughId)
        .map(([id, name, migration]) => [`${id}_${name}`, migration]),
    ),
  );

const FIRST_V2_MIGRATION_ID = 55;
const manifestNames = new Map<number, string>(migrationManifest);
export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));
type MigrationRow = { readonly id: number; readonly name: string };

// A track switch is safe only when this build knows the recorded V2 history. Older
// databases can have site-local migrations before V2, so those remain warnings.
export function checkMigrationHistory(
  recorded: ReadonlyArray<MigrationRow>,
  throughId = BUILD_MIGRATION_HEAD,
) {
  const unknown = recorded.findLast(
    ({ id }) => id >= FIRST_V2_MIGRATION_ID && !manifestNames.has(id),
  );
  if (unknown) {
    return {
      reason: `This T3 Code build does not support database migration ${unknown.id}_${unknown.name}. Its latest migration is ${BUILD_MIGRATION_HEAD}. Start the build that wrote the database or update to a release that includes this migration.`,
    };
  }

  // Preview ids move before the migrator skips everything up to the highest recorded id.
  const previewHistory =
    throughId < FIRST_V2_MIGRATION_ID ? recorded : reconciledV2PreviewHistory(recorded);
  if (previewHistory === null) {
    return {
      reason:
        "Cannot upgrade V2 preview with unexpected later migrations. Start the build that wrote this database.",
    };
  }
  const [outboxId, outboxName] = outboxPruneMigration;
  // The initial sync candidate used this id for receipts before fork main assigned it to the outbox.
  const outboxConflict =
    throughId >= outboxId &&
    previewHistory.some((row) => row.id === outboxId && row.name === "WorkflowOpenedRunReceipts");
  const history = outboxConflict
    ? previewHistory.map((row) =>
        row.id === outboxId && row.name === "WorkflowOpenedRunReceipts"
          ? { id: outboxId, name: outboxName }
          : row,
      )
    : previewHistory;
  const latest = history.at(-1)?.id ?? 0;
  const names = new Map(history.map(({ id, name }) => [id, name]));
  for (const [id, name] of migrationManifest) {
    if (id < FIRST_V2_MIGRATION_ID || id > latest || id > throughId) continue;
    const actual = names.get(id);
    if (actual !== name) {
      return {
        reason: `This database's migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }
  return { history, latest, preview: previewHistory !== recorded, outboxConflict };
}

export const checkMigrations = Effect.fn("checkMigrations")(function* (throughId?: number) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return { latest: 0, preview: false, outboxConflict: false };
  const recorded = yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  const result = checkMigrationHistory(recorded, throughId);
  if (result.reason !== undefined) {
    return yield* new Migrator.MigrationError({ kind: "BadState", message: result.reason });
  }
  const divergent = result.history.flatMap(({ id, name }) => {
    const expected = manifestNames.get(id);
    return expected === name ? [] : [`${id}:${name} (this build: ${expected ?? "unknown"})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return {
    latest: result.latest,
    preview: result.preview,
    outboxConflict: result.outboxConflict,
  };
});

const reconcileV2OutboxConflict = Effect.fn("reconcileV2OutboxConflict")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [outboxId, outboxName, installOutboxIndex] = outboxPruneMigration;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const changed = yield* sql`
        UPDATE effect_sql_migrations SET name = ${outboxName}
        WHERE migration_id = ${outboxId} AND name = 'WorkflowOpenedRunReceipts'
        RETURNING migration_id
      `;
      if (changed.length === 0) return [];
      yield* installOutboxIndex;
      return [[outboxId, outboxName]] as const;
    }),
  );
});

export const isDatabaseBusy = (cause: unknown) =>
  SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError";

// Closing a writer can checkpoint a WAL left by a crashed server, even without a single write.
export const checkDatabaseFile = Effect.fn("checkDatabaseFile")(function* (
  filename: string,
  options?: {
    readonly writerWorker?: boolean;
    readonly sqliteClientLayer?: typeof NodeSqliteClient.layer;
  },
) {
  const clientLayer = options?.sqliteClientLayer ?? NodeSqliteClient.layer;
  yield* checkMigrations().pipe(
    Effect.provide(
      clientLayer({
        ...(options?.writerWorker === undefined ? {} : { writerWorker: options.writerWorker }),
        filename,
        readonly: true,
      }),
    ),
  );
});

const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const {
    latest: latestRecordedId,
    preview,
    outboxConflict,
  } = yield* checkMigrations(toMigrationInclusive);
  // The desktop waits past its readiness budget until the finished line follows this one.
  if (
    preview ||
    outboxConflict ||
    latestRecordedId < (toMigrationInclusive ?? BUILD_MIGRATION_HEAD)
  ) {
    yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  }
  const previewMigrations = preview ? yield* reconcileV2PreviewMigration() : [];
  const reconciled = outboxConflict ? yield* reconcileV2OutboxConflict() : [];
  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  const executedMigrations: Array<readonly [id: number, name: string]> = [
    ...previewMigrations,
    ...reconciled,
  ];
  yield* Effect.gen(function* () {
    for (const [index, [id, name]] of pending.entries()) {
      const step = {
        current: index + 1,
        total: pending.length,
        ...(LONG_MIGRATION_IDS.has(id) ? { long: true } : {}),
      };
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, step);
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(formatDatabaseMigrationProgress(step)).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${index + 1} of ${pending.length}`,
          }),
        );
      }
      executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  return executedMigrations;
});
