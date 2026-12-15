import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test seeds real SQLite fixture files on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test seeds real SQLite fixture files on disk.
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLegacyT3Import from "./DesktopLegacyT3Import.ts";

function makeTestLayer(
  homeDir: string,
  options?: {
    readonly waitForReady?: () => boolean;
    readonly failClientSettingsSet?: boolean;
    readonly failBackendStop?: boolean;
  },
) {
  const events: Array<string> = [];
  const primaryBackend = {
    stop: () =>
      options?.failBackendStop
        ? Effect.sync(() => {
            events.push("backend:stop");
          }).pipe(
            Effect.andThen(
              Effect.fail(
                new DesktopLegacyT3Import.DesktopLegacyT3ImportError({
                  operation: "stop-backend",
                  cause: "simulated backend stop failure",
                }),
              ),
            ),
          )
        : Effect.sync(() => {
            events.push("backend:stop");
          }),
    start: Effect.sync(() => {
      events.push("backend:start");
    }),
    waitForReady: () =>
      Effect.sync(() => {
        events.push("backend:waitForReady");
        return options?.waitForReady ? options.waitForReady() : true;
      }),
  } as unknown as DesktopBackendPool.DesktopBackendInstance;

  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: homeDir,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "1.0.0",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, DesktopConfig.layerTest({})),
    ),
  );

  const layerBackendPool = Layer.succeed(
    DesktopBackendPool.DesktopBackendPool,
    DesktopBackendPool.DesktopBackendPool.of({
      get: () => Effect.succeedNone,
      list: Effect.succeed([primaryBackend]),
      primary: Effect.succeed(primaryBackend),
      register: () => Effect.die("unused"),
      unregister: () => Effect.die("unused"),
    }),
  );

  const layerLocalAuth = Layer.succeed(
    DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth,
    DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth.of({
      getBearerToken: Effect.succeed("token"),
      clearCachedToken: Effect.sync(() => {
        events.push("auth:clear");
      }),
    }),
  );

  const layerClientSettings = options?.failClientSettingsSet
    ? Layer.effect(
        DesktopClientSettings.DesktopClientSettings,
        Effect.gen(function* () {
          const base = yield* DesktopClientSettings.make;
          return DesktopClientSettings.DesktopClientSettings.of({
            get: base.get,
            set: () =>
              Effect.fail(
                new DesktopClientSettings.DesktopClientSettingsWriteError({
                  operation: "replace-settings-file",
                  path: NodePath.join(homeDir, ".zero", "userdata", "client-settings.json"),
                  cause: new Error("simulated client-settings write failure"),
                }),
              ),
          });
        }),
      )
    : DesktopClientSettings.layer;

  const layer = DesktopLegacyT3Import.layer.pipe(
    Layer.provideMerge(layerClientSettings),
    Layer.provideMerge(DesktopAppSettings.layerTest()),
    Layer.provideMerge(layerBackendPool),
    Layer.provideMerge(layerLocalAuth),
    Layer.provideMerge(layerEnvironment),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  return { layer, events };
}

function seedLegacyT3Home(homeDir: string) {
  const legacyUserdata = NodePath.join(homeDir, ".t3", "userdata");
  NodeFS.mkdirSync(NodePath.join(legacyUserdata, "attachments"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(legacyUserdata, "themes"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(homeDir, ".t3", "workflows"), { recursive: true });

  const dbPath = NodePath.join(legacyUserdata, "statev2.sqlite");
  const db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY);
    CREATE TABLE orchestration_v2_effect_outbox (id INTEGER PRIMARY KEY);
    INSERT INTO projection_projects VALUES ('p1', NULL), ('p2', NULL), ('p3', '2026-01-01');
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('t1', NULL, '{"deletedAt":null,"archivedAt":null}'),
      ('t2', NULL, '{"deletedAt":null,"archivedAt":"2026-01-02"}'),
      ('t3', NULL, '{"deletedAt":"2026-01-03","archivedAt":null}');
    INSERT INTO auth_sessions VALUES ('legacy-session');
    INSERT INTO orchestration_v2_effect_outbox VALUES (1);
  `);

  NodeFS.writeFileSync(
    NodePath.join(legacyUserdata, "settings.json"),
    JSON.stringify({ favorites: ["codex"] }),
  );
  NodeFS.writeFileSync(
    NodePath.join(legacyUserdata, "client-settings.json"),
    JSON.stringify({ timestampFormat: "24-hour", onboardingCompletedAt: null }),
  );
  NodeFS.writeFileSync(NodePath.join(legacyUserdata, "keybindings.json"), "[]\n");
  NodeFS.writeFileSync(NodePath.join(legacyUserdata, "environment-id"), "legacy-env-id\n");
  NodeFS.writeFileSync(NodePath.join(legacyUserdata, "attachments", "a.txt"), "attachment");
  NodeFS.writeFileSync(NodePath.join(legacyUserdata, "themes", "custom.json"), "{}");
  NodeFS.writeFileSync(NodePath.join(homeDir, ".t3", "workflows", "wf.ts"), "// wf");

  return { legacyUserdata, db };
}

describe("DesktopLegacyT3Import", () => {
  it.effect("reports unavailable when ~/.t3/userdata does not exist", () =>
    Effect.gen(function* () {
      const homeDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zero-legacy-empty-"));
      try {
        const { layer } = makeTestLayer(homeDir);
        const state = yield* Effect.gen(function* () {
          const service = yield* DesktopLegacyT3Import.DesktopLegacyT3Import;
          return yield* service.getState;
        }).pipe(Effect.provide(layer));
        assert.strictEqual(state.available, false);
        assert.strictEqual(state.projectCount, 0);
        assert.strictEqual(state.threadCount, 0);
      } finally {
        NodeFS.rmSync(homeDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect(
    "inspects and copies ~/.t3/userdata without modifying T3 Code or Zero's environment-id",
    () =>
      Effect.gen(function* () {
        const homeDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zero-legacy-import-"));
        const { legacyUserdata, db: liveLegacyDb } = seedLegacyT3Home(homeDir);
        const zeroUserdata = NodePath.join(homeDir, ".zero", "userdata");
        NodeFS.mkdirSync(zeroUserdata, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(zeroUserdata, "environment-id"), "zero-env-id\n");

        try {
          const { layer, events } = makeTestLayer(homeDir);
          const { before, imported, after } = yield* Effect.gen(function* () {
            const service = yield* DesktopLegacyT3Import.DesktopLegacyT3Import;
            const fs = yield* FileSystem.FileSystem;
            const beforeState = yield* service.getState;
            const importResult = yield* service.importData;
            const afterState = yield* service.getState;
            const zeroEnvId = yield* fs.readFileString(
              NodePath.join(zeroUserdata, "environment-id"),
            );
            assert.strictEqual(zeroEnvId, "zero-env-id\n");
            return { before: beforeState, imported: importResult, after: afterState };
          }).pipe(Effect.provide(layer));

          assert.strictEqual(before.available, true);
          assert.strictEqual(before.projectCount, 2);
          assert.strictEqual(before.threadCount, 1);
          assert.strictEqual(before.hasSettings, true);
          assert.strictEqual(before.hasKeybindings, true);
          assert.strictEqual(before.hasThemes, true);
          assert.strictEqual(before.hasWorkflows, true);
          assert.strictEqual(before.alreadyImported, false);

          assert.deepStrictEqual(imported, { projectCount: 2, threadCount: 1 });
          assert.strictEqual(after.alreadyImported, true);
          assert.deepStrictEqual(events, [
            "backend:stop",
            "auth:clear",
            "backend:start",
            "backend:waitForReady",
          ]);

          // Verify imported SQLite copied visible data and cleared auth/outbox tables.
          const zeroDb = new NodeSqlite.DatabaseSync(
            NodePath.join(zeroUserdata, "statev2.sqlite"),
            {
              readOnly: true,
            },
          );
          try {
            const projects = zeroDb
              .prepare("SELECT COUNT(*) AS count FROM projection_projects WHERE deleted_at IS NULL")
              .get() as { count: number };
            const sessions = zeroDb
              .prepare("SELECT COUNT(*) AS count FROM auth_sessions")
              .get() as {
              count: number;
            };
            const outbox = zeroDb
              .prepare("SELECT COUNT(*) AS count FROM orchestration_v2_effect_outbox")
              .get() as { count: number };
            assert.strictEqual(projects.count, 2);
            assert.strictEqual(sessions.count, 0);
            assert.strictEqual(outbox.count, 0);
          } finally {
            zeroDb.close();
          }

          // Verify original T3 Code DB still has its auth_sessions row untouched.
          const legacySessions = liveLegacyDb
            .prepare("SELECT COUNT(*) AS count FROM auth_sessions")
            .get() as { count: number };
          assert.strictEqual(legacySessions.count, 1);

          // Verify settings, attachments, themes, workflows, and completed onboarding.
          const clientSettings = JSON.parse(
            NodeFS.readFileSync(NodePath.join(zeroUserdata, "client-settings.json"), "utf8"),
          ) as { timestampFormat: string; onboardingCompletedAt: string | null };
          assert.strictEqual(clientSettings.timestampFormat, "24-hour");
          assert.isString(clientSettings.onboardingCompletedAt);
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(zeroUserdata, "attachments", "a.txt"), "utf8"),
            "attachment",
          );
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(zeroUserdata, "themes", "custom.json"), "utf8"),
            "{}",
          );
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(homeDir, ".zero", "workflows", "wf.ts"), "utf8"),
            "// wf",
          );
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(legacyUserdata, "environment-id"), "utf8"),
            "legacy-env-id\n",
          );
        } finally {
          liveLegacyDb.close();
          NodeFS.rmSync(homeDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "preserves history while stopping queued runs, active work, workflows, and scheduled tasks",
    () =>
      Effect.gen(function* () {
        const homeDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zero-legacy-work-"));
        const legacyUserdata = NodePath.join(homeDir, ".t3", "userdata");
        NodeFS.mkdirSync(legacyUserdata, { recursive: true });
        const legacyDbPath = NodePath.join(legacyUserdata, "statev2.sqlite");
        const legacyDb = new NodeSqlite.DatabaseSync(legacyDbPath);

        try {
          legacyDb.exec(`
            PRAGMA journal_mode = WAL;
            CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT);
            CREATE TABLE orchestration_v2_projection_threads (
              thread_id TEXT PRIMARY KEY,
              deleted_at TEXT,
              updated_at TEXT,
              payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_runs (
              run_id TEXT PRIMARY KEY,
              thread_id TEXT NOT NULL,
              ordinal INTEGER NOT NULL,
              status TEXT NOT NULL,
              completed_at TEXT,
              payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_run_attempts (
              attempt_id TEXT PRIMARY KEY,
              status TEXT NOT NULL,
              payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_nodes (
              node_id TEXT PRIMARY KEY,
              status TEXT NOT NULL,
              completed_at TEXT,
              payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_provider_turns (
              provider_turn_id TEXT PRIMARY KEY,
              status TEXT NOT NULL,
              completed_at TEXT,
              payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_runtime_requests (
              request_id TEXT PRIMARY KEY,
              status TEXT NOT NULL,
              resolved_at TEXT,
              payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_turn_items (
              turn_item_id TEXT PRIMARY KEY,
              thread_id TEXT NOT NULL,
              run_id TEXT NOT NULL,
              type TEXT NOT NULL,
              status TEXT NOT NULL,
              updated_at TEXT,
              payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_messages (
              message_id TEXT PRIMARY KEY,
              streaming INTEGER NOT NULL,
              updated_at TEXT,
              payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_provider_sessions (
              provider_session_id TEXT PRIMARY KEY,
              status TEXT NOT NULL,
              updated_at TEXT,
              payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_provider_session_bindings (
              provider_session_id TEXT PRIMARY KEY
            );
            CREATE TABLE orchestration_v2_projection_provider_threads (
              provider_thread_id TEXT PRIMARY KEY,
              status TEXT NOT NULL,
              updated_at TEXT,
              payload_json TEXT NOT NULL
            );
            CREATE TABLE orchestration_v2_projection_subagents (
              subagent_id TEXT PRIMARY KEY,
              status TEXT NOT NULL,
              origin TEXT NOT NULL,
              child_thread_id TEXT,
              completion_delivery_state TEXT,
              updated_at TEXT,
              payload_json TEXT NOT NULL
            );
            CREATE TABLE scheduled_tasks (
              task_id TEXT PRIMARY KEY,
              enabled INTEGER NOT NULL,
              next_run_at TEXT,
              last_run_status TEXT,
              last_run_error TEXT,
              pending_outcome_thread_id TEXT,
              pending_outcome_message_id TEXT,
              updated_at TEXT
            );
            CREATE TABLE scheduled_task_webhook_pending (id TEXT PRIMARY KEY);
            CREATE TABLE scheduled_task_webhook_relay_deliveries (id TEXT PRIMARY KEY);
            CREATE TABLE pending_settle_scripts (id TEXT PRIMARY KEY);
            CREATE TABLE workflow_runs (
              run_id TEXT PRIMARY KEY,
              status TEXT NOT NULL,
              ended_at TEXT,
              updated_at TEXT,
              held INTEGER NOT NULL DEFAULT 0,
              detail TEXT
            );
            CREATE TABLE workflow_steps (
              step_id TEXT PRIMARY KEY,
              status TEXT NOT NULL,
              ended_at TEXT,
              detail TEXT
            );
            CREATE TABLE workflow_waits (id TEXT PRIMARY KEY);
            CREATE TABLE workflow_hooks (id TEXT PRIMARY KEY);
            CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY);
            CREATE TABLE auth_pairing_links (id TEXT PRIMARY KEY);
            CREATE TABLE auth_connect_devices (proof_key_thumbprint TEXT PRIMARY KEY);

            INSERT INTO projection_projects VALUES ('p1', NULL);
            INSERT INTO orchestration_v2_projection_threads VALUES
              ('t-active', NULL, '2026-01-01T00:00:00Z', '{"deletedAt":null,"archivedAt":null,"limitRecovery":{"runId":"run-armed","resetAt":"2026-01-01T01:00:00Z","autoResume":true,"snooze":true}}'),
              ('t-unarmed-limit', NULL, '2026-01-01T00:00:00Z', '{"deletedAt":null,"archivedAt":null}'),
              ('t-child', NULL, '2026-01-01T00:00:00Z', '{"deletedAt":null,"archivedAt":null}');
            INSERT INTO orchestration_v2_projection_runs VALUES
              ('run-done', 't-active', 1, 'completed', '2026-01-01T00:01:00Z', '{"status":"completed","completedAt":"2026-01-01T00:01:00Z"}'),
              ('run-queued', 't-active', 2, 'queued', NULL, '{"status":"queued","queuePosition":1,"queueHeld":true,"steerWhenReadyRunId":"run-done","delegatedCompletion":{"delivery":{"kind":"wakeup"}}}'),
              ('run-running', 't-active', 3, 'running', NULL, '{"status":"running","activeAttemptId":"att-1","restartContinuationOfRunId":"run-done"}'),
              ('run-child', 't-child', 1, 'running', NULL, '{"status":"running"}'),
              ('run-limit', 't-unarmed-limit', 1, 'failed', '2026-01-01T00:02:00Z', '{"status":"failed","completedAt":"2026-01-01T00:02:00Z"}');
            INSERT INTO orchestration_v2_projection_run_attempts VALUES
              ('att-1', 'running', '{"status":"running"}');
            INSERT INTO orchestration_v2_projection_nodes VALUES
              ('node-1', 'running', NULL, '{"status":"running"}');
            INSERT INTO orchestration_v2_projection_provider_turns VALUES
              ('pt-1', 'running', NULL, '{"status":"running"}');
            INSERT INTO orchestration_v2_projection_runtime_requests VALUES
              ('req-1', 'pending', NULL, '{"status":"pending"}');
            INSERT INTO orchestration_v2_projection_turn_items VALUES
              ('item-steer', 't-active', 'run-running', 'steer', 'pending', '2026-01-01T00:00:00Z', '{"status":"pending","streaming":true}'),
              ('item-limit', 't-unarmed-limit', 'run-limit', 'error', 'failed', '2026-01-01T00:02:00Z', '{"type":"error","status":"failed","failure":{"class":"usage_limit","resetAt":"2026-01-01T02:00:00Z"}}');
            INSERT INTO orchestration_v2_projection_messages VALUES
              ('msg-1', 1, '2026-01-01T00:00:00Z', '{"streaming":true,"text":"partial"}');
            INSERT INTO orchestration_v2_projection_provider_sessions VALUES
              ('sess-1', 'ready', '2026-01-01T00:00:00Z', '{"status":"ready","extensionStatuses":["busy"],"startupPhase":"boot"}');
            INSERT INTO orchestration_v2_projection_provider_session_bindings VALUES ('sess-1');
            INSERT INTO orchestration_v2_projection_provider_threads VALUES
              ('pth-1', 'active', '2026-01-01T00:00:00Z', '{"status":"active","pendingBackgroundTasks":[{"id":"bg-1"}],"goal":{"status":"active","resumeOnWake":true}}');
            INSERT INTO orchestration_v2_projection_subagents VALUES
              ('sub-app', 'running', 'app_owned', 't-child', 'pending', '2026-01-01T00:00:00Z', '{"origin":"app_owned","status":"running","completionDelivery":{"state":"pending"}}'),
              ('sub-done-pending', 'completed', 'app_owned', 't-child', 'pending', '2026-01-01T00:00:00Z', '{"origin":"app_owned","status":"completed","result":"ok","completionDelivery":{"state":"pending"}}');
            INSERT INTO scheduled_tasks VALUES
              ('task-due', 1, '2025-01-01T00:00:00Z', 'running', NULL, 't-active', 'msg-1', '2026-01-01T00:00:00Z'),
              ('task-idle', 1, '2027-01-01T00:00:00Z', 'succeeded', NULL, NULL, NULL, '2026-01-01T00:00:00Z');
            INSERT INTO scheduled_task_webhook_pending VALUES ('wh-1');
            INSERT INTO scheduled_task_webhook_relay_deliveries VALUES ('rel-1');
            INSERT INTO pending_settle_scripts VALUES ('settle-1');
            INSERT INTO workflow_runs VALUES
              ('wf-live', 'running', NULL, '2026-01-01T00:00:00Z', 0, NULL),
              ('wf-done', 'completed', '2026-01-01T00:05:00Z', '2026-01-01T00:05:00Z', 0, 'ok');
            INSERT INTO workflow_steps VALUES
              ('step-live', 'running', NULL, NULL),
              ('step-done', 'completed', '2026-01-01T00:05:00Z', 'ok');
            INSERT INTO workflow_waits VALUES ('wait-1');
            INSERT INTO workflow_hooks VALUES ('hook-1');
            INSERT INTO auth_sessions VALUES ('sess-legacy');
            INSERT INTO auth_pairing_links VALUES ('pair-legacy');
            INSERT INTO auth_connect_devices VALUES ('thumbprint-legacy');
          `);

          const { layer } = makeTestLayer(homeDir);
          yield* Effect.gen(function* () {
            const service = yield* DesktopLegacyT3Import.DesktopLegacyT3Import;
            return yield* service.importData;
          }).pipe(Effect.provide(layer));

          const zeroDb = new NodeSqlite.DatabaseSync(
            NodePath.join(homeDir, ".zero", "userdata", "statev2.sqlite"),
            { readOnly: true },
          );
          try {
            const count = (query: string) =>
              (zeroDb.prepare(query).get() as { count: number }).count;

            // Historical records are preserved.
            assert.strictEqual(count("SELECT COUNT(*) AS count FROM projection_projects"), 1);
            assert.strictEqual(
              count("SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs"),
              5,
            );
            assert.strictEqual(count("SELECT COUNT(*) AS count FROM scheduled_tasks"), 2);
            assert.strictEqual(count("SELECT COUNT(*) AS count FROM workflow_runs"), 2);

            // Auth tables including auth_connect_devices are cleared.
            assert.strictEqual(count("SELECT COUNT(*) AS count FROM auth_sessions"), 0);
            assert.strictEqual(count("SELECT COUNT(*) AS count FROM auth_pairing_links"), 0);
            assert.strictEqual(count("SELECT COUNT(*) AS count FROM auth_connect_devices"), 0);

            // No runnable/active orchestration work or triggers remain.
            assert.strictEqual(
              count(
                "SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs WHERE status IN ('queued','preparing','starting','running','waiting')",
              ),
              0,
            );
            assert.strictEqual(
              count(
                "SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs WHERE json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'",
              ),
              0,
            );
            assert.strictEqual(
              count(
                "SELECT COUNT(*) AS count FROM orchestration_v2_projection_run_attempts WHERE status IN ('pending','running')",
              ),
              0,
            );
            assert.strictEqual(
              count(
                "SELECT COUNT(*) AS count FROM orchestration_v2_projection_nodes WHERE status IN ('pending','starting','running','waiting')",
              ),
              0,
            );
            assert.strictEqual(
              count(
                "SELECT COUNT(*) AS count FROM orchestration_v2_projection_provider_turns WHERE status IN ('pending','running')",
              ),
              0,
            );
            assert.strictEqual(
              count(
                "SELECT COUNT(*) AS count FROM orchestration_v2_projection_runtime_requests WHERE status = 'pending'",
              ),
              0,
            );
            assert.strictEqual(
              count(
                "SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items WHERE status IN ('pending','running','waiting')",
              ),
              0,
            );
            assert.strictEqual(
              count(
                "SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages WHERE streaming = 1",
              ),
              0,
            );
            assert.strictEqual(
              count(
                "SELECT COUNT(*) AS count FROM orchestration_v2_projection_provider_sessions WHERE status != 'stopped'",
              ),
              0,
            );
            assert.strictEqual(
              count(
                "SELECT COUNT(*) AS count FROM orchestration_v2_projection_provider_session_bindings",
              ),
              0,
            );
            assert.strictEqual(
              count(
                "SELECT COUNT(*) AS count FROM orchestration_v2_projection_provider_threads WHERE status = 'active' OR json_extract(payload_json, '$.goal.status') = 'active' OR json_array_length(payload_json, '$.pendingBackgroundTasks') > 0",
              ),
              0,
            );
            assert.strictEqual(
              count(
                "SELECT COUNT(*) AS count FROM orchestration_v2_projection_subagents WHERE status IN ('pending','running','waiting') OR completion_delivery_state IN ('pending','claimed')",
              ),
              0,
            );
            const subApp = zeroDb
              .prepare(
                "SELECT payload_json FROM orchestration_v2_projection_subagents WHERE subagent_id = 'sub-app'",
              )
              .get() as { payload_json: string };
            const subAppPayload = JSON.parse(subApp.payload_json) as {
              cancelledRunId?: string;
              result?: string;
              completionDelivery?: { state?: string };
            };
            assert.strictEqual(subAppPayload.cancelledRunId, "run-child");
            assert.isString(subAppPayload.result);
            assert.strictEqual(subAppPayload.completionDelivery?.state, "disposed");

            // Scheduled tasks are paused and webhook/settle queues are cleared.
            assert.strictEqual(
              count(
                "SELECT COUNT(*) AS count FROM scheduled_tasks WHERE enabled = 1 OR next_run_at IS NOT NULL OR last_run_status = 'running' OR pending_outcome_thread_id IS NOT NULL",
              ),
              0,
            );
            assert.strictEqual(
              count("SELECT COUNT(*) AS count FROM scheduled_task_webhook_pending"),
              0,
            );
            assert.strictEqual(
              count("SELECT COUNT(*) AS count FROM scheduled_task_webhook_relay_deliveries"),
              0,
            );
            assert.strictEqual(count("SELECT COUNT(*) AS count FROM pending_settle_scripts"), 0);

            // Live workflows are stopped and held so onEnd hooks do not run; completed ones stay intact.
            const liveWorkflow = zeroDb
              .prepare("SELECT status, held, ended_at FROM workflow_runs WHERE run_id = 'wf-live'")
              .get() as { status: string; held: number; ended_at: string | null };
            assert.strictEqual(liveWorkflow.status, "stopped");
            assert.strictEqual(liveWorkflow.held, 1);
            assert.isString(liveWorkflow.ended_at);
            const doneWorkflow = zeroDb
              .prepare("SELECT status, held FROM workflow_runs WHERE run_id = 'wf-done'")
              .get() as { status: string; held: number };
            assert.strictEqual(doneWorkflow.status, "completed");
            assert.strictEqual(doneWorkflow.held, 0);
            assert.strictEqual(
              count("SELECT COUNT(*) AS count FROM workflow_steps WHERE status = 'running'"),
              0,
            );
            assert.strictEqual(count("SELECT COUNT(*) AS count FROM workflow_waits"), 0);
            assert.strictEqual(count("SELECT COUNT(*) AS count FROM workflow_hooks"), 0);

            // Both armed and unarmed usage-limit threads are disarmed from auto-resume.
            const armedThread = JSON.parse(
              (
                zeroDb
                  .prepare(
                    "SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = 't-active'",
                  )
                  .get() as { payload_json: string }
              ).payload_json,
            ) as { limitRecovery?: { autoResume?: boolean; snooze?: boolean } };
            assert.strictEqual(armedThread.limitRecovery?.autoResume, false);
            assert.strictEqual(armedThread.limitRecovery?.snooze, false);

            const unarmedThread = JSON.parse(
              (
                zeroDb
                  .prepare(
                    "SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = 't-unarmed-limit'",
                  )
                  .get() as { payload_json: string }
              ).payload_json,
            ) as {
              limitRecovery?: {
                runId?: string;
                resetAt?: string;
                autoResume?: boolean;
                snooze?: boolean;
              };
            };
            assert.deepStrictEqual(unarmedThread.limitRecovery, {
              runId: "run-limit",
              resetAt: "2026-01-01T02:00:00Z",
              autoResume: false,
              snooze: false,
            });
          } finally {
            zeroDb.close();
          }

          // Source ~/.t3 DB remains completely untouched.
          assert.strictEqual(
            (
              legacyDb
                .prepare(
                  "SELECT COUNT(*) AS count FROM scheduled_tasks WHERE enabled = 1 AND next_run_at IS NOT NULL",
                )
                .get() as { count: number }
            ).count,
            2,
          );
          assert.strictEqual(
            (
              legacyDb.prepare("SELECT COUNT(*) AS count FROM auth_connect_devices").get() as {
                count: number;
              }
            ).count,
            1,
          );
        } finally {
          legacyDb.close();
          NodeFS.rmSync(homeDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "sanitizes V1-only state.sqlite snapshots before installation while keeping ~/.t3 intact",
    () =>
      Effect.gen(function* () {
        const homeDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zero-legacy-v1-"));
        const legacyUserdata = NodePath.join(homeDir, ".t3", "userdata");
        NodeFS.mkdirSync(legacyUserdata, { recursive: true });
        const legacyV1Db = new NodeSqlite.DatabaseSync(
          NodePath.join(legacyUserdata, "state.sqlite"),
        );

        try {
          legacyV1Db.exec(`
            PRAGMA journal_mode = WAL;
            CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT);
            CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY);
            CREATE TABLE auth_pairing_links (id TEXT PRIMARY KEY);
            CREATE TABLE auth_connect_devices (proof_key_thumbprint TEXT PRIMARY KEY);
            CREATE TABLE projection_pending_approvals (request_id TEXT PRIMARY KEY);
            CREATE TABLE projection_thread_sessions (thread_id TEXT PRIMARY KEY);
            CREATE TABLE scheduled_tasks (task_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, next_run_at TEXT);
            INSERT INTO projection_projects VALUES ('v1-project', NULL);
            INSERT INTO auth_sessions VALUES ('v1-session');
            INSERT INTO auth_pairing_links VALUES ('v1-pair');
            INSERT INTO auth_connect_devices VALUES ('v1-device');
            INSERT INTO projection_pending_approvals VALUES ('v1-approval');
            INSERT INTO projection_thread_sessions VALUES ('v1-thread-session');
            INSERT INTO scheduled_tasks VALUES ('v1-task', 1, '2025-01-01T00:00:00Z');
          `);

          const { layer } = makeTestLayer(homeDir);
          yield* Effect.gen(function* () {
            const service = yield* DesktopLegacyT3Import.DesktopLegacyT3Import;
            return yield* service.importData;
          }).pipe(Effect.provide(layer));

          const zeroV1Path = NodePath.join(homeDir, ".zero", "userdata", "state.sqlite");
          assert.strictEqual(NodeFS.existsSync(zeroV1Path), true);
          const zeroV1Db = new NodeSqlite.DatabaseSync(zeroV1Path, { readOnly: true });
          try {
            const count = (query: string) =>
              (zeroV1Db.prepare(query).get() as { count: number }).count;
            assert.strictEqual(count("SELECT COUNT(*) AS count FROM projection_projects"), 1);
            assert.strictEqual(count("SELECT COUNT(*) AS count FROM auth_sessions"), 0);
            assert.strictEqual(count("SELECT COUNT(*) AS count FROM auth_pairing_links"), 0);
            assert.strictEqual(count("SELECT COUNT(*) AS count FROM auth_connect_devices"), 0);
            assert.strictEqual(
              count("SELECT COUNT(*) AS count FROM projection_pending_approvals"),
              0,
            );
            assert.strictEqual(
              count("SELECT COUNT(*) AS count FROM projection_thread_sessions"),
              0,
            );
            assert.strictEqual(
              count(
                "SELECT COUNT(*) AS count FROM scheduled_tasks WHERE enabled = 1 OR next_run_at IS NOT NULL",
              ),
              0,
            );
          } finally {
            zeroV1Db.close();
          }

          assert.strictEqual(
            (
              legacyV1Db.prepare("SELECT COUNT(*) AS count FROM auth_connect_devices").get() as {
                count: number;
              }
            ).count,
            1,
          );
        } finally {
          legacyV1Db.close();
          NodeFS.rmSync(homeDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "rolls back existing Zero database, settings, files, and workflows when installation or backend restart fails",
    () =>
      Effect.gen(function* () {
        for (const scenario of [
          "stop-backend-error",
          "client-settings-error",
          "backend-not-ready",
        ] as const) {
          const homeDir = NodeFS.mkdtempSync(
            NodePath.join(NodeOS.tmpdir(), `zero-legacy-rollback-${scenario}-`),
          );
          const { db: liveLegacyDb } = seedLegacyT3Home(homeDir);
          const zeroUserdata = NodePath.join(homeDir, ".zero", "userdata");
          NodeFS.mkdirSync(NodePath.join(zeroUserdata, "attachments"), { recursive: true });
          NodeFS.mkdirSync(NodePath.join(zeroUserdata, "themes"), { recursive: true });
          NodeFS.mkdirSync(NodePath.join(homeDir, ".zero", "workflows"), { recursive: true });

          const zeroDbPath = NodePath.join(zeroUserdata, "statev2.sqlite");
          const existingZeroDb = new NodeSqlite.DatabaseSync(zeroDbPath);
          existingZeroDb.exec(`
            PRAGMA journal_mode = WAL;
            CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, deleted_at TEXT);
            INSERT INTO projection_projects VALUES ('zero-existing-project', NULL);
          `);
          existingZeroDb.close();
          if (scenario === "stop-backend-error") {
            NodeFS.writeFileSync(`${zeroDbPath}-wal`, "uncheckpointed-wal-marker");
          }

          NodeFS.writeFileSync(
            NodePath.join(zeroUserdata, "settings.json"),
            JSON.stringify({ favorites: ["zero-only"] }),
          );
          NodeFS.writeFileSync(
            NodePath.join(zeroUserdata, "client-settings.json"),
            JSON.stringify({
              timestampFormat: "12-hour",
              onboardingCompletedAt: "2026-01-01T00:00:00Z",
            }),
          );
          NodeFS.writeFileSync(
            NodePath.join(zeroUserdata, "attachments", "existing.txt"),
            "zero-attachment",
          );
          NodeFS.writeFileSync(
            NodePath.join(zeroUserdata, "themes", "zero.json"),
            '{"theme":"zero"}',
          );
          NodeFS.writeFileSync(
            NodePath.join(homeDir, ".zero", "workflows", "existing.ts"),
            "// zero wf",
          );

          try {
            let readyCalls = 0;
            const { layer, events } = makeTestLayer(homeDir, {
              failBackendStop: scenario === "stop-backend-error",
              failClientSettingsSet: scenario === "client-settings-error",
              waitForReady: () => {
                readyCalls += 1;
                return scenario === "backend-not-ready" ? readyCalls > 1 : true;
              },
            });

            const failure = yield* Effect.gen(function* () {
              const service = yield* DesktopLegacyT3Import.DesktopLegacyT3Import;
              return yield* Effect.flip(service.importData);
            }).pipe(Effect.provide(layer));

            assert.strictEqual(failure._tag, "DesktopLegacyT3ImportError");
            if (scenario === "stop-backend-error") {
              assert.strictEqual(
                NodeFS.readFileSync(`${zeroDbPath}-wal`, "utf8"),
                "uncheckpointed-wal-marker",
              );
              NodeFS.rmSync(`${zeroDbPath}-wal`, { force: true });
              assert.include(events, "backend:start");
            }

            // Original Zero database, settings, and directories are restored intact.
            const restoredDb = new NodeSqlite.DatabaseSync(zeroDbPath, { readOnly: true });
            try {
              const rows = restoredDb
                .prepare("SELECT project_id FROM projection_projects ORDER BY project_id")
                .all();
              assert.deepStrictEqual(rows, [{ project_id: "zero-existing-project" }]);
            } finally {
              restoredDb.close();
            }

            assert.deepStrictEqual(
              JSON.parse(NodeFS.readFileSync(NodePath.join(zeroUserdata, "settings.json"), "utf8")),
              { favorites: ["zero-only"] },
            );
            assert.strictEqual(
              (
                JSON.parse(
                  NodeFS.readFileSync(NodePath.join(zeroUserdata, "client-settings.json"), "utf8"),
                ) as { timestampFormat: string }
              ).timestampFormat,
              "12-hour",
            );
            assert.strictEqual(
              NodeFS.existsSync(NodePath.join(zeroUserdata, "attachments", "existing.txt")),
              true,
            );
            assert.strictEqual(
              NodeFS.existsSync(NodePath.join(zeroUserdata, "attachments", "a.txt")),
              false,
            );
            assert.strictEqual(
              NodeFS.existsSync(NodePath.join(zeroUserdata, "themes", "custom.json")),
              false,
            );
            assert.strictEqual(
              NodeFS.existsSync(NodePath.join(homeDir, ".zero", "workflows", "wf.ts")),
              false,
            );
            assert.strictEqual(
              NodeFS.existsSync(NodePath.join(zeroUserdata, "legacy-t3-imported-at")),
              false,
            );
            assert.deepStrictEqual(
              NodeFS.readdirSync(zeroUserdata).filter((entry) => entry.startsWith(".legacy-t3-")),
              [],
            );
          } finally {
            liveLegacyDb.close();
            NodeFS.rmSync(homeDir, { recursive: true, force: true });
          }
        }
      }),
  );
});
