import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ownerChat, createProvisionedChatStore } from "../environmentControl/provisionedChats.ts";
import { boxShell, boxThread } from "../environmentControl/shellTestFixture.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { initializeV2Database } from "./initializeV2Database.ts";
import * as SqlitePersistence from "./Sqlite.ts";
import { forkMigrationEntries } from "./ForkMigrations.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";

/** A host's card as a pre-V2 build stored it: the box's V1 thread shell at the box's sequence. */
const v1Card = {
  sequence: 17,
  project: {
    id: "project-app",
    title: "t3code",
    workspaceRoot: "/home/user/work/t3code",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-09-30T10:00:00.000Z",
    updatedAt: "2026-09-30T10:00:00.000Z",
  },
  thread: {
    id: "thread-app",
    projectId: "project-app",
    title: "Fix the login redirect",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    linkedPullRequest: null,
    pullRequests: [],
    branchPullRequest: null,
    latestTurn: null,
    createdAt: "2026-09-30T10:01:00.000Z",
    updatedAt: "2026-09-30T10:05:00.000Z",
    archivedAt: null,
    handoff: null,
    settledOverride: "settled",
    settledAt: "2026-09-30T11:00:00.000Z",
    session: {
      threadId: "thread-app",
      status: "stopped",
      providerName: "claudeAgent",
      providerInstanceId: "claudeAgent",
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: null,
      updatedAt: "2026-09-30T10:05:00.000Z",
    },
    latestUserMessageAt: "2026-09-30T10:02:00.000Z",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    backgroundLiveness: null,
  },
};

const encodeCard = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const forkEraLedgerAt61 = [
  [52, "ProvisionOperations"],
  [53, "ProjectionThreadHandoff"],
  [54, "ProjectionThreadTitleState"],
  [55, "PullRequestFilesViewed"],
  [56, "Automations"],
  [57, "ProjectionThreadsAutoSettleDisabledAt"],
  [58, "BoxUsage"],
  [59, "AutomationsModel"],
  [60, "BoxUsageOrigin"],
  [61, "ProvisionedChats"],
] as const;

const expectedUpstreamAbove51: ReadonlyArray<readonly [number, string]> = [
  [52, "ProjectionThreadTitleState"],
  [53, "PullRequestFilesViewed"],
  [54, "ProjectionThreadsAutoSettleDisabledAt"],
  [55, "OrchestrationV2"],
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
  [142, "ThreadWorktreeLookupIndex"],
  [143, "IssueThreadIndex"],
  [144, "ScheduledTaskSendMode"],
  [145, "SubagentResultTransferIndex"],
  [146, "EffectOutboxPruneIndex"],
  [147, "WorkflowStepThreadIndex"],
  [148, "HomeWidgets"],
  [149, "HomeWidgetInlineWorkOutput"],
  [150, "ActiveThreadGroupIndex"],
  [151, "WebhookTaskDueIndex"],
  [152, "GuestShareLookupIndex"],
  [153, "RunUpdatedEventIndex"],
  [154, "WorkflowRunsByWorkflowIndex"],
  [155, "WorkflowExpiryIndexes"],
  [156, "WorkflowRunningStepIndex"],
  [157, "FreshContextRunIndex"],
  [158, "WorkflowRunsParentWaitIndex"],
  [159, "LiveRunForkIndex"],
  [160, "ProjectSettledThreadsIndex"],
  [161, "TimelineHistoryReadIndexes"],
  [162, "LegacyCommandReceiptsIndex"],
  [163, "ThreadMessageCjkSearch"],
  [164, "ProviderThreadNativeIdIndex"],
  [165, "ProviderTurnUsageIndex"],
  [166, "PendingMergeBackTransferIndex"],
  [167, "RemoteDelegatedTaskIndex"],
  [168, "TurnPlanningIndexes"],
  [169, "LiveWindowReadIndexes"],
  [170, "TaskFolderBaseBranch"],
  [171, "DeletedThreadWorktreeIndex"],
  [172, "PullRequestWatchCandidateIndex"],
  [173, "RemoteResultIndex"],
  [174, "DeletedThreadIndex"],
  [175, "RunProviderInstanceIndex"],
  [176, "WorkflowStepThreadIndexes"],
  [177, "ProviderAutoUpdateReleases"],
  [178, "ScheduledTaskCreatedFrom"],
  [179, "ContextHandoffWindowIndex"],
  [180, "ScopedMessageSearchThreadTriggers"],
  [181, "RefreshEscapeSearchText"],
  [182, "WorkflowStepMessage"],
  [183, "DeletedThreadCleanupClaims"],
  [184, "LatestAuthoredMessageIndex"],
  [185, "FewerEventIndexWrites"],
  [186, "ResumingMessageIndex"],
  [187, "RunningNativeSubagentIndex"],
  [188, "RefreshMultilineInlineCodeSearchText"],
  [189, "SharedSessionSubagentIndexes"],
  [190, "LaunchNotices"],
  [191, "SubagentThreadIndex"],
  [192, "RunInstanceExecutionOrder"],
];
/** Upstream migrations newer than any fork-era ledger, which a moved ledger still runs. */
const upstreamAfterForkEra = expectedUpstreamAbove51.filter(([id]) => id > 56);
const expectedForkLedger: ReadonlyArray<readonly [number, string]> = [
  [1, "ProvisionOperations"],
  [2, "BoxUsage"],
  [3, "BoxUsageOrigin"],
  [4, "ProvisionedChats"],
  [5, "ProvisionedChatsV2"],
  [6, "ScheduledTaskTarget"],
  [7, "DiagnosticsReadGrants"],
  [8, "RecoveryScanIndexes"],
  [9, "DropDuplicateDelegatedCompletionIndex"],
  [10, "CompletedRunsByAccountIndex"],
  [11, "ScheduledTaskLoadBalance"],
  [12, "ScheduledTaskLastFire"],
  [13, "AutomationThreadBackfill"],
  [14, "TurnItemBlobs"],
  [15, "ExpireUnownedTurnBlobRefs"],
  [16, "AutomationsThreadGroup"],
];

/** Replaces the ledger above upstream's shared 51 with what an older fork build recorded. */
const writeForkEraLedger = (rows: ReadonlyArray<readonly [number, string]>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id > 51`;
    yield* sql`DROP TABLE IF EXISTS fork_sql_migrations`;
    for (const [id, name] of rows) {
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
    }
  });

/** The schema and ledger a deployed fork build left at 61, orphan automations table included. */
const migrateLikeForkAt61 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 54 });
  for (const [, , migration] of forkMigrationEntries.slice(0, 4)) yield* migration;
  yield* sql`CREATE TABLE automations (automation_id TEXT PRIMARY KEY NOT NULL)`;
  yield* writeForkEraLedger(forkEraLedgerAt61);
});

const readLedgers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const upstream = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  const fork = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM fork_sql_migrations ORDER BY migration_id
  `;
  return {
    upstream: upstream.map((row): readonly [number, string] => [row.migration_id, row.name]),
    fork: fork.map((row): readonly [number, string] => [row.migration_id, row.name]),
  };
});

const assertMigratedLedgers = Effect.gen(function* () {
  const ledgers = yield* readLedgers;
  assert.deepStrictEqual(ledgers.upstream, migrationManifest);
  assert.deepStrictEqual(
    ledgers.upstream.filter(([id]) => id > 51),
    expectedUpstreamAbove51,
  );
  assert.deepStrictEqual(ledgers.fork, expectedForkLedger);
});

const tableNames = (names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ${sql.in(names)} ORDER BY name
    `;
    return rows.map((row) => row.name);
  });

const forkTables = [
  "automations",
  "box_usage",
  "box_usage_hours",
  "provision_operations",
  "provisioned_chats",
  "provisioned_leases",
];

/** A fork host database at ledger 61: one local thread, one cloud box, and its chat card. */
const seedForkDatabase = (statePath: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* migrateLikeForkAt61;
    yield* sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
      ) VALUES (
        'project-local', 'Local', '/work/local', '[]',
        '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', NULL
      )
    `;
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
        branch, worktree_path, latest_turn_id, created_at, updated_at, deleted_at
      ) VALUES (
        'thread-local', 'project-local', 'Local chat', '{"instanceId":"codex","model":"gpt-5.5"}',
        'full-access', 'default', NULL, NULL, NULL,
        '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z', NULL
      )
    `;
    yield* sql`
      INSERT INTO provision_operations (
        request_id, request_hash, request_json, state_json, revision, created_at, updated_at
      ) VALUES ('request-1', 'hash-1', '{}', '{}', 3, '2026-09-30T09:00:00.000Z', '2026-09-30T09:01:00.000Z')
    `;
    yield* sql`INSERT INTO provisioned_leases (lease_id, lease_json) VALUES ('lease-1', '{"id":"lease-1"}')`;
    yield* sql`
      INSERT INTO box_usage (lease_id, account_ids_json, sources_json, pulled_at, origin)
      VALUES ('lease-1', '["account-1"]', '[]', '2026-09-30T10:00:00.000Z', 'box')
    `;
    yield* sql`
      INSERT INTO box_usage_hours (lease_id, hour_start, bucket_json)
      VALUES ('lease-1', '2026-09-30T10:00:00.000Z', '{"tokens":42}')
    `;
    yield* sql`
      INSERT INTO provisioned_chats (lease_id, sequence, chat_json, read_at)
      VALUES ('lease-1', 17, ${encodeCard(v1Card)}, '2026-09-30T10:06:00.000Z')
    `;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: statePath })), Effect.scoped);

const upgradedLayer = (dbPath: string) => {
  const database = SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));
  const stores = Layer.mergeAll(
    database,
    EventStore.layer.pipe(Layer.provideMerge(database)),
    ProjectionStore.layer.pipe(Layer.provideMerge(database)),
  );
  const sink = EventSink.layer.pipe(Layer.provide(stores));
  return Layer.mergeAll(
    stores,
    LegacyV1ThreadImporter.layer.pipe(Layer.provide(Layer.mergeAll(stores, sink))),
  );
};

const memory = NodeSqliteClient.layer({ filename: ":memory:" });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest))("fork migrations", (it) => {
  it.effect("a fresh database gets upstream's ledger, the fork ledger, and the fork tables", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      yield* assertMigratedLedgers;
      assert.deepStrictEqual(yield* tableNames(forkTables), [
        "box_usage",
        "box_usage_hours",
        "provision_operations",
        "provisioned_chats",
        "provisioned_leases",
      ]);
    }).pipe(Effect.provide(memory)),
  );

  it.effect(
    "a fork host at ledger 61 moves to upstream's ids, gets V2, and keeps its cloud data",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-upgrade-" });
        const statePath = path.join(stateDir, "state.sqlite");
        const v2Path = path.join(stateDir, "statev2.sqlite");
        yield* seedForkDatabase(statePath);
        yield* initializeV2Database(v2Path);

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* assertMigratedLedgers;
          assert.deepStrictEqual(yield* tableNames(["orchestration_v2_events", ...forkTables]), [
            "automations",
            "box_usage",
            "box_usage_hours",
            "orchestration_v2_events",
            "provision_operations",
            "provisioned_chats",
            "provisioned_leases",
          ]);
          const [cloudRows] = yield* sql<{
            readonly operations: number;
            readonly leases: number;
            readonly usage: number;
            readonly hours: number;
            readonly origin: string;
          }>`
            SELECT
              (SELECT count(*) FROM provision_operations) AS operations,
              (SELECT count(*) FROM provisioned_leases) AS leases,
              (SELECT count(*) FROM box_usage) AS usage,
              (SELECT count(*) FROM box_usage_hours) AS hours,
              (SELECT origin FROM box_usage) AS origin
          `;
          assert.deepStrictEqual(cloudRows, {
            operations: 1,
            leases: 1,
            usage: 1,
            hours: 1,
            origin: "box",
          });

          const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
          assert.deepStrictEqual(yield* importer.reconcileShells, {
            importedThreadCount: 1,
            importedMessageCount: 0,
          });
          const shell = yield* (yield* ProjectionStore.ProjectionStoreV2).getShellSnapshot();
          assert.deepStrictEqual(
            shell.threads.map((thread) => [thread.id, thread.title]),
            [["thread-local", "Local chat"]],
          );

          const chats = createProvisionedChatStore(sql);
          const card = yield* Effect.promise(() => chats.read("lease-1"));
          assert.deepStrictEqual(
            [
              card?.sequence,
              card?.project.title,
              card?.thread.title,
              card?.thread.providerInstanceId,
              card?.thread.settledOverride,
            ],
            [17, "t3code", "Fix the login redirect", "claudeAgent", "settled"],
          );

          const boxRead = ownerChat(
            boxShell([boxThread("thread-app", "project-app", "Renamed on the box")]),
            "thread-app",
          );
          if (!boxRead) return assert.fail("the box shell holds the chat");
          yield* Effect.promise(() => chats.record("lease-1", { ...boxRead, sequence: 18 }));
          const replaced = yield* Effect.promise(() => chats.read("lease-1"));
          assert.deepStrictEqual(
            [replaced?.sequence, replaced?.thread.title],
            [18, "Renamed on the box"],
          );

          const schema = sql<{ readonly name: string; readonly sql: string | null }>`
            SELECT name, sql FROM sqlite_master ORDER BY name
          `;
          const before = { schema: yield* schema, ledgers: yield* readLedgers };
          assert.deepStrictEqual(yield* runMigrations(), []);
          assert.deepStrictEqual({ schema: yield* schema, ledgers: yield* readLedgers }, before);
        }).pipe(Effect.provide(upgradedLayer(v2Path)));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a database from the fork's 62-64 numbering moves and runs only newer upstream migrations",
    () =>
      Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: 56 });
        for (const [, , migration] of forkMigrationEntries.slice(0, 5)) yield* migration;
        yield* writeForkEraLedger([
          ...forkEraLedgerAt61,
          [62, "OrchestrationV2"],
          [63, "RemoveRedundantProjectionIndexes"],
          [64, "ProvisionedChatsV2"],
        ]);
        assert.deepStrictEqual(yield* runMigrations(), upstreamAfterForkEra);
        yield* assertMigratedLedgers;
      }).pipe(Effect.provide(memory)),
  );

  it.effect("an upstream V2 database keeps its ledger and gains the fork ledger", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 56 });
      assert.deepStrictEqual(
        yield* tableNames(["fork_sql_migrations", "provision_operations"]),
        [],
      );
      assert.deepStrictEqual(yield* runMigrations(), upstreamAfterForkEra);
      yield* assertMigratedLedgers;
      assert.deepStrictEqual(yield* tableNames(["provision_operations", "provisioned_chats"]), [
        "provision_operations",
        "provisioned_chats",
      ]);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("grants stored before the diagnostics split gain diagnostics:read once", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 56 });
      const stored = {
        reader: ["orchestration:read", "terminal:operate"],
        upgraded: ["orchestration:read", "diagnostics:read"],
        terminal: ["terminal:operate"],
      };
      for (const [id, scopes] of Object.entries(stored)) {
        yield* sql`
          INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
          VALUES (${id}, 'client', ${JSON.stringify(scopes)}, 'browser-session-cookie', '', '')
        `;
      }
      yield* sql`
        INSERT INTO auth_pairing_links (id, credential, method, scopes, subject, created_at, expires_at)
        VALUES ('link', 'secret', 'one-time-token', '["orchestration:read"]', 'client', '', '')
      `;
      const [, , migration] = forkMigrationEntries[6];
      yield* migration;
      yield* migration;

      const sessions = yield* sql<{ readonly session_id: string; readonly scopes: string }>`
        SELECT session_id, scopes FROM auth_sessions ORDER BY session_id
      `;
      assert.deepStrictEqual(
        Object.fromEntries(sessions.map((row) => [row.session_id, JSON.parse(row.scopes)])),
        {
          reader: ["orchestration:read", "terminal:operate", "diagnostics:read"],
          terminal: ["terminal:operate"],
          upgraded: ["orchestration:read", "diagnostics:read"],
        },
      );
      const links = yield* sql<{ readonly scopes: string }>`SELECT scopes FROM auth_pairing_links`;
      assert.deepStrictEqual(JSON.parse(links[0]!.scopes), [
        "orchestration:read",
        "diagnostics:read",
      ]);
    }).pipe(Effect.provide(memory)),
  );

  it.effect("threads a task started before the stamp take its id from their first message", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const thread = (
        id: string,
        payload: Record<string, unknown>,
        deletedAt: string | null = null,
      ) =>
        sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, deleted_at, payload_json
          ) VALUES (
            ${id}, 'project', ${id}, 'codex', 'full-access', 'default',
            '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', ${deletedAt},
            ${JSON.stringify({ id, forkedFrom: null, ...payload })}
          )
        `;
      const message = (
        threadId: string,
        id: string,
        at: string,
        payload: Record<string, unknown>,
        role = "user",
      ) =>
        sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (${id}, ${threadId}, ${role}, 0, ${at}, ${at}, ${JSON.stringify(payload)})
        `;
      const fired = { scheduledTaskId: "task-triage" };
      yield* thread("fired", {});
      yield* message("fired", "fired-1", "2026-11-01T00:00:01.000Z", fired);
      yield* message("fired", "fired-2", "2026-11-01T00:00:02.000Z", {});
      // A chat the user started, which a task later continued.
      yield* thread("continued", {});
      yield* message("continued", "continued-1", "2026-11-01T00:00:01.000Z", {});
      yield* message("continued", "continued-2", "2026-11-01T00:00:02.000Z", fired);
      yield* thread("forked", { forkedFrom: { type: "run", threadId: "fired", runId: "run" } });
      yield* message("forked", "forked-1", "2026-11-01T00:00:01.000Z", fired);
      yield* thread("deleted", {}, "2026-11-02T00:00:00.000Z");
      yield* message("deleted", "deleted-1", "2026-11-01T00:00:01.000Z", fired);
      yield* thread("stamped", { scheduledTaskId: "task-new" });
      yield* message("stamped", "stamped-1", "2026-11-01T00:00:01.000Z", fired);
      yield* thread("malformed-message", {});
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES ('bad-1', 'malformed-message', 'user', 0, '2026-11-01T00:00:01.000Z',
          '2026-11-01T00:00:01.000Z', '{not json')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES ('malformed-thread', 'project', 'malformed', 'codex', 'full-access', 'default',
          '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', '{not json')
      `;
      yield* message("malformed-thread", "malformed-thread-1", "2026-11-01T00:00:01.000Z", fired);

      const [, , migration] = forkMigrationEntries[12];
      yield* migration;
      yield* migration;

      const rows = yield* sql<{ readonly thread_id: string; readonly task: string | null }>`
        SELECT thread_id, CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.scheduledTaskId') ELSE 'unchanged' END AS task
        FROM orchestration_v2_projection_threads ORDER BY thread_id
      `;
      assert.deepStrictEqual(Object.fromEntries(rows.map((row) => [row.thread_id, row.task])), {
        continued: null,
        deleted: null,
        fired: "task-triage",
        forked: null,
        "malformed-message": null,
        "malformed-thread": "unchanged",
        stamped: "task-new",
      });
    }).pipe(Effect.provide(memory)),
  );

  it.effect("groups only unsettled, ungrouped threads started by scheduled tasks", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id = 16`;
      const at = "2026-11-01T00:00:00.000Z";
      const task = { scheduledTaskId: "task-triage" };
      const payloads = {
        active: task,
        grouped: { ...task, group: { id: "review", name: "Review" } },
        settled: { ...task, settledAt: at },
        overridden: { ...task, settledOverride: "settled" },
        archived: task,
        deleted: task,
        fork: { ...task, forkedFrom: { type: "run", threadId: "active", runId: "run" } },
        subagent: { ...task, lineage: { relationshipToParent: "subagent" } },
        sideChat: { ...task, lineage: { sideChat: true } },
        delegated: { ...task, delegatedFrom: { threadId: "parent" } },
        workflow: { ...task, workflowRun: { runId: "run" } },
        ordinary: {},
        malformed: "{not json",
      };
      for (const [id, payload] of Object.entries(payloads)) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${id}, 'project', ${id}, 'codex', 'full-access', 'default',
            ${at}, ${at}, ${id === "archived" ? at : null}, ${id === "deleted" ? at : null},
            ${typeof payload === "string" ? payload : JSON.stringify(payload)}
          )
        `;
      }
      yield* runMigrations();
      const rows = yield* sql<{ readonly thread_id: string; readonly payload_json: string }>`
        SELECT thread_id, payload_json FROM orchestration_v2_projection_threads
      `;
      assert.deepStrictEqual(
        Object.fromEntries(
          rows.map(({ thread_id, payload_json }) => [
            thread_id,
            thread_id === "malformed" ? payload_json : JSON.parse(payload_json),
          ]),
        ),
        { ...payloads, active: { ...task, group: { id: "automations", name: "Automations" } } },
      );
    }).pipe(Effect.provide(memory)),
  );

  it.effect("logs each cloud chat card it cannot convert to V2", () =>
    Effect.gen(function* () {
      const warnings: Array<unknown> = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(message);
      });
      const { runtimeMode: _runtimeMode, ...threadWithoutMode } = v1Card.thread;
      const unownedThread = {
        ...v1Card.thread,
        modelSelection: { model: "claude-opus-5-5" },
        session: null,
      };

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* migrateLikeForkAt61;
        yield* sql`
          INSERT INTO provisioned_chats (lease_id, sequence, chat_json, read_at) VALUES
            ('lease-truncated', 17, '{"sequence":', '2026-09-30T10:06:00.000Z'),
            ('lease-no-mode', 17, ${encodeCard({ ...v1Card, thread: threadWithoutMode })}, '2026-09-30T10:06:00.000Z'),
            ('lease-unowned', 17, ${encodeCard({ ...v1Card, thread: unownedThread })}, '2026-09-30T10:06:00.000Z')
        `;
        yield* runMigrations().pipe(
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        );
      }).pipe(Effect.provide(memory), Effect.scoped);

      assert.deepStrictEqual(warnings, [
        [
          "A cloud chat card was not converted to V2 and will not list",
          { leaseId: "lease-truncated", reason: "the card is not JSON" },
        ],
        [
          "A cloud chat card was not converted to V2 and will not list",
          { leaseId: "lease-no-mode", reason: "the card is not a pre-V2 chat card" },
        ],
        [
          "A cloud chat card was not converted to V2 and will not list",
          { leaseId: "lease-unowned", reason: "the card's thread names no provider instance" },
        ],
      ]);
    }),
  );
});
