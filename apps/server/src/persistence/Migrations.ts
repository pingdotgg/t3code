import type { EnvironmentStartup } from "@t3tools/contracts/environment";
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import { MigrationProgress } from "./MigrationProgress.ts";
import {
  reconcileCodeShipMigrationLedger,
  reconciledCodeShipMigrationHistory,
} from "./reconcileCodeShipMigrationLedger.ts";
import { reconcileV2PreviewMigration } from "./reconcileV2PreviewMigration.ts";
import { isResumableMigration, type ResumableMigration } from "./ResumableMigration.ts";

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
import Migration0073 from "./Migrations/073_ActiveTurnItemIndexes.ts";
import Migration0074 from "./Migrations/074_ExcludeAttachmentPlaceholdersFromSearch.ts";
import Migration0075 from "./Migrations/075_SubagentDeliveryState.ts";
import Migration0076 from "./Migrations/076_ProjectionProjectsPinArchive.ts";
import Migration0077 from "./Migrations/077_RepairBooleanSettledOverride.ts";
import Migration0078 from "./Migrations/078_DropOrchestrationEventCorrelationIndex.ts";
import Migration0079 from "./Migrations/079_DelegatedRecoveryIndexes.ts";
import Migration0080 from "./Migrations/080_ScheduledTaskThreadMode.ts";
import Migration0081 from "./Migrations/081_ProjectionMessageSearchText.ts";
import Migration0082 from "./Migrations/082_TurnItemConversationIndex.ts";
import Migration0083 from "./Migrations/083_CommandReadIndexes.ts";
import Migration0084 from "./Migrations/084_LastExecutedRunIndex.ts";
import Migration0085 from "./Migrations/085_TurnItemCounts.ts";
import Migration0086 from "./Migrations/086_QueuedTurnInputIndex.ts";
import Migration0087 from "./Migrations/087_ProjectionProjectsCustomTitle.ts";
import Migration0088 from "./Migrations/088_TurnItemTypeStatusIndex.ts";
import Migration0089 from "./Migrations/089_ShellThreadReadIndexes.ts";
import Migration0090 from "./Migrations/090_AuthConnectDevices.ts";
import Migration0091 from "./Migrations/091_AuthConnectDeniedRequests.ts";
import Migration0092 from "./Migrations/092_QueuedTurnInputIndexJsonValid.ts";
import Migration0093 from "./Migrations/093_ProviderTurnAttemptIndex.ts";
import Migration0094 from "./Migrations/094_TurnItemMessageOrdinalIndex.ts";
import Migration0095 from "./Migrations/095_TurnItemInlineWorkOutput.ts";
import Migration0096 from "./Migrations/096_RepairStaleTitleRegeneration.ts";
import Migration0097 from "./Migrations/097_IssueTrackerBindings.ts";
import Migration0098 from "./Migrations/098_ActiveShellIndexIndexes.ts";
import Migration0099 from "./Migrations/099_BackgroundRecoveryIndexes.ts";
import Migration0100 from "./Migrations/100_TurnStartReadIndexes.ts";
import Migration0101 from "./Migrations/101_DelegatedTaskReadIndexes.ts";
import Migration0102 from "./Migrations/102_ThreadItemCounts.ts";
import Migration0103 from "./Migrations/103_IssueTrackerAdditionalScopes.ts";
import Migration0104 from "./Migrations/104_ProjectionProjectsTrackedFolders.ts";
import Migration0105 from "./Migrations/105_TaskFolders.ts";
import Migration0106 from "./Migrations/106_WorktreePathKeyIndex.ts";
import Migration0107 from "./Migrations/107_DeferredSlashCommandIndex.ts";
import Migration0108 from "./Migrations/108_AgentFeedback.ts";
import Migration0109 from "./Migrations/109_IssueTrackerAccounts.ts";
import Migration0110 from "./Migrations/110_Workflows.ts";
import Migration0111 from "./Migrations/111_SupersededRunAttemptIndex.ts";
import Migration0112 from "./Migrations/112_LayoutCommandApprovals.ts";
import Migration0113 from "./Migrations/113_WorkflowSkippedRuns.ts";
import Migration0114 from "./Migrations/114_WorkflowRunIndexes.ts";
import Migration0115 from "./Migrations/115_WorkflowRunTags.ts";
import Migration0116 from "./Migrations/116_ForkHistoryMembership.ts";
import Migration0117 from "./Migrations/117_WorkflowMailSender.ts";
import Migration0118 from "./Migrations/118_WorkflowPools.ts";
import Migration0119 from "./Migrations/119_WorkflowRunSubject.ts";

import CodeShipMigration0001 from "./CodeShipMigrations/001_PeerScheduledTaskSnapshots.ts";
import CodeShipMigration0002 from "./CodeShipMigrations/002_CompletedRunAccountIndex.ts";
import CodeShipMigration0003 from "./CodeShipMigrations/003_UsageLimitHoldEndIndex.ts";
import CodeShipMigration0004 from "./CodeShipMigrations/004_ScheduledTaskRunHistory.ts";
import CodeShipMigration0005 from "./CodeShipMigrations/005_SharedSettingVersions.ts";
import CodeShipMigration0006 from "./CodeShipMigrations/006_ManualStepReviews.ts";
import CodeShipMigration0007 from "./CodeShipMigrations/007_SharedSettingVersionDriver.ts";
import CodeShipMigration0008 from "./CodeShipMigrations/008_UsageLimitHoldLifts.ts";
import CodeShipMigration0009 from "./CodeShipMigrations/009_ScheduledTaskRunConditions.ts";
import CodeShipMigration0010 from "./CodeShipMigrations/010_UsageLimitAnsweredAttempts.ts";
import CodeShipMigration0011 from "./CodeShipMigrations/011_ScheduledTaskLastRunOccurrence.ts";
import CodeShipMigration0012 from "./CodeShipMigrations/012_ScheduledTaskRunFailoverReason.ts";
import CodeShipMigration0013 from "./CodeShipMigrations/013_ThreadToolOutputRetention.ts";
import CodeShipMigration0014 from "./CodeShipMigrations/014_CompactOrchestrationIds.ts";
import CodeShipMigration0015 from "./CodeShipMigrations/015_CommandRuns.ts";
import CodeShipMigration0016 from "./CodeShipMigrations/016_ManualStepReviewLanguages.ts";
import CodeShipMigration0017 from "./CodeShipMigrations/017_PullRequestReviewGuideLanguages.ts";
import CodeShipMigration0018 from "./CodeShipMigrations/018_CommandRunLossEvidence.ts";
import CodeShipMigration0019 from "./CodeShipMigrations/019_MonitoringThreadAnalyses.ts";
import CodeShipMigration0020 from "./CodeShipMigrations/020_NodePayloadWithoutColumnKeys.ts";
import CodeShipMigration0021 from "./CodeShipMigrations/021_CommandRunProcessIdentity.ts";
import CodeShipMigration0022 from "./CodeShipMigrations/022_ScheduledTaskDescriptions.ts";
import CodeShipMigration0023 from "./CodeShipMigrations/023_TurnItemPayloadWithoutColumnKeys.ts";
import CodeShipMigration0024 from "./CodeShipMigrations/024_CommandRunShell.ts";
import CodeShipMigration0025 from "./CodeShipMigrations/025_MonitoringSettledThreadIndex.ts";
import CodeShipMigration0026 from "./CodeShipMigrations/026_MonitoringAnalysesWithoutProject.ts";
import CodeShipMigration0027 from "./CodeShipMigrations/027_MonitoringAnalysesSettleStamp.ts";
import CodeShipMigration0028 from "./CodeShipMigrations/028_MonitoringStoredDetailsAndRetries.ts";
import CodeShipMigration0029 from "./CodeShipMigrations/029_ColdThreadHistoryCompaction.ts";
import CodeShipMigration0030 from "./CodeShipMigrations/030_DatabaseSizeSamples.ts";
import CodeShipMigration0031 from "./CodeShipMigrations/031_ScheduledTaskRunReportedResult.ts";
import CodeShipMigration0032 from "./CodeShipMigrations/032_ThreadPreferences.ts";
import CodeShipMigration0033 from "./CodeShipMigrations/033_ScheduledTaskLastRunId.ts";
import CodeShipMigration0034 from "./CodeShipMigrations/034_UsageStopDecisions.ts";
import CodeShipMigration0035 from "./CodeShipMigrations/035_TurnItemMessageIndex.ts";
import CodeShipMigration0036 from "./CodeShipMigrations/036_IncrementalEventStoreCompaction.ts";
import CodeShipMigration0037 from "./CodeShipMigrations/037_UsageStopReplay.ts";
import CodeShipMigration0038 from "./CodeShipMigrations/038_UsageStopSteerTargets.ts";
import CodeShipMigration0039 from "./CodeShipMigrations/039_CommandRunLaterPidHolder.ts";
import CodeShipMigration0040 from "./CodeShipMigrations/040_UsageLimitRefusals.ts";
import CodeShipMigration0041 from "./CodeShipMigrations/041_CommandLaunchError.ts";
import CodeShipMigration0042 from "./CodeShipMigrations/042_CommandResultReported.ts";
import CodeShipMigration0043 from "./CodeShipMigrations/043_CommandWindowsIdentity.ts";
import CodeShipMigration0044 from "./CodeShipMigrations/044_CommandExitStatusError.ts";
import CodeShipMigration0045 from "./CodeShipMigrations/045_CommandStopLeftovers.ts";
import CodeShipMigration0046 from "./CodeShipMigrations/046_TextGenerationUsage.ts";
import CodeShipMigration0047 from "./CodeShipMigrations/047_ProviderThreadPinnedSystemInstructions.ts";
import CodeShipMigration0048 from "./CodeShipMigrations/048_DetachedSessionHosts.ts";
import CodeShipMigration0049 from "./CodeShipMigrations/049_ApiCreditBalances.ts";
import CodeShipMigration0050 from "./CodeShipMigrations/050_LaunchedThreadIndex.ts";
import CodeShipMigration0051 from "./CodeShipMigrations/051_SubagentsDropLaunchedFrom.ts";
import CodeShipMigration0052 from "./CodeShipMigrations/052_OpeningUserMessageIndex.ts";
import CodeShipMigration0053 from "./CodeShipMigrations/053_ActiveLaunchedThreadIndex.ts";
import CodeShipMigration0054 from "./CodeShipMigrations/054_PayloadIndexesJsonValid.ts";
import CodeShipMigration0055 from "./CodeShipMigrations/055_RunDemandIndex.ts";
import CodeShipMigration0056 from "./CodeShipMigrations/056_AutoQuotaObservations.ts";
import CodeShipMigration0057 from "./CodeShipMigrations/057_WorkflowParticipantIndex.ts";
import CodeShipMigration0058 from "./CodeShipMigrations/058_AutoQuotaShadow.ts";
import CodeShipMigration0059 from "./CodeShipMigrations/059_AutoQuotaRequestTime.ts";
import CodeShipMigration0060 from "./CodeShipMigrations/060_WorkflowParticipantIndexJsonValid.ts";
import CodeShipMigration0061 from "./CodeShipMigrations/061_CommandRunReceipts.ts";
import CodeShipMigration0062 from "./CodeShipMigrations/062_ApiCreditGrantStop.ts";
import CodeShipMigration0063 from "./CodeShipMigrations/063_LiveWorktreeIndex.ts";
import CodeShipMigration0064 from "./CodeShipMigrations/064_LiveWorktreeIndexJsonValid.ts";
import CodeShipMigration0065 from "./CodeShipMigrations/065_ServerUpdateReceipts.ts";
import CodeShipMigration0066 from "./CodeShipMigrations/066_CommandRunCpuSeconds.ts";
import CodeShipMigration0067 from "./CodeShipMigrations/067_PeerLinkRejected.ts";
import CodeShipMigration0068 from "./CodeShipMigrations/068_ReviewRecordIndexes.ts";
import CodeShipMigration0069 from "./CodeShipMigrations/069_McpToolCatalog.ts";
import CodeShipMigration0070 from "./CodeShipMigrations/070_AutoDecisionEvents.ts";
import CodeShipMigration0071 from "./CodeShipMigrations/071_DemandBudget.ts";
import CodeShipMigration0072 from "./CodeShipMigrations/072_ClaudeLaunches.ts";
import CodeShipMigration0073 from "./CodeShipMigrations/073_SupersededHeadWatch.ts";
import CodeShipMigration0074 from "./CodeShipMigrations/074_MonitoringFixChats.ts";
import CodeShipMigration0075 from "./CodeShipMigrations/075_MonitoringThreadsCreatedAtIndex.ts";
import CodeShipMigration0076 from "./CodeShipMigrations/076_ResetFalseApiCreditEntrypointExhaustion.ts";
import CodeShipMigration0077 from "./CodeShipMigrations/077_SubagentRunIndex.ts";
import CodeShipMigration0078 from "./CodeShipMigrations/078_WorktreeOwnership.ts";
import CodeShipMigration0079 from "./CodeShipMigrations/079_AutoQuotaExclusions.ts";
import CodeShipMigration0080 from "./CodeShipMigrations/080_ScheduledTaskIntervalBackoff.ts";
import CodeShipMigration0081 from "./CodeShipMigrations/081_ThreadPullRequestLinksIndex.ts";
import CodeShipMigration0083 from "./CodeShipMigrations/083_FailureQueueHoldOwnership.ts";
import CodeShipMigration0084 from "./CodeShipMigrations/084_FailureLedger.ts";
import CodeShipMigration0085 from "./CodeShipMigrations/085_FailureLedgerBackfill.ts";
import CodeShipMigration0086 from "./CodeShipMigrations/086_FailureTurnIdentity.ts";
import CodeShipMigration0087 from "./CodeShipMigrations/087_ScheduledTaskCapacityWait.ts";
import CodeShipMigration0088 from "./CodeShipMigrations/088_ThreadWorkIdentity.ts";
import CodeShipMigration0089 from "./CodeShipMigrations/089_OverflowReceipts.ts";
import CodeShipMigration0090 from "./CodeShipMigrations/090_CommandFailureOwnership.ts";
import CodeShipMigration0091 from "./CodeShipMigrations/091_NativeCommandFailures.ts";
import CodeShipMigration0092 from "./CodeShipMigrations/092_FailureLedgerState.ts";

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
  [73, "ActiveTurnItemIndexes", Migration0073],
  [74, "ExcludeAttachmentPlaceholdersFromSearch", Migration0074],
  [75, "SubagentDeliveryState", Migration0075],
  [76, "ProjectionProjectsPinArchive", Migration0076],
  [77, "RepairBooleanSettledOverride", Migration0077],
  [78, "DropOrchestrationEventCorrelationIndex", Migration0078],
  [79, "DelegatedRecoveryIndexes", Migration0079],
  [80, "ScheduledTaskThreadMode", Migration0080],
  [81, "ProjectionMessageSearchText", Migration0081],
  [82, "TurnItemConversationIndex", Migration0082],
  [83, "CommandReadIndexes", Migration0083],
  [84, "LastExecutedRunIndex", Migration0084],
  [85, "TurnItemCounts", Migration0085],
  [86, "QueuedTurnInputIndex", Migration0086],
  [87, "ProjectionProjectsCustomTitle", Migration0087],
  [88, "TurnItemTypeStatusIndex", Migration0088],
  [89, "ShellThreadReadIndexes", Migration0089],
  [90, "AuthConnectDevices", Migration0090],
  [91, "AuthConnectDeniedRequests", Migration0091],
  [92, "QueuedTurnInputIndexJsonValid", Migration0092],
  [93, "ProviderTurnAttemptIndex", Migration0093],
  [94, "TurnItemMessageOrdinalIndex", Migration0094],
  [95, "TurnItemInlineWorkOutput", Migration0095],
  [96, "RepairStaleTitleRegeneration", Migration0096],
  [97, "IssueTrackerBindings", Migration0097],
  [98, "ActiveShellIndexIndexes", Migration0098],
  [99, "BackgroundRecoveryIndexes", Migration0099],
  [100, "TurnStartReadIndexes", Migration0100],
  [101, "DelegatedTaskReadIndexes", Migration0101],
  [102, "ThreadItemCounts", Migration0102],
  [103, "IssueTrackerAdditionalScopes", Migration0103],
  [104, "ProjectionProjectsTrackedFolders", Migration0104],
  [105, "TaskFolders", Migration0105],
  [106, "WorktreePathKeyIndex", Migration0106],
  [107, "DeferredSlashCommandIndex", Migration0107],
  [108, "AgentFeedback", Migration0108],
  [109, "IssueTrackerAccounts", Migration0109],
  [110, "Workflows", Migration0110],
  [111, "SupersededRunAttemptIndex", Migration0111],
  [112, "LayoutCommandApprovals", Migration0112],
  [113, "WorkflowSkippedRuns", Migration0113],
  [114, "WorkflowRunIndexes", Migration0114],
  [115, "WorkflowRunTags", Migration0115],
  [116, "ForkHistoryMembership", Migration0116],
  [117, "WorkflowMailSender", Migration0117],
  [118, "WorkflowPools", Migration0118],
  [119, "WorkflowRunSubject", Migration0119],
] as const;

const codeShipMigrationEntries = [
  [1, "PeerScheduledTaskSnapshots", CodeShipMigration0001],
  [2, "CompletedRunAccountIndex", CodeShipMigration0002],
  [3, "UsageLimitHoldEndIndex", CodeShipMigration0003],
  [4, "ScheduledTaskRunHistory", CodeShipMigration0004],
  [5, "SharedSettingVersions", CodeShipMigration0005],
  [6, "ManualStepReviews", CodeShipMigration0006],
  [7, "SharedSettingVersionDriver", CodeShipMigration0007],
  [8, "UsageLimitHoldLifts", CodeShipMigration0008],
  [9, "ScheduledTaskRunConditions", CodeShipMigration0009],
  [10, "UsageLimitAnsweredAttempts", CodeShipMigration0010],
  [11, "ScheduledTaskLastRunOccurrence", CodeShipMigration0011],
  [12, "ScheduledTaskRunFailoverReason", CodeShipMigration0012],
  [13, "ThreadToolOutputRetention", CodeShipMigration0013],
  [14, "CompactOrchestrationIds", CodeShipMigration0014],
  [15, "CommandRuns", CodeShipMigration0015],
  [16, "ManualStepReviewLanguages", CodeShipMigration0016],
  [17, "PullRequestReviewGuideLanguages", CodeShipMigration0017],
  [18, "CommandRunLossEvidence", CodeShipMigration0018],
  [19, "MonitoringThreadAnalyses", CodeShipMigration0019],
  [20, "NodePayloadWithoutColumnKeys", CodeShipMigration0020],
  [21, "CommandRunProcessIdentity", CodeShipMigration0021],
  [22, "ScheduledTaskDescriptions", CodeShipMigration0022],
  [23, "TurnItemPayloadWithoutColumnKeys", CodeShipMigration0023],
  [24, "CommandRunShell", CodeShipMigration0024],
  [25, "MonitoringSettledThreadIndex", CodeShipMigration0025],
  [26, "MonitoringAnalysesWithoutProject", CodeShipMigration0026],
  [27, "MonitoringAnalysesSettleStamp", CodeShipMigration0027],
  [28, "MonitoringStoredDetailsAndRetries", CodeShipMigration0028],
  [29, "ColdThreadHistoryCompaction", CodeShipMigration0029],
  [30, "DatabaseSizeSamples", CodeShipMigration0030],
  [31, "ScheduledTaskRunReportedResult", CodeShipMigration0031],
  [32, "ThreadPreferences", CodeShipMigration0032],
  [33, "ScheduledTaskLastRunId", CodeShipMigration0033],
  [34, "UsageStopDecisions", CodeShipMigration0034],
  [35, "TurnItemMessageIndex", CodeShipMigration0035],
  [36, "IncrementalEventStoreCompaction", CodeShipMigration0036],
  [37, "UsageStopReplay", CodeShipMigration0037],
  [38, "UsageStopSteerTargets", CodeShipMigration0038],
  [39, "CommandRunLaterPidHolder", CodeShipMigration0039],
  [40, "UsageLimitRefusals", CodeShipMigration0040],
  [41, "CommandLaunchError", CodeShipMigration0041],
  [42, "CommandResultReported", CodeShipMigration0042],
  [43, "CommandWindowsIdentity", CodeShipMigration0043],
  [44, "CommandExitStatusError", CodeShipMigration0044],
  [45, "CommandStopLeftovers", CodeShipMigration0045],
  [46, "TextGenerationUsage", CodeShipMigration0046],
  [47, "ProviderThreadPinnedSystemInstructions", CodeShipMigration0047],
  [48, "DetachedSessionHosts", CodeShipMigration0048],
  [49, "ApiCreditBalances", CodeShipMigration0049],
  [50, "LaunchedThreadIndex", CodeShipMigration0050],
  [51, "SubagentsDropLaunchedFrom", CodeShipMigration0051],
  [52, "OpeningUserMessageIndex", CodeShipMigration0052],
  [53, "ActiveLaunchedThreadIndex", CodeShipMigration0053],
  [54, "PayloadIndexesJsonValid", CodeShipMigration0054],
  [55, "RunDemandIndex", CodeShipMigration0055],
  [56, "AutoQuotaObservations", CodeShipMigration0056],
  [57, "WorkflowParticipantIndex", CodeShipMigration0057],
  [58, "AutoQuotaShadow", CodeShipMigration0058],
  [59, "AutoQuotaRequestTime", CodeShipMigration0059],
  [60, "WorkflowParticipantIndexJsonValid", CodeShipMigration0060],
  [61, "CommandRunReceipts", CodeShipMigration0061],
  [62, "ApiCreditGrantStop", CodeShipMigration0062],
  [63, "LiveWorktreeIndex", CodeShipMigration0063],
  [64, "LiveWorktreeIndexJsonValid", CodeShipMigration0064],
  [65, "ServerUpdateReceipts", CodeShipMigration0065],
  [66, "CommandRunCpuSeconds", CodeShipMigration0066],
  [67, "PeerLinkRejected", CodeShipMigration0067],
  [68, "ReviewRecordIndexes", CodeShipMigration0068],
  [69, "McpToolCatalog", CodeShipMigration0069],
  [70, "AutoDecisionEvents", CodeShipMigration0070],
  [71, "DemandBudget", CodeShipMigration0071],
  [72, "ClaudeLaunches", CodeShipMigration0072],
  [73, "SupersededHeadWatch", CodeShipMigration0073],
  [74, "MonitoringFixChats", CodeShipMigration0074],
  [75, "MonitoringThreadsCreatedAtIndex", CodeShipMigration0075],
  [76, "ResetFalseApiCreditEntrypointExhaustion", CodeShipMigration0076],
  [77, "SubagentRunIndex", CodeShipMigration0077],
  [78, "WorktreeOwnership", CodeShipMigration0078],
  [79, "AutoQuotaExclusions", CodeShipMigration0079],
  [80, "ScheduledTaskIntervalBackoff", CodeShipMigration0080],
  [81, "ThreadPullRequestLinksIndex", CodeShipMigration0081],
  [83, "FailureQueueHoldOwnership", CodeShipMigration0083],
  [84, "FailureLedger", CodeShipMigration0084],
  [85, "FailureLedgerBackfill", CodeShipMigration0085],
  [86, "FailureTurnIdentity", CodeShipMigration0086],
  [87, "ScheduledTaskCapacityWait", CodeShipMigration0087],
  [88, "ThreadWorkIdentity", CodeShipMigration0088],
  [89, "OverflowReceipts", CodeShipMigration0089],
  [90, "CommandFailureOwnership", CodeShipMigration0090],
  [91, "NativeCommandFailures", CodeShipMigration0091],
  [92, "FailureLedgerState", CodeShipMigration0092],
] as const;

export const codeShipMigrationManifest = codeShipMigrationEntries.map(
  ([id, name]) => [id, name] as const,
);

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

type RecordedMigration = { readonly id: number; readonly name: string };

/** Fork migrations the fork ledger has not recorded, in id order. Unlike the upstream ledger, ids
 * below the highest recorded one count: main's release recorded fork ids 56-59 before this
 * build's own 54 and 55 existed, and those must still run. */
export function pendingCodeShipMigrations(
  recorded: ReadonlyArray<RecordedMigration>,
  throughId?: number,
) {
  const recordedIds = new Set(recorded.map(({ id }) => id));
  return codeShipMigrationManifest.filter(
    ([id]) => !recordedIds.has(id) && (throughId === undefined || id <= throughId),
  );
}

/** Fork ledger rows whose id this build gives another migration, which could then never run. */
export function conflictingCodeShipMigrations(recorded: ReadonlyArray<RecordedMigration>) {
  const manifestNames = new Map<number, string>(codeShipMigrationManifest);
  return recorded.flatMap(({ id, name }) => {
    const expected = manifestNames.get(id);
    return expected === undefined || expected === name
      ? []
      : [`codeship:${id}_${name} (this build: ${expected})`];
  });
}

type MigrationEntry = (typeof migrationEntries)[number] | (typeof codeShipMigrationEntries)[number];
const makeMigrationLoader = (entries: ReadonlyArray<MigrationEntry>, throughId: number) =>
  Migrator.fromRecord(
    Object.fromEntries(
      entries.flatMap(([id, name, migration]) =>
        isResumableMigration(migration) || id > throughId
          ? []
          : [[`${id}_${name}`, migration] as const],
      ),
    ),
  );

const readLedger = Effect.fn("readMigrationLedger")(function* (table: string) {
  const sql = yield* SqlClient.SqlClient;
  const tables =
    yield* sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${table}`;
  if (tables.length === 0) return [];
  return yield* sql<{ readonly id: number; readonly name: string }>`
    SELECT migration_id AS id, name FROM ${sql(table)} ORDER BY migration_id
  `;
});

type ReportMigration = (status: EnvironmentStartup | undefined) => Effect.Effect<void>;

// Each step commits with its ledger's cursor, under the write lock, so a restart
// resumes after the last committed step and another process sees the same cursor.
const runResumableMigration = Effect.fn("runResumableMigration")(function* (
  id: number,
  name: string,
  migration: ResumableMigration,
  report: ReportMigration,
  table: string,
  progressTable: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const label = `${id}_${name}`;
  yield* report({ migration: label });
  for (;;) {
    const progress = yield* sql.withTransaction(
      Effect.gen(function* () {
        const recorded = yield* sql`
          SELECT 1 FROM ${sql(table)} WHERE migration_id = ${id}
        `;
        if (recorded.length > 0) return undefined;
        yield* sql`
          CREATE TABLE IF NOT EXISTS ${sql(progressTable)} (
            migration_id INTEGER PRIMARY KEY NOT NULL,
            cursor_json TEXT NOT NULL
          )
        `;
        const stored = yield* sql<{ readonly cursor_json: string }>`
          SELECT cursor_json FROM ${sql(progressTable)} WHERE migration_id = ${id}
        `;
        const step = yield* migration.step(stored[0]?.cursor_json);
        if (step.next !== undefined) {
          yield* sql`
            INSERT INTO ${sql(progressTable)} (migration_id, cursor_json) VALUES (${id}, ${step.next})
            ON CONFLICT (migration_id) DO UPDATE SET cursor_json = excluded.cursor_json
          `;
          return step.progress;
        }
        yield* sql`INSERT INTO ${sql(table)} (migration_id, name) VALUES (${id}, ${name})`;
        yield* sql`DELETE FROM ${sql(progressTable)} WHERE migration_id = ${id}`;
        const unfinished = yield* sql`SELECT 1 FROM ${sql(progressTable)} LIMIT 1`;
        if (unfinished.length === 0) yield* sql`DROP TABLE ${sql(progressTable)}`;
        return undefined;
      }),
    );
    if (progress === undefined) return;
    yield* report({ migration: label, progress });
    yield* Effect.yieldNow;
  }
});

// The Effect migrator skips every id up to the highest recorded one, so a missing fork migration
// below it runs here, recorded in the same transaction.
const runFillingMigration = Effect.fn("runFillingMigration")(function* <E>(
  id: number,
  name: string,
  migration: Effect.Effect<unknown, E, SqlClient.SqlClient>,
  table: string,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const recorded = yield* sql`SELECT 1 FROM ${sql(table)} WHERE migration_id = ${id}`;
      if (recorded.length > 0) return [];
      yield* migration.pipe(
        Effect.mapError(
          (cause) =>
            new Migrator.MigrationError({
              cause,
              kind: "Failed",
              message: `Migration "${id}_${name}" failed`,
            }),
        ),
      );
      yield* sql`INSERT INTO ${sql(table)} (migration_id, name) VALUES (${id}, ${name})`;
      return [[id, name] as const];
    }),
  );
});

const FIRST_V2_MIGRATION_ID = 55;

export function skippedV2Migrations(
  recorded: ReadonlyArray<{ readonly id: number; readonly name: string }>,
  throughId?: number,
): string[] {
  const latestRecordedId = Math.max(0, ...recorded.map((row) => row.id));
  const recordedNames = new Map(recorded.map((row) => [row.id, row.name]));
  return migrationManifest.flatMap(([id, name]) => {
    if (
      id < FIRST_V2_MIGRATION_ID ||
      id > latestRecordedId ||
      (throughId !== undefined && id > throughId)
    )
      return [];
    const recordedName = recordedNames.get(id);
    return recordedName === name ? [] : [`${id}_${name} (recorded: ${recordedName ?? "nothing"})`];
  });
}

// Migrators skip ids up to the highest recorded; reject collisions that would skip V2 schema.
const assertV2MigrationsCanRun = Effect.fn("assertV2MigrationsCanRun")(function* (
  throughId?: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return;
  const recorded = yield* sql<{
    readonly migration_id: number;
    readonly name: string;
  }>`SELECT migration_id, name FROM effect_sql_migrations`;
  const skipped = skippedV2Migrations(
    recorded.map((row) => ({ id: row.migration_id, name: row.name })),
    throughId,
  );
  const latestRecordedId = Math.max(0, ...recorded.map((row) => row.migration_id));
  if (skipped.length === 0) return;
  return yield* new Migrator.MigrationError({
    kind: "BadState",
    message: `This database's migration history would skip required schema migrations: ${skipped.join(", ")}. The migrator skips every id up to the highest recorded id (${latestRecordedId}), regardless of name. It was probably written by a different build. Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
  });
});

export const hasPendingMigrations = Effect.fn("hasPendingMigrations")(function* () {
  const upstream = yield* readLedger("effect_sql_migrations");
  const fork = yield* readLedger("codeship_migrations");
  const reconciled = reconciledCodeShipMigrationHistory(upstream, fork);
  return (
    reconciled.moved.length > 0 ||
    Math.max(0, ...reconciled.upstream.map(({ id }) => id)) < migrationManifest.at(-1)![0] ||
    pendingCodeShipMigrations(reconciled.fork).length > 0 ||
    conflictingCodeShipMigrations(reconciled.fork).length > 0 ||
    upstream.some(({ id, name }) => name === "OrchestrationV2" && (id === 53 || id === 54))
  );
});

const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
  readonly toCodeShipMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
  toCodeShipMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const pendingAtStart = yield* hasPendingMigrations();
  // The desktop waits past its readiness budget until the finished line follows this one.
  if (pendingAtStart) yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  const moved = pendingAtStart ? yield* reconcileCodeShipMigrationLedger() : [];
  if (moved.length > 0)
    yield* Effect.log("Moved CodeShip migration history to its own ledger").pipe(
      Effect.annotateLogs({ migrations: moved.map(({ id, name }) => `${id}_${name}`) }),
    );
  const includesV2 =
    toMigrationInclusive === undefined || toMigrationInclusive >= FIRST_V2_MIGRATION_ID;
  const previewMigrations =
    includesV2 && pendingAtStart ? yield* reconcileV2PreviewMigration() : [];
  if (includesV2) yield* assertV2MigrationsCanRun(toMigrationInclusive);
  const progress = yield* Effect.serviceOption(MigrationProgress);
  const databaseProgress = yield* Effect.serviceOption(
    DatabaseMigrationProgress.DatabaseMigrationProgress,
  );
  const report: ReportMigration = (status) =>
    Option.match(progress, { onNone: () => Effect.void, onSome: ({ report }) => report(status) });
  const executedMigrations: Array<readonly [id: number, name: string]> = [...previewMigrations];
  const planLedger = (
    entries: ReadonlyArray<MigrationEntry>,
    table: string,
    progressTable: string,
    recorded: ReadonlyArray<RecordedMigration>,
    pendingIds: ReadonlySet<number>,
  ) => ({
    entries,
    table,
    progressTable,
    recorded,
    latestRecordedId: Math.max(0, ...recorded.map(({ id }) => id)),
    pending: entries.filter(([id]) => pendingIds.has(id)),
  });
  const upstreamRecorded = yield* readLedger("effect_sql_migrations");
  const latestUpstreamId = Math.max(0, ...upstreamRecorded.map(({ id }) => id));
  const plans = [
    planLedger(
      migrationEntries,
      "effect_sql_migrations",
      "migration_progress",
      upstreamRecorded,
      new Set(
        migrationEntries.flatMap(([id]) =>
          id > latestUpstreamId &&
          (toMigrationInclusive === undefined || id <= toMigrationInclusive)
            ? [id]
            : [],
        ),
      ),
    ),
  ];
  // A bounded upstream run leaves the fork ledger alone unless the caller bounds it too.
  if (toMigrationInclusive === undefined || toCodeShipMigrationInclusive !== undefined) {
    const forkRecorded = yield* readLedger("codeship_migrations");
    const conflicts = conflictingCodeShipMigrations(forkRecorded);
    if (conflicts.length > 0)
      return yield* new Migrator.MigrationError({
        kind: "BadState",
        message: `This database's CodeShip migration history records other migrations at ids this build needs: ${conflicts.join(", ")}. It was probably written by a different build. Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      });
    plans.push(
      planLedger(
        codeShipMigrationEntries,
        "codeship_migrations",
        "codeship_migration_progress",
        forkRecorded,
        new Set(
          pendingCodeShipMigrations(forkRecorded, toCodeShipMigrationInclusive).map(([id]) => id),
        ),
      ),
    );
  }
  const total = plans.reduce((count, plan) => count + plan.pending.length, 0);
  const upgrading = plans.some((plan) => plan.latestRecordedId > 0);
  let current = 0;
  yield* Effect.gen(function* () {
    for (const { entries, table, progressTable, recorded, latestRecordedId, pending } of plans) {
      // Each migration commits separately; resumable migrations also commit their cursor per step.
      for (const [id, name, migration] of pending) {
        current += 1;
        if (Option.isSome(databaseProgress)) {
          yield* Ref.set(databaseProgress.value.current, { current, total });
        }
        yield* report({ migration: `${id}_${name}` });
        if (upgrading)
          yield* Effect.log(`${DATABASE_MIGRATION_PROGRESS_MESSAGE} (${current} of ${total})`).pipe(
            Effect.annotateLogs({
              migration: `${id}_${name}`,
              ledger: table,
              progress: `${current} of ${total}`,
            }),
          );
        if (isResumableMigration(migration)) {
          yield* runResumableMigration(id, name, migration, report, table, progressTable);
          executedMigrations.push([id, name]);
        } else if (id < latestRecordedId) {
          executedMigrations.push(...(yield* runFillingMigration(id, name, migration, table)));
        } else {
          executedMigrations.push(
            ...(yield* run({ loader: makeMigrationLoader(entries, id), table })),
          );
        }
      }
      const manifestNames = new Map<number, string>(entries.map(([id, name]) => [id, name]));
      const divergent = recorded.flatMap(({ id, name }) => {
        const expected = manifestNames.get(id);
        return expected === undefined
          ? [`${id}:${name} (unknown to this build)`]
          : expected === name
            ? []
            : [`${id}:${name} (this build: ${expected})`];
      });
      if (divergent.length > 0)
        yield* Effect.logWarning(
          "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
        ).pipe(Effect.annotateLogs({ ledger: table, divergent }));
    }
  }).pipe(
    Effect.ensuring(report(undefined)),
    Effect.ensuring(
      Option.isSome(databaseProgress) ? Ref.set(databaseProgress.value.current, null) : Effect.void,
    ),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0 && !pendingAtStart
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));
  return executedMigrations;
});
