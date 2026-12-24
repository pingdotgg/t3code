import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { projectCoordinatorThreadId } from "@t3tools/contracts/orchestrationV2";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  hasPendingAnyMigrations,
  repairStaleForkMigrations,
  runAllMigrations,
  runForkMigrations,
} from "./ForkMigrations.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";

const ledger = (table: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
      SELECT migration_id, name FROM ${sql(table)} ORDER BY migration_id
    `;
    return rows.map((row) => [row.migration_id, row.name] as const);
  });

const dropAfterSandboxes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TRIGGER IF EXISTS trogon_task_deleted`;
  yield* sql`DROP TRIGGER IF EXISTS trogon_task_changed`;
  yield* sql`DROP TRIGGER IF EXISTS trogon_attempt_edited`;
  yield* sql`DROP TRIGGER IF EXISTS trogon_attempt_finished`;
  yield* sql`DROP TRIGGER IF EXISTS trogon_attempt_deleted`;
  yield* sql`DROP TABLE trogon_task_attempts`;
  yield* sql`DROP TABLE trogon_task_schedules`;
  yield* sql`DROP TABLE github_inbox_pages`;
  yield* sql`DROP TABLE github_inbox_outbox`;
  yield* sql`DROP TABLE github_inbox_done`;
});

const forkLedger: Array<readonly [number, string]> = [
  [1, "ManagedWorkspaceSlots"],
  [2, "ManagedWorkspaceGuestLeases"],
  [3, "ProjectCoordinatorWorkers"],
  [4, "BrokerSandboxes"],
  [5, "BrokerSandboxConversations"],
  [6, "SharedBrokerSandboxConversations"],
  [7, "GitHubInbox"],
  [8, "GitHubInboxIndexes"],
  [9, "TrogonTaskSchedules"],
  [10, "TrogonTaskAttempts"],
];

describe("fork migrations", () => {
  it.effect("a fresh database gets upstream and fork migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.isTrue(yield* hasPendingAnyMigrations());
      yield* runAllMigrations();

      assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), migrationManifest);
      assert.deepStrictEqual(yield* ledger("fork_sql_migrations"), forkLedger);
      const columns = yield* sql<{ readonly name: string }>`
        SELECT name FROM pragma_table_info('managed_workspace_slots')
      `;
      assert.include(
        columns.map((column) => column.name),
        "guest_deadline_ms",
      );
      assert.isFalse(yield* hasPendingAnyMigrations());
      assert.deepStrictEqual(yield* runAllMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([false, true])(
    "repairs legacy fork ids while keeping managed slots (coordinator backfill present: %s)",
    (hadCoordinator) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // A from-source fork build: upstream through 126, then the fork's schema recorded as 127 and 128.
        yield* runMigrations({ toMigrationInclusive: 126 });
        yield* runForkMigrations();
        yield* sql`DROP TABLE broker_sandbox_conversations`;
        yield* sql`DROP TABLE broker_sandboxes`;
        yield* dropAfterSandboxes;
        yield* sql`DROP TABLE fork_sql_migrations`;
        yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES
          (127, 'ManagedWorkspaceSlots'), (128, 'ManagedWorkspaceGuestLeases')
      `;
        if (hadCoordinator)
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (129, 'ProjectCoordinatorWorkers')`;
        yield* sql`
        INSERT INTO managed_workspace_slots (
          reservation_id, thread_id, preparation_id, project_root, binary, pool_config,
          pool_root, slot_count, repository, commit_sha, branch, path
        ) VALUES ('r1', 't1', 'p1', '/root', 'bin', 'cfg', '/pool', 1, 'repo', 'sha', 'main', '/slot')
      `;

        assert.isTrue(yield* hasPendingAnyMigrations());
        yield* runAllMigrations();

        assert.deepStrictEqual(yield* ledger("effect_sql_migrations"), migrationManifest);
        assert.deepStrictEqual(yield* ledger("fork_sql_migrations"), forkLedger);
        const rows = yield* sql<{ readonly reservation_id: string }>`
        SELECT reservation_id FROM managed_workspace_slots
      `;
        assert.deepStrictEqual(rows, [{ reservation_id: "r1" }]);
        assert.isFalse(yield* hasPendingAnyMigrations());
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("repairs by id and name only", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 126 });
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (127, 'SomethingElse')`;
      yield* repairStaleForkMigrations();
      assert.deepStrictEqual(
        (yield* ledger("effect_sql_migrations")).filter(([id]) => id >= 127),
        [[127, "SomethingElse"]],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

it.effect(
  "preserves prior conversation custody while allowing another thread on the same resource",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runForkMigrations();
      yield* sql`DROP TABLE broker_sandbox_conversations`;
      yield* dropAfterSandboxes;
      yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id > 5`;
      yield* sql`CREATE TABLE broker_sandbox_conversations (
      thread_id TEXT PRIMARY KEY,resource_id TEXT NOT NULL UNIQUE,request_id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL,provider_instance_id TEXT NOT NULL,control_root TEXT NOT NULL,created_at_ms INTEGER NOT NULL
    ) STRICT`;
      yield* sql`INSERT INTO broker_sandbox_conversations VALUES ('first','resource','request-first','project','agent','/home/user/control',123)`;
      const before = yield* sql`SELECT * FROM broker_sandbox_conversations`;
      yield* runForkMigrations();
      assert.deepEqual(yield* sql`SELECT * FROM broker_sandbox_conversations`, before);
      yield* sql`INSERT INTO broker_sandbox_conversations VALUES ('second','resource','request-second','project','agent','/home/user/control',456)`;
      assert.equal(
        (yield* sql<{
          count: number;
        }>`SELECT count(*) AS count FROM broker_sandbox_conversations`)[0]?.count,
        2,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

const legacySandboxDatabase = Effect.fnUntraced(function* (level: 3 | 4 | 5) {
  const sql = yield* SqlClient.SqlClient;
  yield* runAllMigrations();
  yield* dropAfterSandboxes;
  yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id >= 3`;
  yield* sql`INSERT INTO fork_sql_migrations (migration_id,name,created_at) VALUES (3,'BrokerSandboxes','2026-01-01 00:00:03')`;
  if (level < 5) {
    yield* sql`DROP TABLE broker_sandbox_conversations`;
    if (level === 4)
      yield* sql`CREATE TABLE broker_sandbox_conversations (
      thread_id TEXT PRIMARY KEY,resource_id TEXT NOT NULL UNIQUE,request_id TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL,provider_instance_id TEXT NOT NULL,control_root TEXT NOT NULL,created_at_ms INTEGER NOT NULL
    ) STRICT`;
  }
  if (level >= 4) {
    yield* sql`INSERT INTO fork_sql_migrations (migration_id,name,created_at) VALUES (4,'BrokerSandboxConversations','2026-01-01 00:00:04')`;
    yield* sql`INSERT INTO broker_sandbox_conversations VALUES ('first','resource','request-first','project','agent','/home/user/control',123)`;
  }
  if (level === 5) {
    yield* sql`INSERT INTO fork_sql_migrations (migration_id,name,created_at) VALUES (5,'SharedBrokerSandboxConversations','2026-01-01 00:00:05')`;
    yield* sql`INSERT INTO broker_sandbox_conversations VALUES ('second','resource','request-second','project','agent','/home/user/control',456)`;
  }
  yield* sql`INSERT INTO broker_sandboxes (id,request_id,name,broker_name,configuration,timeout_ms,lease_id,state,deadline_ms,created_at_ms,observed_at_ms)
    VALUES ('resource','request-resource','Preserved resource','broker-resource','{}',900000,'00000000000000000000000001','running',4000000000000,100,200)`;
  const coordinator = projectCoordinatorThreadId(ProjectId.make("upgrade-project"));
  yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
    VALUES (${coordinator},'upgrade-project','Coordinator','test','full-access','default','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','{}')`;
  return coordinator;
});

it.effect.each([3, 4, 5] as const)(
  "adopts the exact old sandbox ledger through %s without losing custody or skipping coordinator backfill",
  (level) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const coordinator = yield* legacySandboxDatabase(level);
      const resources = yield* sql`SELECT * FROM broker_sandboxes`;
      const bindings =
        level < 4 ? [] : yield* sql`SELECT * FROM broker_sandbox_conversations ORDER BY thread_id`;
      const timestamps = yield* sql<{
        name: string;
        created_at: string;
      }>`SELECT name,created_at FROM fork_sql_migrations WHERE migration_id >= 3 ORDER BY name`;
      assert.isTrue(yield* hasPendingAnyMigrations());
      yield* runAllMigrations();
      assert.deepEqual(yield* ledger("fork_sql_migrations"), forkLedger);
      assert.deepEqual(yield* sql`SELECT * FROM broker_sandboxes`, resources);
      assert.deepEqual(
        yield* sql`SELECT * FROM broker_sandbox_conversations ORDER BY thread_id`,
        bindings,
      );
      assert.deepEqual(
        yield* sql`SELECT name,created_at FROM fork_sql_migrations WHERE name IN ('BrokerSandboxes','BrokerSandboxConversations','SharedBrokerSandboxConversations') AND migration_id <= ${level + 1} ORDER BY name`,
        timestamps,
      );
      assert.equal(
        (yield* sql<{
          pinnedAt: string;
        }>`SELECT json_extract(payload_json,'$.pinnedAt') AS "pinnedAt" FROM orchestration_v2_projection_threads WHERE thread_id = ${coordinator}`)[0]
          ?.pinnedAt,
        "2026-01-01T00:00:00.000Z",
      );
      assert.isFalse(yield* hasPendingAnyMigrations());
      assert.deepEqual(yield* runAllMigrations(), []);
      yield* sql`INSERT INTO broker_sandbox_conversations VALUES ('third','resource','request-third','project','agent','/home/user/control',789)`;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("upgrades the published main fork ledger without changing its existing receipts", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runAllMigrations();
    yield* sql`DROP TABLE broker_sandbox_conversations`;
    yield* sql`DROP TABLE broker_sandboxes`;
    yield* dropAfterSandboxes;
    yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id > 3`;
    const published = yield* sql`SELECT * FROM fork_sql_migrations ORDER BY migration_id`;
    assert.isTrue(yield* hasPendingAnyMigrations());
    yield* runAllMigrations();
    assert.deepEqual(yield* ledger("fork_sql_migrations"), forkLedger);
    assert.deepEqual(
      yield* sql`SELECT * FROM fork_sql_migrations WHERE migration_id <= 3 ORDER BY migration_id`,
      published,
    );
    assert.isFalse(yield* hasPendingAnyMigrations());
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each(["unknown-name", "missing-row", "old-plus-extra", "future-row"] as const)(
  "keeps an unrecognized or conflicting fork ledger pending and fails closed: %s",
  (kind) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (kind === "old-plus-extra") {
        yield* legacySandboxDatabase(5);
        yield* sql`INSERT INTO fork_sql_migrations (migration_id,name) VALUES (6,'SharedBrokerSandboxConversations')`;
      } else {
        yield* runAllMigrations();
        if (kind === "unknown-name")
          yield* sql`UPDATE fork_sql_migrations SET name = 'UnknownMigration' WHERE migration_id = 4`;
        if (kind === "missing-row")
          yield* sql`DELETE FROM fork_sql_migrations WHERE migration_id = 4`;
        if (kind === "future-row")
          yield* sql`INSERT INTO fork_sql_migrations (migration_id,name) VALUES (${forkLedger.length + 1},'FutureMigration')`;
      }
      const before = yield* sql`SELECT * FROM fork_sql_migrations ORDER BY migration_id`;
      assert.isTrue(yield* hasPendingAnyMigrations());
      assert.equal((yield* Effect.exit(runAllMigrations()))._tag, "Failure");
      assert.deepEqual(yield* sql`SELECT * FROM fork_sql_migrations ORDER BY migration_id`, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "does not consume a stale upstream receipt when its fork destination is occupied by another name",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 126 });
      yield* runForkMigrations();
      yield* sql`UPDATE fork_sql_migrations SET name = 'UnknownMigration' WHERE migration_id = 3`;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id,name) VALUES (127,'ManagedWorkspaceSlots'),(128,'ManagedWorkspaceGuestLeases'),(129,'ProjectCoordinatorWorkers')`;
      const beforeFork = yield* sql`SELECT * FROM fork_sql_migrations ORDER BY migration_id`;
      const beforeUpstream = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
      assert.equal((yield* Effect.exit(repairStaleForkMigrations()))._tag, "Failure");
      assert.deepEqual(
        yield* sql`SELECT * FROM fork_sql_migrations ORDER BY migration_id`,
        beforeFork,
      );
      assert.deepEqual(
        yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
        beforeUpstream,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
