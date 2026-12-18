import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { DEFERRED_COMMAND_MESSAGE_CONDITION } from "../orchestration-v2/deferredCommandMessage.ts";

import { federationManifest } from "./FederationMigrations.ts";
import { checkMigrationHistory, migrationManifest, runMigrations } from "./Migrations.ts";
import PullRequestFilesViewed from "./Migrations/053_PullRequestFilesViewed.ts";
import RemoveRedundantProjectionIndexes from "./Migrations/056_RemoveRedundantProjectionIndexes.ts";
import OrchestrationV2 from "./Migrations/055_OrchestrationV2.ts";
import ShellStopRequestIndex from "./Migrations/078_ShellStopRequestIndex.ts";

const upstreamHistory = [
  ...migrationManifest.filter(([id]) => id < 68).map(([id, name]) => ({ id, name })),
  ...[
    "ShellStopRequestIndex",
    "ThreadMessageSearch",
    "PeerLinks",
    "PeerLinkFence",
    "WaitingLinkRequestIndex",
    "ActiveTurnItemIndexes",
    "ExcludeAttachmentPlaceholdersFromSearch",
    "SubagentDeliveryState",
    "ProjectionProjectsPinArchive",
    "RepairBooleanSettledOverride",
    "DropOrchestrationEventCorrelationIndex",
    "DelegatedRecoveryIndexes",
    "ScheduledTaskThreadMode",
    "ProjectionMessageSearchText",
    "TurnItemConversationIndex",
    "CommandReadIndexes",
    "LastExecutedRunIndex",
    "TurnItemCounts",
    "QueuedTurnInputIndex",
    "ProjectionProjectsCustomTitle",
    "TurnItemTypeStatusIndex",
    "ShellThreadReadIndexes",
    "AuthConnectDevices",
    "AuthConnectDeniedRequests",
    "QueuedTurnInputIndexJsonValid",
    "ProviderTurnAttemptIndex",
    "TurnItemMessageOrdinalIndex",
    "TurnItemInlineWorkOutput",
    "RepairStaleTitleRegeneration",
    "IssueTrackerBindings",
    "ActiveShellIndexIndexes",
    "BackgroundRecoveryIndexes",
    "TurnStartReadIndexes",
    "DelegatedTaskReadIndexes",
    "ThreadItemCounts",
    "IssueTrackerAdditionalScopes",
    "ProjectionProjectsTrackedFolders",
    "TaskFolders",
    "WorktreePathKeyIndex",
    "DeferredSlashCommandIndex",
    "AgentFeedback",
    "IssueTrackerAccounts",
    "Workflows",
    "SupersededRunAttemptIndex",
    "LayoutCommandApprovals",
    "WorkflowSkippedRuns",
    "WorkflowRunIndexes",
    "WorkflowRunTags",
    "ForkHistoryMembership",
    "WorkflowMailSender",
    "WorkflowPools",
    "WorkflowRunSubject",
    "PeerLinkReachabilityErrors",
    "AgentFeedbackErrorCode",
    "WorkflowOpenedRunReceipts",
    "WorkflowRunTagIndex",
    "PullRequestThreadIndex",
    "WorkflowRunReferenceLookup",
    "ScheduledTaskPendingOutcome",
    "ScheduledRunPromptIndex",
    "RunRestartContinuationIndex",
    "PendingSettleScripts",
    "CleanMessageSearchIndex",
    "WorkflowRunResultPreviews",
    "DropCommandReceiptSequenceIndex",
    "StripStoredToolOutputImageBytes",
    "RefreshLinkLabelSearchText",
    "ScheduledTaskGateScript",
    "DropUnusedNodeAndTurnItemIndexes",
    "EffectClaimIndex",
    "ActiveShellIndexDelegatedFrom",
    "TurnItemFoldPlanningIndexes",
    "LimitRecoveryWakeIndex",
    "PendingHandoffIndex",
    "ThreadWorktreeLookupIndex",
    "IssueThreadIndex",
    "ScheduledTaskSendMode",
    "SubagentResultTransferIndex",
    "EffectOutboxPruneIndex",
    "WorkflowStepThreadIndex",
    "HomeWidgets",
    "HomeWidgetInlineWorkOutput",
  ].map((name, index) => ({ id: 68 + index, name })),
];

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
        [68, "ProjectKnowledge"],
        [69, "ProjectKnowledgeDeliveries"],
        [70, "ProjectKnowledgeHistory"],
        [71, "ProjectCodeFileHistory"],
        [72, "ProjectKnowledgeAssistedRuns"],
        [73, "ConversationSummaries"],
        [74, "ProjectKnowledgeSearchReceiptExpiry"],
        [75, "ProjectLoomTimeIndexes"],
        [76, "ProjectCodeFileHistoryPages"],
        [77, "ProjectLoomBoundedReads"],
        [78, "ShellStopRequestIndex"],
        [79, "ThreadMessageSearch"],
        [80, "ProjectIntelligenceAndCrossEnvironment"],
        [81, "ProjectKnowledgeMessageDeliveries"],
        [82, "ActiveTurnItemIndexes"],
        [83, "ExcludeAttachmentPlaceholdersFromSearch"],
        [84, "SubagentDeliveryState"],
        [85, "ProjectionProjectsPinArchive"],
        [86, "RepairBooleanSettledOverride"],
        [87, "DropOrchestrationEventCorrelationIndex"],
        [88, "ModelEvaluations"],
        [89, "DelegatedRecoveryIndexes"],
        [90, "ScheduledTaskThreadMode"],
        [91, "DropProjectLoomIndexes"],
        [92, "ProjectKnowledgeSavedLifecycle"],
        [93, "ProjectKnowledgeLearningQueue"],
        [94, "ConversationSummaryPosition"],
        [95, "RetireInferenceRouteInstances"],
        [96, "ProjectKnowledgeViews"],
        [97, "RepairSerializedModelSelectionOptions"],
        [98, "ProjectionMessageSearchText"],
        [99, "TurnItemConversationIndex"],
        [100, "CommandReadIndexes"],
        [101, "LastExecutedRunIndex"],
        [102, "TurnItemCounts"],
        [103, "QueuedTurnInputIndex"],
        [104, "ProjectionProjectsCustomTitle"],
        [105, "TurnItemTypeStatusIndex"],
        [106, "ShellThreadReadIndexes"],
        [107, "AuthConnectDevices"],
        [108, "AuthConnectDeniedRequests"],
        [109, "QueuedTurnInputIndexJsonValid"],
        [110, "ProviderTurnAttemptIndex"],
        [111, "TurnItemMessageOrdinalIndex"],
        [112, "TurnItemInlineWorkOutput"],
        [113, "RepairSubagentGroups"],
        [114, "ProjectKnowledgeRecallIndex"],
        [115, "ProjectKnowledgeFactVerdict"],
        [116, "ConversationSummarySearch"],
        [117, "ToolOutputSearch"],
        [118, "RepairStaleTitleRegeneration"],
        [119, "IssueTrackerBindings"],
        [120, "ActiveShellIndexIndexes"],
        [121, "ProjectMemoryCuration"],
        [122, "BackgroundRecoveryIndexes"],
        [123, "TurnStartReadIndexes"],
        [124, "DelegatedTaskReadIndexes"],
        [125, "ThreadItemCounts"],
        [126, "IssueTrackerAdditionalScopes"],
        [127, "ProjectionProjectsTrackedFolders"],
        [128, "TaskFolders"],
        [129, "WorktreePathKeyIndex"],
        [130, "DeferredSlashCommandIndex"],
        [131, "AgentFeedback"],
        [132, "IssueTrackerAccounts"],
        [133, "Workflows"],
        [134, "SupersededRunAttemptIndex"],
        [135, "LayoutCommandApprovals"],
        [136, "WorkflowSkippedRuns"],
        [137, "WorkflowRunIndexes"],
        [138, "WorkflowRunTags"],
        [139, "ForkHistoryMembership"],
        [140, "WorkflowMailSender"],
        [141, "WorkflowPools"],
        [142, "WorkflowRunSubject"],
        [143, "PeerLinkReachabilityErrors"],
        [144, "AgentFeedbackErrorCode"],
        [145, "WorkflowOpenedRunReceipts"],
        [146, "WorkflowRunTagIndex"],
        [147, "PullRequestThreadIndex"],
        [148, "WorkflowRunReferenceLookup"],
        [149, "ScheduledTaskPendingOutcome"],
        [150, "ScheduledRunPromptIndex"],
        [151, "RunRestartContinuationIndex"],
        [152, "PendingSettleScripts"],
        [153, "CleanMessageSearchIndex"],
        [154, "WorkflowRunResultPreviews"],
        [155, "DropCommandReceiptSequenceIndex"],
        [156, "StripStoredToolOutputImageBytes"],
        [157, "RemoveGroupConversations"],
        [158, "RefreshLinkLabelSearchText"],
        [159, "ScheduledTaskGateScript"],
        [160, "DropUnusedNodeAndTurnItemIndexes"],
        [161, "EffectClaimIndex"],
        [162, "ActiveShellIndexDelegatedFrom"],
        [163, "TurnItemFoldPlanningIndexes"],
        [164, "LimitRecoveryWakeIndex"],
        [165, "PendingHandoffIndex"],
        [166, "ThreadWorktreeLookupIndex"],
        [167, "IssueThreadIndex"],
        [168, "ScheduledTaskSendMode"],
        [169, "SubagentResultTransferIndex"],
        [170, "EffectOutboxPruneIndex"],
        [171, "WorkflowStepThreadIndex"],
        [172, "HomeWidgets"],
        [173, "HomeWidgetInlineWorkOutput"],
        ...federationManifest,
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
        [68, "ProjectKnowledge"],
        [69, "ProjectKnowledgeDeliveries"],
        [70, "ProjectKnowledgeHistory"],
        [71, "ProjectCodeFileHistory"],
        [72, "ProjectKnowledgeAssistedRuns"],
        [73, "ConversationSummaries"],
        [74, "ProjectKnowledgeSearchReceiptExpiry"],
        [75, "ProjectLoomTimeIndexes"],
        [76, "ProjectCodeFileHistoryPages"],
        [77, "ProjectLoomBoundedReads"],
        [78, "ShellStopRequestIndex"],
        [79, "ThreadMessageSearch"],
        [80, "ProjectIntelligenceAndCrossEnvironment"],
        [81, "ProjectKnowledgeMessageDeliveries"],
        [82, "ActiveTurnItemIndexes"],
        [83, "ExcludeAttachmentPlaceholdersFromSearch"],
        [84, "SubagentDeliveryState"],
        [85, "ProjectionProjectsPinArchive"],
        [86, "RepairBooleanSettledOverride"],
        [87, "DropOrchestrationEventCorrelationIndex"],
        [88, "ModelEvaluations"],
        [89, "DelegatedRecoveryIndexes"],
        [90, "ScheduledTaskThreadMode"],
        [91, "DropProjectLoomIndexes"],
        [92, "ProjectKnowledgeSavedLifecycle"],
        [93, "ProjectKnowledgeLearningQueue"],
        [94, "ConversationSummaryPosition"],
        [95, "RetireInferenceRouteInstances"],
        [96, "ProjectKnowledgeViews"],
        [97, "RepairSerializedModelSelectionOptions"],
        [98, "ProjectionMessageSearchText"],
        [99, "TurnItemConversationIndex"],
        [100, "CommandReadIndexes"],
        [101, "LastExecutedRunIndex"],
        [102, "TurnItemCounts"],
        [103, "QueuedTurnInputIndex"],
        [104, "ProjectionProjectsCustomTitle"],
        [105, "TurnItemTypeStatusIndex"],
        [106, "ShellThreadReadIndexes"],
        [107, "AuthConnectDevices"],
        [108, "AuthConnectDeniedRequests"],
        [109, "QueuedTurnInputIndexJsonValid"],
        [110, "ProviderTurnAttemptIndex"],
        [111, "TurnItemMessageOrdinalIndex"],
        [112, "TurnItemInlineWorkOutput"],
        [113, "RepairSubagentGroups"],
        [114, "ProjectKnowledgeRecallIndex"],
        [115, "ProjectKnowledgeFactVerdict"],
        [116, "ConversationSummarySearch"],
        [117, "ToolOutputSearch"],
        [118, "RepairStaleTitleRegeneration"],
        [119, "IssueTrackerBindings"],
        [120, "ActiveShellIndexIndexes"],
        [121, "ProjectMemoryCuration"],
        [122, "BackgroundRecoveryIndexes"],
        [123, "TurnStartReadIndexes"],
        [124, "DelegatedTaskReadIndexes"],
        [125, "ThreadItemCounts"],
        [126, "IssueTrackerAdditionalScopes"],
        [127, "ProjectionProjectsTrackedFolders"],
        [128, "TaskFolders"],
        [129, "WorktreePathKeyIndex"],
        [130, "DeferredSlashCommandIndex"],
        [131, "AgentFeedback"],
        [132, "IssueTrackerAccounts"],
        [133, "Workflows"],
        [134, "SupersededRunAttemptIndex"],
        [135, "LayoutCommandApprovals"],
        [136, "WorkflowSkippedRuns"],
        [137, "WorkflowRunIndexes"],
        [138, "WorkflowRunTags"],
        [139, "ForkHistoryMembership"],
        [140, "WorkflowMailSender"],
        [141, "WorkflowPools"],
        [142, "WorkflowRunSubject"],
        [143, "PeerLinkReachabilityErrors"],
        [144, "AgentFeedbackErrorCode"],
        [145, "WorkflowOpenedRunReceipts"],
        [146, "WorkflowRunTagIndex"],
        [147, "PullRequestThreadIndex"],
        [148, "WorkflowRunReferenceLookup"],
        [149, "ScheduledTaskPendingOutcome"],
        [150, "ScheduledRunPromptIndex"],
        [151, "RunRestartContinuationIndex"],
        [152, "PendingSettleScripts"],
        [153, "CleanMessageSearchIndex"],
        [154, "WorkflowRunResultPreviews"],
        [155, "DropCommandReceiptSequenceIndex"],
        [156, "StripStoredToolOutputImageBytes"],
        [157, "RemoveGroupConversations"],
        [158, "RefreshLinkLabelSearchText"],
        [159, "ScheduledTaskGateScript"],
        [160, "DropUnusedNodeAndTurnItemIndexes"],
        [161, "EffectClaimIndex"],
        [162, "ActiveShellIndexDelegatedFrom"],
        [163, "TurnItemFoldPlanningIndexes"],
        [164, "LimitRecoveryWakeIndex"],
        [165, "PendingHandoffIndex"],
        [166, "ThreadWorktreeLookupIndex"],
        [167, "IssueThreadIndex"],
        [168, "ScheduledTaskSendMode"],
        [169, "SubagentResultTransferIndex"],
        [170, "EffectOutboxPruneIndex"],
        [171, "WorkflowStepThreadIndex"],
        [172, "HomeWidgets"],
        [173, "HomeWidgetInlineWorkOutput"],
        ...federationManifest,
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each(["valid", "gap", "wrong name"] as const)(
    "reconciles only a contiguous, recognized upstream history (%s)",
    (historyKind) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        for (const through of [
          102, 103, 104, 105, 106, 107, 119, 120, 121, 128, 131, 135, 136, 144, 149,
        ]) {
          const history = upstreamHistory
            .filter(({ id }) => id <= through && (historyKind !== "gap" || id !== 70))
            .map((row) =>
              historyKind === "wrong name" && row.id === through
                ? { ...row, name: "UnknownFork" }
                : row,
            );
          assert.strictEqual(
            checkMigrationHistory(history).reason !== undefined,
            historyKind !== "valid",
          );
        }
        yield* runMigrations({ toMigrationInclusive: 67 });
        yield* Migrator.make({})({
          loader: Migrator.fromRecord({ "68_ShellStopRequestIndex": ShellStopRequestIndex }),
        });
        yield* sql`
        UPDATE effect_sql_migrations SET created_at = '2026-11-19 00:00:00'
        WHERE migration_id = 68
      `;
        if (historyKind !== "valid") {
          if (historyKind === "gap") {
            yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (70, 'PeerLinks')`;
          } else {
            yield* sql`UPDATE effect_sql_migrations SET name = 'UnknownFork' WHERE migration_id = 68`;
          }
          const history = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
          assert.ok(Exit.isFailure(yield* Effect.exit(runMigrations())));
          assert.deepStrictEqual(
            yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
            history,
          );
          return;
        }
        yield* runMigrations();
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(
          yield* sql`SELECT created_at FROM effect_sql_migrations WHERE migration_id = 78`,
          [{ created_at: "2026-11-19 00:00:00" }],
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([121, 128, 143, 159])(
    "appends the new upstream migrations to an existing fork database at %s",
    (through) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: through });
        const history = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
        if (through === 128) {
          yield* sql`DROP INDEX orchestration_v2_projection_messages_deferred_command_idx`;
          yield* sql`
            CREATE INDEX orchestration_v2_projection_messages_deferred_command_idx
            ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
            WHERE role = 'user' AND json_extract(payload_json, '$.text') = '/compact'
          `;
        }
        for (const text of ["/compact", "/help", "ordinary prompt"]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages
              (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
            VALUES (${text}, 'thread-1', 'user', 0, '2026-11-22', '2026-11-22',
              ${JSON.stringify({ text })})
          `;
        }
        assert.deepStrictEqual(yield* runMigrations(), [
          ...migrationManifest.filter(([id]) => id > through),
          ...federationManifest,
        ]);
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM effect_sql_migrations WHERE migration_id <= ${through} ORDER BY migration_id`,
          history,
        );
        assert.deepStrictEqual(
          yield* sql.unsafe(`
            SELECT message_id FROM orchestration_v2_projection_messages
            INDEXED BY orchestration_v2_projection_messages_deferred_command_idx
            WHERE ${DEFERRED_COMMAND_MESSAGE_CONDITION} ORDER BY message_id
          `),
          [{ message_id: "/compact" }, { message_id: "/help" }],
        );
        assert.lengthOf(
          yield* sql`SELECT name FROM sqlite_master
            WHERE name = 'orchestration_v2_projection_threads_worktree_path_key_idx'`,
          1,
        );
        assert.deepStrictEqual(yield* runMigrations(), []);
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
