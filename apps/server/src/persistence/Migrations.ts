import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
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
  // Preserve this migration's schema. Future V2 schema changes need new migrations.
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
  [68, "ShellStopRequestIndex", () => import("./Migrations/068_ShellStopRequestIndex.ts")],
  [69, "ThreadMessageSearch", () => import("./Migrations/069_ThreadMessageSearch.ts")],
  [70, "PeerLinks", () => import("./Migrations/070_PeerLinks.ts")],
  [71, "PeerLinkFence", () => import("./Migrations/071_PeerLinkFence.ts")],
  [72, "WaitingLinkRequestIndex", () => import("./Migrations/072_WaitingLinkRequestIndex.ts")],
  [73, "ActiveTurnItemIndexes", () => import("./Migrations/073_ActiveTurnItemIndexes.ts")],
  [
    74,
    "ExcludeAttachmentPlaceholdersFromSearch",
    () => import("./Migrations/074_ExcludeAttachmentPlaceholdersFromSearch.ts"),
  ],
  [75, "SubagentDeliveryState", () => import("./Migrations/075_SubagentDeliveryState.ts")],
  [
    76,
    "ProjectionProjectsPinArchive",
    () => import("./Migrations/076_ProjectionProjectsPinArchive.ts"),
  ],
  [77, "ScheduledTaskCodespace", () => import("./Migrations/077_ScheduledTaskCodespace.ts")],
  [
    78,
    "RepairBooleanSettledOverride",
    () => import("./Migrations/078_RepairBooleanSettledOverride.ts"),
  ],
  [
    79,
    "DropOrchestrationEventCorrelationIndex",
    () => import("./Migrations/079_DropOrchestrationEventCorrelationIndex.ts"),
  ],
  [80, "DelegatedRecoveryIndexes", () => import("./Migrations/080_DelegatedRecoveryIndexes.ts")],
  [81, "ScheduledTaskThreadMode", () => import("./Migrations/081_ScheduledTaskThreadMode.ts")],
  [
    82,
    "ProjectionMessageSearchText",
    () => import("./Migrations/082_ProjectionMessageSearchText.ts"),
  ],
  [83, "TurnItemConversationIndex", () => import("./Migrations/083_TurnItemConversationIndex.ts")],
  [84, "CommandReadIndexes", () => import("./Migrations/084_CommandReadIndexes.ts")],
  [85, "LastExecutedRunIndex", () => import("./Migrations/085_LastExecutedRunIndex.ts")],
  [86, "TurnItemCounts", () => import("./Migrations/086_TurnItemCounts.ts")],
  [87, "QueuedTurnInputIndex", () => import("./Migrations/087_QueuedTurnInputIndex.ts")],
  [
    88,
    "ProjectionProjectsCustomTitle",
    () => import("./Migrations/088_ProjectionProjectsCustomTitle.ts"),
  ],
  [89, "TurnItemTypeStatusIndex", () => import("./Migrations/089_TurnItemTypeStatusIndex.ts")],
  [90, "ShellThreadReadIndexes", () => import("./Migrations/090_ShellThreadReadIndexes.ts")],
  [91, "AuthConnectDevices", () => import("./Migrations/091_AuthConnectDevices.ts")],
  [92, "AuthConnectDeniedRequests", () => import("./Migrations/092_AuthConnectDeniedRequests.ts")],
  [
    93,
    "QueuedTurnInputIndexJsonValid",
    () => import("./Migrations/093_QueuedTurnInputIndexJsonValid.ts"),
  ],
  [94, "ProviderTurnAttemptIndex", () => import("./Migrations/094_ProviderTurnAttemptIndex.ts")],
  [
    95,
    "TurnItemMessageOrdinalIndex",
    () => import("./Migrations/095_TurnItemMessageOrdinalIndex.ts"),
  ],
  [96, "TurnItemInlineWorkOutput", () => import("./Migrations/096_TurnItemInlineWorkOutput.ts")],
  [
    97,
    "RepairStaleTitleRegeneration",
    () => import("./Migrations/097_RepairStaleTitleRegeneration.ts"),
  ],
  [98, "IssueTrackerBindings", () => import("./Migrations/098_IssueTrackerBindings.ts")],
  [99, "ActiveShellIndexIndexes", () => import("./Migrations/099_ActiveShellIndexIndexes.ts")],
  [100, "BackgroundRecoveryIndexes", () => import("./Migrations/100_BackgroundRecoveryIndexes.ts")],
  [101, "TurnStartReadIndexes", () => import("./Migrations/101_TurnStartReadIndexes.ts")],
  [102, "DelegatedTaskReadIndexes", () => import("./Migrations/102_DelegatedTaskReadIndexes.ts")],
  [103, "ThreadItemCounts", () => import("./Migrations/103_ThreadItemCounts.ts")],
  [
    104,
    "IssueTrackerAdditionalScopes",
    () => import("./Migrations/104_IssueTrackerAdditionalScopes.ts"),
  ],
  [
    105,
    "ProjectionProjectsTrackedFolders",
    () => import("./Migrations/105_ProjectionProjectsTrackedFolders.ts"),
  ],
  [106, "TaskFolders", () => import("./Migrations/106_TaskFolders.ts")],
  [107, "WorktreePathKeyIndex", () => import("./Migrations/107_WorktreePathKeyIndex.ts")],
  [108, "DeferredSlashCommandIndex", () => import("./Migrations/108_DeferredSlashCommandIndex.ts")],
  [109, "AgentFeedback", () => import("./Migrations/109_AgentFeedback.ts")],
  [110, "IssueTrackerAccounts", () => import("./Migrations/110_IssueTrackerAccounts.ts")],
  [111, "Workflows", () => import("./Migrations/111_Workflows.ts")],
  [112, "SupersededRunAttemptIndex", () => import("./Migrations/112_SupersededRunAttemptIndex.ts")],
  [113, "LayoutCommandApprovals", () => import("./Migrations/113_LayoutCommandApprovals.ts")],
  [114, "WorkflowSkippedRuns", () => import("./Migrations/114_WorkflowSkippedRuns.ts")],
  [115, "WorkflowRunIndexes", () => import("./Migrations/115_WorkflowRunIndexes.ts")],
  [116, "WorkflowRunTags", () => import("./Migrations/116_WorkflowRunTags.ts")],
  [117, "ForkHistoryMembership", () => import("./Migrations/117_ForkHistoryMembership.ts")],
  [118, "WorkflowMailSender", () => import("./Migrations/118_WorkflowMailSender.ts")],
  [119, "WorkflowPools", () => import("./Migrations/119_WorkflowPools.ts")],
  [120, "WorkflowRunSubject", () => import("./Migrations/120_WorkflowRunSubject.ts")],
  [
    121,
    "PeerLinkReachabilityErrors",
    () => import("./Migrations/121_PeerLinkReachabilityErrors.ts"),
  ],
  [122, "AgentFeedbackErrorCode", () => import("./Migrations/122_AgentFeedbackErrorCode.ts")],
  [123, "WorkflowOpenedRunReceipts", () => import("./Migrations/123_WorkflowOpenedRunReceipts.ts")],
  [124, "WorkflowRunTagIndex", () => import("./Migrations/124_WorkflowRunTagIndex.ts")],
  [125, "PullRequestThreadIndex", () => import("./Migrations/125_PullRequestThreadIndex.ts")],
  [
    126,
    "WorkflowRunReferenceLookup",
    () => import("./Migrations/126_WorkflowRunReferenceLookup.ts"),
  ],
  [
    127,
    "ScheduledTaskPendingOutcome",
    () => import("./Migrations/127_ScheduledTaskPendingOutcome.ts"),
  ],
  [128, "ScheduledRunPromptIndex", () => import("./Migrations/128_ScheduledRunPromptIndex.ts")],
  [
    129,
    "RunRestartContinuationIndex",
    () => import("./Migrations/129_RunRestartContinuationIndex.ts"),
  ],
  [130, "PendingSettleScripts", () => import("./Migrations/130_PendingSettleScripts.ts")],
  [131, "CleanMessageSearchIndex", () => import("./Migrations/131_CleanMessageSearchIndex.ts")],
  [132, "WorkflowRunResultPreviews", () => import("./Migrations/132_WorkflowRunResultPreviews.ts")],
  [
    133,
    "DropCommandReceiptSequenceIndex",
    () => import("./Migrations/133_DropCommandReceiptSequenceIndex.ts"),
  ],
  [
    134,
    "StripStoredToolOutputImageBytes",
    () => import("./Migrations/134_StripStoredToolOutputImageBytes.ts"),
  ],
  [
    135,
    "RefreshLinkLabelSearchText",
    () => import("./Migrations/135_RefreshLinkLabelSearchText.ts"),
  ],
  [136, "ScheduledTaskGateScript", () => import("./Migrations/136_ScheduledTaskGateScript.ts")],
  [
    137,
    "DropUnusedNodeAndTurnItemIndexes",
    () => import("./Migrations/137_DropUnusedNodeAndTurnItemIndexes.ts"),
  ],
  [138, "EffectClaimIndex", () => import("./Migrations/138_EffectClaimIndex.ts")],
  [
    139,
    "ActiveShellIndexDelegatedFrom",
    () => import("./Migrations/139_ActiveShellIndexDelegatedFrom.ts"),
  ],
  [
    140,
    "TurnItemFoldPlanningIndexes",
    () => import("./Migrations/140_TurnItemFoldPlanningIndexes.ts"),
  ],
  [141, "LimitRecoveryWakeIndex", () => import("./Migrations/141_LimitRecoveryWakeIndex.ts")],
  [142, "PendingHandoffIndex", () => import("./Migrations/142_PendingHandoffIndex.ts")],
  [143, "ThreadWorktreeLookupIndex", () => import("./Migrations/143_ThreadWorktreeLookupIndex.ts")],
  [144, "IssueThreadIndex", () => import("./Migrations/144_IssueThreadIndex.ts")],
  [145, "ScheduledTaskSendMode", () => import("./Migrations/145_ScheduledTaskSendMode.ts")],
  [
    146,
    "SubagentResultTransferIndex",
    () => import("./Migrations/146_SubagentResultTransferIndex.ts"),
  ],
  [147, "EffectOutboxPruneIndex", () => import("./Migrations/147_EffectOutboxPruneIndex.ts")],
  [148, "WorkflowStepThreadIndex", () => import("./Migrations/148_WorkflowStepThreadIndex.ts")],
  [149, "HomeWidgets", () => import("./Migrations/149_HomeWidgets.ts")],
  [
    150,
    "HomeWidgetInlineWorkOutput",
    () => import("./Migrations/150_HomeWidgetInlineWorkOutput.ts"),
  ],
  [151, "ActiveThreadGroupIndex", () => import("./Migrations/151_ActiveThreadGroupIndex.ts")],
  [152, "WebhookTaskDueIndex", () => import("./Migrations/152_WebhookTaskDueIndex.ts")],
  [153, "GuestShareLookupIndex", () => import("./Migrations/153_GuestShareLookupIndex.ts")],
  [154, "RunUpdatedEventIndex", () => import("./Migrations/154_RunUpdatedEventIndex.ts")],
  [
    155,
    "WorkflowRunsByWorkflowIndex",
    () => import("./Migrations/155_WorkflowRunsByWorkflowIndex.ts"),
  ],
  [156, "WorkflowExpiryIndexes", () => import("./Migrations/156_WorkflowExpiryIndexes.ts")],
  [157, "WorkflowRunningStepIndex", () => import("./Migrations/157_WorkflowRunningStepIndex.ts")],
  [158, "FreshContextRunIndex", () => import("./Migrations/158_FreshContextRunIndex.ts")],
  [
    159,
    "WorkflowRunsParentWaitIndex",
    () => import("./Migrations/159_WorkflowRunsParentWaitIndex.ts"),
  ],
  [160, "LiveRunForkIndex", () => import("./Migrations/160_LiveRunForkIndex.ts")],
  [
    161,
    "ProjectSettledThreadsIndex",
    () => import("./Migrations/161_ProjectSettledThreadsIndex.ts"),
  ],
  [
    162,
    "TimelineHistoryReadIndexes",
    () => import("./Migrations/162_TimelineHistoryReadIndexes.ts"),
  ],
  [
    163,
    "LegacyCommandReceiptsIndex",
    () => import("./Migrations/163_LegacyCommandReceiptsIndex.ts"),
  ],
  [164, "ThreadMessageCjkSearch", () => import("./Migrations/164_ThreadMessageCjkSearch.ts")],
  [
    165,
    "ProviderThreadNativeIdIndex",
    () => import("./Migrations/165_ProviderThreadNativeIdIndex.ts"),
  ],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

// Startup screens warn before steps that scan or rewrite every turn item, event, or message.
const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([
  60, 62, 64, 66, 68, 69, 72, 73, 82, 83, 86, 87, 89, 93, 95, 96, 100, 131, 134, 135, 140, 150, 154,
  162, 164,
]);

// SQLite skips overflow pages during index builds, defeating filesystem read-ahead.
// Closing another descriptor here would drop SQLite's POSIX locks. Only a child opens the file.
const migrationPrefetch = Effect.fn("migrationPrefetch")(
  function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin" && platform !== "linux") return;
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    if (Option.isNone(spawner)) return;
    const sql = yield* SqlClient.SqlClient;
    const [db] = yield* sql<{ file: string; bytes: number }>`
      SELECT file, page_count * page_size AS bytes
      FROM pragma_database_list, pragma_page_count, pragma_page_size
      WHERE name = 'main'
    `;
    const MiB = 1024 * 1024;
    if (!db?.file || db.bytes < 128 * MiB) return;
    const readCommand = (skip: number, count: number) =>
      ChildProcess.make(
        "/bin/dd",
        [`if=${db.file}`, "of=/dev/null", `bs=${MiB}`, `skip=${skip}`, `count=${count}`],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          ...(platform === "linux" ? { forceKillAfter: "2 seconds" } : {}),
        },
      );

    if (platform === "darwin") {
      const totalMemory = yield* HostProcess.TotalMemoryBytes;
      yield* spawner.value.spawn(readCommand(0, Math.floor(totalMemory() / 2 / MiB)));
      return;
    }

    // Node accounts for the process's cgroup limit. Leave room for the WAL and other allocations.
    const available = yield* HostProcess.AvailableMemoryBytes;
    const count = Math.min(
      Math.ceil(db.bytes / (4 * MiB)),
      Math.floor((available() * 0.75) / (4 * MiB)),
    );
    if (count < 1) return;
    // exitCode scopes each child to its read so a failure stops the other readers before migrations run.
    const read = Effect.fn("Migrations.readRange")(function* (skip: number) {
      const code = yield* spawner.value.exitCode(readCommand(skip, count));
      if (code !== 0) return yield* Effect.fail(code);
    });
    return Effect.forEach([0, count, 2 * count, 3 * count], read, {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.ignore);
  },
  Effect.catch(() => Effect.undefined),
);

const makeMigrationLoader = (throughId?: number): Migrator.Loader<never> =>
  Effect.succeed(
    migrationEntries
      .filter(([id]) => throughId === undefined || id <= throughId)
      .map(([id, name, load]) => [id, name, Effect.promise(load)] as const),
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
  const history =
    throughId < FIRST_V2_MIGRATION_ID ? recorded : reconciledV2PreviewHistory(recorded);
  if (history === null) {
    return {
      reason:
        "Cannot upgrade V2 preview with unexpected later migrations. Start the build that wrote this database.",
    };
  }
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
  return { history, latest, preview: history !== recorded };
}

export const checkMigrations = Effect.fn("checkMigrations")(function* (throughId?: number) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return { latest: 0, preview: false };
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
  return { latest: result.latest, preview: result.preview };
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
  const { latest: latestRecordedId, preview } = yield* checkMigrations(toMigrationInclusive);
  // The desktop waits past its readiness budget until the finished line follows this one.
  if (preview || latestRecordedId < (toMigrationInclusive ?? BUILD_MIGRATION_HEAD)) {
    yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  }
  const previewMigrations = preview ? yield* reconcileV2PreviewMigration() : [];
  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  const executedMigrations: Array<readonly [id: number, name: string]> = [...previewMigrations];
  yield* Effect.gen(function* () {
    const prefetch =
      latestRecordedId > 0 && pending.some(([id]) => id === 140 || id === 150 || id === 154)
        ? yield* migrationPrefetch()
        : undefined;
    for (const [index, [id, name]] of pending.entries()) {
      const step = {
        current: index + 1,
        total: pending.length,
        ...(LONG_MIGRATION_IDS.has(id) || (index === 0 && prefetch) ? { long: true } : {}),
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
      if (index === 0 && prefetch) yield* prefetch;
      executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.scoped,
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  return executedMigrations;
});
