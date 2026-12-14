import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "./Migrations.ts";
import PullRequestFilesViewed from "./Migrations/053_PullRequestFilesViewed.ts";
import RemoveRedundantProjectionIndexes from "./Migrations/056_RemoveRedundantProjectionIndexes.ts";
import OrchestrationV2 from "./Migrations/055_OrchestrationV2.ts";
import PeerDelegationLaunches from "./Migrations/142_PeerDelegationLaunches.ts";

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
  it.effect.each([136, 137, 138, 140])(
    "keeps pending launches when main took the draft's migration id %i",
    (draftId) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: draftId - 1 });
        yield* Migrator.make({})({
          loader: Migrator.fromRecord({
            [`${draftId}_PeerDelegationLaunches`]: PeerDelegationLaunches,
          }),
        });
        yield* sql`
          INSERT INTO peer_delegation_launches
            (task_id, parent_thread_id, environment_id, client_request_id, payload_json, created_at)
          VALUES ('task', 'parent', 'peer', 'key', '{"pending":true}', '2026-12-12')
        `;
        const pending = yield* sql`SELECT * FROM peer_delegation_launches`;
        assert.deepStrictEqual(
          yield* runMigrations(),
          migrationManifest.filter(([id]) => id >= draftId),
        );
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* sql`SELECT * FROM peer_delegation_launches`, pending);
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM sqlite_master WHERE name = 'orchestration_v2_projection_nodes_parent_idx'`,
          [],
        );
        const [claimIndex] = yield* sql<{ readonly sql: string }>`
          SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_effect_outbox_claim_idx'
        `;
        assert.include(claimIndex?.sql, "status, available_at, created_at, effect_id");
        const [shellIndex] = yield* sql<{ readonly sql: string }>`
          SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_projection_threads_active_shell_idx'
        `;
        assert.include(shellIndex?.sql, "$.delegatedFrom.environmentId");
        const [wakeIndex] = yield* sql<{ readonly sql: string }>`
          SELECT sql FROM sqlite_master WHERE name = 'orchestration_v2_projection_threads_limit_recovery_wake_idx'
        `;
        assert.include(wakeIndex?.sql, "$.limitRecovery.resetAt");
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
        [121, "AgentFeedbackErrorCode"],
        [122, "WorkflowOpenedRunReceipts"],
        [123, "WorkflowRunTagIndex"],
        [124, "PullRequestThreadIndex"],
        [125, "WorkflowRunReferenceLookup"],
        [126, "ScheduledTaskPendingOutcome"],
        [127, "ScheduledRunPromptIndex"],
        [128, "RunRestartContinuationIndex"],
        [129, "PendingSettleScripts"],
        [130, "CleanMessageSearchIndex"],
        [131, "WorkflowRunResultPreviews"],
        [132, "DropCommandReceiptSequenceIndex"],
        [133, "StripStoredToolOutputImageBytes"],
        [134, "RefreshLinkLabelSearchText"],
        [135, "ScheduledTaskGateScript"],
        [136, "DropUnusedNodeAndTurnItemIndexes"],
        [137, "EffectClaimIndex"],
        [138, "ActiveShellIndexDelegatedFrom"],
        [139, "TurnItemFoldPlanningIndexes"],
        [140, "LimitRecoveryWakeIndex"],
        [141, "PendingHandoffIndex"],
        [142, "PeerDelegationLaunches"],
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
});
