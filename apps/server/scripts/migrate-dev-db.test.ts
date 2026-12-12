// oxlint-disable effecttsgo/node-builtin-import -- the migration test copies real SQLite files.
import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as TurnBlobStore from "../src/orchestration-v2/TurnBlobStore.ts";
import { runMigrations } from "../src/persistence/Migrations.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { dropResumableFamilies, runMigrateDevDb } from "./migrate-dev-db.ts";

const withDatabase = <A, E, R>(
  databasePath: string,
  effect: Effect.Effect<A, E, R | SqlClient.SqlClient>,
) => effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));

/** Turn items of a database, with their blob files where the server keeps them. */
const withTurnItems = <A, E, R>(
  databasePath: string,
  effect: Effect.Effect<A, E, R>,
  blobs?: TurnBlobStore.TurnBlobStoreShape,
) =>
  Effect.flatMap(Path.Path, (path) =>
    effect.pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: databasePath })),
          Layer.provide(
            blobs === undefined
              ? TurnBlobStore.layerAt(path.join(path.dirname(databasePath), "turn-blobs"))
              : Layer.succeed(TurnBlobStore.TurnBlobStore, blobs),
          ),
        ),
      ),
    ),
  );

/** Stores a command output above the blob threshold, as the server's projection does. */
const writeLargeOutput = (
  databasePath: string,
  threadId: ThreadId,
  itemId: TurnItemId,
  output: string,
  blobs?: TurnBlobStore.TurnBlobStoreShape,
) =>
  withTurnItems(
    databasePath,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const at = DateTime.makeUnsafe("2026-08-01T00:00:00.000Z");
      yield* sql.withTransaction(
        store.apply({
          id: EventId.make(`event:${itemId}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: at,
          payload: {
            id: itemId,
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "Large output",
            startedAt: at,
            completedAt: at,
            updatedAt: at,
            type: "command_execution",
            input: "cat log",
            output,
          },
        }),
      );
    }),
    blobs,
  );

const readOutput = (databasePath: string, threadId: ThreadId, itemId: TurnItemId) =>
  withTurnItems(
    databasePath,
    Effect.flatMap(ProjectionStore.ProjectionStoreV2, (store) =>
      store.getTurnItem({ threadId, itemId }),
    ),
  ).pipe(Effect.map((item) => (item?.type === "command_execution" ? item.output : null)));

const insertPeerLink = (sql: SqlClient.SqlClient) => sql`INSERT INTO peer_environment_links
  (environment_id, secret_name, label, urls_json, access, linked_at, expires_at)
  VALUES ('environment-box', 'peer-link-box', 'Box', '["https://box.example"]', 'auto',
    '2026-08-01', '2027-08-01')`;

const createFixtureSource = Effect.fn("createMigrateDevDbFixtureSource")(function* (
  baseDir: string,
  toMigrationInclusive?: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = path.join(baseDir, "userdata");
  const databasePath = path.join(stateDir, "statev2.sqlite");
  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* withDatabase(
    databasePath,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive });

      const scripts = JSON.stringify([
        { id: "lint", name: "Lint", command: "vp lint", icon: "lint", runOnWorktreeCreate: false },
        {
          id: "teardown",
          name: "Teardown",
          command: "./teardown",
          icon: "configure",
          runOnWorktreeCreate: false,
          runOnSettle: true,
        },
      ]);
      yield* sql`INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
        VALUES
        ('project-kept', 'Kept', '/tmp/kept', ${scripts}, '2026-08-01', '2026-08-01', NULL),
        ('project-deleted', 'Deleted', '/tmp/deleted', '[]', '2026-08-01', '2026-08-02', '2026-08-02'),
        ('project-forks', 'Forks', '/tmp/forks', '[]', '2026-08-01', '2026-08-01', NULL)`;

      const forkPayload =
        '{"lineage":{"parentThreadId":"stopped-thread","relationshipToParent":"fork","rootThreadId":"stopped-thread"}}';
      const subagentPayload =
        '{"lineage":{"parentThreadId":"subagent-parent","relationshipToParent":"subagent","rootThreadId":"subagent-parent"},"forkedFrom":{"type":"node","nodeId":"node-1"}}';
      const watchedPayload = JSON.stringify({
        pullRequests: [
          {
            host: "github.com",
            repository: "owner/repo",
            number: 7,
            url: "https://github.com/owner/repo/pull/7",
            source: "agent",
            linkedAt: "2026-08-01T00:00:00.000Z",
            snapshot: null,
            stack: null,
            watch: {
              startedAt: "2026-08-01T00:00:00.000Z",
              headSha: null,
              failedChecks: [],
              passed: false,
              passedChecks: [],
              remarksThrough: "2026-08-01T00:00:00.000Z",
              remarkIds: [],
              conflicting: false,
              wakes: 0,
            },
          },
        ],
      });
      const threads = [
        ["stopped-thread", "project-kept", "completed", watchedPayload, "2026-08-01"],
        ["fork-thread", "project-kept", "completed", forkPayload, "2026-08-02"],
        ["running-thread", "project-kept", "running", "{}", "2026-08-05"],
        ["settled-thread", "project-kept", "completed", '{"settledAt":"2026-08-01"}', "2026-08-05"],
        [
          "archived-thread",
          "project-kept",
          "completed",
          '{"archivedAt":"2026-08-01"}',
          "2026-08-05",
        ],
        [
          "limit-thread",
          "project-kept",
          "completed",
          '{"limitRecovery":{"autoResume":true}}',
          "2026-08-05",
        ],
        ["subagent-parent", "project-kept", "completed", "{}", "2026-08-05"],
        ["subagent-child", "project-kept", "completed", subagentPayload, "2026-08-05"],
        ["deleted-project-thread", "project-deleted", "completed", "{}", "2026-08-05"],
        // A fork stays listed after its source is archived; a side chat never is.
        [
          "archived-root",
          "project-forks",
          "completed",
          '{"archivedAt":"2026-08-01"}',
          "2026-08-01",
        ],
        [
          "listed-fork",
          "project-forks",
          "completed",
          '{"lineage":{"parentThreadId":"archived-root","relationshipToParent":"fork","rootThreadId":"archived-root"}}',
          "2026-08-02",
        ],
        [
          "archived-chat-root",
          "project-forks",
          "completed",
          '{"archivedAt":"2026-08-01"}',
          "2026-08-01",
        ],
        [
          "side-chat",
          "project-forks",
          "completed",
          '{"lineage":{"parentThreadId":"archived-chat-root","relationshipToParent":"fork","rootThreadId":"archived-chat-root","sideChat":true}}',
          "2026-08-02",
        ],
        // Finished, but startup recovery would deliver its unread steer and start a turn.
        ["steer-thread", "project-kept", "completed", "{}", "2026-08-09"],
      ] as const;
      for (const [threadId, projectId, runStatus, payload, updatedAt] of threads) {
        yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
          VALUES (${threadId}, ${projectId}, ${threadId}, 'codex', 'full-access', 'default', '2026-08-01', ${updatedAt}, ${payload})`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES (${`run-${threadId}`}, ${threadId}, 1, 'codex', ${runStatus}, '2026-08-01', '{}')`;
        yield* sql`INSERT INTO orchestration_events
          (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
          VALUES (${`event-${threadId}`}, 'thread', ${threadId}, 0, 'thread.created', '2026-08-01', 'user', '{}', '{}', 2)`;
      }
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('steer-item', 'steer-thread', 'run-steer-thread', 2, 'user_message', 'pending',
          '2026-08-09', '{"inputIntent":"steer"}')`;
      // A V1 thread the server already imported must not trip the legacy guard.
      yield* sql`INSERT INTO projection_threads
        (thread_id, project_id, title, model_selection_json, runtime_mode, created_at, updated_at)
        VALUES ('stopped-thread', 'project-kept', 'stopped-thread',
          '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', '2026-08-01', '2026-08-01')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions
        (provider_session_id, thread_id, provider, status, updated_at, payload_json)
        VALUES ('session-shared', 'running-thread', 'codex', 'stopped', '2026-08-01', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_session_bindings
        (provider_session_id, thread_id)
        VALUES ('session-shared', 'running-thread'), ('session-shared', 'stopped-thread')`;
      yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
        (context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at, payload_json)
        VALUES ('transfer-1', 'archived-thread', 'stopped-thread', 'provider_handoff', 'completed', '2026-08-01', '{}')`;
      yield* sql`INSERT INTO scheduled_tasks
        (task_id, title, prompt, enabled, schedule_json, project_id, workspace_strategy_json,
          model_selection_json, runtime_mode, interaction_mode, created_by, creation_source,
          created_at, updated_at, last_run_status, run_count)
        VALUES ('task-1', 'Nightly', 'Run it', 1, '{}', 'project-kept', '{}', '{}',
          'full-access', 'default', 'user', 'user', '2026-08-01', '2026-08-01', 'never', 0)`;
      yield* sql`INSERT INTO scheduled_task_webhook_replay_keys
        (task_id, replay_key, delivery_id, expires_at)
        VALUES ('task-1', 'replay-1', 'delivery-1', 1900000000000)`;
      yield* sql`INSERT INTO scheduled_task_webhook_pending
        (delivery_id, task_id, coalesce_key, due_at, task_json, request_json, delivery_ids_json)
        VALUES ('delivery-1', 'task-1', 'key-1', 1900000000000, '{}', '{}', '[]')`;
      yield* sql`INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
        VALUES ('session-1', 'user', '[]', 'pairing', '2026-08-01', '2027-08-01')`;
      if (toMigrationInclusive === undefined) yield* insertPeerLink(sql);
    }),
  );
  return databasePath;
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))("migrate-dev-db", (it) => {
  it.effect("keeps stopped and settled thread families and clears pending work", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-src-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const threadId = ThreadId.make("stopped-thread");
      const itemId = TurnItemId.make("turn-item:large-output");
      const largeOutput = "copied output line\n".repeat(1_000);
      yield* writeLargeOutput(source, threadId, itemId, largeOutput);

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      );

      assert.equal(result.databasePath, path.join(destDir, "userdata", "statev2.sqlite"));
      assert.equal(yield* readOutput(result.databasePath, threadId, itemId), largeOutput);
      const kept = yield* withDatabase(
        result.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const threads = yield* sql<{ thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads ORDER BY thread_id`;
          const events = yield* sql<{ stream_id: string }>`
            SELECT stream_id FROM orchestration_events ORDER BY stream_id`;
          const sessions = yield* sql<{ provider_session_id: string }>`
            SELECT provider_session_id FROM orchestration_v2_projection_provider_sessions`;
          const [pullRequest] = yield* sql<{ url: string | null; watch: string | null }>`
            SELECT
              json_extract(payload_json, '$.pullRequests[0].url') AS url,
              json_extract(payload_json, '$.pullRequests[0].watch') AS watch
            FROM orchestration_v2_projection_threads WHERE thread_id = 'stopped-thread'`;
          const [project] = yield* sql<{ scripts_json: string }>`
            SELECT scripts_json FROM projection_projects WHERE project_id = 'project-kept'`;
          const [leftovers] = yield* sql<{
            auth: number;
            tasks: number;
            webhooks: number;
            transfers: number;
            links: number;
          }>`
            SELECT
              (SELECT COUNT(*) FROM auth_sessions) AS auth,
              (SELECT COUNT(*) FROM scheduled_tasks) AS tasks,
              (SELECT COUNT(*) FROM scheduled_task_webhook_replay_keys) +
                (SELECT COUNT(*) FROM scheduled_task_webhook_pending) AS webhooks,
              (SELECT COUNT(*) FROM orchestration_v2_projection_context_transfers) AS transfers,
              (SELECT COUNT(*) FROM peer_environment_links) AS links`;
          return { threads, events, sessions, pullRequest, project, leftovers };
        }),
      );
      assert.deepStrictEqual(
        kept.threads.map((row) => row.thread_id),
        ["archived-root", "fork-thread", "listed-fork", "settled-thread", "stopped-thread"],
      );
      assert.deepStrictEqual(
        kept.events.map((row) => row.stream_id),
        ["archived-root", "fork-thread", "listed-fork", "settled-thread", "stopped-thread"],
      );
      assert.deepStrictEqual(
        kept.sessions.map((row) => row.provider_session_id),
        ["session-shared"],
      );
      assert.deepStrictEqual(
        kept.pullRequest,
        { url: "https://github.com/owner/repo/pull/7", watch: null },
        "copied pull request links keep their history but stop being watched",
      );
      assert.deepStrictEqual(
        JSON.parse(kept.project?.scripts_json ?? "[]"),
        [
          {
            id: "lint",
            name: "Lint",
            command: "vp lint",
            icon: "lint",
            runOnWorktreeCreate: false,
          },
          {
            id: "teardown",
            name: "Teardown",
            command: "./teardown",
            icon: "configure",
            runOnWorktreeCreate: false,
          },
        ],
        "copied project scripts stay listed but never run on settle in the original checkout",
      );
      assert.deepStrictEqual(kept.leftovers, {
        auth: 0,
        tasks: 0,
        webhooks: 0,
        transfers: 0,
        links: 0,
      });
    }),
  );

  it.effect("keeps the bodies its snapshot names after the source removes their files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-src-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const threadId = ThreadId.make("stopped-thread");
      const itemId = TurnItemId.make("turn-item:large-output");
      const largeOutput = "snapshot output line\n".repeat(1_000);
      yield* writeLargeOutput(source, threadId, itemId, largeOutput);
      // A live server unlinks a replaced body once its grace window passes, which seeding a
      // large database outlasts.
      const sourceBlobs = path.join(path.dirname(source), "turn-blobs");
      const unlinkAfterSnapshot: Console.Console = Object.assign(
        Object.create(globalThis.console),
        {
          log: (message: unknown) => {
            if (String(message).startsWith("Running migrations")) {
              NodeFS.rmSync(sourceBlobs, { recursive: true, force: true });
            }
          },
        },
      );

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      ).pipe(Effect.provideService(Console.Console, unlinkAfterSnapshot));

      assert.isFalse(NodeFS.existsSync(sourceBlobs));
      assert.equal(yield* readOutput(result.databasePath, threadId, itemId), largeOutput);
    }),
  );

  it.effect("keeps a body a live server replaces and cleans up while the seed copies it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-src-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      // A live server's database, which a writer can commit to while the seed reads it.
      yield* withDatabase(
        source,
        Effect.flatMap(SqlClient.SqlClient, (sql) => sql`PRAGMA journal_mode = WAL`),
      );
      const sourceBlobs = path.join(path.dirname(source), "turn-blobs");
      // The live server's store, whose release queue outlives each of its writes.
      const live = Context.get(
        yield* Layer.build(TurnBlobStore.layerAt(sourceBlobs)),
        TurnBlobStore.TurnBlobStore,
      );
      const threadId = ThreadId.make("stopped-thread");
      const itemId = TurnItemId.make("turn-item:large-output");
      const selected = "selected output\n".padEnd(15_000, "x");
      yield* writeLargeOutput(source, threadId, itemId, selected, live);
      const [selectedFile] = (yield* fs.readDirectory(sourceBlobs, { recursive: true })).filter(
        (entry) => entry.endsWith(".blob"),
      );
      const cleanUpLive = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* live.sweep(sql);
        yield* live.collectOrphans(sql);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: source })));
      // Once the seed's snapshot is open and before it stages files, the server replaces the
      // body and the grace window passes before its cleanup runs.
      const services = yield* Effect.context<Digest.Digest | FileSystem.FileSystem | Path.Path>();
      const replacement = "replaced\n".repeat(2_000);
      let replaced = false;
      const replaceBeforeStaging: Statement.Transformer = (statement) => {
        if (replaced || !statement.compile()[0].includes("src.orchestration_v2_turn_item_blobs")) {
          return Effect.succeed(statement);
        }
        replaced = true;
        return Effect.gen(function* () {
          yield* writeLargeOutput(source, threadId, itemId, replacement, live);
          yield* TestClock.adjust(TurnBlobStore.defaultTurnBlobPolicy.orphanGraceMs);
          yield* cleanUpLive;
        }).pipe(Effect.orDie, Effect.as(statement), Effect.provideContext(services));
      };

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      ).pipe(Effect.provideService(Statement.CurrentTransformer, replaceBeforeStaging));

      assert.isTrue(replaced);
      // The seed never writes into the source store; it rolls back the stale snapshot and retries
      // against the fresh snapshot, getting the full replacement body instead of an expiry notice.
      assert.equal(yield* readOutput(result.databasePath, threadId, itemId), replacement);
      const left = yield* fs.readDirectory(sourceBlobs, { recursive: true });
      assert.notInclude(left, selectedFile);
      assert.isEmpty(left.filter((entry) => entry.startsWith(".pin.")));
    }),
  );

  it.effect(
    "seeds cleanly from a read-only source turn-blobs directory without writing there",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-ro-src-" });
        const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-ro-dest-" });
        const source = yield* createFixtureSource(sourceDir);
        const sourceBlobs = path.join(path.dirname(source), "turn-blobs");
        const threadId = ThreadId.make("stopped-thread");
        const itemId = TurnItemId.make("turn-item:ro-output");
        const body = "read only source\n".padEnd(12_000, "r");
        yield* writeLargeOutput(source, threadId, itemId, body);
        yield* fs.chmod(sourceBlobs, 0o555);
        yield* Effect.addFinalizer(() => fs.chmod(sourceBlobs, 0o755).pipe(Effect.ignore));

        const result = yield* runMigrateDevDb(
          { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
          { sharedHome: sourceDir },
        );

        assert.equal(yield* readOutput(result.databasePath, threadId, itemId), body);
      }),
  );

  it.effect(
    "fails instead of silently dropping output if live writes race every snapshot retry",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-race-src-" });
        const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-race-dest-" });
        const source = yield* createFixtureSource(sourceDir);
        yield* withDatabase(
          source,
          Effect.flatMap(SqlClient.SqlClient, (sql) => sql`PRAGMA journal_mode = WAL`),
        );
        const sourceBlobs = path.join(path.dirname(source), "turn-blobs");
        const live = Context.get(
          yield* Layer.build(TurnBlobStore.layerAt(sourceBlobs)),
          TurnBlobStore.TurnBlobStore,
        );
        const threadId = ThreadId.make("stopped-thread");
        const itemId = TurnItemId.make("turn-item:always-racing");
        yield* writeLargeOutput(source, threadId, itemId, "initial\n".padEnd(15_000, "0"), live);
        const cleanUpLive = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* live.sweep(sql);
          yield* live.collectOrphans(sql);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: source })));
        const services = yield* Effect.context<Digest.Digest | FileSystem.FileSystem | Path.Path>();
        let attempt = 0;
        const replaceEverySnapshot: Statement.Transformer = (statement) => {
          const sqlText = statement.compile()[0];
          if (
            !sqlText.includes("src.orchestration_v2_turn_item_blobs") ||
            sqlText.includes("WHERE blob_key IN")
          ) {
            return Effect.succeed(statement);
          }
          attempt++;
          const nextBody = `attempt-${attempt}\n`.padEnd(15_000, String(attempt));
          return Effect.gen(function* () {
            yield* writeLargeOutput(source, threadId, itemId, nextBody, live);
            yield* TestClock.adjust(TurnBlobStore.defaultTurnBlobPolicy.orphanGraceMs);
            yield* cleanUpLive;
          }).pipe(Effect.orDie, Effect.as(statement), Effect.provideContext(services));
        };

        const failure = yield* runMigrateDevDb(
          { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
          { sharedHome: sourceDir },
        ).pipe(
          Effect.provideService(Statement.CurrentTransformer, replaceEverySnapshot),
          Effect.flip,
        );

        assert.equal(failure._tag, "MigrateDevDbPhaseError");
        assert.equal(attempt, 5);
      }),
  );

  it.effect(
    "retries again when a previously missing blob is restored and then replaced before staging",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceDir = yield* fs.makeTempDirectoryScoped({
          prefix: "migrate-dev-db-restore-src-",
        });
        const destDir = yield* fs.makeTempDirectoryScoped({
          prefix: "migrate-dev-db-restore-dest-",
        });
        const source = yield* createFixtureSource(sourceDir);
        yield* withDatabase(
          source,
          Effect.flatMap(SqlClient.SqlClient, (sql) => sql`PRAGMA journal_mode = WAL`),
        );
        const sourceBlobs = path.join(path.dirname(source), "turn-blobs");
        const live = Context.get(
          yield* Layer.build(TurnBlobStore.layerAt(sourceBlobs)),
          TurnBlobStore.TurnBlobStore,
        );
        const threadId = ThreadId.make("stopped-thread");
        const itemA = TurnItemId.make("turn-item:restore-a");
        const itemB = TurnItemId.make("turn-item:restore-b");
        const initialA = "initial-a\n".padEnd(15_000, "a");
        const replacementA = "replacement-a\n".padEnd(15_000, "r");
        const initialB = "initial-b\n".padEnd(15_000, "b");
        const replacementB = "replacement-b\n".padEnd(15_000, "z");
        yield* writeLargeOutput(source, threadId, itemA, initialA, live);
        const [fileA] = (yield* fs.readDirectory(sourceBlobs, { recursive: true })).filter(
          (entry) => entry.endsWith(".blob"),
        );
        const pathA = path.join(sourceBlobs, fileA!);
        const savedBytesA = yield* fs.readFile(pathA);
        // Remove A before the seed starts, and add healthy B.
        yield* fs.remove(pathA);
        yield* writeLargeOutput(source, threadId, itemB, initialB, live);

        const cleanUpLive = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* live.sweep(sql);
          yield* live.collectOrphans(sql);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: source })));
        const services = yield* Effect.context<Digest.Digest | FileSystem.FileSystem | Path.Path>();
        let attempt = 0;
        const raceRestoreThenReplace: Statement.Transformer = (statement) => {
          if (!statement.compile()[0].includes("src.orchestration_v2_turn_item_blobs")) {
            return Effect.succeed(statement);
          }
          attempt++;
          if (attempt === 1) {
            // Attempt 1 sees missing A and loses B to a concurrent write, forcing a retry.
            return Effect.gen(function* () {
              yield* writeLargeOutput(source, threadId, itemB, replacementB, live);
              yield* TestClock.adjust(TurnBlobStore.defaultTurnBlobPolicy.orphanGraceMs);
              yield* cleanUpLive;
              // Restore A on disk before Attempt 2 opens.
              yield* fs.writeFile(pathA, savedBytesA);
            }).pipe(Effect.orDie, Effect.as(statement), Effect.provideContext(services));
          }
          if (attempt === 2) {
            // Attempt 2 starts with restored A, then loses A to a concurrent replacement + sweep.
            return Effect.gen(function* () {
              yield* writeLargeOutput(source, threadId, itemA, replacementA, live);
              yield* TestClock.adjust(TurnBlobStore.defaultTurnBlobPolicy.orphanGraceMs);
              yield* cleanUpLive;
            }).pipe(Effect.orDie, Effect.as(statement), Effect.provideContext(services));
          }
          return Effect.succeed(statement);
        };

        const result = yield* runMigrateDevDb(
          { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
          { sharedHome: sourceDir },
        ).pipe(Effect.provideService(Statement.CurrentTransformer, raceRestoreThenReplace));

        assert.equal(attempt, 3);
        assert.equal(yield* readOutput(result.databasePath, threadId, itemA), replacementA);
        assert.equal(yield* readOutput(result.databasePath, threadId, itemB), replacementB);
      }),
  );

  it.effect(
    "clears staged hard links on retry so a source blob repaired by rename is copied intact",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceDir = yield* fs.makeTempDirectoryScoped({
          prefix: "migrate-dev-db-repair-src-",
        });
        const destDir = yield* fs.makeTempDirectoryScoped({
          prefix: "migrate-dev-db-repair-dest-",
        });
        const source = yield* createFixtureSource(sourceDir);
        yield* withDatabase(
          source,
          Effect.flatMap(SqlClient.SqlClient, (sql) => sql`PRAGMA journal_mode = WAL`),
        );
        const sourceBlobs = path.join(path.dirname(source), "turn-blobs");
        const live = Context.get(
          yield* Layer.build(TurnBlobStore.layerAt(sourceBlobs)),
          TurnBlobStore.TurnBlobStore,
        );
        const threadId = ThreadId.make("stopped-thread");
        const itemA = TurnItemId.make("turn-item:repaired-a");
        const itemB = TurnItemId.make("turn-item:racing-b");
        const intactA = "intact-a\n".padEnd(15_000, "a");
        const initialB = "initial-b\n".padEnd(15_000, "b");
        const replacementB = "replacement-b\n".padEnd(15_000, "z");
        yield* writeLargeOutput(source, threadId, itemA, intactA, live);
        const [fileA] = (yield* fs.readDirectory(sourceBlobs, { recursive: true })).filter(
          (entry) => entry.endsWith(".blob"),
        );
        const pathA = path.join(sourceBlobs, fileA!);
        const goodBytesA = yield* fs.readFile(pathA);
        // Corrupt A in place so Attempt 1 stages a hard link to the damaged inode.
        const damagedBytesA = new Uint8Array(goodBytesA);
        damagedBytesA[0] = damagedBytesA[0] === 0x61 ? 0x62 : 0x61;
        yield* fs.writeFile(pathA, damagedBytesA);
        yield* writeLargeOutput(source, threadId, itemB, initialB, live);

        const cleanUpLive = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* live.sweep(sql);
          yield* live.collectOrphans(sql);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: source })));
        const services = yield* Effect.context<Digest.Digest | FileSystem.FileSystem | Path.Path>();
        let attempt = 0;
        const repairBeforeRetry: Statement.Transformer = (statement) => {
          if (!statement.compile()[0].includes("src.orchestration_v2_turn_item_blobs")) {
            return Effect.succeed(statement);
          }
          attempt++;
          if (attempt === 1) {
            return Effect.gen(function* () {
              // Force a retry via B, and repair A atomically by rename onto a fresh inode.
              yield* writeLargeOutput(source, threadId, itemB, replacementB, live);
              yield* TestClock.adjust(TurnBlobStore.defaultTurnBlobPolicy.orphanGraceMs);
              yield* cleanUpLive;
            }).pipe(Effect.orDie, Effect.as(statement), Effect.provideContext(services));
          }
          if (attempt === 2) {
            // Repair A by rename before Attempt 2 stages blobs (new inode).
            return Effect.gen(function* () {
              const tmp = `${pathA}.repair`;
              yield* fs.writeFile(tmp, goodBytesA);
              yield* fs.rename(tmp, pathA);
            }).pipe(Effect.orDie, Effect.as(statement), Effect.provideContext(services));
          }
          return Effect.succeed(statement);
        };

        const result = yield* runMigrateDevDb(
          { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
          { sharedHome: sourceDir },
        ).pipe(Effect.provideService(Statement.CurrentTransformer, repairBeforeRetry));

        assert.equal(attempt, 2);
        assert.equal(yield* readOutput(result.databasePath, threadId, itemA), intactA);
        assert.equal(yield* readOutput(result.databasePath, threadId, itemB), replacementB);
      }),
  );

  it.effect(
    "fails cleanly when staging cleanup hits PermissionDenied before startup or before a retry",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sourceDir = yield* fs.makeTempDirectoryScoped({
          prefix: "migrate-dev-db-perm-src-",
        });
        const destDir = yield* fs.makeTempDirectoryScoped({
          prefix: "migrate-dev-db-perm-dest-",
        });
        const source = yield* createFixtureSource(sourceDir);
        yield* withDatabase(
          source,
          Effect.flatMap(SqlClient.SqlClient, (sql) => sql`PRAGMA journal_mode = WAL`),
        );
        const sourceBlobs = path.join(path.dirname(source), "turn-blobs");
        const live = Context.get(
          yield* Layer.build(TurnBlobStore.layerAt(sourceBlobs)),
          TurnBlobStore.TurnBlobStore,
        );
        const threadId = ThreadId.make("stopped-thread");
        const itemA = TurnItemId.make("turn-item:perm-a");
        const itemB = TurnItemId.make("turn-item:perm-b");
        const intactA = "intact-perm-a\n".padEnd(15_000, "a");
        const initialB = "initial-perm-b\n".padEnd(15_000, "b");
        const replacementB = "replacement-perm-b\n".padEnd(15_000, "z");
        yield* writeLargeOutput(source, threadId, itemA, intactA, live);
        const [fileA] = (yield* fs.readDirectory(sourceBlobs, { recursive: true })).filter(
          (entry) => entry.endsWith(".blob"),
        );
        const subdirA = path.dirname(fileA!);
        const stagingRoot = path.join(destDir, "userdata", "turn-blobs.migrate-dev-db-tmp");
        const stagingSubdirA = path.join(stagingRoot, subdirA);

        // Case 1: Undeletable stale file left in staging before startup fails with blobs error.
        yield* fs.makeDirectory(stagingSubdirA, { recursive: true });
        yield* fs.writeFileString(path.join(stagingRoot, fileA!), "damaged");
        yield* fs.chmod(stagingSubdirA, 0o555);
        yield* Effect.addFinalizer(() =>
          fs
            .chmod(stagingSubdirA, 0o755)
            .pipe(Effect.andThen(fs.remove(stagingRoot, { recursive: true })), Effect.ignore),
        );

        const startupFailure = yield* runMigrateDevDb(
          { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
          { sharedHome: sourceDir },
        ).pipe(Effect.flip);
        assert.equal(startupFailure._tag, "MigrateDevDbPhaseError");
        if (startupFailure._tag === "MigrateDevDbPhaseError") {
          assert.equal(startupFailure.phase, "blobs");
        }
        yield* fs.chmod(stagingSubdirA, 0o755);
        yield* fs.remove(stagingRoot, { recursive: true });

        // Case 2: Staging subdir becomes read-only after attempt 1 links A and before retry clears it.
        yield* writeLargeOutput(source, threadId, itemB, initialB, live);
        const cleanUpLive = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* live.sweep(sql);
          yield* live.collectOrphans(sql);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: source })));
        const services = yield* Effect.context<Digest.Digest | FileSystem.FileSystem | Path.Path>();
        let triggered = false;
        const lockStagingDuringRetry: Statement.Transformer = (statement) => {
          if (
            triggered ||
            !statement.compile()[0].includes("src.orchestration_v2_turn_item_blobs")
          ) {
            return Effect.succeed(statement);
          }
          triggered = true;
          return Effect.gen(function* () {
            yield* writeLargeOutput(source, threadId, itemB, replacementB, live);
            yield* TestClock.adjust(TurnBlobStore.defaultTurnBlobPolicy.orphanGraceMs);
            yield* cleanUpLive;
          }).pipe(Effect.orDie, Effect.as(statement), Effect.provideContext(services));
        };
        const baseFs = yield* FileSystem.FileSystem;
        const lockSubdirOnSecondRemove: FileSystem.FileSystem = {
          ...baseFs,
          remove: (target, options) =>
            target === stagingRoot && triggered
              ? baseFs
                  .chmod(stagingSubdirA, 0o555)
                  .pipe(Effect.ignore, Effect.andThen(baseFs.remove(target, options)))
              : baseFs.remove(target, options),
        };

        const retryFailure = yield* runMigrateDevDb(
          { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
          { sharedHome: sourceDir },
        ).pipe(
          Effect.provideService(Statement.CurrentTransformer, lockStagingDuringRetry),
          Effect.provideService(FileSystem.FileSystem, lockSubdirOnSecondRemove),
          Effect.flip,
        );
        yield* fs.chmod(stagingSubdirA, 0o755).pipe(Effect.ignore);
        assert.equal(retryFailure._tag, "MigrateDevDbPhaseError");
        if (retryFailure._tag === "MigrateDevDbPhaseError") {
          assert.equal(retryFailure.phase, "blobs");
        }
      }),
  );

  it.effect("refuses to drop from the shared database through a symlink or a hard link", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sharedHome = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-shared-" });
      const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-link-" });
      const fixture = yield* createFixtureSource(sharedHome);
      const live = path.join(sharedHome, "userdata", "statev2.sqlite");
      yield* fs.makeDirectory(path.dirname(live), { recursive: true });
      yield* fs.rename(fixture, live);
      const symlink = path.join(elsewhere, "statev2.sqlite");
      yield* fs.symlink(live, symlink);
      // A hard link has its own path; only the file's identity gives it away.
      const hardLink = path.join(elsewhere, "copy.sqlite");
      yield* fs.link(live, hardLink);

      for (const link of [symlink, hardLink]) {
        const refused = yield* Effect.flip(dropResumableFamilies(link, { sharedHome }));
        assert.equal(refused._tag, "MigrateDevDbSharedHomeError", link);
      }
      const threads = yield* withDatabase(
        live,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const [row] = yield* sql<{ n: number }>`
            SELECT COUNT(*) AS n FROM orchestration_v2_projection_threads`;
          return Number(row?.n ?? 0);
        }),
      );
      assert.equal(threads, 14, "the shared database is untouched");
    }),
  );

  it.effect("refuses to rebuild the shared home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-shared-" });
      const source = yield* createFixtureSource(sourceDir);

      const error = yield* runMigrateDevDb(
        { baseDir: sourceDir, source, projects: 5, threadsPerProject: 10 },
        { sharedHome: sourceDir },
      ).pipe(Effect.flip);
      assert.equal(error._tag, "MigrateDevDbSharedHomeError");
    }),
  );
});
