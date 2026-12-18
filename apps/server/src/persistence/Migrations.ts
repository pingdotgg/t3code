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
import {
  federationEntries,
  federationTable,
  migrationSchemaSql,
  migrationSchemaError,
  type MigrationRow,
} from "./FederationMigrations.ts";

const migrationEntries = [
  [1, "OrchestrationEvents", () => import("./Migrations/001_OrchestrationEvents.ts")],
  [
    2,
    "OrchestrationCommandReceipts",
    () => import("./Migrations/002_OrchestrationCommandReceipts.ts"),
  ],
  [3, "CheckpointDiffBlobs", () => import("./Migrations/003_CheckpointDiffBlobs.ts")],
  [4, "ProviderSessionRuntime", () => import("./Migrations/004_ProviderSessionRuntime.ts")],
  [5, "Projections", () => import("./Migrations/005_Projections.ts")],
  [
    6,
    "ProjectionThreadSessionRuntimeModeColumns",
    () => import("./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts"),
  ],
  [
    7,
    "ProjectionThreadMessageAttachments",
    () => import("./Migrations/007_ProjectionThreadMessageAttachments.ts"),
  ],
  [
    8,
    "ProjectionThreadActivitySequence",
    () => import("./Migrations/008_ProjectionThreadActivitySequence.ts"),
  ],
  [9, "ProviderSessionRuntimeMode", () => import("./Migrations/009_ProviderSessionRuntimeMode.ts")],
  [
    10,
    "ProjectionThreadsRuntimeMode",
    () => import("./Migrations/010_ProjectionThreadsRuntimeMode.ts"),
  ],
  [
    11,
    "OrchestrationThreadCreatedRuntimeMode",
    () => import("./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts"),
  ],
  [
    12,
    "ProjectionThreadsInteractionMode",
    () => import("./Migrations/012_ProjectionThreadsInteractionMode.ts"),
  ],
  [
    13,
    "ProjectionThreadProposedPlans",
    () => import("./Migrations/013_ProjectionThreadProposedPlans.ts"),
  ],
  [
    14,
    "ProjectionThreadProposedPlanImplementation",
    () => import("./Migrations/014_ProjectionThreadProposedPlanImplementation.ts"),
  ],
  [
    15,
    "ProjectionTurnsSourceProposedPlan",
    () => import("./Migrations/015_ProjectionTurnsSourceProposedPlan.ts"),
  ],
  [
    16,
    "CanonicalizeModelSelections",
    () => import("./Migrations/016_CanonicalizeModelSelections.ts"),
  ],
  [
    17,
    "ProjectionThreadsArchivedAt",
    () => import("./Migrations/017_ProjectionThreadsArchivedAt.ts"),
  ],
  [
    18,
    "ProjectionThreadsArchivedAtIndex",
    () => import("./Migrations/018_ProjectionThreadsArchivedAtIndex.ts"),
  ],
  [
    19,
    "ProjectionSnapshotLookupIndexes",
    () => import("./Migrations/019_ProjectionSnapshotLookupIndexes.ts"),
  ],
  [20, "AuthAccessManagement", () => import("./Migrations/020_AuthAccessManagement.ts")],
  [21, "AuthSessionClientMetadata", () => import("./Migrations/021_AuthSessionClientMetadata.ts")],
  [
    22,
    "AuthSessionLastConnectedAt",
    () => import("./Migrations/022_AuthSessionLastConnectedAt.ts"),
  ],
  [
    23,
    "ProjectionThreadShellSummary",
    () => import("./Migrations/023_ProjectionThreadShellSummary.ts"),
  ],
  [
    24,
    "BackfillProjectionThreadShellSummary",
    () => import("./Migrations/024_BackfillProjectionThreadShellSummary.ts"),
  ],
  [
    25,
    "CleanupInvalidProjectionPendingApprovals",
    () => import("./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts"),
  ],
  [
    26,
    "CanonicalizeModelSelectionOptions",
    () => import("./Migrations/026_CanonicalizeModelSelectionOptions.ts"),
  ],
  [
    27,
    "ProviderSessionRuntimeInstanceId",
    () => import("./Migrations/027_ProviderSessionRuntimeInstanceId.ts"),
  ],
  [
    28,
    "ProjectionThreadSessionInstanceId",
    () => import("./Migrations/028_ProjectionThreadSessionInstanceId.ts"),
  ],
  [
    29,
    "ProjectionThreadDetailOrderingIndexes",
    () => import("./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts"),
  ],
  [
    30,
    "ProjectionThreadShellArchiveIndexes",
    () => import("./Migrations/030_ProjectionThreadShellArchiveIndexes.ts"),
  ],
  [31, "AuthAuthorizationScopes", () => import("./Migrations/031_AuthAuthorizationScopes.ts")],
  [
    32,
    "AuthPairingProofKeyThumbprint",
    () => import("./Migrations/032_AuthPairingProofKeyThumbprint.ts"),
  ],
  [33, "ProjectionThreadsSettled", () => import("./Migrations/033_ProjectionThreadsSettled.ts")],
  [34, "ProjectionThreadsSnoozed", () => import("./Migrations/034_ProjectionThreadsSnoozed.ts")],
  [
    35,
    "ProjectionThreadTitleRegeneration",
    () => import("./Migrations/035_ProjectionThreadTitleRegeneration.ts"),
  ],
  [36, "ProjectionThreadsPinned", () => import("./Migrations/036_ProjectionThreadsPinned.ts")],
  [
    37,
    "ProjectionTurnsKeysetIndex",
    () => import("./Migrations/037_ProjectionTurnsKeysetIndex.ts"),
  ],
  [
    38,
    "ProjectionThreadsPinOrderKey",
    () => import("./Migrations/038_ProjectionThreadsPinOrderKey.ts"),
  ],
  [
    39,
    "ProjectionProjectsDefaultThreadEnvMode",
    () => import("./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts"),
  ],
  [
    40,
    "ProjectionProjectFaviconPath",
    () => import("./Migrations/040_ProjectionProjectFaviconPath.ts"),
  ],
  [
    41,
    "AuthSessionClientConnection",
    () => import("./Migrations/041_AuthSessionClientConnection.ts"),
  ],
  [
    42,
    "ProjectionThreadLinkedPullRequest",
    () => import("./Migrations/042_ProjectionThreadLinkedPullRequest.ts"),
  ],
  [
    43,
    "ProjectionThreadsUnsettledAt",
    () => import("./Migrations/043_ProjectionThreadsUnsettledAt.ts"),
  ],
  [
    44,
    "ClearAutomaticProjectModelDefaults",
    () => import("./Migrations/044_ClearAutomaticProjectModelDefaults.ts"),
  ],
  [
    45,
    "ProjectionProjectsAutoPull",
    () => import("./Migrations/045_ProjectionProjectsAutoPull.ts"),
  ],
  [
    46,
    "RepairAutomaticSettlementTimestamps",
    () => import("./Migrations/046_RepairAutomaticSettlementTimestamps.ts"),
  ],
  [47, "ProjectionProjectIcon", () => import("./Migrations/047_ProjectionProjectIcon.ts")],
  [
    48,
    "ProjectionThreadBranchPullRequest",
    () => import("./Migrations/048_ProjectionThreadBranchPullRequest.ts"),
  ],
  [
    49,
    "ProjectionThreadsActiveOrderKey",
    () => import("./Migrations/049_ProjectionThreadsActiveOrderKey.ts"),
  ],
  [
    50,
    "ProjectionThreadPullRequests",
    () => import("./Migrations/050_ProjectionThreadPullRequests.ts"),
  ],
  [
    51,
    "ProjectionThreadMessageContext",
    () => import("./Migrations/051_ProjectionThreadMessageContext.ts"),
  ],
  [
    52,
    "ProjectionThreadTitleState",
    () => import("./Migrations/052_ProjectionThreadTitleState.ts"),
  ],
  [53, "PullRequestFilesViewed", () => import("./Migrations/053_PullRequestFilesViewed.ts")],
  [
    54,
    "ProjectionThreadsAutoSettleDisabledAt",
    () => import("./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts"),
  ],
  [55, "OrchestrationV2", () => import("./Migrations/055_OrchestrationV2.ts")],
  [
    56,
    "RemoveRedundantProjectionIndexes",
    () => import("./Migrations/056_RemoveRedundantProjectionIndexes.ts"),
  ],
  [57, "ScheduledTaskWebhooks", () => import("./Migrations/057_ScheduledTaskWebhooks.ts")],
  [58, "WebhookRelayDeliveries", () => import("./Migrations/058_WebhookRelayDeliveries.ts")],
  [59, "McpAppModelContext", () => import("./Migrations/059_McpAppModelContext.ts")],
  [
    60,
    "ThreadSnapshotWindowIndexes",
    () => import("./Migrations/060_ThreadSnapshotWindowIndexes.ts"),
  ],
  [61, "PullRequestReviewGuides", () => import("./Migrations/061_PullRequestReviewGuides.ts")],
  [62, "ThreadFailureLookupIndex", () => import("./Migrations/062_ThreadFailureLookupIndex.ts")],
  [63, "DropUnusedV1Projections", () => import("./Migrations/063_DropUnusedV1Projections.ts")],
  [
    64,
    "CanonicalizeThreadPullRequestLinks",
    () => import("./Migrations/064_CanonicalizeThreadPullRequestLinks.ts"),
  ],
  [65, "CodexUsageNativeTurnIndex", () => import("./Migrations/065_CodexUsageNativeTurnIndex.ts")],
  [
    66,
    "RepairClientSettlementTimestamps",
    () => import("./Migrations/066_RepairClientSettlementTimestamps.ts"),
  ],
  [67, "WebhookDedupe", () => import("./Migrations/067_WebhookDedupe.ts")],
  [68, "ProjectKnowledge", () => import("./Migrations/068_ProjectKnowledge.ts")],
  [
    69,
    "ProjectKnowledgeDeliveries",
    () => import("./Migrations/069_ProjectKnowledgeDeliveries.ts"),
  ],
  [70, "ProjectKnowledgeHistory", () => import("./Migrations/070_ProjectKnowledgeHistory.ts")],
  [71, "ProjectCodeFileHistory", () => import("./Migrations/071_ProjectCodeFileHistory.ts")],
  [
    72,
    "ProjectKnowledgeAssistedRuns",
    () => import("./Migrations/072_ProjectKnowledgeAssistedRuns.ts"),
  ],
  [73, "ConversationSummaries", () => import("./Migrations/073_ConversationSummaries.ts")],
  [
    74,
    "ProjectKnowledgeSearchReceiptExpiry",
    () => import("./Migrations/074_ProjectKnowledgeSearchReceiptExpiry.ts"),
  ],
  [75, "ProjectLoomTimeIndexes", () => import("./Migrations/075_ProjectLoomTimeIndexes.ts")],
  [
    76,
    "ProjectCodeFileHistoryPages",
    () => import("./Migrations/076_ProjectCodeFileHistoryPages.ts"),
  ],
  [77, "ProjectLoomBoundedReads", () => import("./Migrations/077_ProjectLoomBoundedReads.ts")],
  [78, "ShellStopRequestIndex", () => import("./Migrations/078_ShellStopRequestIndex.ts")],
  [79, "ThreadMessageSearch", () => import("./Migrations/079_ThreadMessageSearch.ts")],
  [
    80,
    "ProjectIntelligenceAndCrossEnvironment",
    () => import("./Migrations/080_ProjectIntelligenceAndCrossEnvironment.ts"),
  ],
  [
    81,
    "ProjectKnowledgeMessageDeliveries",
    () => import("./Migrations/081_ProjectKnowledgeMessageDeliveries.ts"),
  ],
  [82, "ActiveTurnItemIndexes", () => import("./Migrations/082_ActiveTurnItemIndexes.ts")],
  [
    83,
    "ExcludeAttachmentPlaceholdersFromSearch",
    () => import("./Migrations/083_ExcludeAttachmentPlaceholdersFromSearch.ts"),
  ],
  [84, "SubagentDeliveryState", () => import("./Migrations/084_SubagentDeliveryState.ts")],
  [
    85,
    "ProjectionProjectsPinArchive",
    () => import("./Migrations/085_ProjectionProjectsPinArchive.ts"),
  ],
  [
    86,
    "RepairBooleanSettledOverride",
    () => import("./Migrations/086_RepairBooleanSettledOverride.ts"),
  ],
  [
    87,
    "DropOrchestrationEventCorrelationIndex",
    () => import("./Migrations/087_DropOrchestrationEventCorrelationIndex.ts"),
  ],
  [88, "ModelEvaluations", () => import("./Migrations/088_ModelEvaluations.ts")],
  [89, "DelegatedRecoveryIndexes", () => import("./Migrations/089_DelegatedRecoveryIndexes.ts")],
  [90, "ScheduledTaskThreadMode", () => import("./Migrations/090_ScheduledTaskThreadMode.ts")],
  [91, "DropProjectLoomIndexes", () => import("./Migrations/091_DropProjectLoomIndexes.ts")],
  [
    92,
    "ProjectKnowledgeSavedLifecycle",
    () => import("./Migrations/092_ProjectKnowledgeSavedLifecycle.ts"),
  ],
  [
    93,
    "ProjectKnowledgeLearningQueue",
    () => import("./Migrations/093_ProjectKnowledgeLearningQueue.ts"),
  ],
  [
    94,
    "ConversationSummaryPosition",
    () => import("./Migrations/094_ConversationSummaryPosition.ts"),
  ],
  [
    95,
    "RetireInferenceRouteInstances",
    () => import("./Migrations/095_RetireInferenceRouteInstances.ts"),
  ],
  [96, "ProjectKnowledgeViews", () => import("./Migrations/096_ProjectKnowledgeViews.ts")],
  [
    97,
    "RepairSerializedModelSelectionOptions",
    () => import("./Migrations/097_RepairSerializedModelSelectionOptions.ts"),
  ],
  [
    98,
    "ProjectionMessageSearchText",
    () => import("./Migrations/098_ProjectionMessageSearchText.ts"),
  ],
  [99, "TurnItemConversationIndex", () => import("./Migrations/099_TurnItemConversationIndex.ts")],
  [100, "CommandReadIndexes", () => import("./Migrations/100_CommandReadIndexes.ts")],
  [101, "LastExecutedRunIndex", () => import("./Migrations/101_LastExecutedRunIndex.ts")],
  [102, "TurnItemCounts", () => import("./Migrations/102_TurnItemCounts.ts")],
  [103, "QueuedTurnInputIndex", () => import("./Migrations/103_QueuedTurnInputIndex.ts")],
  [
    104,
    "ProjectionProjectsCustomTitle",
    () => import("./Migrations/104_ProjectionProjectsCustomTitle.ts"),
  ],
  [105, "TurnItemTypeStatusIndex", () => import("./Migrations/105_TurnItemTypeStatusIndex.ts")],
  [106, "ShellThreadReadIndexes", () => import("./Migrations/106_ShellThreadReadIndexes.ts")],
  [107, "AuthConnectDevices", () => import("./Migrations/107_AuthConnectDevices.ts")],
  [108, "AuthConnectDeniedRequests", () => import("./Migrations/108_AuthConnectDeniedRequests.ts")],
  [
    109,
    "QueuedTurnInputIndexJsonValid",
    () => import("./Migrations/109_QueuedTurnInputIndexJsonValid.ts"),
  ],
  [110, "ProviderTurnAttemptIndex", () => import("./Migrations/110_ProviderTurnAttemptIndex.ts")],
  [
    111,
    "TurnItemMessageOrdinalIndex",
    () => import("./Migrations/111_TurnItemMessageOrdinalIndex.ts"),
  ],
  [112, "TurnItemInlineWorkOutput", () => import("./Migrations/112_TurnItemInlineWorkOutput.ts")],
  [113, "RepairSubagentGroups", () => import("./Migrations/113_RepairSubagentGroups.ts")],
  [
    114,
    "ProjectKnowledgeRecallIndex",
    () => import("./Migrations/114_ProjectKnowledgeRecallIndex.ts"),
  ],
  [
    115,
    "ProjectKnowledgeFactVerdict",
    () => import("./Migrations/115_ProjectKnowledgeFactVerdict.ts"),
  ],
  [116, "ConversationSummarySearch", () => import("./Migrations/116_ConversationSummarySearch.ts")],
  [117, "ToolOutputSearch", () => import("./Migrations/117_ToolOutputSearch.ts")],
  [
    118,
    "RepairStaleTitleRegeneration",
    () => import("./Migrations/118_RepairStaleTitleRegeneration.ts"),
  ],
  [119, "IssueTrackerBindings", () => import("./Migrations/119_IssueTrackerBindings.ts")],
  [120, "ActiveShellIndexIndexes", () => import("./Migrations/120_ActiveShellIndexIndexes.ts")],
  [121, "ProjectMemoryCuration", () => import("./Migrations/121_ProjectMemoryCuration.ts")],
  [122, "BackgroundRecoveryIndexes", () => import("./Migrations/122_BackgroundRecoveryIndexes.ts")],
  [123, "TurnStartReadIndexes", () => import("./Migrations/123_TurnStartReadIndexes.ts")],
  [124, "DelegatedTaskReadIndexes", () => import("./Migrations/124_DelegatedTaskReadIndexes.ts")],
  [125, "ThreadItemCounts", () => import("./Migrations/125_ThreadItemCounts.ts")],
  [
    126,
    "IssueTrackerAdditionalScopes",
    () => import("./Migrations/126_IssueTrackerAdditionalScopes.ts"),
  ],
  [
    127,
    "ProjectionProjectsTrackedFolders",
    () => import("./Migrations/127_ProjectionProjectsTrackedFolders.ts"),
  ],
  [128, "TaskFolders", () => import("./Migrations/128_TaskFolders.ts")],
  [129, "WorktreePathKeyIndex", () => import("./Migrations/129_WorktreePathKeyIndex.ts")],
  [130, "DeferredSlashCommandIndex", () => import("./Migrations/130_DeferredSlashCommandIndex.ts")],
  [131, "AgentFeedback", () => import("./Migrations/131_AgentFeedback.ts")],
  [132, "IssueTrackerAccounts", () => import("./Migrations/132_IssueTrackerAccounts.ts")],
  [133, "Workflows", () => import("./Migrations/133_Workflows.ts")],
  [134, "SupersededRunAttemptIndex", () => import("./Migrations/134_SupersededRunAttemptIndex.ts")],
  [135, "LayoutCommandApprovals", () => import("./Migrations/135_LayoutCommandApprovals.ts")],
  [136, "WorkflowSkippedRuns", () => import("./Migrations/136_WorkflowSkippedRuns.ts")],
  [137, "WorkflowRunIndexes", () => import("./Migrations/137_WorkflowRunIndexes.ts")],
  [138, "WorkflowRunTags", () => import("./Migrations/138_WorkflowRunTags.ts")],
  [139, "ForkHistoryMembership", () => import("./Migrations/139_ForkHistoryMembership.ts")],
  [140, "WorkflowMailSender", () => import("./Migrations/140_WorkflowMailSender.ts")],
  [141, "WorkflowPools", () => import("./Migrations/141_WorkflowPools.ts")],
  [142, "WorkflowRunSubject", () => import("./Migrations/142_WorkflowRunSubject.ts")],
  [
    143,
    "PeerLinkReachabilityErrors",
    () => import("./Migrations/143_PeerLinkReachabilityErrors.ts"),
  ],
  [144, "AgentFeedbackErrorCode", () => import("./Migrations/144_AgentFeedbackErrorCode.ts")],
  [145, "WorkflowOpenedRunReceipts", () => import("./Migrations/145_WorkflowOpenedRunReceipts.ts")],
  [146, "WorkflowRunTagIndex", () => import("./Migrations/146_WorkflowRunTagIndex.ts")],
  [147, "PullRequestThreadIndex", () => import("./Migrations/147_PullRequestThreadIndex.ts")],
  [
    148,
    "WorkflowRunReferenceLookup",
    () => import("./Migrations/148_WorkflowRunReferenceLookup.ts"),
  ],
  [
    149,
    "ScheduledTaskPendingOutcome",
    () => import("./Migrations/149_ScheduledTaskPendingOutcome.ts"),
  ],
  [150, "ScheduledRunPromptIndex", () => import("./Migrations/150_ScheduledRunPromptIndex.ts")],
  [
    151,
    "RunRestartContinuationIndex",
    () => import("./Migrations/151_RunRestartContinuationIndex.ts"),
  ],
  [152, "PendingSettleScripts", () => import("./Migrations/152_PendingSettleScripts.ts")],
  [153, "CleanMessageSearchIndex", () => import("./Migrations/153_CleanMessageSearchIndex.ts")],
  [154, "WorkflowRunResultPreviews", () => import("./Migrations/154_WorkflowRunResultPreviews.ts")],
  [
    155,
    "DropCommandReceiptSequenceIndex",
    () => import("./Migrations/155_DropCommandReceiptSequenceIndex.ts"),
  ],
  [
    156,
    "StripStoredToolOutputImageBytes",
    () => import("./Migrations/156_StripStoredToolOutputImageBytes.ts"),
  ],
  [157, "RemoveGroupConversations", () => import("./Migrations/157_RemoveGroupConversations.ts")],
  [
    158,
    "RefreshLinkLabelSearchText",
    () => import("./Migrations/158_RefreshLinkLabelSearchText.ts"),
  ],
  [159, "ScheduledTaskGateScript", () => import("./Migrations/159_ScheduledTaskGateScript.ts")],
  [
    160,
    "DropUnusedNodeAndTurnItemIndexes",
    () => import("./Migrations/160_DropUnusedNodeAndTurnItemIndexes.ts"),
  ],
  [161, "EffectClaimIndex", () => import("./Migrations/161_EffectClaimIndex.ts")],
  [
    162,
    "ActiveShellIndexDelegatedFrom",
    () => import("./Migrations/162_ActiveShellIndexDelegatedFrom.ts"),
  ],
  [
    163,
    "TurnItemFoldPlanningIndexes",
    () => import("./Migrations/163_TurnItemFoldPlanningIndexes.ts"),
  ],
  [164, "LimitRecoveryWakeIndex", () => import("./Migrations/164_LimitRecoveryWakeIndex.ts")],
  [165, "PendingHandoffIndex", () => import("./Migrations/165_PendingHandoffIndex.ts")],
  [166, "ThreadWorktreeLookupIndex", () => import("./Migrations/166_ThreadWorktreeLookupIndex.ts")],
  [167, "IssueThreadIndex", () => import("./Migrations/167_IssueThreadIndex.ts")],
  [168, "ScheduledTaskSendMode", () => import("./Migrations/168_ScheduledTaskSendMode.ts")],
  [
    169,
    "SubagentResultTransferIndex",
    () => import("./Migrations/169_SubagentResultTransferIndex.ts"),
  ],
  [170, "EffectOutboxPruneIndex", () => import("./Migrations/170_EffectOutboxPruneIndex.ts")],
  [171, "WorkflowStepThreadIndex", () => import("./Migrations/171_WorkflowStepThreadIndex.ts")],
  [172, "HomeWidgets", () => import("./Migrations/172_HomeWidgets.ts")],
  [
    173,
    "HomeWidgetInlineWorkOutput",
    () => import("./Migrations/173_HomeWidgetInlineWorkOutput.ts"),
  ],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

// Each of these scans or rewrites every turn item, event, or message: 163 took 38s on a 10 GB
// database while the rest took milliseconds. Startup screens warn before these, so tag new ones.
const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([
  60, 62, 64, 66, 78, 79, 80, 82, 98, 99, 102, 103, 105, 109, 111, 112, 122, 153, 156, 158, 163,
  173,
]);

const FIRST_V2_MIGRATION_ID = 55;
const manifestNames = new Map<number, string>(migrationManifest);
export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));

const FIRST_DIVERGENT_MIGRATION_ID = 68;
const upstreamMigrationTargets: ReadonlyArray<number | string> = [
  78,
  79,
  "PeerLinks",
  "PeerLinkFence",
  "WaitingLinkRequestIndex",
  82,
  83,
  84,
  85,
  86,
  87,
  89,
  90,
  98,
  99,
  100,
  101,
  102,
  103,
  104,
  105,
  106,
  107,
  108,
  109,
  110,
  111,
  112,
  118,
  119,
  120,
  122,
  123,
  124,
  125,
  126,
  127,
  128,
  129,
  130,
  131,
  132,
  133,
  134,
  135,
  136,
  137,
  138,
  139,
  140,
  141,
  142,
  143,
  144,
  145,
  146,
  147,
  148,
  149,
  150,
  151,
  152,
  153,
  154,
  155,
  156,
  158,
  159,
  160,
  161,
  162,
  163,
  164,
  165,
  166,
  167,
  168,
  169,
  170,
  171,
  172,
  173,
];

function upstreamMigrationReceipts<Receipt extends { readonly id: number; readonly name: string }>(
  recorded: ReadonlyArray<Receipt>,
) {
  const v2 = recorded.filter(({ id }) => id >= FIRST_V2_MIGRATION_ID);
  const byId = new Map(v2.map((row) => [row.id, row]));
  if (byId.get(FIRST_DIVERGENT_MIGRATION_ID)?.name !== "ShellStopRequestIndex") return null;
  const receipts = new Map<number, Receipt>();
  for (let id = FIRST_V2_MIGRATION_ID; id < FIRST_V2_MIGRATION_ID + v2.length; id++) {
    const row = byId.get(id);
    if (row === undefined) return null;
    if (id < FIRST_DIVERGENT_MIGRATION_ID) {
      if (row.name !== manifestNames.get(id)) return null;
      continue;
    }
    const target = upstreamMigrationTargets[id - FIRST_DIVERGENT_MIGRATION_ID];
    if (target === undefined) return null;
    if (typeof target === "string") {
      if (row.name !== target) return null;
    } else {
      if (row.name !== manifestNames.get(target)) return null;
      receipts.set(target, row);
    }
  }
  return receipts;
}

const reconcileUpstreamMigrationHistory = Effect.fn("reconcileUpstreamMigrationHistory")(function* (
  throughId?: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return [];
  const upstream = yield* sql`
    SELECT migration_id FROM effect_sql_migrations
    WHERE migration_id = ${FIRST_DIVERGENT_MIGRATION_ID} AND name = 'ShellStopRequestIndex'
  `;
  if (upstream.length === 0) return [];

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const history = yield* sql<{
        readonly id: number;
        readonly name: string;
        readonly createdAt: string;
      }>`SELECT migration_id AS id, name, created_at AS createdAt FROM effect_sql_migrations`;
      const receipts = upstreamMigrationReceipts(history);
      if (receipts === null) return [];
      const latestMappedId = Math.max(...receipts.keys());
      if (throughId !== undefined && throughId < latestMappedId) {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: `Reconciling upstream migration history requires running through migration ${latestMappedId}.`,
        });
      }
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= ${FIRST_DIVERGENT_MIGRATION_ID}`;

      const executed: Array<readonly [number, string]> = [];
      for (const [id, name, load] of migrationEntries) {
        if (id < FIRST_DIVERGENT_MIGRATION_ID || id > latestMappedId) continue;
        const receipt = receipts.get(id);
        if (receipt !== undefined && id === 89) {
          yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_subagent_result_idx`;
          yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_runs_delegated_delivery_idx`;
        }
        if (receipt === undefined || id === 89 || id === 98) {
          const { default: replay } = yield* Effect.promise(load);
          yield* replay.pipe(
            Effect.mapError(
              (cause) =>
                new Migrator.MigrationError({
                  kind: "Failed",
                  message: `Upstream migration reconciliation failed at ${id}_${name}.`,
                  cause,
                }),
            ),
          );
          executed.push([id, name]);
        }
        yield* sql`
          INSERT INTO effect_sql_migrations (migration_id, name, created_at)
          VALUES (${id}, ${name}, COALESCE(${receipt?.createdAt ?? null}, CURRENT_TIMESTAMP))
        `;
      }
      return executed;
    }),
  );
});

// Preflight can recognize a published preview by its exact receipts. The corresponding
// transactional reconciliation still verifies its schema before writing.
function knowledgePreview(names: ReadonlyMap<number, string>, latest: number, throughId: number) {
  const matches = (start: number, suffix: readonly (string | undefined)[]) =>
    latest === start + suffix.length - 1 &&
    suffix.every((name, index) => names.get(start + index) === name) &&
    migrationManifest.every(
      ([id, name]) => id < FIRST_V2_MIGRATION_ID || id >= start || names.get(id) === name,
    );
  if (throughId >= 80 && latest >= 79 && latest <= 83) {
    const native = "ProjectKnowledgeNativeDelivery";
    const budget = "ProjectKnowledgeDeliveryBudget";
    const routes = "CrossEnvironmentLaunches";
    if (names.get(79) === native) {
      const stop = names.has(78) ? "ShellStopRequestIndex" : undefined;
      return matches(78, [stop, native, ...(latest === 80 ? [budget] : [])])
        ? ("project" as const)
        : undefined;
    }
    if (matches(80, ["ProjectIntelligenceAndCrossEnvironment"])) return "project" as const;
    const split = [native, budget, "ProjectLoomWindowItems"];
    // Routes could ship independently of any prefix of the memory preview.
    for (let count = 0; count <= split.length; count++) {
      const prefix = split.slice(0, count);
      if (count > 0 && matches(80, prefix)) return "project" as const;
      if (matches(80, [prefix[0], prefix[1], prefix[2], routes])) return "project" as const;
    }
  }
  if (throughId >= 92 && matches(91, ["ProjectKnowledgeSavedLifecycle"])) return "saved" as const;
  if (throughId >= 96 && matches(95, ["ProjectKnowledgeViews"])) return "views" as const;
  if (
    throughId >= 117 &&
    matches(115, ["ConversationSummarySearch", ...(latest === 116 ? ["ToolOutputSearch"] : [])])
  )
    return "search" as const;
  return undefined;
}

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
  const history =
    throughId < FIRST_V2_MIGRATION_ID ? recorded : reconciledV2PreviewHistory(recorded);
  if (history === null) {
    return {
      reason:
        "Cannot upgrade V2 preview with unexpected later migrations. Start the build that wrote this database.",
    };
  }
  const latest = Math.max(0, ...history.map(({ id }) => id));
  const names = new Map(history.map(({ id, name }) => [id, name]));
  const reconcile =
    upstreamMigrationReceipts(history) !== null
      ? ("upstream" as const)
      : knowledgePreview(names, latest, throughId);
  if (reconcile !== undefined) {
    return { history, latest, preview: false, reconcile };
  }
  for (const [id, name] of migrationManifest) {
    if (id < FIRST_V2_MIGRATION_ID || id > latest || id > throughId) continue;
    const actual = names.get(id);
    if (actual !== name) {
      return {
        reason: `This database's migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }
  return { history, latest, preview: history !== recorded, reconcile: undefined };
}

export const checkMigrations = Effect.fn("checkMigrations")(function* (throughId?: number) {
  const sql = yield* SqlClient.SqlClient;
  const schema = new Map(
    (yield* sql.unsafe<{ readonly name: string; readonly type: string }>(migrationSchemaSql)).map(
      ({ name, type }) => [name, type],
    ),
  );
  const read = (table: string) =>
    schema.get(table) === "table"
      ? sql<MigrationRow>`SELECT migration_id AS id, name FROM ${sql(table)} ORDER BY migration_id`
      : Effect.undefined;
  const recorded = (yield* read("effect_sql_migrations")) ?? [];
  const federation = yield* read(federationTable);
  const error = migrationSchemaError(schema, recorded, federation);
  if (error) return yield* error;
  const result = checkMigrationHistory(recorded, throughId);
  if (result.reason !== undefined) {
    return yield* new Migrator.MigrationError({ kind: "BadState", message: result.reason });
  }
  const divergent = result.history
    .filter(({ id }) => id < FIRST_V2_MIGRATION_ID)
    .flatMap(({ id, name }) => {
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
    reconcile: result.reconcile,
    pendingFederation:
      throughId === undefined ? federationEntries.slice(federation?.length ?? 0) : [],
  };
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
  /** An explicit target builds a core-only snapshot. Federation runs after the full upgrade. */
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const { latest, preview, reconcile, pendingFederation } =
    yield* checkMigrations(toMigrationInclusive);
  // The desktop waits past its readiness budget until the finished line follows this one.
  const hasPending =
    preview ||
    pendingFederation.length > 0 ||
    reconcile !== undefined ||
    latest < (toMigrationInclusive ?? BUILD_MIGRATION_HEAD);
  if (hasPending) {
    yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  }
  const previewMigrations = preview ? yield* reconcileV2PreviewMigration() : [];
  const executedMigrations: Array<readonly [id: number, name: string]> = [...previewMigrations];
  switch (reconcile) {
    case "upstream":
      executedMigrations.push(...(yield* reconcileUpstreamMigrationHistory(toMigrationInclusive)));
      break;
    case "project": {
      const { reconcileProjectKnowledgePreviewMigration } = yield* Effect.promise(
        () => import("./reconcileProjectKnowledgePreviewMigration.ts"),
      );
      executedMigrations.push(
        ...(yield* reconcileProjectKnowledgePreviewMigration(migrationManifest)),
      );
      break;
    }
    case "saved": {
      const { reconcileSavedKnowledgePreviewMigration } = yield* Effect.promise(
        () => import("./reconcileSavedKnowledgePreviewMigration.ts"),
      );
      executedMigrations.push(
        ...(yield* reconcileSavedKnowledgePreviewMigration(migrationManifest)),
      );
      break;
    }
    case "views": {
      const { reconcileKnowledgeViewsPreviewMigration } = yield* Effect.promise(
        () => import("./reconcileKnowledgeViewsPreviewMigration.ts"),
      );
      executedMigrations.push(
        ...(yield* reconcileKnowledgeViewsPreviewMigration(migrationManifest)),
      );
      break;
    }
    case "search": {
      const { reconcileConversationSearchPreviewMigration } = yield* Effect.promise(
        () => import("./reconcileConversationSearchPreviewMigration.ts"),
      );
      executedMigrations.push(
        ...(yield* reconcileConversationSearchPreviewMigration(migrationManifest)),
      );
      break;
    }
  }
  const latestRecordedId = reconcile
    ? (yield* checkMigrations(toMigrationInclusive)).latest
    : latest;
  const pending = [
    ...migrationEntries
      .filter(([id]) => id > latestRecordedId && id <= (toMigrationInclusive ?? Infinity))
      .map((entry) => ({ entry, table: "effect_sql_migrations" })),
    ...pendingFederation.map((entry) => ({ entry, table: federationTable })),
  ];
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  yield* Effect.gen(function* () {
    for (const [index, { entry, table }] of pending.entries()) {
      const [id, name, load] = entry;
      const step = {
        current: index + 1,
        total: pending.length,
        ...(table !== federationTable && LONG_MIGRATION_IDS.has(id) ? { long: true } : {}),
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
      const loader: Migrator.Loader<never> = Effect.succeed([[id, name, Effect.promise(load)]]);
      const applied = yield* run({ table, loader });
      if (applied.length === 0) {
        return yield* new Migrator.MigrationError({
          kind: "Locked",
          message: `Could not record ${id}_${name} in ${table}. Retry when no other migration is running.`,
        });
      }
      executedMigrations.push(...applied);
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
