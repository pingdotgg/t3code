const lazyMigration = <A, E, R>(
  load: () => Promise<{ readonly default: Effect.Effect<A, E, R> }>,
) => Effect.promise(load).pipe(Effect.flatMap((module) => module.default));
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
import { reconcileV2PreviewMigration } from "./reconcileV2PreviewMigration.ts";

const Migration0001 = lazyMigration(() => import("./Migrations/001_OrchestrationEvents.ts"));
const Migration0002 = lazyMigration(
  () => import("./Migrations/002_OrchestrationCommandReceipts.ts"),
);
const Migration0003 = lazyMigration(() => import("./Migrations/003_CheckpointDiffBlobs.ts"));
const Migration0004 = lazyMigration(() => import("./Migrations/004_ProviderSessionRuntime.ts"));
const Migration0005 = lazyMigration(() => import("./Migrations/005_Projections.ts"));
const Migration0006 = lazyMigration(
  () => import("./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts"),
);
const Migration0007 = lazyMigration(
  () => import("./Migrations/007_ProjectionThreadMessageAttachments.ts"),
);
const Migration0008 = lazyMigration(
  () => import("./Migrations/008_ProjectionThreadActivitySequence.ts"),
);
const Migration0009 = lazyMigration(() => import("./Migrations/009_ProviderSessionRuntimeMode.ts"));
const Migration0010 = lazyMigration(
  () => import("./Migrations/010_ProjectionThreadsRuntimeMode.ts"),
);
const Migration0011 = lazyMigration(
  () => import("./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts"),
);
const Migration0012 = lazyMigration(
  () => import("./Migrations/012_ProjectionThreadsInteractionMode.ts"),
);
const Migration0013 = lazyMigration(
  () => import("./Migrations/013_ProjectionThreadProposedPlans.ts"),
);
const Migration0014 = lazyMigration(
  () => import("./Migrations/014_ProjectionThreadProposedPlanImplementation.ts"),
);
const Migration0015 = lazyMigration(
  () => import("./Migrations/015_ProjectionTurnsSourceProposedPlan.ts"),
);
const Migration0016 = lazyMigration(
  () => import("./Migrations/016_CanonicalizeModelSelections.ts"),
);
const Migration0017 = lazyMigration(
  () => import("./Migrations/017_ProjectionThreadsArchivedAt.ts"),
);
const Migration0018 = lazyMigration(
  () => import("./Migrations/018_ProjectionThreadsArchivedAtIndex.ts"),
);
const Migration0019 = lazyMigration(
  () => import("./Migrations/019_ProjectionSnapshotLookupIndexes.ts"),
);
const Migration0020 = lazyMigration(() => import("./Migrations/020_AuthAccessManagement.ts"));
const Migration0021 = lazyMigration(() => import("./Migrations/021_AuthSessionClientMetadata.ts"));
const Migration0022 = lazyMigration(() => import("./Migrations/022_AuthSessionLastConnectedAt.ts"));
const Migration0023 = lazyMigration(
  () => import("./Migrations/023_ProjectionThreadShellSummary.ts"),
);
const Migration0024 = lazyMigration(
  () => import("./Migrations/024_BackfillProjectionThreadShellSummary.ts"),
);
const Migration0025 = lazyMigration(
  () => import("./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts"),
);
const Migration0026 = lazyMigration(
  () => import("./Migrations/026_CanonicalizeModelSelectionOptions.ts"),
);
const Migration0027 = lazyMigration(
  () => import("./Migrations/027_ProviderSessionRuntimeInstanceId.ts"),
);
const Migration0028 = lazyMigration(
  () => import("./Migrations/028_ProjectionThreadSessionInstanceId.ts"),
);
const Migration0029 = lazyMigration(
  () => import("./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts"),
);
const Migration0030 = lazyMigration(
  () => import("./Migrations/030_ProjectionThreadShellArchiveIndexes.ts"),
);
const Migration0031 = lazyMigration(() => import("./Migrations/031_AuthAuthorizationScopes.ts"));
const Migration0032 = lazyMigration(
  () => import("./Migrations/032_AuthPairingProofKeyThumbprint.ts"),
);
const Migration0033 = lazyMigration(() => import("./Migrations/033_ProjectionThreadsSettled.ts"));
const Migration0034 = lazyMigration(() => import("./Migrations/034_ProjectionThreadsSnoozed.ts"));
const Migration0035 = lazyMigration(
  () => import("./Migrations/035_ProjectionThreadTitleRegeneration.ts"),
);
const Migration0036 = lazyMigration(() => import("./Migrations/036_ProjectionThreadsPinned.ts"));
const Migration0037 = lazyMigration(() => import("./Migrations/037_ProjectionTurnsKeysetIndex.ts"));
const Migration0038 = lazyMigration(
  () => import("./Migrations/038_ProjectionThreadsPinOrderKey.ts"),
);
const Migration0039 = lazyMigration(
  () => import("./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts"),
);
const Migration0040 = lazyMigration(
  () => import("./Migrations/040_ProjectionProjectFaviconPath.ts"),
);
const Migration0041 = lazyMigration(
  () => import("./Migrations/041_AuthSessionClientConnection.ts"),
);
const Migration0042 = lazyMigration(
  () => import("./Migrations/042_ProjectionThreadLinkedPullRequest.ts"),
);
const Migration0043 = lazyMigration(
  () => import("./Migrations/043_ProjectionThreadsUnsettledAt.ts"),
);
const Migration0044 = lazyMigration(
  () => import("./Migrations/044_ClearAutomaticProjectModelDefaults.ts"),
);
const Migration0045 = lazyMigration(() => import("./Migrations/045_ProjectionProjectsAutoPull.ts"));
const Migration0046 = lazyMigration(
  () => import("./Migrations/046_RepairAutomaticSettlementTimestamps.ts"),
);
const Migration0047 = lazyMigration(() => import("./Migrations/047_ProjectionProjectIcon.ts"));
const Migration0048 = lazyMigration(
  () => import("./Migrations/048_ProjectionThreadBranchPullRequest.ts"),
);
const Migration0049 = lazyMigration(
  () => import("./Migrations/049_ProjectionThreadsActiveOrderKey.ts"),
);
const Migration0050 = lazyMigration(
  () => import("./Migrations/050_ProjectionThreadPullRequests.ts"),
);
const Migration0051 = lazyMigration(
  () => import("./Migrations/051_ProjectionThreadMessageContext.ts"),
);
const Migration0052 = lazyMigration(() => import("./Migrations/052_ProjectionThreadTitleState.ts"));
const Migration0053 = lazyMigration(() => import("./Migrations/053_PullRequestFilesViewed.ts"));
const Migration0054 = lazyMigration(
  () => import("./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts"),
);
const Migration0055 = lazyMigration(() => import("./Migrations/055_OrchestrationV2.ts"));
const Migration0056 = lazyMigration(
  () => import("./Migrations/056_RemoveRedundantProjectionIndexes.ts"),
);
const Migration0057 = lazyMigration(() => import("./Migrations/057_ScheduledTaskWebhooks.ts"));
const Migration0058 = lazyMigration(() => import("./Migrations/058_WebhookRelayDeliveries.ts"));
const Migration0059 = lazyMigration(() => import("./Migrations/059_McpAppModelContext.ts"));
const Migration0060 = lazyMigration(
  () => import("./Migrations/060_ThreadSnapshotWindowIndexes.ts"),
);
const Migration0061 = lazyMigration(() => import("./Migrations/061_PullRequestReviewGuides.ts"));
const Migration0062 = lazyMigration(() => import("./Migrations/062_ThreadFailureLookupIndex.ts"));
const Migration0063 = lazyMigration(() => import("./Migrations/063_DropUnusedV1Projections.ts"));
const Migration0064 = lazyMigration(
  () => import("./Migrations/064_CanonicalizeThreadPullRequestLinks.ts"),
);
const Migration0065 = lazyMigration(() => import("./Migrations/065_CodexUsageNativeTurnIndex.ts"));
const Migration0066 = lazyMigration(
  () => import("./Migrations/066_RepairClientSettlementTimestamps.ts"),
);
const Migration0067 = lazyMigration(() => import("./Migrations/067_WebhookDedupe.ts"));
const Migration0068 = lazyMigration(() => import("./Migrations/068_ShellStopRequestIndex.ts"));
const Migration0069 = lazyMigration(() => import("./Migrations/069_ThreadMessageSearch.ts"));
const Migration0070 = lazyMigration(() => import("./Migrations/070_PeerLinks.ts"));
const Migration0071 = lazyMigration(() => import("./Migrations/071_PeerLinkFence.ts"));
const Migration0072 = lazyMigration(() => import("./Migrations/072_WaitingLinkRequestIndex.ts"));
const Migration0073 = lazyMigration(() => import("./Migrations/073_ActiveTurnItemIndexes.ts"));
const Migration0074 = lazyMigration(
  () => import("./Migrations/074_ExcludeAttachmentPlaceholdersFromSearch.ts"),
);
const Migration0075 = lazyMigration(() => import("./Migrations/075_SubagentDeliveryState.ts"));
const Migration0076 = lazyMigration(
  () => import("./Migrations/076_ProjectionProjectsPinArchive.ts"),
);
const Migration0077 = lazyMigration(
  () => import("./Migrations/077_RepairBooleanSettledOverride.ts"),
);
const Migration0078 = lazyMigration(
  () => import("./Migrations/078_DropOrchestrationEventCorrelationIndex.ts"),
);
const Migration0079 = lazyMigration(() => import("./Migrations/079_DelegatedRecoveryIndexes.ts"));
const Migration0080 = lazyMigration(() => import("./Migrations/080_ScheduledTaskThreadMode.ts"));
const Migration0081 = lazyMigration(
  () => import("./Migrations/081_ProjectionMessageSearchText.ts"),
);
const Migration0082 = lazyMigration(() => import("./Migrations/082_TurnItemConversationIndex.ts"));
const Migration0083 = lazyMigration(() => import("./Migrations/083_CommandReadIndexes.ts"));
const Migration0084 = lazyMigration(() => import("./Migrations/084_LastExecutedRunIndex.ts"));
const Migration0085 = lazyMigration(() => import("./Migrations/085_TurnItemCounts.ts"));
const Migration0086 = lazyMigration(() => import("./Migrations/086_QueuedTurnInputIndex.ts"));
const Migration0087 = lazyMigration(
  () => import("./Migrations/087_ProjectionProjectsCustomTitle.ts"),
);
const Migration0088 = lazyMigration(() => import("./Migrations/088_TurnItemTypeStatusIndex.ts"));
const Migration0089 = lazyMigration(() => import("./Migrations/089_ShellThreadReadIndexes.ts"));
const Migration0090 = lazyMigration(() => import("./Migrations/090_AuthConnectDevices.ts"));
const Migration0091 = lazyMigration(() => import("./Migrations/091_AuthConnectDeniedRequests.ts"));
const Migration0092 = lazyMigration(
  () => import("./Migrations/092_QueuedTurnInputIndexJsonValid.ts"),
);
const Migration0093 = lazyMigration(() => import("./Migrations/093_ProviderTurnAttemptIndex.ts"));
const Migration0094 = lazyMigration(
  () => import("./Migrations/094_TurnItemMessageOrdinalIndex.ts"),
);
const Migration0095 = lazyMigration(() => import("./Migrations/095_TurnItemInlineWorkOutput.ts"));
const Migration0096 = lazyMigration(
  () => import("./Migrations/096_RepairStaleTitleRegeneration.ts"),
);
const Migration0097 = lazyMigration(() => import("./Migrations/097_IssueTrackerBindings.ts"));
const Migration0098 = lazyMigration(() => import("./Migrations/098_ActiveShellIndexIndexes.ts"));
const Migration0099 = lazyMigration(() => import("./Migrations/099_BackgroundRecoveryIndexes.ts"));
const Migration0100 = lazyMigration(() => import("./Migrations/100_TurnStartReadIndexes.ts"));
const Migration0101 = lazyMigration(() => import("./Migrations/101_DelegatedTaskReadIndexes.ts"));
const Migration0102 = lazyMigration(() => import("./Migrations/102_ThreadItemCounts.ts"));
const Migration0103 = lazyMigration(
  () => import("./Migrations/103_IssueTrackerAdditionalScopes.ts"),
);
const Migration0104 = lazyMigration(
  () => import("./Migrations/104_ProjectionProjectsTrackedFolders.ts"),
);
const Migration0105 = lazyMigration(() => import("./Migrations/105_TaskFolders.ts"));
const Migration0106 = lazyMigration(() => import("./Migrations/106_WorktreePathKeyIndex.ts"));
const Migration0107 = lazyMigration(() => import("./Migrations/107_DeferredSlashCommandIndex.ts"));
const Migration0108 = lazyMigration(() => import("./Migrations/108_AgentFeedback.ts"));
const Migration0109 = lazyMigration(() => import("./Migrations/109_IssueTrackerAccounts.ts"));
const Migration0110 = lazyMigration(() => import("./Migrations/110_Workflows.ts"));
const Migration0111 = lazyMigration(() => import("./Migrations/111_SupersededRunAttemptIndex.ts"));
const Migration0112 = lazyMigration(() => import("./Migrations/112_LayoutCommandApprovals.ts"));
const Migration0113 = lazyMigration(() => import("./Migrations/113_WorkflowSkippedRuns.ts"));
const Migration0114 = lazyMigration(() => import("./Migrations/114_WorkflowRunIndexes.ts"));
const Migration0115 = lazyMigration(() => import("./Migrations/115_WorkflowRunTags.ts"));
const Migration0116 = lazyMigration(() => import("./Migrations/116_ForkHistoryMembership.ts"));
const Migration0117 = lazyMigration(() => import("./Migrations/117_WorkflowMailSender.ts"));
const Migration0118 = lazyMigration(() => import("./Migrations/118_WorkflowPools.ts"));
const Migration0119 = lazyMigration(() => import("./Migrations/119_WorkflowRunSubject.ts"));
const Migration0120 = lazyMigration(() => import("./Migrations/120_PeerLinkReachabilityErrors.ts"));
const Migration0121 = lazyMigration(() => import("./Migrations/121_AgentFeedbackErrorCode.ts"));
const Migration0122 = lazyMigration(() => import("./Migrations/122_WorkflowOpenedRunReceipts.ts"));
const Migration0123 = lazyMigration(() => import("./Migrations/123_WorkflowRunTagIndex.ts"));
const Migration0124 = lazyMigration(() => import("./Migrations/124_PullRequestThreadIndex.ts"));
const Migration0125 = lazyMigration(() => import("./Migrations/125_WorkflowRunReferenceLookup.ts"));
const Migration0126 = lazyMigration(
  () => import("./Migrations/126_ScheduledTaskPendingOutcome.ts"),
);
const Migration0127 = lazyMigration(() => import("./Migrations/127_ScheduledRunPromptIndex.ts"));
const Migration0128 = lazyMigration(
  () => import("./Migrations/128_RunRestartContinuationIndex.ts"),
);
const Migration0129 = lazyMigration(() => import("./Migrations/129_PendingSettleScripts.ts"));
const Migration0130 = lazyMigration(() => import("./Migrations/130_CleanMessageSearchIndex.ts"));
const Migration0131 = lazyMigration(() => import("./Migrations/131_WorkflowRunResultPreviews.ts"));
const Migration0132 = lazyMigration(
  () => import("./Migrations/132_DropCommandReceiptSequenceIndex.ts"),
);
const Migration0133 = lazyMigration(
  () => import("./Migrations/133_StripStoredToolOutputImageBytes.ts"),
);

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
  [120, "PeerLinkReachabilityErrors", Migration0120],
  [121, "AgentFeedbackErrorCode", Migration0121],
  [122, "WorkflowOpenedRunReceipts", Migration0122],
  [123, "WorkflowRunTagIndex", Migration0123],
  [124, "PullRequestThreadIndex", Migration0124],
  [125, "WorkflowRunReferenceLookup", Migration0125],
  [126, "ScheduledTaskPendingOutcome", Migration0126],
  [127, "ScheduledRunPromptIndex", Migration0127],
  [128, "RunRestartContinuationIndex", Migration0128],
  [129, "PendingSettleScripts", Migration0129],
  [130, "CleanMessageSearchIndex", Migration0130],
  [131, "WorkflowRunResultPreviews", Migration0131],
  [132, "DropCommandReceiptSequenceIndex", Migration0132],
  [133, "StripStoredToolOutputImageBytes", Migration0133],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

const makeMigrationLoader = (throughId?: number) =>
  Migrator.fromRecord(
    Object.fromEntries(
      migrationEntries
        .filter(([id]) => throughId === undefined || id <= throughId)
        .map(([id, name, migration]) => [`${id}_${name}`, migration]),
    ),
  );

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

const latestMigrationId = Math.max(...migrationEntries.map(([id]) => id));

// Mirrors the Migrator, which runs only ids above the highest recorded, plus the V2-preview reconciliation.
export const hasPendingMigrations = Effect.fn("hasPendingMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return true;
  const rows = yield* sql<{ readonly latestId: number | null; readonly previewRows: number }>`
    SELECT
      MAX(migration_id) AS latestId,
      SUM(name = 'OrchestrationV2' AND migration_id IN (53, 54)) AS previewRows
    FROM effect_sql_migrations
  `;
  const row = rows[0];
  return (row?.latestId ?? 0) < latestMigrationId || (row?.previewRows ?? 0) > 0;
});

const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  // The desktop waits past its readiness budget until the finished line follows this one.
  const hasPending = yield* hasPendingMigrations();
  if (hasPending) yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  const includesV2 =
    toMigrationInclusive === undefined || toMigrationInclusive >= FIRST_V2_MIGRATION_ID;
  // The reconcile takes the write lock; CLI startup must not contend with the server for a no-op.
  const previewMigrations = includesV2 && hasPending ? yield* reconcileV2PreviewMigration() : [];
  if (includesV2) {
    yield* assertV2MigrationsCanRun(toMigrationInclusive);
  }
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  const [latest] =
    ledger.length === 0
      ? []
      : yield* sql<{
          readonly id: number | null;
        }>`SELECT MAX(migration_id) AS id FROM effect_sql_migrations`;
  const latestRecordedId = latest?.id ?? 0;
  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  const executedMigrations: Array<readonly [id: number, name: string]> = [...previewMigrations];
  yield* Effect.gen(function* () {
    for (const [index, [id, name]] of pending.entries()) {
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, { current: index + 1, total: pending.length });
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(
          `${DATABASE_MIGRATION_PROGRESS_MESSAGE} (${index + 1} of ${pending.length})`,
        ).pipe(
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

  const recorded = yield* sql<{
    readonly migration_id: number;
    readonly name: string;
  }>`SELECT migration_id, name FROM effect_sql_migrations`;
  const manifestNames = new Map<number, string>(migrationEntries.map(([id, name]) => [id, name]));
  const divergent = recorded.flatMap((row) => {
    const expected = manifestNames.get(row.migration_id);
    if (expected === undefined) {
      return [`${row.migration_id}:${row.name} (unknown to this build)`];
    }
    return expected === row.name
      ? []
      : [`${row.migration_id}:${row.name} (this build: ${expected})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return executedMigrations;
});
