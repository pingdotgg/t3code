import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "./Migrations.ts";
import PullRequestFilesViewed from "./Migrations/053_PullRequestFilesViewed.ts";
import RemoveRedundantProjectionIndexes from "./Migrations/056_RemoveRedundantProjectionIndexes.ts";
import OrchestrationV2 from "./Migrations/055_OrchestrationV2.ts";
import WorkflowOpenedRunReceipts from "./Migrations/141_WorkflowOpenedRunReceipts.ts";

const seedPreview = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 52 });
  yield* Migrator.make({})({
    loader: Migrator.fromRecord({ "53_OrchestrationV2": OrchestrationV2 }),
  });
  yield* sql`
    INSERT INTO orchestration_v2_legacy_imports
      (thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count)
    VALUES ('preview-thread', '2026-09-15', '2026-09-15', '2026-09-16', 42)
  `;
  yield* sql`
    UPDATE effect_sql_migrations SET created_at = '2026-09-15 00:00:00' WHERE migration_id = 53
  `;
});

describe("V2 preview upgrade", () => {
  it.effect(
    "keeps the published Noise migrations and adds later migrations without renumbering",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 128 });
        assert.deepStrictEqual(yield* runMigrations(), [
          [129, "SupersededRunAttemptIndex"],
          [130, "LayoutCommandApprovals"],
          [131, "WorkflowSkippedRuns"],
          [132, "WorkflowRunIndexes"],
          [133, "WorkflowRunTags"],
          [134, "ForkHistoryMembership"],
          [135, "WorkflowMailSender"],
          [136, "WorkflowPools"],
          [137, "WorkflowRunSubject"],
          [138, "ProjectNotes"],
          [139, "PeerLinkReachabilityErrors"],
          [140, "EffectOutboxPruneIndex"],
          [141, "WorkflowOpenedRunReceipts"],
          [142, "WorkflowRunTagIndex"],
          [143, "PullRequestThreadIndex"],
          [144, "WorkflowRunReferenceLookup"],
          [145, "ScheduledTaskPendingOutcome"],
          [146, "LimitRecoveryWakeIndex"],
          [147, "SkillJobs"],
          [148, "ScheduledRunPromptIndex"],
          [149, "RunRestartContinuationIndex"],
          [150, "PendingSettleScripts"],
          [151, "CleanMessageSearchIndex"],
          [152, "WorkflowRunResultPreviews"],
          [153, "DropCommandReceiptSequenceIndex"],
          [154, "StripStoredToolOutputImageBytes"],
          [155, "SubagentOwedDeliveryIndex"],
          [156, "ScheduledTaskGateScript"],
          [157, "RefreshLinkLabelSearchText"],
          [158, "DropUnusedNodeAndTurnItemIndexes"],
          [159, "MeituanExternalStatusCache"],
          [160, "EffectClaimIndex"],
          [161, "ActiveShellIndexDelegatedFrom"],
          [162, "TurnItemFoldPlanningIndexes"],
          [163, "LimitRecoveryWakeIndex"],
          [164, "PendingHandoffIndex"],
          [165, "ThreadWorktreeLookupIndex"],
          [166, "IssueThreadIndex"],
          [167, "SubagentResultTransferIndex"],
          [168, "WorkflowStepThreadIndex"],
          [169, "ScheduledTaskSendMode"],
          [170, "WorkspaceCheckoutRootAndDeliveryIndexes"],
          [171, "EventPromptSequenceIndex"],
          [172, "SshEnvironmentsAndBridge"],
          [173, "ThreadMessageCjkSearch"],
          [174, "TimelineHistoryReadIndexes"],
          [175, "TurnPlanningIndexes"],
          [176, "LiveWindowReadIndexes"],
          [177, "TaskFolderBaseBranch"],
          [178, "DeletedThreadWorktreeIndex"],
          [179, "PullRequestWatchCandidateIndex"],
          [180, "RemoteResultIndex"],
          [181, "ActiveThreadGroupIndex"],
          [182, "WebhookTaskDueIndex"],
          [183, "GuestShareLookupIndex"],
          [184, "RunUpdatedEventIndex"],
          [185, "WorkflowRunsByWorkflowIndex"],
          [186, "WorkflowExpiryIndexes"],
          [187, "WorkflowRunningStepIndex"],
          [188, "FreshContextRunIndex"],
          [189, "WorkflowRunsParentWaitIndex"],
          [190, "LiveRunForkIndex"],
          [191, "LegacyCommandReceiptsIndex"],
          [192, "ProviderThreadNativeIdIndex"],
          [193, "PendingMergeBackTransferIndex"],
          [194, "RemoteDelegatedTaskIndex"],
          [195, "DeletedThreadIndex"],
          [196, "RunProviderInstanceIndex"],
          [197, "WorkflowStepThreadIndexes"],
        ]);
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM effect_sql_migrations WHERE migration_id >= 127 ORDER BY migration_id`,
          [
            { name: "ConnectNoiseApproval" },
            { name: "PeerNoisePin" },
            { name: "SupersededRunAttemptIndex" },
            { name: "LayoutCommandApprovals" },
            { name: "WorkflowSkippedRuns" },
            { name: "WorkflowRunIndexes" },
            { name: "WorkflowRunTags" },
            { name: "ForkHistoryMembership" },
            { name: "WorkflowMailSender" },
            { name: "WorkflowPools" },
            { name: "WorkflowRunSubject" },
            { name: "ProjectNotes" },
            { name: "PeerLinkReachabilityErrors" },
            { name: "EffectOutboxPruneIndex" },
            { name: "WorkflowOpenedRunReceipts" },
            { name: "WorkflowRunTagIndex" },
            { name: "PullRequestThreadIndex" },
            { name: "WorkflowRunReferenceLookup" },
            { name: "ScheduledTaskPendingOutcome" },
            { name: "LimitRecoveryWakeIndex" },
            { name: "SkillJobs" },
            { name: "ScheduledRunPromptIndex" },
            { name: "RunRestartContinuationIndex" },
            { name: "PendingSettleScripts" },
            { name: "CleanMessageSearchIndex" },
            { name: "WorkflowRunResultPreviews" },
            { name: "DropCommandReceiptSequenceIndex" },
            { name: "StripStoredToolOutputImageBytes" },
            { name: "SubagentOwedDeliveryIndex" },
            { name: "ScheduledTaskGateScript" },
            { name: "RefreshLinkLabelSearchText" },
            { name: "DropUnusedNodeAndTurnItemIndexes" },
            { name: "MeituanExternalStatusCache" },
            { name: "EffectClaimIndex" },
            { name: "ActiveShellIndexDelegatedFrom" },
            { name: "TurnItemFoldPlanningIndexes" },
            { name: "LimitRecoveryWakeIndex" },
            { name: "PendingHandoffIndex" },
            { name: "ThreadWorktreeLookupIndex" },
            { name: "IssueThreadIndex" },
            { name: "SubagentResultTransferIndex" },
            { name: "WorkflowStepThreadIndex" },
            { name: "ScheduledTaskSendMode" },
            { name: "WorkspaceCheckoutRootAndDeliveryIndexes" },
            { name: "EventPromptSequenceIndex" },
            { name: "SshEnvironmentsAndBridge" },
            { name: "ThreadMessageCjkSearch" },
            { name: "TimelineHistoryReadIndexes" },
            { name: "TurnPlanningIndexes" },
            { name: "LiveWindowReadIndexes" },
            { name: "TaskFolderBaseBranch" },
            { name: "DeletedThreadWorktreeIndex" },
            { name: "PullRequestWatchCandidateIndex" },
            { name: "RemoteResultIndex" },
            { name: "ActiveThreadGroupIndex" },
            { name: "WebhookTaskDueIndex" },
            { name: "GuestShareLookupIndex" },
            { name: "RunUpdatedEventIndex" },
            { name: "WorkflowRunsByWorkflowIndex" },
            { name: "WorkflowExpiryIndexes" },
            { name: "WorkflowRunningStepIndex" },
            { name: "FreshContextRunIndex" },
            { name: "WorkflowRunsParentWaitIndex" },
            { name: "LiveRunForkIndex" },
            { name: "LegacyCommandReceiptsIndex" },
            { name: "ProviderThreadNativeIdIndex" },
            { name: "PendingMergeBackTransferIndex" },
            { name: "RemoteDelegatedTaskIndex" },
            { name: "DeletedThreadIndex" },
            { name: "RunProviderInstanceIndex" },
            { name: "WorkflowStepThreadIndexes" },
          ],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM sqlite_master
          WHERE type = 'index' AND name = 'orchestration_v2_projection_run_attempts_superseded_idx'`,
          [{ name: "orchestration_v2_projection_run_attempts_superseded_idx" }],
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([false, true])(
    "reserves id 140 for the outbox and preserves receipts (early sync candidate: %s)",
    (preview) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: preview ? 139 : 140 });
        if (preview) {
          yield* WorkflowOpenedRunReceipts;
          yield* sql`
            INSERT INTO workflow_opened_run_receipts (workflow, idempotency_key)
            VALUES ('fixture', 'prior-opened-run')
          `;
          yield* sql`
            INSERT INTO effect_sql_migrations (migration_id, name)
            VALUES (140, 'WorkflowOpenedRunReceipts')
          `;
        }

        const executed = yield* runMigrations();
        assert.deepStrictEqual(
          executed,
          preview
            ? [
                [140, "EffectOutboxPruneIndex"],
                [141, "WorkflowOpenedRunReceipts"],
                [142, "WorkflowRunTagIndex"],
                [143, "PullRequestThreadIndex"],
                [144, "WorkflowRunReferenceLookup"],
                [145, "ScheduledTaskPendingOutcome"],
                [146, "LimitRecoveryWakeIndex"],
                [147, "SkillJobs"],
                [148, "ScheduledRunPromptIndex"],
                [149, "RunRestartContinuationIndex"],
                [150, "PendingSettleScripts"],
                [151, "CleanMessageSearchIndex"],
                [152, "WorkflowRunResultPreviews"],
                [153, "DropCommandReceiptSequenceIndex"],
                [154, "StripStoredToolOutputImageBytes"],
                [155, "SubagentOwedDeliveryIndex"],
                [156, "ScheduledTaskGateScript"],
                [157, "RefreshLinkLabelSearchText"],
                [158, "DropUnusedNodeAndTurnItemIndexes"],
                [159, "MeituanExternalStatusCache"],
                [160, "EffectClaimIndex"],
                [161, "ActiveShellIndexDelegatedFrom"],
                [162, "TurnItemFoldPlanningIndexes"],
                [163, "LimitRecoveryWakeIndex"],
                [164, "PendingHandoffIndex"],
                [165, "ThreadWorktreeLookupIndex"],
                [166, "IssueThreadIndex"],
                [167, "SubagentResultTransferIndex"],
                [168, "WorkflowStepThreadIndex"],
                [169, "ScheduledTaskSendMode"],
                [170, "WorkspaceCheckoutRootAndDeliveryIndexes"],
                [171, "EventPromptSequenceIndex"],
                [172, "SshEnvironmentsAndBridge"],
                [173, "ThreadMessageCjkSearch"],
                [174, "TimelineHistoryReadIndexes"],
                [175, "TurnPlanningIndexes"],
                [176, "LiveWindowReadIndexes"],
                [177, "TaskFolderBaseBranch"],
                [178, "DeletedThreadWorktreeIndex"],
                [179, "PullRequestWatchCandidateIndex"],
                [180, "RemoteResultIndex"],
                [181, "ActiveThreadGroupIndex"],
                [182, "WebhookTaskDueIndex"],
                [183, "GuestShareLookupIndex"],
                [184, "RunUpdatedEventIndex"],
                [185, "WorkflowRunsByWorkflowIndex"],
                [186, "WorkflowExpiryIndexes"],
                [187, "WorkflowRunningStepIndex"],
                [188, "FreshContextRunIndex"],
                [189, "WorkflowRunsParentWaitIndex"],
                [190, "LiveRunForkIndex"],
                [191, "LegacyCommandReceiptsIndex"],
                [192, "ProviderThreadNativeIdIndex"],
                [193, "PendingMergeBackTransferIndex"],
                [194, "RemoteDelegatedTaskIndex"],
                [195, "DeletedThreadIndex"],
                [196, "RunProviderInstanceIndex"],
                [197, "WorkflowStepThreadIndexes"],
              ]
            : [
                [141, "WorkflowOpenedRunReceipts"],
                [142, "WorkflowRunTagIndex"],
                [143, "PullRequestThreadIndex"],
                [144, "WorkflowRunReferenceLookup"],
                [145, "ScheduledTaskPendingOutcome"],
                [146, "LimitRecoveryWakeIndex"],
                [147, "SkillJobs"],
                [148, "ScheduledRunPromptIndex"],
                [149, "RunRestartContinuationIndex"],
                [150, "PendingSettleScripts"],
                [151, "CleanMessageSearchIndex"],
                [152, "WorkflowRunResultPreviews"],
                [153, "DropCommandReceiptSequenceIndex"],
                [154, "StripStoredToolOutputImageBytes"],
                [155, "SubagentOwedDeliveryIndex"],
                [156, "ScheduledTaskGateScript"],
                [157, "RefreshLinkLabelSearchText"],
                [158, "DropUnusedNodeAndTurnItemIndexes"],
                [159, "MeituanExternalStatusCache"],
                [160, "EffectClaimIndex"],
                [161, "ActiveShellIndexDelegatedFrom"],
                [162, "TurnItemFoldPlanningIndexes"],
                [163, "LimitRecoveryWakeIndex"],
                [164, "PendingHandoffIndex"],
                [165, "ThreadWorktreeLookupIndex"],
                [166, "IssueThreadIndex"],
                [167, "SubagentResultTransferIndex"],
                [168, "WorkflowStepThreadIndex"],
                [169, "ScheduledTaskSendMode"],
                [170, "WorkspaceCheckoutRootAndDeliveryIndexes"],
                [171, "EventPromptSequenceIndex"],
                [172, "SshEnvironmentsAndBridge"],
                [173, "ThreadMessageCjkSearch"],
                [174, "TimelineHistoryReadIndexes"],
                [175, "TurnPlanningIndexes"],
                [176, "LiveWindowReadIndexes"],
                [177, "TaskFolderBaseBranch"],
                [178, "DeletedThreadWorktreeIndex"],
                [179, "PullRequestWatchCandidateIndex"],
                [180, "RemoteResultIndex"],
                [181, "ActiveThreadGroupIndex"],
                [182, "WebhookTaskDueIndex"],
                [183, "GuestShareLookupIndex"],
                [184, "RunUpdatedEventIndex"],
                [185, "WorkflowRunsByWorkflowIndex"],
                [186, "WorkflowExpiryIndexes"],
                [187, "WorkflowRunningStepIndex"],
                [188, "FreshContextRunIndex"],
                [189, "WorkflowRunsParentWaitIndex"],
                [190, "LiveRunForkIndex"],
                [191, "LegacyCommandReceiptsIndex"],
                [192, "ProviderThreadNativeIdIndex"],
                [193, "PendingMergeBackTransferIndex"],
                [194, "RemoteDelegatedTaskIndex"],
                [195, "DeletedThreadIndex"],
                [196, "RunProviderInstanceIndex"],
                [197, "WorkflowStepThreadIndexes"],
              ],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM effect_sql_migrations WHERE migration_id >= 140 ORDER BY migration_id`,
          [
            { name: "EffectOutboxPruneIndex" },
            { name: "WorkflowOpenedRunReceipts" },
            { name: "WorkflowRunTagIndex" },
            { name: "PullRequestThreadIndex" },
            { name: "WorkflowRunReferenceLookup" },
            { name: "ScheduledTaskPendingOutcome" },
            { name: "LimitRecoveryWakeIndex" },
            { name: "SkillJobs" },
            { name: "ScheduledRunPromptIndex" },
            { name: "RunRestartContinuationIndex" },
            { name: "PendingSettleScripts" },
            { name: "CleanMessageSearchIndex" },
            { name: "WorkflowRunResultPreviews" },
            { name: "DropCommandReceiptSequenceIndex" },
            { name: "StripStoredToolOutputImageBytes" },
            { name: "SubagentOwedDeliveryIndex" },
            { name: "ScheduledTaskGateScript" },
            { name: "RefreshLinkLabelSearchText" },
            { name: "DropUnusedNodeAndTurnItemIndexes" },
            { name: "MeituanExternalStatusCache" },
            { name: "EffectClaimIndex" },
            { name: "ActiveShellIndexDelegatedFrom" },
            { name: "TurnItemFoldPlanningIndexes" },
            { name: "LimitRecoveryWakeIndex" },
            { name: "PendingHandoffIndex" },
            { name: "ThreadWorktreeLookupIndex" },
            { name: "IssueThreadIndex" },
            { name: "SubagentResultTransferIndex" },
            { name: "WorkflowStepThreadIndex" },
            { name: "ScheduledTaskSendMode" },
            { name: "WorkspaceCheckoutRootAndDeliveryIndexes" },
            { name: "EventPromptSequenceIndex" },
            { name: "SshEnvironmentsAndBridge" },
            { name: "ThreadMessageCjkSearch" },
            { name: "TimelineHistoryReadIndexes" },
            { name: "TurnPlanningIndexes" },
            { name: "LiveWindowReadIndexes" },
            { name: "TaskFolderBaseBranch" },
            { name: "DeletedThreadWorktreeIndex" },
            { name: "PullRequestWatchCandidateIndex" },
            { name: "RemoteResultIndex" },
            { name: "ActiveThreadGroupIndex" },
            { name: "WebhookTaskDueIndex" },
            { name: "GuestShareLookupIndex" },
            { name: "RunUpdatedEventIndex" },
            { name: "WorkflowRunsByWorkflowIndex" },
            { name: "WorkflowExpiryIndexes" },
            { name: "WorkflowRunningStepIndex" },
            { name: "FreshContextRunIndex" },
            { name: "WorkflowRunsParentWaitIndex" },
            { name: "LiveRunForkIndex" },
            { name: "LegacyCommandReceiptsIndex" },
            { name: "ProviderThreadNativeIdIndex" },
            { name: "PendingMergeBackTransferIndex" },
            { name: "RemoteDelegatedTaskIndex" },
            { name: "DeletedThreadIndex" },
            { name: "RunProviderInstanceIndex" },
            { name: "WorkflowStepThreadIndexes" },
          ],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM sqlite_master WHERE name = 'orchestration_v2_effect_outbox_prune_idx'`,
          [{ name: "orchestration_v2_effect_outbox_prune_idx" }],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT idempotency_key FROM workflow_opened_run_receipts`,
          preview ? [{ idempotency_key: "prior-opened-run" }] : [],
        );
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a published preview without replaying V2 or losing import progress", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreview;
      const imports = yield* sql`SELECT * FROM orchestration_v2_legacy_imports`;
      assert.deepStrictEqual(yield* runMigrations(), [
        [53, "PullRequestFilesViewed"],
        [54, "ProjectionThreadsAutoSettleDisabledAt"],
        [56, "RemoveRedundantProjectionIndexes"],
        [57, "ScheduledTaskWebhooks"],
        [58, "WebhookRelayDeliveries"],
        [59, "McpAppModelContext"],
        [60, "ThreadSnapshotWindowIndexes"],
        [61, "PullRequestReviewGuides"],
        [62, "ThreadFailureLookupIndex"],
        [63, "DropUnusedV1Projections"],
        [64, "CanonicalizeThreadPullRequestLinks"],
        [65, "CodexUsageNativeTurnIndex"],
        [66, "RepairClientSettlementTimestamps"],
        [67, "WebhookDedupe"],
        [68, "ShellStopRequestIndex"],
        [69, "ThreadMessageSearch"],
        [70, "PeerLinks"],
        [71, "PeerLinkFence"],
        [72, "WaitingLinkRequestIndex"],
        [73, "ProjectWorkspaceConfiguration"],
        [74, "WorkspaceRevisions"],
        [75, "WorkspacePreparation"],
        [76, "WorkspaceRestoreJournal"],
        [77, "WorkspaceCleanupJournal"],
        [78, "ManagedWorktreeSnapshots"],
        [79, "SkillCatalog"],
        [80, "ActiveTurnItemIndexes"],
        [81, "ExcludeAttachmentPlaceholdersFromSearch"],
        [82, "SubagentDeliveryState"],
        [83, "ProjectionProjectsPinArchive"],
        [84, "RepairBooleanSettledOverride"],
        [85, "DropOrchestrationEventCorrelationIndex"],
        [86, "DelegatedRecoveryIndexes"],
        [87, "Wechat"],
        [88, "ScheduledTaskThreadMode"],
        [89, "WorkItems"],
        [90, "WorkItemCallerLimits"],
        [91, "WechatDeliveryRequests"],
        [92, "ProjectionMessageSearchText"],
        [93, "TurnItemConversationIndex"],
        [94, "CommandReadIndexes"],
        [95, "LastExecutedRunIndex"],
        [96, "TurnItemCounts"],
        [97, "QueuedTurnInputIndex"],
        [98, "ProjectionProjectsCustomTitle"],
        [99, "TurnItemTypeStatusIndex"],
        [100, "ShellThreadReadIndexes"],
        [101, "WorkItemDeliveryActions"],
        [102, "AuthConnectDevices"],
        [103, "AuthConnectDeniedRequests"],
        [104, "QueuedTurnInputIndexJsonValid"],
        [105, "ProviderTurnAttemptIndex"],
        [106, "TurnItemMessageOrdinalIndex"],
        [107, "AuthSessionProofKeyIndex"],
        [108, "TurnItemInlineWorkOutput"],
        [109, "RepairStaleTitleRegeneration"],
        [110, "IssueTrackerBindings"],
        [111, "ActiveShellIndexIndexes"],
        [112, "BackgroundRecoveryIndexes"],
        [113, "TurnStartReadIndexes"],
        [114, "DelegatedTaskReadIndexes"],
        [115, "ThreadItemCounts"],
        [116, "UsageOutputThroughputIndex"],
        [117, "IssueTrackerAdditionalScopes"],
        [118, "ProjectionProjectsTrackedFolders"],
        [119, "TaskFolders"],
        [120, "WorkItemCandidateRecencyIndexes"],
        [121, "WorktreePathKeyIndex"],
        [122, "DeferredSlashCommandIndex"],
        [123, "AgentFeedback"],
        [124, "IssueTrackerAccounts"],
        [125, "Workflows"],
        [126, "RemoveAgentFeedback"],
        [127, "ConnectNoiseApproval"],
        [128, "PeerNoisePin"],
        [129, "SupersededRunAttemptIndex"],
        [130, "LayoutCommandApprovals"],
        [131, "WorkflowSkippedRuns"],
        [132, "WorkflowRunIndexes"],
        [133, "WorkflowRunTags"],
        [134, "ForkHistoryMembership"],
        [135, "WorkflowMailSender"],
        [136, "WorkflowPools"],
        [137, "WorkflowRunSubject"],
        [138, "ProjectNotes"],
        [139, "PeerLinkReachabilityErrors"],
        [140, "EffectOutboxPruneIndex"],
        [141, "WorkflowOpenedRunReceipts"],
        [142, "WorkflowRunTagIndex"],
        [143, "PullRequestThreadIndex"],
        [144, "WorkflowRunReferenceLookup"],
        [145, "ScheduledTaskPendingOutcome"],
        [146, "LimitRecoveryWakeIndex"],
        [147, "SkillJobs"],
        [148, "ScheduledRunPromptIndex"],
        [149, "RunRestartContinuationIndex"],
        [150, "PendingSettleScripts"],
        [151, "CleanMessageSearchIndex"],
        [152, "WorkflowRunResultPreviews"],
        [153, "DropCommandReceiptSequenceIndex"],
        [154, "StripStoredToolOutputImageBytes"],
        [155, "SubagentOwedDeliveryIndex"],
        [156, "ScheduledTaskGateScript"],
        [157, "RefreshLinkLabelSearchText"],
        [158, "DropUnusedNodeAndTurnItemIndexes"],
        [159, "MeituanExternalStatusCache"],
        [160, "EffectClaimIndex"],
        [161, "ActiveShellIndexDelegatedFrom"],
        [162, "TurnItemFoldPlanningIndexes"],
        [163, "LimitRecoveryWakeIndex"],
        [164, "PendingHandoffIndex"],
        [165, "ThreadWorktreeLookupIndex"],
        [166, "IssueThreadIndex"],
        [167, "SubagentResultTransferIndex"],
        [168, "WorkflowStepThreadIndex"],
        [169, "ScheduledTaskSendMode"],
        [170, "WorkspaceCheckoutRootAndDeliveryIndexes"],
        [171, "EventPromptSequenceIndex"],
        [172, "SshEnvironmentsAndBridge"],
        [173, "ThreadMessageCjkSearch"],
        [174, "TimelineHistoryReadIndexes"],
        [175, "TurnPlanningIndexes"],
        [176, "LiveWindowReadIndexes"],
        [177, "TaskFolderBaseBranch"],
        [178, "DeletedThreadWorktreeIndex"],
        [179, "PullRequestWatchCandidateIndex"],
        [180, "RemoteResultIndex"],
        [181, "ActiveThreadGroupIndex"],
        [182, "WebhookTaskDueIndex"],
        [183, "GuestShareLookupIndex"],
        [184, "RunUpdatedEventIndex"],
        [185, "WorkflowRunsByWorkflowIndex"],
        [186, "WorkflowExpiryIndexes"],
        [187, "WorkflowRunningStepIndex"],
        [188, "FreshContextRunIndex"],
        [189, "WorkflowRunsParentWaitIndex"],
        [190, "LiveRunForkIndex"],
        [191, "LegacyCommandReceiptsIndex"],
        [192, "ProviderThreadNativeIdIndex"],
        [193, "PendingMergeBackTransferIndex"],
        [194, "RemoteDelegatedTaskIndex"],
        [195, "DeletedThreadIndex"],
        [196, "RunProviderInstanceIndex"],
        [197, "WorkflowStepThreadIndexes"],
      ]);
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_master
          WHERE type = 'index' AND name = 'orchestration_v2_projection_provider_turns_completed_at_idx'`,
        [{ name: "orchestration_v2_projection_provider_turns_completed_at_idx" }],
      );
      assert.deepStrictEqual(yield* sql`SELECT * FROM orchestration_v2_legacy_imports`, imports);
      const history = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        history.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT created_at FROM effect_sql_migrations WHERE migration_id = 55`,
        [{ created_at: "2026-09-15 00:00:00" }],
      );
      yield* sql`
        INSERT INTO pull_request_files_viewed
          (provider, host, repository, number, viewer, path, revision, viewed_at)
        VALUES ('github', 'github.com', 'owner/repo', 1, 'viewer', 'file.ts', 'revision', '2026-09-17')
      `;
      assert.strictEqual((yield* sql`SELECT * FROM pull_request_files_viewed`).length, 1);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([false, true])(
    "upgrades preview migration 54 with index cleanup %s",
    (withIndexes) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 52 });
        yield* Migrator.make({})({
          loader: Migrator.fromRecord({
            "53_PullRequestFilesViewed": PullRequestFilesViewed,
            "54_OrchestrationV2": OrchestrationV2,
            ...(withIndexes
              ? { "55_RemoveRedundantProjectionIndexes": RemoveRedundantProjectionIndexes }
              : {}),
          }),
        });
        yield* runMigrations();
        assert.deepStrictEqual(yield* runMigrations(), []);
        const history = yield* sql<{
          readonly migration_id: number;
          readonly name: string;
        }>`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`;
        assert.deepStrictEqual(
          history.map((row) => [row.migration_id, row.name] as const),
          migrationManifest,
        );
        const columns = yield* sql<{
          readonly name: string;
        }>`PRAGMA table_info(projection_threads)`;
        assert.ok(columns.some((column) => column.name === "auto_settle_disabled_at"));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rolls back schema and ledger together on failure and can retry", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreview;
      yield* sql`
        CREATE TRIGGER fail_preview_upgrade BEFORE INSERT ON effect_sql_migrations
        WHEN NEW.name = 'PullRequestFilesViewed'
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END
      `;
      assert.ok(Exit.isFailure(yield* Effect.exit(runMigrations())));
      assert.deepStrictEqual(
        yield* sql`SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 53`,
        [{ migration_id: 53, name: "OrchestrationV2" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'pull_request_files_viewed'`,
        [],
      );
      assert.strictEqual((yield* sql`SELECT * FROM orchestration_v2_legacy_imports`).length, 1);
      yield* sql`DROP TRIGGER fail_preview_upgrade`;
      assert.deepStrictEqual(yield* runMigrations(), [
        [53, "PullRequestFilesViewed"],
        [54, "ProjectionThreadsAutoSettleDisabledAt"],
        [56, "RemoveRedundantProjectionIndexes"],
        [57, "ScheduledTaskWebhooks"],
        [58, "WebhookRelayDeliveries"],
        [59, "McpAppModelContext"],
        [60, "ThreadSnapshotWindowIndexes"],
        [61, "PullRequestReviewGuides"],
        [62, "ThreadFailureLookupIndex"],
        [63, "DropUnusedV1Projections"],
        [64, "CanonicalizeThreadPullRequestLinks"],
        [65, "CodexUsageNativeTurnIndex"],
        [66, "RepairClientSettlementTimestamps"],
        [67, "WebhookDedupe"],
        [68, "ShellStopRequestIndex"],
        [69, "ThreadMessageSearch"],
        [70, "PeerLinks"],
        [71, "PeerLinkFence"],
        [72, "WaitingLinkRequestIndex"],
        [73, "ProjectWorkspaceConfiguration"],
        [74, "WorkspaceRevisions"],
        [75, "WorkspacePreparation"],
        [76, "WorkspaceRestoreJournal"],
        [77, "WorkspaceCleanupJournal"],
        [78, "ManagedWorktreeSnapshots"],
        [79, "SkillCatalog"],
        [80, "ActiveTurnItemIndexes"],
        [81, "ExcludeAttachmentPlaceholdersFromSearch"],
        [82, "SubagentDeliveryState"],
        [83, "ProjectionProjectsPinArchive"],
        [84, "RepairBooleanSettledOverride"],
        [85, "DropOrchestrationEventCorrelationIndex"],
        [86, "DelegatedRecoveryIndexes"],
        [87, "Wechat"],
        [88, "ScheduledTaskThreadMode"],
        [89, "WorkItems"],
        [90, "WorkItemCallerLimits"],
        [91, "WechatDeliveryRequests"],
        [92, "ProjectionMessageSearchText"],
        [93, "TurnItemConversationIndex"],
        [94, "CommandReadIndexes"],
        [95, "LastExecutedRunIndex"],
        [96, "TurnItemCounts"],
        [97, "QueuedTurnInputIndex"],
        [98, "ProjectionProjectsCustomTitle"],
        [99, "TurnItemTypeStatusIndex"],
        [100, "ShellThreadReadIndexes"],
        [101, "WorkItemDeliveryActions"],
        [102, "AuthConnectDevices"],
        [103, "AuthConnectDeniedRequests"],
        [104, "QueuedTurnInputIndexJsonValid"],
        [105, "ProviderTurnAttemptIndex"],
        [106, "TurnItemMessageOrdinalIndex"],
        [107, "AuthSessionProofKeyIndex"],
        [108, "TurnItemInlineWorkOutput"],
        [109, "RepairStaleTitleRegeneration"],
        [110, "IssueTrackerBindings"],
        [111, "ActiveShellIndexIndexes"],
        [112, "BackgroundRecoveryIndexes"],
        [113, "TurnStartReadIndexes"],
        [114, "DelegatedTaskReadIndexes"],
        [115, "ThreadItemCounts"],
        [116, "UsageOutputThroughputIndex"],
        [117, "IssueTrackerAdditionalScopes"],
        [118, "ProjectionProjectsTrackedFolders"],
        [119, "TaskFolders"],
        [120, "WorkItemCandidateRecencyIndexes"],
        [121, "WorktreePathKeyIndex"],
        [122, "DeferredSlashCommandIndex"],
        [123, "AgentFeedback"],
        [124, "IssueTrackerAccounts"],
        [125, "Workflows"],
        [126, "RemoveAgentFeedback"],
        [127, "ConnectNoiseApproval"],
        [128, "PeerNoisePin"],
        [129, "SupersededRunAttemptIndex"],
        [130, "LayoutCommandApprovals"],
        [131, "WorkflowSkippedRuns"],
        [132, "WorkflowRunIndexes"],
        [133, "WorkflowRunTags"],
        [134, "ForkHistoryMembership"],
        [135, "WorkflowMailSender"],
        [136, "WorkflowPools"],
        [137, "WorkflowRunSubject"],
        [138, "ProjectNotes"],
        [139, "PeerLinkReachabilityErrors"],
        [140, "EffectOutboxPruneIndex"],
        [141, "WorkflowOpenedRunReceipts"],
        [142, "WorkflowRunTagIndex"],
        [143, "PullRequestThreadIndex"],
        [144, "WorkflowRunReferenceLookup"],
        [145, "ScheduledTaskPendingOutcome"],
        [146, "LimitRecoveryWakeIndex"],
        [147, "SkillJobs"],
        [148, "ScheduledRunPromptIndex"],
        [149, "RunRestartContinuationIndex"],
        [150, "PendingSettleScripts"],
        [151, "CleanMessageSearchIndex"],
        [152, "WorkflowRunResultPreviews"],
        [153, "DropCommandReceiptSequenceIndex"],
        [154, "StripStoredToolOutputImageBytes"],
        [155, "SubagentOwedDeliveryIndex"],
        [156, "ScheduledTaskGateScript"],
        [157, "RefreshLinkLabelSearchText"],
        [158, "DropUnusedNodeAndTurnItemIndexes"],
        [159, "MeituanExternalStatusCache"],
        [160, "EffectClaimIndex"],
        [161, "ActiveShellIndexDelegatedFrom"],
        [162, "TurnItemFoldPlanningIndexes"],
        [163, "LimitRecoveryWakeIndex"],
        [164, "PendingHandoffIndex"],
        [165, "ThreadWorktreeLookupIndex"],
        [166, "IssueThreadIndex"],
        [167, "SubagentResultTransferIndex"],
        [168, "WorkflowStepThreadIndex"],
        [169, "ScheduledTaskSendMode"],
        [170, "WorkspaceCheckoutRootAndDeliveryIndexes"],
        [171, "EventPromptSequenceIndex"],
        [172, "SshEnvironmentsAndBridge"],
        [173, "ThreadMessageCjkSearch"],
        [174, "TimelineHistoryReadIndexes"],
        [175, "TurnPlanningIndexes"],
        [176, "LiveWindowReadIndexes"],
        [177, "TaskFolderBaseBranch"],
        [178, "DeletedThreadWorktreeIndex"],
        [179, "PullRequestWatchCandidateIndex"],
        [180, "RemoteResultIndex"],
        [181, "ActiveThreadGroupIndex"],
        [182, "WebhookTaskDueIndex"],
        [183, "GuestShareLookupIndex"],
        [184, "RunUpdatedEventIndex"],
        [185, "WorkflowRunsByWorkflowIndex"],
        [186, "WorkflowExpiryIndexes"],
        [187, "WorkflowRunningStepIndex"],
        [188, "FreshContextRunIndex"],
        [189, "WorkflowRunsParentWaitIndex"],
        [190, "LiveRunForkIndex"],
        [191, "LegacyCommandReceiptsIndex"],
        [192, "ProviderThreadNativeIdIndex"],
        [193, "PendingMergeBackTransferIndex"],
        [194, "RemoteDelegatedTaskIndex"],
        [195, "DeletedThreadIndex"],
        [196, "RunProviderInstanceIndex"],
        [197, "WorkflowStepThreadIndexes"],
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses unexpected later migrations without modifying their history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreview;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (54, 'UnknownFork')`;
      const history = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
      assert.ok(Exit.isFailure(yield* Effect.exit(runMigrations())));
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
        history,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
