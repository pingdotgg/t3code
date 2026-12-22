import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { EventId } from "@t3tools/contracts";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { workspaceFixture, workspaceThreadFixture } from "../../testkit/workspaceFixtures.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;
const upgradeVersions = [
  54, 78, 79, 80, 87, 90, 96, 97, 98, 99, 100, 101, 102, 108, 119, 126, 129, 137, 141, 155, 156,
  159,
];

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when a later id would skip V2 migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const [headId, headName] = migrationManifest.at(-1)!;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${headId}, ${headName})
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: nothing)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "reserves retired Notes migration 138 without creating tables or deleting existing notes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM sqlite_master WHERE name IN ('project_notes', 'project_note_mutations')`,
          [],
        );
        yield* sql`CREATE TABLE project_notes (markdown TEXT NOT NULL)`;
        yield* sql`INSERT INTO project_notes VALUES ('保留已保存的笔记')`;
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* sql`SELECT markdown FROM project_notes`, [
          { markdown: "保留已保存的笔记" },
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each(upgradeVersions)(
    "upgrades the database from migration %s and preserves existing records and migration history",
    (id) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: id });
        if (id >= 87) {
          yield* sql`INSERT INTO wechat_deliveries (id, generation, text, status, created_at, attempts, next_at)
          VALUES ('legacy', 'g', 'existing delivery', 'pending', 0, 0, 0)`;
        }
        assert.deepStrictEqual(
          yield* runMigrations(),
          migrationManifest.filter(([migrationId]) => migrationId > id),
        );
        assert.deepStrictEqual(yield* history, migrationManifest);
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM sqlite_schema WHERE type = 'index'
            AND name = 'orchestration_v2_projection_run_attempts_superseded_idx'`,
          [{ name: "orchestration_v2_projection_run_attempts_superseded_idx" }],
        );
        if (id >= 87) {
          assert.deepStrictEqual(
            yield* sql`SELECT text, request_json FROM wechat_deliveries WHERE id = 'legacy'`,
            [{ text: "existing delivery", request_json: null }],
          );
        }
        const pairingColumns = yield* sql<{ name: string }>`PRAGMA table_info(auth_pairing_links)`;
        assert.includeMembers(
          pairingColumns.map(({ name }) => name),
          ["requires_connect_approval", "requested_client_json", "connect_denied"],
        );
        const approvedDevices = yield* sql`SELECT * FROM auth_connect_devices`;
        assert.deepStrictEqual(approvedDevices, []);
        assert.isAbove(yield* v2TableCount, 0);
        const taskColumns = yield* sql<{
          readonly name: string;
        }>`PRAGMA table_info(scheduled_tasks)`;
        assert.include(
          taskColumns.map(({ name }) => name),
          "thread_mode",
        );
        yield* sql`INSERT INTO managed_worktree_snapshots (group_id, payload_json) VALUES ('group', '{}')`;
        yield* sql`INSERT INTO skill_catalog (id, payload) VALUES (1, '{}')`;
        const deliveryTables = yield* sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table'
        AND name IN ('work_item_delivery_actions', 'work_item_issue_projects') ORDER BY name
      `;
        assert.deepStrictEqual(
          deliveryTables.map(({ name }) => name),
          ["work_item_delivery_actions", "work_item_issue_projects"],
        );
        const meituanCacheIndexes = yield* sql<{ name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'index'
          AND name = 'meituan_external_status_cache_last_accessed_idx'
        `;
        assert.deepStrictEqual(meituanCacheIndexes, [
          { name: "meituan_external_status_cache_last_accessed_idx" },
        ]);
        const meituanCacheColumns = yield* sql<{ name: string }>`
          PRAGMA table_info(meituan_external_status_cache)
        `;
        assert.includeMembers(
          meituanCacheColumns.map(({ name }) => name),
          [
            "kind",
            "canonical_key",
            "state",
            "is_terminal",
            "payload_json",
            "fetched_at",
            "last_accessed_at",
          ],
        );
        const indexes = yield* sql<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index'
        AND name LIKE 'orchestration_v2_projection_turn_items_active_%'
        ORDER BY name
      `;
        assert.deepStrictEqual(
          indexes.map(({ name }) => name),
          [
            "orchestration_v2_projection_turn_items_active_ordinal_idx",
            "orchestration_v2_projection_turn_items_active_run_idx",
          ],
        );
        const perfIndexes = yield* sql<{ name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'index'
          AND name IN (
            'orchestration_v2_effect_outbox_claim_idx',
            'orchestration_v2_projection_threads_active_shell_idx',
            'orchestration_v2_projection_turn_items_window_ordinal_idx',
            'orchestration_v2_projection_turn_items_fold_run_idx',
            'orchestration_v2_projection_nodes_root_idx',
            'orchestration_v2_projection_threads_limit_recovery_wake_idx',
            'orchestration_v2_projection_threads_pending_handoff_idx',
            'orchestration_v2_projection_threads_worktree_lookup_idx',
            'orchestration_v2_projection_threads_issues_idx',
            'orchestration_v2_projection_context_transfers_subagent_result_idx',
            'orchestration_v2_effect_outbox_prune_idx',
            'workflow_steps_thread'
          )
          ORDER BY name
        `;
        assert.deepStrictEqual(
          perfIndexes.map(({ name }) => name),
          [
            "orchestration_v2_effect_outbox_claim_idx",
            "orchestration_v2_effect_outbox_prune_idx",
            "orchestration_v2_projection_context_transfers_subagent_result_idx",
            "orchestration_v2_projection_nodes_root_idx",
            "orchestration_v2_projection_threads_active_shell_idx",
            "orchestration_v2_projection_threads_issues_idx",
            "orchestration_v2_projection_threads_limit_recovery_wake_idx",
            "orchestration_v2_projection_threads_pending_handoff_idx",
            "orchestration_v2_projection_threads_worktree_lookup_idx",
            "orchestration_v2_projection_turn_items_fold_run_idx",
            "orchestration_v2_projection_turn_items_window_ordinal_idx",
            "workflow_steps_thread",
          ],
        );
        yield* Effect.gen(function* () {
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const thread = workspaceThreadFixture(workspaceFixture());
          yield* store.apply({
            id: EventId.make("migration-shell-thread"),
            type: "thread.created",
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
          const snapshot = yield* store.getShellSnapshot();
          assert.deepStrictEqual(
            snapshot.threads.map(({ id }) => id),
            [thread.id],
          );
          assert.deepStrictEqual(snapshot.threads[0]?.workspace, thread.workspace);
        }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))));
        // query_only rejects the write lock that an already-current CLI startup must avoid.
        yield* sql`PRAGMA query_only = ON`;
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* history, migrationManifest);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps.map((step) => step && { current: step.current, total: step.total }),
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.isTrue(steps.some((step) => step?.long));
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 92 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 95),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, rowid LIMIT 1
      `;
      const details = rows.map((row) => row.detail);
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_webhook_pending_task_due") && detail.includes("task_id=?"),
        ),
        details.join("\n"),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        details.join("\n"),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks the provider thread that owns a native id, past malformed payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 192 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id)
        VALUES
          ('owned', 'thread-a', 'codex', 'idle', '2026-01-01', '{"nativeThreadRef":{"nativeId":"n1"}}', 'codex', 'codex'),
          ('broken', 'thread-b', 'codex', 'idle', '2026-01-01', 'not json', 'codex', 'codex')
      `;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
      `;
      const details = rows.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_provider_threads_native_id_idx");
      assert.include(details, "<expr>=?");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 151 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
