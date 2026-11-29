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
  it.effect.each([false, true])(
    "preserves folders while applying upstream schema (existing fork: %s)",
    (existingFork) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        if (existingFork) {
          yield* runMigrations({ toMigrationInclusive: 59 });
          yield* sql`
          INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, thread_folders_json, created_at, updated_at)
          VALUES ('fork-project', 'Fork', '/fork', '[]', '[{"id":"folder","name":"Work"}]', '2026-10-01', '2026-10-01')
        `;
        }
        yield* runMigrations();
        yield* sql`
        INSERT INTO mcp_app_model_context (thread_id, item_id, server, tool, text, updated_at)
        VALUES ('thread', 'item', 'server', 'tool', 'context', '2026-10-16')
      `;
        assert.deepStrictEqual(yield* sql`SELECT text FROM mcp_app_model_context`, [
          { text: "context" },
        ]);
        assert.deepStrictEqual(
          yield* sql`SELECT thread_folders_json FROM projection_projects WHERE project_id = 'fork-project'`,
          existingFork ? [{ thread_folders_json: '[{"id":"folder","name":"Work"}]' }] : [],
        );
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a published preview without replaying V2 or losing import progress", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreview;
      yield* sql`
        INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES ('existing-project', 'Existing', '/work/existing', '[]', '2026-09-15', '2026-09-15')
      `;
      const imports = yield* sql`SELECT * FROM orchestration_v2_legacy_imports`;
      assert.deepStrictEqual(yield* runMigrations(), [
        [53, "PullRequestFilesViewed"],
        [54, "ProjectionThreadsAutoSettleDisabledAt"],
        [56, "RemoveRedundantProjectionIndexes"],
        [57, "ScheduledTaskWebhooks"],
        [58, "WebhookRelayDeliveries"],
        [59, "ProjectThreadFolders"],
        [60, "McpAppModelContext"],
        [61, "ThreadSnapshotWindowIndexes"],
        [62, "PullRequestReviewGuides"],
        [63, "ThreadFailureLookupIndex"],
        [64, "DropUnusedV1Projections"],
        [65, "CanonicalizeThreadPullRequestLinks"],
        [66, "CodexUsageNativeTurnIndex"],
        [67, "RepairClientSettlementTimestamps"],
        [68, "WebhookDedupe"],
        [69, "ShellStopRequestIndex"],
        [70, "ThreadMessageSearch"],
        [71, "PeerLinks"],
        [72, "PeerLinkFence"],
        [73, "WaitingLinkRequestIndex"],
        [74, "ActiveTurnItemIndexes"],
        [75, "ExcludeAttachmentPlaceholdersFromSearch"],
        [76, "SubagentDeliveryState"],
        [77, "ProjectionProjectsPinArchive"],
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
      ]);
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* sql`SELECT * FROM orchestration_v2_legacy_imports`, imports);
      assert.deepStrictEqual(
        yield* sql`SELECT title, thread_folders_json FROM projection_projects WHERE project_id = 'existing-project'`,
        [{ title: "Existing", thread_folders_json: "[]" }],
      );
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
        [59, "ProjectThreadFolders"],
        [60, "McpAppModelContext"],
        [61, "ThreadSnapshotWindowIndexes"],
        [62, "PullRequestReviewGuides"],
        [63, "ThreadFailureLookupIndex"],
        [64, "DropUnusedV1Projections"],
        [65, "CanonicalizeThreadPullRequestLinks"],
        [66, "CodexUsageNativeTurnIndex"],
        [67, "RepairClientSettlementTimestamps"],
        [68, "WebhookDedupe"],
        [69, "ShellStopRequestIndex"],
        [70, "ThreadMessageSearch"],
        [71, "PeerLinks"],
        [72, "PeerLinkFence"],
        [73, "WaitingLinkRequestIndex"],
        [74, "ActiveTurnItemIndexes"],
        [75, "ExcludeAttachmentPlaceholdersFromSearch"],
        [76, "SubagentDeliveryState"],
        [77, "ProjectionProjectsPinArchive"],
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
