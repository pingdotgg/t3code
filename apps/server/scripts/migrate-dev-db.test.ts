import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
// oxlint-disable effecttsgo/node-builtin-import -- subprocess fixture retains committed Spaces WAL.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqlite from "node:sqlite";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../src/persistence/Migrations.ts";
import * as SpacesDatabaseTools from "../src/spaces/SpacesDatabaseTools.ts";
import * as SpacesSql from "../src/spaces/SpacesSql.ts";
import * as SpacesSqlite from "../src/spaces/Sqlite.ts";
import * as NodeSqliteClient from "@t2code/shared/nodeSqliteClient";
import { dropResumableFamilies, runMigrateDevDb } from "./migrate-dev-db.ts";

const withDatabase = <A, E, R>(
  databasePath: string,
  effect: Effect.Effect<A, E, R | SqlClient.SqlClient>,
) => effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));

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

const layer = SpacesDatabaseTools.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest)),
);

it.layer(layer)("migrate-dev-db", (it) => {
  it.effect.each([
    { name: "main and destination chat SHM", member: "", target: "statev2.sqlite-shm" },
    { name: "main and destination Spaces main", member: "", target: "spaces.sqlite" },
    { name: "WAL and destination chat SHM", member: "-wal", target: "statev2.sqlite-shm" },
    {
      name: "orphan WAL and destination chat SHM",
      member: "-wal",
      target: "statev2.sqlite-shm",
      missingMain: true,
    },
    {
      name: "resolved source sibling and destination chat SHM",
      member: "",
      target: "statev2.sqlite-shm",
      sourceAlias: true,
    },
  ])("refuses source Spaces aliases: $name", ({ member, target, sourceAlias, missingMain }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-source-spaces-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-source-spaces-dest-" });
      const sourceChat = yield* createFixtureSource(sourceDir);
      const chat = yield* createFixtureSource(destDir);
      yield* withDatabase(
        chat,
        Effect.flatMap(SqlClient.SqlClient, (sql) => sql`PRAGMA journal_mode = WAL`),
      );
      const sourceState = path.dirname(sourceChat);
      const sourceSpaces = path.join(sourceState, "spaces.sqlite");
      yield* Effect.gen(function* () {
        const sql = yield* SpacesSql.SpacesSql;
        yield* sql`UPDATE spaces SET title = 'PRIVATE SOURCE SPACES', revision = 7 WHERE is_default = 1`;
      }).pipe(Effect.provide(SpacesSqlite.layerFromPath(sourceSpaces)));
      if (member === "-wal") {
        const writer = NodeChildProcess.spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `
            import { DatabaseSync } from 'node:sqlite';
            const db = new DatabaseSync(process.argv[1]);
            db.exec("PRAGMA wal_autocheckpoint = 0; UPDATE spaces SET revision = 8 WHERE is_default = 1");
            process.exit(0);
          `,
            sourceSpaces,
          ],
          { encoding: "utf8" },
        );
        assert.equal(writer.status, 0, writer.stderr);
      }
      if (missingMain) yield* fs.remove(sourceSpaces);
      const destinationState = path.dirname(chat);
      yield* fs.link(`${sourceSpaces}${member}`, path.join(destinationState, target));
      let source = sourceChat;
      let aliasDir: string | undefined;
      if (sourceAlias) {
        aliasDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-source-chat-alias-" });
        source = path.join(aliasDir, "statev2.sqlite");
        yield* fs.symlink(sourceChat, source);
      }
      const sourceFiles = (yield* fs.readDirectory(sourceState)).sort();
      const destinationFiles = (yield* fs.readDirectory(destinationState)).sort();
      const beforeSource = yield* Effect.forEach(sourceFiles, (name) =>
        fs.readFile(path.join(sourceState, name)).pipe(Effect.map((bytes) => ({ name, bytes }))),
      );
      const beforeDestination = yield* Effect.forEach(destinationFiles, (name) =>
        fs
          .readFile(path.join(destinationState, name))
          .pipe(Effect.map((bytes) => ({ name, bytes }))),
      );

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      ).pipe(Effect.result);
      for (const { name, bytes } of beforeSource) {
        assert.equal(
          Buffer.compare(yield* fs.readFile(path.join(sourceState, name)), bytes),
          0,
          `Source file changed: ${name}`,
        );
      }
      assert.isTrue(Result.isFailure(result), "Migration accepted a source Spaces alias");
      if (Result.isFailure(result))
        assert.equal(result.failure._tag, "MigrateDevDbSourceIsDestinationError");
      for (const { name, bytes } of beforeDestination) {
        assert.equal(
          Buffer.compare(yield* fs.readFile(path.join(destinationState, name)), bytes),
          0,
        );
      }
      assert.deepEqual((yield* fs.readDirectory(sourceState)).sort(), sourceFiles);
      assert.deepEqual((yield* fs.readDirectory(destinationState)).sort(), destinationFiles);
      if (aliasDir !== undefined) {
        assert.deepEqual(yield* fs.readDirectory(aliasDir), ["statev2.sqlite"]);
        assert.equal(yield* fs.readLink(source), sourceChat);
      }
      if (missingMain) {
        assert.isFalse(yield* fs.exists(sourceSpaces));
        return;
      }
      const verification = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-source-verify-" });
      for (const name of sourceFiles.filter((name) => name.startsWith("spaces.sqlite"))) {
        yield* fs.copyFile(path.join(sourceState, name), path.join(verification, name));
      }
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.deepEqual(yield* sql`SELECT title, revision FROM spaces WHERE is_default = 1`, [
          { title: "PRIVATE SOURCE SPACES", revision: member === "-wal" ? 8 : 7 },
        ]);
      }).pipe(
        Effect.provide(
          NodeSqliteClient.layer({
            filename: path.join(verification, "spaces.sqlite"),
            readonly: true,
          }),
        ),
      );
    }),
  );

  it.effect("allows missing source Spaces without creating its database or sidecars", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-no-source-spaces-" });
      const destDir = yield* fs.makeTempDirectoryScoped({
        prefix: "migrate-no-source-spaces-dest-",
      });
      const source = yield* createFixtureSource(sourceDir);
      const before = yield* fs.readFile(source);
      const sourceFiles = (yield* fs.readDirectory(path.dirname(source))).sort();
      assert.deepEqual(sourceFiles, ["statev2.sqlite"]);
      yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      );
      assert.equal(Buffer.compare(yield* fs.readFile(source), before), 0);
      assert.deepEqual((yield* fs.readDirectory(path.dirname(source))).sort(), sourceFiles);
      assert.isTrue(yield* fs.exists(path.join(destDir, "userdata", "spaces.sqlite")));
    }),
  );

  it.effect.each([
    { name: "chat SHM and Spaces main", target: "statev2.sqlite-shm", owner: "spaces" },
    { name: "chat SHM and source main", target: "statev2.sqlite-shm", owner: "source" },
    {
      name: "snapshot journal and Spaces main",
      target: "statev2.sqlite.migrate-dev-db-tmp-journal",
      owner: "spaces",
    },
    { name: "Spaces SHM and its own main", target: "spaces.sqlite-shm", owner: "spaces" },
  ])("refuses hardlinked database roles: $name", ({ target, owner }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-hardlink-source-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-hardlink-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const chat = yield* createFixtureSource(destDir);
      yield* withDatabase(
        chat,
        Effect.flatMap(SqlClient.SqlClient, (sql) => sql`PRAGMA journal_mode = WAL`),
      );
      const stateDir = path.dirname(chat);
      const spacesPath = path.join(stateDir, "spaces.sqlite");
      yield* Effect.gen(function* () {
        const sql = yield* SpacesSql.SpacesSql;
        yield* sql`UPDATE spaces SET title = 'KEEP SPACES DATA', revision = 7 WHERE is_default = 1`;
      }).pipe(Effect.provide(SpacesSqlite.layerFromPath(spacesPath)));
      const backing = owner === "source" ? source : spacesPath;
      const linkedPath = path.join(stateDir, target);
      yield* fs.link(backing, linkedPath);
      const backingInfo = yield* fs.stat(backing);
      const linkedInfo = yield* fs.stat(linkedPath);
      assert.isTrue(Option.isSome(backingInfo.ino));
      assert.equal(backingInfo.dev, linkedInfo.dev);
      assert.deepEqual(backingInfo.ino, linkedInfo.ino);
      const beforeSource = yield* fs.readFile(source);
      const beforeSpaces = yield* fs.readFile(spacesPath);
      const beforeChat = yield* fs.readFile(chat);
      const sourceFiles = (yield* fs.readDirectory(path.dirname(source))).sort();
      const destinationFiles = (yield* fs.readDirectory(stateDir)).sort();

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      ).pipe(Effect.result);
      const actualSource = yield* fs.readFile(source);
      const actualSpaces = yield* fs.readFile(spacesPath);
      assert.equal(
        Buffer.compare(actualSource, beforeSource),
        0,
        "Hardlinked source bytes changed",
      );
      assert.equal(
        Buffer.compare(actualSpaces, beforeSpaces),
        0,
        "Hardlinked Spaces bytes changed",
      );
      assert.isTrue(Result.isFailure(result), "Migration accepted hardlinked database roles");
      if (Result.isFailure(result))
        assert.equal(
          result.failure._tag,
          owner === "source"
            ? "MigrateDevDbSourceIsDestinationError"
            : "MigrateDevDbDatabaseOverlapError",
        );
      assert.equal(Buffer.compare(yield* fs.readFile(chat), beforeChat), 0);
      assert.deepEqual((yield* fs.readDirectory(path.dirname(source))).sort(), sourceFiles);
      assert.deepEqual((yield* fs.readDirectory(stateDir)).sort(), destinationFiles);
      const verification = yield* fs.makeTempDirectoryScoped({
        prefix: "migrate-hardlink-verify-",
      });
      const verifiedSpaces = path.join(verification, "spaces.sqlite");
      const verifiedSource = path.join(verification, "source.sqlite");
      yield* fs.writeFile(verifiedSpaces, actualSpaces);
      yield* fs.writeFile(verifiedSource, actualSource);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.deepEqual(yield* sql`SELECT title, revision FROM spaces WHERE is_default = 1`, [
          { title: "KEEP SPACES DATA", revision: 7 },
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: verifiedSpaces, readonly: true })));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.equal(
          (yield* sql`SELECT title FROM projection_projects WHERE project_id = 'project-kept'`)[0]
            ?.title,
          "Kept",
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: verifiedSource, readonly: true })));
    }),
  );

  it.effect.each(["missing", "zero"] as const)(
    "refuses an existing file with %s filesystem identity without accessing SQLite",
    (identity) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-identity-source-" });
        const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-identity-dest-" });
        const source = yield* createFixtureSource(sourceDir);
        const canonicalSource = yield* fs.realPath(source);
        const before = yield* fs.readFile(source);
        const result = yield* runMigrateDevDb(
          { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
          { sharedHome: sourceDir },
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (file) =>
              fs
                .stat(file)
                .pipe(
                  Effect.map((info) =>
                    file === source || file === canonicalSource
                      ? { ...info, ino: identity === "missing" ? Option.none() : Option.some(0n) }
                      : info,
                  ),
                ),
          }),
          Effect.result,
        );
        assert.isTrue(
          Result.isFailure(result),
          "Migration accepted unavailable filesystem identity",
        );
        if (Result.isFailure(result))
          assert.equal(result.failure._tag, "MigrateDevDbFileIdentityUnavailableError");
        assert.equal(Buffer.compare(yield* fs.readFile(source), before), 0);
        assert.deepEqual(yield* fs.readDirectory(destDir), []);
      }),
  );

  it.effect("allows the configured and resolved names of one contained Spaces main", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-own-role-source-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-own-role-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const stateDir = path.join(destDir, "userdata");
      const backing = path.join(stateDir, "spaces-store.sqlite");
      yield* Effect.gen(function* () {
        const sql = yield* SpacesSql.SpacesSql;
        yield* sql`UPDATE spaces SET title = 'KEEP SPACES DATA' WHERE is_default = 1`;
      }).pipe(Effect.provide(SpacesSqlite.layerFromPath(backing)));
      yield* fs.symlink(backing, path.join(stateDir, "spaces.sqlite"));
      const before = yield* fs.readFile(backing);
      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      );
      assert.equal(result.databasePath, path.join(stateDir, "statev2.sqlite"));
      assert.equal(Buffer.compare(yield* fs.readFile(backing), before), 0);
    }),
  );

  it.effect.each([
    {
      name: "Spaces main to snapshot",
      target: "statev2.sqlite.migrate-dev-db-tmp",
      reverse: false,
    },
    {
      name: "Spaces main to snapshot WAL",
      target: "statev2.sqlite.migrate-dev-db-tmp-wal",
      reverse: false,
    },
    { name: "Spaces main to chat SHM", target: "statev2.sqlite-shm", reverse: false },
    {
      name: "Spaces main to snapshot journal",
      target: "statev2.sqlite.migrate-dev-db-tmp-journal",
      reverse: false,
    },
    {
      name: "snapshot SHM to Spaces main",
      target: "statev2.sqlite.migrate-dev-db-tmp-shm",
      reverse: true,
    },
  ])("refuses overlapping database families: $name", ({ target, reverse }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-overlap-source-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-overlap-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const stateDir = path.join(destDir, "userdata");
      const spacesPath = path.join(stateDir, "spaces.sqlite");
      const targetPath = path.join(stateDir, target);
      const backingPath = reverse ? spacesPath : targetPath;
      yield* Effect.gen(function* () {
        const sql = yield* SpacesSql.SpacesSql;
        yield* sql`UPDATE spaces SET title = 'EXISTING SANDBOX DATA', revision = 7 WHERE is_default = 1`;
      }).pipe(Effect.provide(SpacesSqlite.layerFromPath(backingPath)));
      yield* fs.symlink(backingPath, reverse ? targetPath : spacesPath);
      const before = yield* fs.readFile(backingPath);
      const beforeSource = yield* fs.readFile(source);
      const sourceFiles = (yield* fs.readDirectory(path.dirname(source))).sort();
      const destinationFiles = (yield* fs.readDirectory(stateDir)).sort();

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      ).pipe(Effect.result);
      assert.isTrue(yield* fs.exists(backingPath), "Existing Spaces backing file was deleted");
      assert.equal(
        Buffer.compare(yield* fs.readFile(backingPath), before),
        0,
        "Existing Spaces bytes changed",
      );
      assert.isTrue(Result.isFailure(result), "Migration accepted overlapping database families");
      if (Result.isFailure(result))
        assert.equal(result.failure._tag, "MigrateDevDbDatabaseOverlapError");
      assert.equal(Buffer.compare(yield* fs.readFile(source), beforeSource), 0);
      assert.deepEqual((yield* fs.readDirectory(path.dirname(source))).sort(), sourceFiles);
      assert.deepEqual((yield* fs.readDirectory(stateDir)).sort(), destinationFiles);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.deepEqual(yield* sql`SELECT title, revision FROM spaces WHERE is_default = 1`, [
          { title: "EXISTING SANDBOX DATA", revision: 7 },
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: backingPath, readonly: true })));
    }),
  );

  it.effect("refuses a snapshot main alias to committed Spaces WAL before inspection", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-wal-alias-source-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-wal-alias-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const stateDir = path.join(destDir, "userdata");
      const spacesPath = path.join(stateDir, "spaces.sqlite");
      yield* SpacesSql.SpacesSql.pipe(Effect.provide(SpacesSqlite.layerFromPath(spacesPath)));
      const writer = NodeChildProcess.spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import { DatabaseSync } from 'node:sqlite';
        const db = new DatabaseSync(process.argv[1]);
        db.exec("PRAGMA wal_autocheckpoint = 0; UPDATE spaces SET title = 'EXISTING SANDBOX DATA', revision = 7 WHERE is_default = 1");
        process.exit(0);
      `,
          spacesPath,
        ],
        { encoding: "utf8" },
      );
      assert.equal(writer.status, 0, writer.stderr);
      const walPath = `${spacesPath}-wal`;
      const shmPath = `${spacesPath}-shm`;
      yield* fs.symlink(walPath, path.join(stateDir, "statev2.sqlite.migrate-dev-db-tmp"));
      const before = yield* fs.readFile(spacesPath);
      const wal = yield* fs.readFile(walPath);
      const shm = yield* fs.readFile(shmPath);
      assert.isAbove(wal.length, 32);
      const beforeSource = yield* fs.readFile(source);
      const sourceFiles = (yield* fs.readDirectory(path.dirname(source))).sort();
      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      ).pipe(Effect.result);
      assert.isTrue(Result.isFailure(result), "Migration accepted a Spaces WAL overlap");
      if (Result.isFailure(result))
        assert.equal(result.failure._tag, "MigrateDevDbDatabaseOverlapError");
      assert.equal(Buffer.compare(yield* fs.readFile(spacesPath), before), 0);
      assert.equal(Buffer.compare(yield* fs.readFile(walPath), wal), 0);
      assert.equal(Buffer.compare(yield* fs.readFile(shmPath), shm), 0);
      assert.equal(Buffer.compare(yield* fs.readFile(source), beforeSource), 0);
      assert.deepEqual((yield* fs.readDirectory(path.dirname(source))).sort(), sourceFiles);
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.deepEqual(yield* sql`SELECT title, revision FROM spaces WHERE is_default = 1`, [
          { title: "EXISTING SANDBOX DATA", revision: 7 },
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: spacesPath, readonly: true })));
    }),
  );

  it.effect.each(["database", "parent", "missing-parent"] as const)(
    "refuses escaping Spaces %s symlinks before inspection",
    (alias) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-spaces-alias-" });
        const sourceDir = path.join(root, "sandbox-outside");
        const destDir = path.join(root, "sandbox");
        yield* fs.makeDirectory(sourceDir);
        yield* fs.makeDirectory(destDir);
        const sourceChat = yield* createFixtureSource(sourceDir);
        const sourceSpaces = path.join(sourceDir, "userdata", "spaces.sqlite");
        yield* SpacesSql.SpacesSql.pipe(Effect.provide(SpacesSqlite.layerFromPath(sourceSpaces)));
        const source =
          alias === "database"
            ? sourceChat
            : yield* createFixtureSource(path.join(root, "chat-source"));
        const destinationState = path.join(destDir, "userdata");
        if (alias === "database") {
          yield* fs.makeDirectory(destinationState);
          yield* fs.symlink(sourceSpaces, path.join(destinationState, "spaces.sqlite"));
        } else {
          yield* fs.symlink(
            alias === "parent"
              ? path.dirname(sourceSpaces)
              : path.join(path.dirname(sourceSpaces), "missing-userdata"),
            destinationState,
          );
        }
        const sourceFiles = (yield* fs.readDirectory(path.dirname(sourceSpaces))).sort();
        assert.isFalse(yield* fs.exists(`${sourceSpaces}-wal`));
        assert.isFalse(yield* fs.exists(`${sourceSpaces}-shm`));
        const beforeSpaces = yield* fs.readFile(sourceSpaces);
        const beforeChat = yield* fs.readFile(sourceChat);
        const result = yield* runMigrateDevDb(
          { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
          { sharedHome: path.join(root, "protected-home") },
        ).pipe(Effect.result);
        assert.isTrue(
          Result.isFailure(result),
          "Migration accepted a destination outside its sandbox",
        );
        if (Result.isFailure(result))
          assert.equal(result.failure._tag, "MigrateDevDbDestinationOutsideSandboxError");
        assert.equal(Buffer.compare(yield* fs.readFile(sourceSpaces), beforeSpaces), 0);
        assert.equal(Buffer.compare(yield* fs.readFile(sourceChat), beforeChat), 0);
        assert.deepEqual((yield* fs.readDirectory(path.dirname(sourceSpaces))).sort(), sourceFiles);
      }),
  );
  it.effect("initializes Spaces empty and preserves sandbox changes across chat refreshes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-spaces-source-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-spaces-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const sourceSpaces = path.join(sourceDir, "userdata", "spaces.sqlite");
      yield* fs.writeFileString(sourceSpaces, "Source Spaces must never be opened");
      const sourceAssets = path.join(sourceDir, "userdata", "spaces", "assets");
      yield* fs.makeDirectory(sourceAssets, { recursive: true });
      yield* fs.writeFileString(path.join(sourceAssets, "original"), "source asset");
      const input = { baseDir: destDir, source, projects: 5, threadsPerProject: 2 };
      yield* runMigrateDevDb(input, { sharedHome: sourceDir });
      const destination = path.join(destDir, "userdata", "spaces.sqlite");
      assert.isTrue(yield* fs.exists(destination));
      yield* Effect.gen(function* () {
        const sql = yield* SpacesSql.SpacesSql;
        assert.deepEqual(yield* sql`SELECT title, is_default FROM spaces`, [
          { title: "My space", is_default: 1 },
        ]);
        assert.deepEqual(yield* sql`SELECT * FROM spaces_pins`, []);
        assert.deepEqual(yield* sql`SELECT * FROM spaces_recents`, []);
        assert.deepEqual(
          yield* sql`SELECT sequence, pins_revision, recents_revision FROM spaces_library_sequence`,
          [{ sequence: 0, pins_revision: 0, recents_revision: 0 }],
        );
        yield* sql`UPDATE spaces SET title = 'Sandbox work', revision = 1 WHERE is_default = 1`;
      }).pipe(Effect.provide(SpacesSqlite.layerFromPath(destination)));
      const before = yield* fs.readFile(destination);
      yield* runMigrateDevDb(input, { sharedHome: sourceDir });
      assert.equal(Buffer.compare(yield* fs.readFile(destination), before), 0);
      assert.equal(yield* fs.readFileString(sourceSpaces), "Source Spaces must never be opened");
      assert.isFalse(yield* fs.exists(path.join(destDir, "userdata", "spaces")));
      yield* withDatabase(
        destination,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`SELECT title, revision FROM spaces`, [
            { title: "Sandbox work", revision: 1 },
          ]);
          assert.deepEqual(
            yield* sql`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`,
            [
              { migration_id: 1, name: "Spaces" },
              { migration_id: 2, name: "Core" },
              { migration_id: 3, name: "RevisionPreimages" },
              { migration_id: 4, name: "PageOwners" },
              { migration_id: 5, name: "ReferenceIdentity" },
              { migration_id: 6, name: "Recovery" },
              { migration_id: 7, name: "Search" },
              { migration_id: 8, name: "Assets" },
              { migration_id: 9, name: "AssetReconciliation" },
              { migration_id: 10, name: "AssetCollection" },
              { migration_id: 11, name: "PageActivity" },
              { migration_id: 12, name: "PageLibrary" },
              { migration_id: 13, name: "LibraryRevisions" },
              { migration_id: 14, name: "PageShares" },
              { migration_id: 15, name: "PageIcon" },
              { migration_id: 16, name: "PageBodyRevision" },
              { migration_id: 17, name: "Databases" },
              { migration_id: 18, name: "ComputedProperties" },
              { migration_id: 19, name: "DatabaseOrphans" },
              { migration_id: 20, name: "DatabaseQueryIndexes" },
              { migration_id: 21, name: "SyncedRefs" },
              { migration_id: 22, name: "Comments" },
              { migration_id: 23, name: "PageShareResponses" },
              { migration_id: 24, name: "PageLibraryIndexes" },
              { migration_id: 25, name: "PageTemplates" },
              { migration_id: 26, name: "FormLinks" },
              { migration_id: 27, name: "RevisionActors" },
              { migration_id: 28, name: "PageSessions" },
              { migration_id: 29, name: "AgentRequests" },
              { migration_id: 30, name: "PageLinks" },
              { migration_id: 31, name: "RowAgentRuns" },
              { migration_id: 32, name: "GoogleDrive" },
            ],
          );
        }),
      );
    }),
  );

  it.effect("refuses a foreign Spaces destination before replacing the sandbox chat database", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({
        prefix: "migrate-spaces-foreign-src-",
      });
      const destDir = yield* fs.makeTempDirectoryScoped({
        prefix: "migrate-spaces-foreign-dest-",
      });
      const source = yield* createFixtureSource(sourceDir);
      const chat = yield* createFixtureSource(destDir);
      const destination = path.join(destDir, "userdata", "spaces.sqlite");
      yield* withDatabase(
        destination,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE keep_foreign (value TEXT)`;
          yield* sql`INSERT INTO keep_foreign VALUES ('untouched')`;
        }),
      );
      const beforeChat = yield* fs.readFile(chat);
      const beforeSpaces = yield* fs.readFile(destination);
      const error = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      ).pipe(Effect.flip);
      assert.equal(error._tag, "MigrateDevDbPhaseError");
      if (error._tag === "MigrateDevDbPhaseError") assert.equal(error.phase, "spaces");
      assert.equal(Buffer.compare(yield* fs.readFile(chat), beforeChat), 0);
      assert.equal(Buffer.compare(yield* fs.readFile(destination), beforeSpaces), 0);
      assert.isFalse(yield* fs.exists(`${chat}.migrate-dev-db-tmp`));
    }),
  );

  it.effect("keeps stopped and settled thread families and clears pending work", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-src-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-dest-" });
      const source = yield* createFixtureSource(sourceDir);

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      );

      assert.equal(result.databasePath, path.join(destDir, "userdata", "statev2.sqlite"));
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

  it.effect("drops resumable families from a seed in place, the pending steer included", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-resumable-" });
      const sharedHome = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-home-" });
      const database = yield* createFixtureSource(dir);

      assert.equal(yield* dropResumableFamilies(database, { sharedHome }), 4);
      const { threads, sessions } = yield* withDatabase(
        database,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return {
            threads: yield* sql<{ thread_id: string }>`
              SELECT thread_id FROM orchestration_v2_projection_threads ORDER BY thread_id`,
            sessions: yield* sql<{ provider_session_id: string }>`
              SELECT provider_session_id FROM orchestration_v2_projection_provider_sessions`,
          };
        }),
      );
      assert.deepStrictEqual(
        threads.map((row) => row.thread_id),
        [
          "archived-chat-root",
          "archived-root",
          "archived-thread",
          "deleted-project-thread",
          "fork-thread",
          "listed-fork",
          "settled-thread",
          "side-chat",
          "stopped-thread",
        ],
      );
      assert.deepStrictEqual(
        sessions.map((row) => row.provider_session_id),
        ["session-shared"],
        "a session the kept stopped-thread still binds stays with it",
      );
      assert.equal(yield* dropResumableFamilies(database, { sharedHome }), 0);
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

  it.effect("never copies an archived thread, and new events append after the source's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-slice-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-slice-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const [sourceSequence] = yield* withDatabase(
        source,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ seq: number }>`
            SELECT seq FROM sqlite_sequence WHERE name = 'orchestration_events'`;
        }),
      );

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 100 },
        { sharedHome: sourceDir },
      );

      const copied = yield* withDatabase(
        result.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const [archivedRows] = yield* sql<{ count: number }>`
            SELECT
              (SELECT COUNT(*) FROM orchestration_v2_projection_runs WHERE thread_id = 'archived-thread')
              + (SELECT COUNT(*) FROM orchestration_events WHERE stream_id = 'archived-thread')
              AS count`;
          const [sequence] = yield* sql<{ seq: number }>`
            SELECT seq FROM sqlite_sequence WHERE name = 'orchestration_events'`;
          return { archivedRows: archivedRows?.count, sequence: sequence?.seq };
        }),
      );
      assert.equal(copied.archivedRows, 0);
      assert.equal(copied.sequence, sourceSequence?.seq);
    }),
  );

  it.effect("skips a thread family larger than the per-project limit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-family-" });
      const destDir = yield* fs.makeTempDirectoryScoped({
        prefix: "migrate-dev-db-family-dest-",
      });
      const source = yield* createFixtureSource(sourceDir);

      // stopped-thread and its fork are 2 threads; settled-thread is 1.
      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 1 },
        { sharedHome: sourceDir },
      );
      const threads = yield* withDatabase(
        result.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads`;
        }),
      );
      assert.deepStrictEqual(
        threads.map((row) => row.thread_id),
        ["settled-thread"],
      );
    }),
  );

  it.effect("upgrades a source from before the V2 thread tables", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-v1-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-v1-dest-" });
      const stateDir = path.join(sourceDir, "userdata");
      const source = path.join(stateDir, "statev2.sqlite");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* withDatabase(source, runMigrations({ toMigrationInclusive: 54 }));

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 10 },
        { sharedHome: sourceDir },
      );
      assert.include(result.executedMigrations, "55_OrchestrationV2");
    }),
  );

  // The server imports V1 threads at boot, not in a migration, so a source can
  // reach the V2 schema with its legacy threads still unimported.
  it.effect.each([
    { name: "a pre-V2 source", migrateToLatest: false },
    { name: "a V2 source whose legacy threads were never imported", migrateToLatest: true },
  ])("refuses $name", ({ migrateToLatest }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-v1-data-" });
      const destDir = yield* fs.makeTempDirectoryScoped({
        prefix: "migrate-dev-db-v1-data-dest-",
      });
      const stateDir = path.join(sourceDir, "userdata");
      const source = path.join(stateDir, "statev2.sqlite");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* withDatabase(
        source,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* runMigrations({ toMigrationInclusive: 54 });
          yield* sql`INSERT INTO projection_projects
            (project_id, title, workspace_root, scripts_json, created_at, updated_at)
            VALUES ('project-legacy', 'Legacy', '/tmp/legacy', '[]', '2026-08-01', '2026-08-01')`;
          yield* sql`INSERT INTO projection_threads
            (thread_id, project_id, title, model_selection_json, runtime_mode, created_at, updated_at)
            VALUES ('thread-legacy', 'project-legacy', 'Legacy thread',
              '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', '2026-08-01', '2026-08-01')`;
          if (migrateToLatest) yield* runMigrations();
        }),
      );

      // A live destination connection keeps uncheckpointed rows in the WAL;
      // the rejected run must leave those bytes alone.
      const destination = yield* createFixtureSource(destDir);
      yield* withDatabase(
        destination,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql.unsafe("PRAGMA journal_mode = WAL").unprepared;
          yield* sql`UPDATE projection_projects SET title = 'Edited' WHERE project_id = 'project-kept'`;
          const walBefore = yield* fs.readFile(`${destination}-wal`);
          assert.isAbove(walBefore.length, 0);

          const error = yield* runMigrateDevDb(
            { baseDir: destDir, source, projects: 5, threadsPerProject: 10 },
            { sharedHome: sourceDir },
          ).pipe(Effect.flip);
          assert.equal(error._tag, "MigrateDevDbLegacySourceError");
          assert.deepStrictEqual(yield* fs.readFile(`${destination}-wal`), walBefore);
        }),
      );
    }),
  );

  it.effect("seeds from a source that recorded another migration below V2", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-local-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-local-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      yield* withDatabase(
        source,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE effect_sql_migrations SET name = 'SiteLocalMigration'
            WHERE migration_id = 51`;
        }),
      );

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      );
      const threads = yield* withDatabase(
        result.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads ORDER BY thread_id`;
        }),
      );
      assert.deepStrictEqual(
        threads.map((row) => row.thread_id),
        ["archived-root", "fork-thread", "listed-fork", "settled-thread", "stopped-thread"],
      );
    }),
  );

  it.effect("refuses a source whose V2 migration history clashes with this checkout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-clash-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-clash-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      yield* withDatabase(
        source,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE effect_sql_migrations SET name = 'OtherBuildMigration'
            WHERE migration_id = 60`;
        }),
      );

      const destination = yield* createFixtureSource(destDir);
      const sourceBefore = yield* fs.readFile(source);
      const destinationBefore = yield* fs.readFile(destination);

      const error = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      ).pipe(Effect.flip);
      assert.equal(error._tag, "MigrateDevDbPhaseError");
      if (error._tag === "MigrateDevDbPhaseError") {
        assert.equal(error.phase, "migrate");
        assert.include(String(error.cause), "60_ThreadSnapshotWindowIndexes");
      }
      assert.deepStrictEqual(yield* fs.readFile(source), sourceBefore);
      assert.deepStrictEqual(yield* fs.readFile(destination), destinationBefore);
    }),
  );

  it.effect("imports a dev seed whose ids after 67 came from the peer links branch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-peer-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-peer-dest-" });
      const source = yield* createFixtureSource(sourceDir, 67);
      // Mirrors a real ~/.t3 seed written by a build whose 68-70 differ from main's.
      yield* withDatabase(
        source,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE peer_environment_links (
            environment_id TEXT PRIMARY KEY,
            secret_name TEXT NOT NULL,
            label TEXT NOT NULL,
            urls_json TEXT NOT NULL,
            access TEXT NOT NULL,
            linked_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            last_reached_at TEXT,
            last_error TEXT,
            fenced INTEGER NOT NULL DEFAULT 0)`;
          yield* sql`CREATE INDEX orchestration_v2_projection_turn_items_waiting_link_idx
            ON orchestration_v2_projection_turn_items(thread_id, updated_at DESC, turn_item_id DESC)
            WHERE type = 'link_request' AND status = 'waiting'`;
          yield* insertPeerLink(sql);
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES
            (68, 'PeerLinks'), (69, 'PeerLinkFence'), (70, 'WaitingLinkRequestIndex')`;
        }),
      );

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      );

      const imported = yield* withDatabase(
        result.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const threads = yield* sql<{ thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads ORDER BY thread_id`;
          const schema = yield* sql<{ name: string }>`
            SELECT name FROM sqlite_master WHERE name IN (
              'orchestration_v2_projection_turn_items_stop_request_idx',
              'orchestration_v2_message_search')
            ORDER BY name`;
          return { threads, schema };
        }),
      );
      assert.deepStrictEqual(
        imported.threads.map((row) => row.thread_id),
        ["archived-root", "fork-thread", "listed-fork", "settled-thread", "stopped-thread"],
      );
      assert.deepStrictEqual(
        imported.schema.map((row) => row.name),
        [
          "orchestration_v2_message_search",
          "orchestration_v2_projection_turn_items_stop_request_idx",
        ],
      );
    }),
  );

  it.effect("refuses while a dev server holds the destination", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-busy-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-busy-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const stateDir = path.join(destDir, "userdata");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(stateDir, "server-runtime.json"),
        `{"version":1,"pid":${process.pid}}`,
      );

      const error = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 10 },
        { sharedHome: sourceDir },
      ).pipe(Effect.flip);
      assert.equal(error._tag, "MigrateDevDbServerRunningError");
      if (error._tag === "MigrateDevDbServerRunningError") {
        assert.equal(error.pid, process.pid);
      }
      assert.isFalse(yield* fs.exists(path.join(stateDir, "spaces.sqlite")));
    }),
  );

  it.effect("refuses while another seed holds the destination lock", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-seed-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-seed-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const stateDir = path.join(destDir, "userdata");
      const inFlightSnapshot = path.join(stateDir, "statev2.sqlite.migrate-dev-db-tmp");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(inFlightSnapshot, "first seed's snapshot");
      const otherSeed = yield* Effect.acquireRelease(
        Effect.sync(
          () => new NodeSqlite.DatabaseSync(path.join(stateDir, "migrate-dev-db-lock.sqlite")),
        ),
        (db) => Effect.sync(() => db.close()),
      );
      otherSeed.exec("BEGIN IMMEDIATE");

      const error = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 10 },
        { sharedHome: sourceDir },
      ).pipe(Effect.flip);
      assert.equal(error._tag, "MigrateDevDbDestinationBusyError");
      if (error._tag === "MigrateDevDbDestinationBusyError") {
        assert.equal(error.reason, "seed-running");
      }
      assert.equal(yield* fs.readFileString(inFlightSnapshot), "first seed's snapshot");
    }),
  );

  it.effect.each(["statev2.sqlite.migrate-dev-db-tmp", "spaces.sqlite"])(
    "refuses a source that resolves to destination %s",
    (name) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedDir = yield* fs.makeTempDirectoryScoped({
          prefix: "migrate-dev-db-overlap-",
        });
        const destDir = yield* fs.makeTempDirectoryScoped({
          prefix: "migrate-dev-db-overlap-dest-",
        });
        const leftoverSnapshot = path.join(destDir, "userdata", name);
        yield* fs.makeDirectory(path.dirname(leftoverSnapshot), { recursive: true });
        yield* fs.writeFileString(leftoverSnapshot, "not a real db");

        const error = yield* runMigrateDevDb(
          { baseDir: destDir, source: leftoverSnapshot, projects: 5, threadsPerProject: 10 },
          { sharedHome: sharedDir },
        ).pipe(Effect.flip);
        assert.equal(error._tag, "MigrateDevDbSourceIsDestinationError");
        assert.equal(yield* fs.exists(leftoverSnapshot), true);
      }),
  );

  it.effect("refuses userdata linked into the protected shared home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({
        prefix: "migrate-spaces-alias-src-",
      });
      const sharedDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-spaces-shared-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-spaces-alias-dest-" });
      const source = yield* createFixtureSource(sourceDir);
      const protectedState = path.join(sharedDir, "userdata");
      yield* fs.makeDirectory(protectedState);
      yield* fs.symlink(protectedState, path.join(destDir, "userdata"));
      const error = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sharedDir },
      ).pipe(Effect.flip);
      assert.equal(error._tag, "MigrateDevDbSharedHomeError");
      assert.deepEqual(yield* fs.readDirectory(protectedState), []);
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
