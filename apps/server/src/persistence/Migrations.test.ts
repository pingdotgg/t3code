import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import { migrationManifest, runMigrations } from "./Migrations.ts";
import InferenceRequests from "./Migrations/Mncode007_InferenceRequests.ts";
import Training from "./Migrations/Mncode008_Training.ts";
import { mncodeMigrationManifest, runMncodeMigrations } from "./MncodeMigrations.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = Math.max(...migrationManifest.map(([id]) => id)) + 1;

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
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'FutureMainMigration')
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      for (const [id, name] of v2Migrations) {
        assert.include(String(exit), `${id}_${name} (recorded: nothing)`);
      }
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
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
        steps,
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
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

  it.effect("drops the unused correlation index and keeps correlation values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json
        )
        VALUES (
          'event-1', 'thread', 'thread-1', 0, 'thread.created', '2026-01-01T00:00:00.000Z',
          'command-1', NULL, 'correlation-1', 'client', '{}', '{}'
        )
      `;

      yield* runMigrations();

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'orchestration_events' AND sql IS NOT NULL
      `;
      const indexNames = indexes.map((row) => row.name);
      assert.notInclude(indexNames, "idx_orch_events_correlation_id");
      for (const kept of [
        "idx_orch_events_stream_version",
        "idx_orch_events_stream_sequence",
        "idx_orch_events_command_id",
        "idx_orchestration_events_agent_stream_sequence",
      ]) {
        assert.include(indexNames, kept);
      }
      const events = yield* sql<{ readonly correlation_id: string | null }>`
        SELECT correlation_id FROM orchestration_events WHERE event_id = 'event-1'
      `;
      assert.deepStrictEqual(events, [{ correlation_id: "correlation-1" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([30, 54])("still starts with a site-local migration at id %s", (id) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        UPDATE effect_sql_migrations SET name = 'SiteLocalMigration' WHERE migration_id = ${id}
      `;

      assert.deepStrictEqual(yield* runMigrations(), v2Migrations);
      assert.isAbove(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("only checks V2 migrations within the requested limit", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 55 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (56, 'SiteLocalMigration'), (${newerMigrationId}, 'NewerV2Migration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      const exit = yield* Effect.exit(runMigrations({ toMigrationInclusive: 56 }));
      assert.isTrue(Exit.isFailure(exit));
      assert.include(
        String(exit),
        "56_RemoveRedundantProjectionIndexes (recorded: SiteLocalMigration)",
      );
      assert.notInclude(String(exit), "57_ScheduledTaskWebhooks");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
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
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("reapplies peer link migrations whose ledger rows are missing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 72 });
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id BETWEEN 70 AND 72`;

      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id >= 70),
      );
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("still starts after a newer build recorded a later V2 migration", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("creates inference_requests and all training tables with their indexes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* runMncodeMigrations();

      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table'
      `;
      const tableNames = tables.map((row) => row.name);
      for (const expected of [
        "inference_requests",
        "training_datasets",
        "training_curated_threads",
        "training_jobs",
        "training_artifacts",
        "training_eval_runs",
      ]) {
        assert.include(tableNames, expected);
      }

      const inferenceCols = yield* sql<{ readonly name: string }>`
        PRAGMA table_info(inference_requests)
      `;
      assert.deepStrictEqual(
        inferenceCols.map((col) => col.name),
        [
          "request_id",
          "server_id",
          "model",
          "thread_id",
          "run_id",
          "purpose",
          "status",
          "received_at",
          "queue_wait_ms",
          "ttft_ms",
          "decode_ms",
          "duration_ms",
          "prompt_tokens",
          "cached_prompt_tokens",
          "completion_tokens",
          "parent_run_id",
          "fallback_from",
          "static_prefix_hash",
          "failure_cause",
          "upstream_http_status",
          "reasoning_tokens",
        ],
      );

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL
      `;
      const indexNames = indexes.map((row) => row.name);
      for (const expected of [
        "idx_inference_requests_received",
        "idx_inference_requests_thread",
        "training_datasets_created_idx",
        "training_curated_threads_thread_idx",
        "training_jobs_status_created_idx",
        "training_jobs_dataset_idx",
        "training_artifacts_created_idx",
        "training_eval_runs_artifact_idx",
      ]) {
        assert.include(indexNames, expected);
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const entries = yield* fs.readDirectory(dir);
    const files = entries.flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
    const forkFiles = entries.flatMap((name) => {
      const match = /^Mncode(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      forkFiles.toSorted(([a], [b]) => a - b),
      mncodeMigrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "tracks fork migrations in mncode_migrations without touching upstream effect_sql_migrations ids",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* runMncodeMigrations();

      assert.deepStrictEqual(yield* history, migrationManifest);
      const forkRows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM mncode_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        forkRows.map((row) => [row.migration_id, row.name] as const),
        mncodeMigrationManifest,
      );
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name IN ('orchestration_v2_stretch_budgets', 'mcp_audit', 'mcp_approvals', 'agent_memory_entries')
        ORDER BY name
      `;
      assert.deepStrictEqual(
        tables.map((row) => row.name),
        ["agent_memory_entries", "mcp_approvals", "mcp_audit", "orchestration_v2_stretch_budgets"],
      );

      // Re-checking under query_only must perform zero writes.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "reconciles legacy 122_AgentControlPlane from effect_sql_migrations into mncode_migrations",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 121 });
      yield* runMncodeMigrations();
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (122, 'AgentControlPlane')
      `;

      const warnings: Array<string> = [];
      const infos: Array<string> = [];
      const logger = Logger.make((options) => {
        if (options.logLevel === "Warn") {
          warnings.push(String(options.message));
        } else if (options.logLevel === "Info") {
          infos.push(String(options.message));
        }
      });

      const applied = yield* runMigrations().pipe(
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      );

      assert.deepStrictEqual(
        applied,
        migrationManifest.filter(([id]) => id > 121),
      );
      assert.isTrue(
        infos.some((msg) => msg.includes(DATABASE_MIGRATIONS_FINISHED_MESSAGE)),
        "upgrade must pair start and finish logs",
      );
      assert.deepStrictEqual(yield* history, migrationManifest);
      const forkRows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM mncode_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        forkRows.map((row) => [row.migration_id, row.name] as const),
        mncodeMigrationManifest,
      );
      assert.deepStrictEqual(warnings, []);

      // Subsequent reads under query_only perform zero writes.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "reconciles legacy 122_AgentControlPlane when mncode_migrations table does not exist yet",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 121 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (122, 'AgentControlPlane')
      `;

      yield* runMigrations();

      assert.deepStrictEqual(yield* history, migrationManifest);
      const forkRows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM mncode_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        forkRows.map((row) => [row.migration_id, row.name] as const),
        [[1, "AgentControlPlane"] as const],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("does not delete non-fork migration id 122 from effect_sql_migrations", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 121 });
    yield* sql`
      INSERT INTO effect_sql_migrations (migration_id, name)
      VALUES (122, 'FutureUpstreamMigration')
    `;

    assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));

    assert.deepStrictEqual(yield* history, [
      ...migrationManifest.filter(([id]) => id < 122),
      [122, "FutureUpstreamMigration"] as const,
    ]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("upgrades deployed inference and training receipts without rebuilding their tables", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 119 });
    yield* InferenceRequests;
    yield* Training;
    yield* sql`
      INSERT INTO effect_sql_migrations (migration_id, name, created_at)
      VALUES (120, 'InferenceRequests', '2026-12-01 01:00:00'),
             (121, 'Training', '2026-12-01 02:00:00')
    `;
    yield* sql`
      INSERT INTO inference_requests (request_id, server_id, model, purpose, status, received_at)
      VALUES ('request', 'server', 'model', 'test', 'ok', 42)
    `;
    yield* sql`
      INSERT INTO training_datasets (
        dataset_id, name, objective, filter_json, redaction_options_json, redaction_audit_json,
        storage_path, provenance_hash, source_thread_ids_json, train_count, valid_count,
        test_count, estimated_tokens, size_bytes, created_at
      ) VALUES ('dataset', 'test', 'sft', '{}', '{}', '{}', '', 'hash', '[]', 1, 0, 0, 2, 3, 'now')
    `;

    assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 120 }), [
      [120, "PeerLinkReachabilityErrors"],
    ]);
    assert.deepStrictEqual(
      yield* runMigrations(),
      migrationManifest.filter(([id]) => id > 120),
    );
    yield* runMncodeMigrations();
    assert.deepStrictEqual(yield* history, migrationManifest);
    assert.deepStrictEqual(
      Array.from(
        yield* sql`SELECT applied_at FROM mncode_migrations WHERE migration_id IN (7, 8) ORDER BY migration_id`,
        (row) => row.applied_at,
      ),
      ["2026-12-01 01:00:00", "2026-12-01 02:00:00"],
    );
    assert.lengthOf(yield* sql`SELECT 1 FROM inference_requests WHERE request_id = 'request'`, 1);
    assert.lengthOf(yield* sql`SELECT 1 FROM training_datasets WHERE dataset_id = 'dataset'`, 1);
    assert.deepStrictEqual(yield* runMigrations(), []);
    assert.deepStrictEqual(yield* runMncodeMigrations(), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("rolls back receipt transfer when a fork migration ID is occupied", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 119 });
    yield* InferenceRequests;
    yield* Training;
    yield* sql`
      INSERT INTO effect_sql_migrations (migration_id, name)
      VALUES (120, 'InferenceRequests'), (121, 'Training')
    `;
    yield* sql`
      CREATE TABLE mncode_migrations (
        migration_id INTEGER PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )
    `;
    yield* sql`
      INSERT INTO mncode_migrations (migration_id, name, applied_at)
      VALUES (8, 'UnexpectedMigration', '2026-12-01 02:00:00')
    `;
    const before = yield* history;
    const exit = yield* Effect.exit(runMigrations());
    assert.isTrue(Exit.isFailure(exit));
    assert.include(String(exit), "UnexpectedMigration");
    assert.deepStrictEqual(yield* history, before);
    assert.lengthOf(yield* sql`SELECT 1 FROM mncode_migrations WHERE migration_id = 7`, 0);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
