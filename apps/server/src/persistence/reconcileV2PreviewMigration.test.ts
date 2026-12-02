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
        [73, "ActiveTurnItemIndexes"],
        [74, "ExcludeAttachmentPlaceholdersFromSearch"],
        [75, "SubagentDeliveryState"],
        [76, "ProjectionProjectsPinArchive"],
        [77, "RepairBooleanSettledOverride"],
        [78, "DropOrchestrationEventCorrelationIndex"],
        [79, "DelegatedRecoveryIndexes"],
        [80, "ScheduledTaskThreadMode"],
        [81, "ProjectionMessageSearchText"],
        [82, "TurnItemConversationIndex"],
        [83, "CommandReadIndexes"],
        [84, "LastExecutedRunIndex"],
        [85, "TurnItemCounts"],
        [86, "QueuedTurnInputIndex"],
        [87, "ProjectionProjectsCustomTitle"],
        [88, "TurnItemTypeStatusIndex"],
        [89, "ShellThreadReadIndexes"],
        [90, "AuthConnectDevices"],
        [91, "AuthConnectDeniedRequests"],
        [92, "QueuedTurnInputIndexJsonValid"],
        [93, "ProviderTurnAttemptIndex"],
        [94, "TurnItemMessageOrdinalIndex"],
        [95, "TurnItemInlineWorkOutput"],
        [96, "RepairStaleTitleRegeneration"],
        [97, "IssueTrackerBindings"],
        [98, "ActiveShellIndexIndexes"],
        [99, "BackgroundRecoveryIndexes"],
        [100, "TurnStartReadIndexes"],
        [101, "DelegatedTaskReadIndexes"],
        [102, "ThreadItemCounts"],
        [103, "IssueTrackerAdditionalScopes"],
        [104, "ProjectionProjectsTrackedFolders"],
        [105, "TaskFolders"],
        [106, "WorktreePathKeyIndex"],
        [107, "DeferredSlashCommandIndex"],
        [108, "AgentFeedback"],
        [109, "IssueTrackerAccounts"],
        [110, "Workflows"],
        [111, "SupersededRunAttemptIndex"],
        [112, "LayoutCommandApprovals"],
        [113, "WorkflowSkippedRuns"],
        [114, "WorkflowRunIndexes"],
        [115, "WorkflowRunTags"],
        [116, "ForkHistoryMembership"],
        [117, "WorkflowMailSender"],
        [118, "WorkflowPools"],
        [119, "WorkflowRunSubject"],
        [120, "PeerLinkReachabilityErrors"],
        [121, "QuickReplies"],
        [122, "WorkflowOpenedRunReceipts"],
        [123, "ScheduledTaskPendingOutcome"],
        [124, "DropCommandReceiptSequenceIndex"],
        [125, "StripStoredToolOutputImageBytes"],
        [126, "RefreshLinkLabelSearchText"],
        [127, "ScheduledTaskGateScript"],
        [128, "DropUnusedNodeAndTurnItemIndexes"],
        [129, "EffectClaimIndex"],
        [130, "ActiveShellIndexDelegatedFrom"],
        [131, "TurnItemFoldPlanningIndexes"],
        [132, "LimitRecoveryWakeIndex"],
        [133, "ThreadWorktreeLookupIndex"],
        [134, "IssueThreadIndex"],
        [135, "SubagentResultTransferIndex"],
        [136, "EffectOutboxPruneIndex"],
        [137, "WorkflowStepThreadIndex"],
        [138, "WebhookTaskDueIndex"],
        [139, "GuestShareLookupIndex"],
        [140, "WorkflowRunsByWorkflowIndex"],
        [141, "WorkflowExpiryIndexes"],
        [142, "WorkflowRunningStepIndex"],
        [143, "FreshContextRunIndex"],
        [144, "WorkflowRunsParentWaitIndex"],
        [145, "LiveRunForkIndex"],
        [146, "ProjectSettledThreadsIndex"],
        [147, "TimelineHistoryReadIndexes"],
        [148, "LegacyCommandReceiptsIndex"],
        [149, "ProviderThreadNativeIdIndex"],
        [150, "ScheduledTaskSendMode"],
        [151, "ThreadMessageCjkSearch"],
        [152, "ProjectionProjectsCreatedAsNewProject"],
        [153, "WorkflowStepMessage"],
        [154, "ProviderTurnUsageIndex"],
        [155, "PendingMergeBackTransferIndex"],
        [156, "RemoteDelegatedTaskIndex"],
        [157, "LiveWindowReadIndexes"],
        [158, "TaskFolderBaseBranch"],
        [159, "DeletedThreadWorktreeIndex"],
        [160, "PullRequestWatchCandidateIndex"],
        [161, "RemoteResultIndex"],
        [162, "DeletedThreadIndex"],
        [163, "WorkflowStepThreadIndexes"],
        [164, "ContextHandoffWindowIndex"],
        [165, "RunRestartContinuationIndex"],
        [166, "RefreshEscapeSearchText"],
        [167, "DeletedThreadCleanupClaims"],
        [168, "LatestAuthoredMessageIndex"],
        [169, "FewerEventIndexWrites"],
        [170, "ScheduledTaskCreatedFrom"],
        [171, "WorkflowRunReferenceLookup"],
      ]);
      assert.deepStrictEqual(yield* runMigrations(), []);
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
        [73, "ActiveTurnItemIndexes"],
        [74, "ExcludeAttachmentPlaceholdersFromSearch"],
        [75, "SubagentDeliveryState"],
        [76, "ProjectionProjectsPinArchive"],
        [77, "RepairBooleanSettledOverride"],
        [78, "DropOrchestrationEventCorrelationIndex"],
        [79, "DelegatedRecoveryIndexes"],
        [80, "ScheduledTaskThreadMode"],
        [81, "ProjectionMessageSearchText"],
        [82, "TurnItemConversationIndex"],
        [83, "CommandReadIndexes"],
        [84, "LastExecutedRunIndex"],
        [85, "TurnItemCounts"],
        [86, "QueuedTurnInputIndex"],
        [87, "ProjectionProjectsCustomTitle"],
        [88, "TurnItemTypeStatusIndex"],
        [89, "ShellThreadReadIndexes"],
        [90, "AuthConnectDevices"],
        [91, "AuthConnectDeniedRequests"],
        [92, "QueuedTurnInputIndexJsonValid"],
        [93, "ProviderTurnAttemptIndex"],
        [94, "TurnItemMessageOrdinalIndex"],
        [95, "TurnItemInlineWorkOutput"],
        [96, "RepairStaleTitleRegeneration"],
        [97, "IssueTrackerBindings"],
        [98, "ActiveShellIndexIndexes"],
        [99, "BackgroundRecoveryIndexes"],
        [100, "TurnStartReadIndexes"],
        [101, "DelegatedTaskReadIndexes"],
        [102, "ThreadItemCounts"],
        [103, "IssueTrackerAdditionalScopes"],
        [104, "ProjectionProjectsTrackedFolders"],
        [105, "TaskFolders"],
        [106, "WorktreePathKeyIndex"],
        [107, "DeferredSlashCommandIndex"],
        [108, "AgentFeedback"],
        [109, "IssueTrackerAccounts"],
        [110, "Workflows"],
        [111, "SupersededRunAttemptIndex"],
        [112, "LayoutCommandApprovals"],
        [113, "WorkflowSkippedRuns"],
        [114, "WorkflowRunIndexes"],
        [115, "WorkflowRunTags"],
        [116, "ForkHistoryMembership"],
        [117, "WorkflowMailSender"],
        [118, "WorkflowPools"],
        [119, "WorkflowRunSubject"],
        [120, "PeerLinkReachabilityErrors"],
        [121, "QuickReplies"],
        [122, "WorkflowOpenedRunReceipts"],
        [123, "ScheduledTaskPendingOutcome"],
        [124, "DropCommandReceiptSequenceIndex"],
        [125, "StripStoredToolOutputImageBytes"],
        [126, "RefreshLinkLabelSearchText"],
        [127, "ScheduledTaskGateScript"],
        [128, "DropUnusedNodeAndTurnItemIndexes"],
        [129, "EffectClaimIndex"],
        [130, "ActiveShellIndexDelegatedFrom"],
        [131, "TurnItemFoldPlanningIndexes"],
        [132, "LimitRecoveryWakeIndex"],
        [133, "ThreadWorktreeLookupIndex"],
        [134, "IssueThreadIndex"],
        [135, "SubagentResultTransferIndex"],
        [136, "EffectOutboxPruneIndex"],
        [137, "WorkflowStepThreadIndex"],
        [138, "WebhookTaskDueIndex"],
        [139, "GuestShareLookupIndex"],
        [140, "WorkflowRunsByWorkflowIndex"],
        [141, "WorkflowExpiryIndexes"],
        [142, "WorkflowRunningStepIndex"],
        [143, "FreshContextRunIndex"],
        [144, "WorkflowRunsParentWaitIndex"],
        [145, "LiveRunForkIndex"],
        [146, "ProjectSettledThreadsIndex"],
        [147, "TimelineHistoryReadIndexes"],
        [148, "LegacyCommandReceiptsIndex"],
        [149, "ProviderThreadNativeIdIndex"],
        [150, "ScheduledTaskSendMode"],
        [151, "ThreadMessageCjkSearch"],
        [152, "ProjectionProjectsCreatedAsNewProject"],
        [153, "WorkflowStepMessage"],
        [154, "ProviderTurnUsageIndex"],
        [155, "PendingMergeBackTransferIndex"],
        [156, "RemoteDelegatedTaskIndex"],
        [157, "LiveWindowReadIndexes"],
        [158, "TaskFolderBaseBranch"],
        [159, "DeletedThreadWorktreeIndex"],
        [160, "PullRequestWatchCandidateIndex"],
        [161, "RemoteResultIndex"],
        [162, "DeletedThreadIndex"],
        [163, "WorkflowStepThreadIndexes"],
        [164, "ContextHandoffWindowIndex"],
        [165, "RunRestartContinuationIndex"],
        [166, "RefreshEscapeSearchText"],
        [167, "DeletedThreadCleanupClaims"],
        [168, "LatestAuthoredMessageIndex"],
        [169, "FewerEventIndexWrites"],
        [170, "ScheduledTaskCreatedFrom"],
        [171, "WorkflowRunReferenceLookup"],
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
