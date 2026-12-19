import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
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
        [77, "ScheduledTaskCodespace"],
        [78, "RepairBooleanSettledOverride"],
        [79, "DropOrchestrationEventCorrelationIndex"],
        [80, "DelegatedRecoveryIndexes"],
        [81, "ScheduledTaskThreadMode"],
        [82, "ProjectionMessageSearchText"],
        [83, "TurnItemConversationIndex"],
        [84, "CommandReadIndexes"],
        [85, "LastExecutedRunIndex"],
        [86, "TurnItemCounts"],
        [87, "QueuedTurnInputIndex"],
        [88, "ProjectionProjectsCustomTitle"],
        [89, "TurnItemTypeStatusIndex"],
        [90, "ShellThreadReadIndexes"],
        [91, "AuthConnectDevices"],
        [92, "AuthConnectDeniedRequests"],
        [93, "QueuedTurnInputIndexJsonValid"],
        [94, "ProviderTurnAttemptIndex"],
        [95, "TurnItemMessageOrdinalIndex"],
        [96, "TurnItemInlineWorkOutput"],
        [97, "RepairStaleTitleRegeneration"],
        [98, "IssueTrackerBindings"],
        [99, "ActiveShellIndexIndexes"],
        [100, "BackgroundRecoveryIndexes"],
        [101, "TurnStartReadIndexes"],
        [102, "DelegatedTaskReadIndexes"],
        [103, "ThreadItemCounts"],
        [104, "IssueTrackerAdditionalScopes"],
        [105, "ProjectionProjectsTrackedFolders"],
        [106, "TaskFolders"],
        [107, "WorktreePathKeyIndex"],
        [108, "DeferredSlashCommandIndex"],
        [109, "AgentFeedback"],
        [110, "IssueTrackerAccounts"],
        [111, "Workflows"],
        [112, "SupersededRunAttemptIndex"],
        [113, "LayoutCommandApprovals"],
        [114, "WorkflowSkippedRuns"],
        [115, "WorkflowRunIndexes"],
        [116, "WorkflowRunTags"],
        [117, "ForkHistoryMembership"],
        [118, "WorkflowMailSender"],
        [119, "WorkflowPools"],
        [120, "WorkflowRunSubject"],
        [121, "PeerLinkReachabilityErrors"],
        [122, "AgentFeedbackErrorCode"],
        [123, "WorkflowOpenedRunReceipts"],
        [124, "WorkflowRunTagIndex"],
        [125, "PullRequestThreadIndex"],
        [126, "WorkflowRunReferenceLookup"],
        [127, "ScheduledTaskPendingOutcome"],
        [128, "ScheduledRunPromptIndex"],
        [129, "RunRestartContinuationIndex"],
        [130, "PendingSettleScripts"],
        [131, "CleanMessageSearchIndex"],
        [132, "WorkflowRunResultPreviews"],
        [133, "DropCommandReceiptSequenceIndex"],
        [134, "StripStoredToolOutputImageBytes"],
        [135, "RefreshLinkLabelSearchText"],
        [136, "ScheduledTaskGateScript"],
        [137, "DropUnusedNodeAndTurnItemIndexes"],
        [138, "EffectClaimIndex"],
        [139, "ActiveShellIndexDelegatedFrom"],
        [140, "TurnItemFoldPlanningIndexes"],
        [141, "LimitRecoveryWakeIndex"],
        [142, "PendingHandoffIndex"],
        [143, "ThreadWorktreeLookupIndex"],
        [144, "IssueThreadIndex"],
        [145, "ScheduledTaskSendMode"],
        [146, "SubagentResultTransferIndex"],
        [147, "EffectOutboxPruneIndex"],
        [148, "WorkflowStepThreadIndex"],
        [149, "HomeWidgets"],
        [150, "HomeWidgetInlineWorkOutput"],
        [151, "ActiveThreadGroupIndex"],
        [152, "WebhookTaskDueIndex"],
        [153, "GuestShareLookupIndex"],
        [154, "RunUpdatedEventIndex"],
        [155, "WorkflowRunsByWorkflowIndex"],
        [156, "WorkflowExpiryIndexes"],
        [157, "WorkflowRunningStepIndex"],
        [158, "FreshContextRunIndex"],
        [159, "WorkflowRunsParentWaitIndex"],
        [160, "LiveRunForkIndex"],
        [161, "ProjectSettledThreadsIndex"],
        [162, "TimelineHistoryReadIndexes"],
        [163, "LegacyCommandReceiptsIndex"],
        [164, "ThreadMessageCjkSearch"],
        [165, "ProviderThreadNativeIdIndex"],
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

  it.effect.each([true])("upgrades preview migration 54 with index cleanup %s", (withIndexes) =>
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
  it.effect.each([null, "bound-thread"])(
    "upgrades fork migration 77 without losing a Codespace task bound to %s",
    (threadId) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 77 });
        yield* sql`INSERT INTO scheduled_tasks ${sql.insert({
          task_id: "existing",
          title: "task",
          prompt: "Run",
          enabled: 1,
          schedule_json: '{"type":"interval","everyMs":60000}',
          project_id: "project",
          thread_id: threadId,
          codespace_name: "cloud-computer",
          workspace_strategy_json: '{"type":"root"}',
          model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
          runtime_mode: "full-access",
          interaction_mode: "default",
          created_by: "user",
          creation_source: "web",
          created_at: "2026-10-01T00:00:00.000Z",
          updated_at: "2026-10-01T00:00:00.000Z",
          next_run_at: null,
          last_run_at: null,
          last_run_status: "never",
          last_run_error: null,
          run_count: 0,
        })}`;
        yield* runMigrations();
        assert.deepEqual(
          yield* sql`SELECT thread_id, codespace_name, thread_mode FROM scheduled_tasks`,
          [
            {
              thread_id: threadId,
              codespace_name: "cloud-computer",
              thread_mode: threadId === null ? "new_thread" : "continue",
            },
          ],
        );
        assert.deepEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
