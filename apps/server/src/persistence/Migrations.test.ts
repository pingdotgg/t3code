import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Migrator from "effect/sql/Migrator";
import * as CliError from "effect/cli/CliError";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts/server";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import PairingLinkRemainingUses from "./AkMigrations/189_PairingLinkRemainingUses.ts";
import TailscalePairingWindow from "./AkMigrations/190_TailscalePairingWindow.ts";
import ScheduledTaskWatchGate from "./AkMigrations/191_ScheduledTaskWatchGate.ts";
import Swarms from "./AkMigrations/192_Swarms.ts";
import IssueAutoFix from "./AkMigrations/193_IssueAutoFix.ts";
import SharedSessionSubagentIndexes from "./Migrations/189_SharedSessionSubagentIndexes.ts";
import LaunchNotices from "./Migrations/190_LaunchNotices.ts";
import {
  BUILD_MIGRATION_HEAD,
  checkMigrationHistory,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;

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

const seedLegacyAk = Effect.fn("seedLegacyAk")(function* (throughId: number) {
  yield* runMigrations({ toMigrationInclusive: 188 });
  const tail = Migrator.fromRecord({
    "189_PairingLinkRemainingUses": PairingLinkRemainingUses,
    "190_TailscalePairingWindow": TailscalePairingWindow,
    "191_ScheduledTaskWatchGate": ScheduledTaskWatchGate,
    "192_Swarms": Swarms,
    "193_IssueAutoFix": IssueAutoFix,
    "194_SharedSessionSubagentIndexes": SharedSessionSubagentIndexes,
    "195_LaunchNotices": LaunchNotices,
  });
  yield* Migrator.make({})({
    loader: Effect.map(tail, (entries) => entries.filter(([id]) => id <= throughId)),
  });
});

describe("AK Code migrations", () => {
  it.effect(
    "preserves an AK 195 chat and both histories, without permitting a Nightly 161 downgrade",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedLegacyAk(195);
        yield* sql`UPDATE effect_sql_migrations SET created_at = '2026-12-01' WHERE migration_id >= 189`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
          VALUES ('message', 'chat', 'user', 0, '2026-12-01', '2026-12-01', '{"text":"Keep this chat"}')
        `;
        yield* sql`INSERT INTO swarms VALUES ('group', 'chat', 'running', '{}')`;
        yield* sql`INSERT INTO launch_notices VALUES ('notice', 'chat', NULL, 'worker', 'project', 'run', NULL, '2027-01-01')`;
        const original = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
        const extensions = yield* sql`
          SELECT * FROM effect_sql_migrations WHERE migration_id BETWEEN 189 AND 193 ORDER BY migration_id
        `;
        const messages = yield* sql`SELECT * FROM orchestration_v2_projection_messages`;
        const swarms = yield* sql`SELECT * FROM swarms`;
        const notices = yield* sql`SELECT * FROM launch_notices`;

        yield* runMigrations();
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM ak_code_legacy_migrations ORDER BY migration_id`,
          original,
        );
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM ak_code_migrations ORDER BY migration_id`,
          extensions,
        );
        assert.deepStrictEqual(yield* history, migrationManifest);
        assert.deepStrictEqual(
          yield* sql`SELECT migration_id, name, created_at FROM effect_sql_migrations WHERE migration_id IN (189,190) ORDER BY migration_id`,
          [
            { migration_id: 189, name: "SharedSessionSubagentIndexes", created_at: "2026-12-01" },
            { migration_id: 190, name: "LaunchNotices", created_at: "2026-12-01" },
          ],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM orchestration_v2_projection_messages`,
          messages,
        );
        assert.deepStrictEqual(yield* sql`SELECT * FROM swarms`, swarms);
        assert.deepStrictEqual(yield* sql`SELECT * FROM launch_notices`, notices);

        yield* sql`PRAGMA query_only = ON`;
        const rows = yield* sql<{
          id: number;
          name: string;
        }>`SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id`;
        assert.isUndefined(checkMigrationHistory(rows).reason);
        assert.include(checkMigrationHistory(rows, 161).reason, "latest migration is 161");
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses a lookalike AK history and rolls back an interrupted extension upgrade", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedLegacyAk(190);
      const original = yield* history;
      yield* sql`UPDATE effect_sql_migrations SET name = 'UnrelatedChange' WHERE migration_id = 190`;
      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.deepStrictEqual((yield* history).at(-1), [190, "UnrelatedChange"]);
      yield* sql`UPDATE effect_sql_migrations SET name = 'TailscalePairingWindow' WHERE migration_id = 190`;

      yield* sql`ALTER TABLE auth_tailscale_pairing_window RENAME TO missing_window`;
      yield* Effect.flip(runMigrations());
      assert.deepStrictEqual(yield* history, original);
      yield* sql`ALTER TABLE missing_window RENAME TO auth_tailscale_pairing_window`;

      yield* sql`CREATE TABLE issue_autofix_rules (id TEXT)`;
      assert.include((yield* Effect.flip(runMigrations())).message, "193_IssueAutoFix");
      assert.deepStrictEqual(yield* history, original);
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_schema WHERE name LIKE 'ak_code_%' OR name = 'swarms'`,
        [],
      );
      yield* sql`DROP TABLE issue_autofix_rules`;
      yield* runMigrations();
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(yield* sql`SELECT COUNT(*) AS count FROM ak_code_migrations`, [
        { count: 5 },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

describe("runMigrations", () => {
  it.effect("backfills each thread head and retains item order across the progress migration", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 193 });
      const at = "2026-01-01T00:00:00.000Z";
      for (const id of ["a", "b"])
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES(${id},'p',${id},'codex','full-access','default',${at},${at},'{}')`;
      yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,actor_kind,payload_json,metadata_json,application_event_version)
        VALUES ('e1','thread','a',1,'thread.created',${at},'user','{}','{}',2), ('e2','thread','b',1,'thread.created',${at},'user','{}','{}',2),
          ('e3','thread','a',2,'turn-item.updated',${at},'user','{}','{}',2)`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,ordinal,type,status,updated_at,payload_json)
        VALUES('i','a',12,'command_execution','running',${at},'{}')`;
      yield* runMigrations();
      assert.deepEqual(
        (yield* sql`SELECT last_sequence FROM orchestration_v2_projection_threads ORDER BY thread_id`).map(
          (row) => row.last_sequence,
        ),
        [3, 2],
      );
      assert.deepEqual(
        (yield* sql`SELECT ordinal FROM orchestration_v2_projection_turn_items INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx WHERE inline_work_output >= 0 AND thread_id='a'`).map(
          (row) => row.ordinal,
        ),
        [12],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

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
      assert.equal(CliError.getUserMessage(failure), failure.message);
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
      yield* runMigrations({ toMigrationInclusive: 163 });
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

  it.effect("builds the authored and resuming message indexes past a malformed user message", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 183 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('broken', 'thread-a', 'user', 0, '2026-01-01', '2026-01-01', 'not json')
      `;

      yield* runMigrations({ toMigrationInclusive: 186 });

      const indexes = yield* sql`PRAGMA index_list(orchestration_v2_projection_messages)`;
      assert.includeMembers(
        indexes.map((index) => index.name),
        [
          "orchestration_v2_projection_messages_latest_authored_idx",
          "orchestration_v2_projection_messages_resuming_idx",
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refreshes the search text of settled messages with multiline or quoted code", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 187 });
      const code = "Find `before\nold\\_東京\nafter`.";
      const stale = "Find `before\nold_東京\nafter`.";
      const quote = serializeAssistantCitation({
        version: 1,
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        messageId: MessageId.make("message"),
        text: "東京",
        start: 0,
        end: 2,
        prefix: "",
        suffix: "",
      });
      const insert = (
        id: string,
        streaming: number,
        text: string,
        searchText: string | null,
      ) => sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
        ) VALUES (
          ${id}, 'thread', 'user', ${streaming}, '2026-12-01T00:00:00.000Z',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify({ text })}, ${searchText}
        )
      `;
      yield* insert("code", 0, code, stale);
      yield* insert("quote", 0, `See \`${quote}\`.`, null);
      yield* insert("streaming", 1, code, stale);

      yield* runMigrations({ toMigrationInclusive: 188 });

      const rows = yield* sql`
        SELECT message_id, search_text, cjk_bigrams
        FROM orchestration_v2_projection_messages ORDER BY message_id
      `;
      assert.deepStrictEqual(rows, [
        { message_id: "code", search_text: null, cjk_bigrams: "東京" },
        { message_id: "quote", search_text: "See `東京`.", cjk_bigrams: "東京" },
        { message_id: "streaming", search_text: stale, cjk_bigrams: null },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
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
