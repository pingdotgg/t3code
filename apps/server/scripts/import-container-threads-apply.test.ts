import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type * as PlatformError from "effect/PlatformError";
import type * as SqlError from "effect/sql/SqlError";

import { toSafeThreadAttachmentSegment } from "../src/attachmentStore.ts";
import { CodexProviderCapabilitiesV2 } from "../src/orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { migrationManifest, runMigrations } from "../src/persistence/Migrations.ts";
import type { ContainerPathMapRule } from "./containerMigrationPaths.ts";
import {
  importedResumableThreadIds,
  writeMergedDatabase,
} from "./import-container-threads-apply.ts";
import {
  immutableDatabaseUri,
  planContainerImport,
  prepareContainerSource,
  runImportContainerThreads,
} from "./import-container-threads.ts";

const LATEST = Math.max(...migrationManifest.map(([id]) => id));
const VOLUME_MOUNT = "/mnt/t3-state";
const SESSION_ID = "provider-session:provider-instance:claude:shared";

const withDatabase = <A, E, R>(
  databasePath: string,
  effect: Effect.Effect<A, E, R | SqlClient.SqlClient>,
) => effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));

type Sql = SqlClient.SqlClient;
type SqlEffect = (sql: Sql) => Effect.Effect<void, SqlError.SqlError>;

interface FixtureProject {
  readonly id: string;
  readonly root: string;
  readonly trackedFolders?: ReadonlyArray<{ readonly path: string; readonly name: string }>;
}

interface FixtureThread {
  readonly id: string;
  readonly projectId: string;
  readonly payload?: Record<string, unknown>;
  readonly runStatus?: string;
}

interface FixtureOptions {
  readonly projects: ReadonlyArray<FixtureProject>;
  readonly threads?: ReadonlyArray<FixtureThread>;
  readonly extra?: SqlEffect | undefined;
}

const insertEvent = (
  sql: Sql,
  event: {
    readonly id: string;
    readonly kind?: "thread" | "project";
    readonly streamId: string;
    readonly version: number;
    readonly type: string;
    readonly payload: unknown;
  },
) =>
  sql`INSERT INTO orchestration_events
    (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind,
      payload_json, metadata_json, application_event_version)
    VALUES (${event.id}, ${event.kind ?? "thread"}, ${event.streamId}, ${event.version},
      ${event.type}, '2026-08-01', 'user', ${JSON.stringify(event.payload)}, '{}', 2)`.pipe(
    Effect.asVoid,
  );

const insertMessage = (sql: Sql, threadId: string, messageId: string, text: string) =>
  sql`INSERT INTO orchestration_v2_projection_messages
    (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
    VALUES (${messageId}, ${threadId}, NULL, NULL, 'assistant', 0, '2026-08-01', '2026-08-01',
      ${JSON.stringify({ text })})`.pipe(Effect.asVoid);

const populateRows = Effect.fn("populateFixtureRows")(function* (
  sql: Sql,
  options: FixtureOptions,
) {
  for (const project of options.projects) {
    yield* sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, tracked_folders_json, created_at,
        updated_at, deleted_at)
      VALUES (${project.id}, ${project.id}, ${project.root}, '[]',
        ${JSON.stringify(project.trackedFolders ?? [])}, '2026-08-01', '2026-08-01', NULL)`;
  }
  for (const thread of options.threads ?? []) {
    const payload = { projectId: thread.projectId, ...thread.payload };
    const deleted = thread.payload?.deletedAt === undefined ? null : "2026-08-02";
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at,
        updated_at, deleted_at, payload_json)
      VALUES (${thread.id}, ${thread.projectId}, ${thread.id}, 'codex', 'full-access', 'default',
        '2026-08-01', '2026-08-01', ${deleted}, ${JSON.stringify(payload)})`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES (${`run-${thread.id}`}, ${thread.id}, 1, 'codex', ${thread.runStatus ?? "completed"},
        '2026-08-01', '{}')`;
    yield* insertEvent(sql, {
      id: `event-${thread.id}`,
      streamId: thread.id,
      version: 0,
      type: "thread.created",
      payload,
    });
  }
  if (options.extra !== undefined) yield* options.extra(sql);
});

const createDatabase = Effect.fn("createApplyFixtureDatabase")(function* (
  file: string,
  options: FixtureOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* withDatabase(
    file,
    Effect.gen(function* () {
      yield* runMigrations();
      yield* populateRows(yield* SqlClient.SqlClient, options);
    }),
  );
  return file;
});

const createVolume = Effect.fn("createApplyFixtureVolume")(function* (
  options: FixtureOptions & { readonly label?: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = yield* fs.makeTempDirectoryScoped({ prefix: "import-apply-volume-" });
  const snapshotDir = path.join(parent, options.label ?? "volume");
  const databasePath = path.join(snapshotDir, "userdata", "statev2.sqlite");
  yield* createDatabase(databasePath, options);
  return { snapshotDir, databasePath };
});

const createMac = Effect.fn("createApplyFixtureMac")(function* (options: FixtureOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "import-apply-mac-" });
  return yield* createDatabase(path.join(dir, "statev2.sqlite"), options);
});

const makeRoots = Effect.fn("makeApplyRoots")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sharedHome = yield* fs.makeTempDirectoryScoped({ prefix: "import-apply-shared-" });
  const outDir = yield* fs.makeTempDirectoryScoped({ prefix: "import-apply-out-" });
  const macRoot = yield* fs.makeTempDirectoryScoped({ prefix: "import-apply-macroot-" });
  const macRepo = path.join(macRoot, "repo");
  const macWorktrees = path.join(macRoot, "worktrees");
  const rules: ReadonlyArray<ContainerPathMapRule> = [
    { from: "/workspaces/repo", to: macRepo },
    { from: `${VOLUME_MOUNT}/worktrees`, to: macWorktrees },
    { from: "/workspaces/new", to: path.join(macRoot, "new") },
  ];
  return { sharedHome, outDir, macRoot, macRepo, macWorktrees, rules };
});

interface VolumeInput {
  readonly snapshotDir: string;
  readonly mac: string;
  readonly rules: ReadonlyArray<ContainerPathMapRule>;
  readonly out: string;
  readonly sharedHome: string;
}

const planAndApply = Effect.fn("planAndApply")(function* (
  input: VolumeInput,
  hooks: {
    readonly beforeApply?: () => Effect.Effect<void, PlatformError.PlatformError>;
  } = {},
) {
  const path = yield* Path.Path;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const prepared = yield* prepareContainerSource({
        snapshotDatabase: path.join(input.snapshotDir, "userdata", "statev2.sqlite"),
        macDatabase: input.mac,
      });
      const plan = yield* planContainerImport(
        {
          snapshotDir: input.snapshotDir,
          macDatabase: input.mac,
          rules: input.rules,
          pathMapFile: "/unused/path-map.json",
          volumeMount: VOLUME_MOUNT,
        },
        prepared,
        { sharedHome: input.sharedHome },
      );
      assert.equal(plan.ok, true, JSON.stringify(plan.problems));
      if (hooks.beforeApply !== undefined) yield* hooks.beforeApply();
      const merged = yield* writeMergedDatabase(
        { plan, prepared, out: input.out },
        { sharedHome: input.sharedHome },
      );
      return { plan, prepared, merged };
    }),
  );
});

const describeTree = Effect.fn("describeApplyTree")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = [...(yield* fs.readDirectory(dir, { recursive: true }))].sort();
  const described: Array<string> = [];
  for (const entry of entries) {
    const info = yield* fs.stat(path.join(dir, entry));
    const digest =
      info.type === "File"
        ? yield* (yield* Digest.Digest).digestHex(
            Digest.sha256,
            yield* fs.readFile(path.join(dir, entry)),
          )
        : "dir";
    described.push(
      `${entry}|${info.size}|${Option.getOrUndefined(info.mtime)?.getTime()}|${digest}`,
    );
  }
  return described;
});

const query = <Row extends object>(database: string, statement: string) =>
  withDatabase(
    ":memory:",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ATTACH DATABASE ${immutableDatabaseUri(database)} AS d`;
      return yield* sql.unsafe<Row>(statement);
    }),
  );

const writeAttachment = Effect.fn("writeApplyAttachment")(function* (
  dir: string,
  threadId: string,
  suffix: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const name = `${toSafeThreadAttachmentSegment(threadId)}-00000000-0000-4000-8000-00000000000${suffix}.png`;
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* fs.writeFileString(path.join(dir, name), "png");
  return name;
});

const ids = (rows: ReadonlyArray<Record<string, unknown>>, key: string) =>
  rows.map((row) => String(row[key]));

const absent = Effect.fn("assertOutputsAbsent")(function* (out: string) {
  const fs = yield* FileSystem.FileSystem;
  for (const target of [out, `${out}-wal`, `${out}-shm`, `${out}.attachments`]) {
    assert.isFalse(yield* fs.exists(target), target);
  }
});

const NO_WAL = /-(shm|wal)\|/;

const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const driver = ProviderDriverKind.make("codex");

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "import-container-threads apply",
  (it) => {
    it.effect("merges one volume with ids kept, structure rewritten and inputs untouched", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const { sharedHome, outDir, macRepo, macWorktrees, rules } = yield* makeRoots();
        const forkWorktree = `${VOLUME_MOUNT}/worktrees/repo/x`;
        const volume = yield* createVolume({
          projects: [{ id: "project-repo", root: "/workspaces/repo" }],
          threads: [
            { id: "thread-root", projectId: "project-repo" },
            {
              id: "thread-fork",
              projectId: "project-repo",
              payload: {
                worktreePath: forkWorktree,
                lineage: {
                  parentThreadId: "thread-root",
                  relationshipToParent: "fork",
                  rootThreadId: "thread-root",
                },
              },
            },
          ],
          extra: (sql) =>
            Effect.gen(function* () {
              yield* insertMessage(
                sql,
                "thread-root",
                "message-source",
                "source needle in /workspaces/repo/file.ts",
              );
              yield* sql`INSERT INTO orchestration_v2_projection_turn_items
                (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
                VALUES ('item-1', 'thread-root', 'run-thread-root', 1, 'assistant_message',
                  'completed', '2026-08-01', '{}')`;
              yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes
                (scope_id, thread_id, node_id, kind, ordinal_within_parent, advances_app_run_count,
                  created_at, payload_json)
                VALUES ('scope-fork', 'thread-fork', 'node-fork', 'root_run', 0, 1, '2026-08-01',
                  ${JSON.stringify({ cwd: forkWorktree })})`;
              yield* insertEvent(sql, {
                id: "event-scope-fork",
                streamId: "thread-fork",
                version: 1,
                type: "checkpoint-scope.created",
                payload: { id: "scope-fork", cwd: forkWorktree },
              });
              const forkRun = {
                workspacePreparation: {
                  worktreePath: forkWorktree,
                  repositories: [{ path: "/workspaces/repo" }],
                },
              };
              yield* sql`UPDATE orchestration_v2_projection_runs
                SET payload_json = ${JSON.stringify(forkRun)} WHERE run_id = 'run-thread-fork'`;
              yield* insertEvent(sql, {
                id: "event-run-fork",
                streamId: "thread-fork",
                version: 2,
                type: "run.created",
                payload: forkRun,
              });
              yield* sql`INSERT INTO orchestration_v2_projection_subagents
                (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at,
                  payload_json)
                VALUES ('subagent-1', 'thread-root', 'node-1', 'codex', 'delegated', 'completed',
                  '2026-08-01', '{}')`;
              // Sequence 1 is thread-root's thread.created, which the Mac's own events overlap.
              yield* insertEvent(sql, {
                id: "event-subagent",
                streamId: "thread-root",
                version: 1,
                type: "subagent.updated",
                payload: { id: "subagent-1", promptSequence: 1 },
              });
            }),
        });
        yield* fs.makeDirectory(path.join(volume.snapshotDir, "worktrees", "repo", "x"), {
          recursive: true,
        });
        const mac = yield* createMac({
          projects: [{ id: "mac-project", root: macRepo }],
          threads: [{ id: "mac-thread", projectId: "mac-project" }],
          extra: (sql) =>
            Effect.gen(function* () {
              yield* insertMessage(sql, "mac-thread", "message-mac", "mac needle text");
              yield* insertEvent(sql, {
                id: "event-mac-2",
                streamId: "mac-thread",
                version: 1,
                type: "thread.updated",
                payload: {},
              });
              yield* insertEvent(sql, {
                id: "event-mac-3",
                streamId: "mac-thread",
                version: 2,
                type: "thread.updated",
                payload: {},
              });
            }),
        });
        const macDir = path.dirname(mac);
        const [macMax] = yield* query<{ max: number }>(
          mac,
          "SELECT MAX(sequence) AS max FROM d.orchestration_events",
        );
        const macThreadBefore = yield* query<Record<string, unknown>>(
          mac,
          "SELECT * FROM d.orchestration_v2_projection_threads",
        );
        const sourceCounts = yield* query<Record<string, unknown>>(
          volume.databasePath,
          `SELECT 'turn' AS kind, thread_id, SUM(item_count) AS n
             FROM d.orchestration_v2_projection_turn_item_counts GROUP BY thread_id
           UNION ALL
           SELECT 'thread', thread_id, SUM(item_count)
             FROM d.orchestration_v2_projection_thread_item_counts GROUP BY thread_id
           ORDER BY 1, 2`,
        );
        const sourceEvents = yield* query<{ event_id: string }>(
          volume.databasePath,
          "SELECT event_id FROM d.orchestration_events ORDER BY sequence",
        );
        const before = [yield* describeTree(volume.snapshotDir), yield* describeTree(macDir)];
        const out = path.join(outDir, "merged.sqlite");

        const { merged } = yield* planAndApply({
          snapshotDir: volume.snapshotDir,
          mac,
          rules,
          out,
          sharedHome,
        });

        assert.deepStrictEqual(
          [yield* describeTree(volume.snapshotDir), yield* describeTree(macDir)],
          before,
        );
        assert.isFalse(before.flat().some((entry) => NO_WAL.test(entry)));
        assert.equal(merged.importedThreads, 2);
        const outFiles = yield* describeTree(outDir);
        assert.isFalse(outFiles.some((entry) => /-wal\|[1-9]/.test(entry)));

        const threads = yield* query<Record<string, unknown>>(
          out,
          `SELECT thread_id, project_id, json_extract(payload_json, '$.projectId') AS payload_project,
             json_extract(payload_json, '$.worktreePath') AS worktree
           FROM d.orchestration_v2_projection_threads ORDER BY thread_id`,
        );
        assert.deepStrictEqual(ids(threads, "thread_id"), [
          "mac-thread",
          "thread-fork",
          "thread-root",
        ]);
        const fork = threads.find((row) => row.thread_id === "thread-fork");
        assert.equal(fork?.project_id, "mac-project");
        assert.equal(fork?.payload_project, "mac-project");
        const mappedWorktree = path.join(macWorktrees, "repo", "x");
        assert.equal(fork?.worktree, mappedWorktree);

        const [scope] = yield* query<Record<string, unknown>>(
          out,
          `SELECT scope_id, json_extract(payload_json, '$.cwd') AS cwd
           FROM d.orchestration_v2_projection_checkpoint_scopes`,
        );
        assert.equal(scope?.scope_id, "scope-fork");
        assert.equal(scope?.cwd, mappedWorktree);
        const [run] = yield* query<Record<string, unknown>>(
          out,
          `SELECT json_extract(payload_json, '$.workspacePreparation.repositories[0].path') AS repo
           FROM d.orchestration_v2_projection_runs WHERE run_id = 'run-thread-fork'`,
        );
        assert.equal(run?.repo, macRepo);

        const imported = yield* query<{ event_id: string; sequence: number }>(
          out,
          `SELECT event_id, sequence FROM d.orchestration_events
           WHERE sequence > ${Number(macMax?.max)} ORDER BY sequence`,
        );
        assert.deepStrictEqual(
          ids(imported, "event_id"),
          sourceEvents.map((row) => row.event_id),
        );
        assert.equal(Number(imported[0]?.sequence), Number(macMax?.max) + 1);
        const [anchor] = yield* query<Record<string, unknown>>(
          out,
          `SELECT sequence AS anchor_sequence,
             (SELECT json_extract(payload_json, '$.promptSequence') FROM d.orchestration_events
              WHERE event_id = 'event-subagent') AS prompt_sequence
           FROM d.orchestration_events WHERE event_id = 'event-thread-root'`,
        );
        assert.equal(anchor?.prompt_sequence, anchor?.anchor_sequence);
        assert.equal(Number(anchor?.anchor_sequence), Number(macMax?.max) + 1);

        assert.deepStrictEqual(
          yield* query<Record<string, unknown>>(
            out,
            `SELECT 'turn' AS kind, thread_id, SUM(item_count) AS n
               FROM d.orchestration_v2_projection_turn_item_counts
               WHERE thread_id IN ('thread-root', 'thread-fork') GROUP BY thread_id
             UNION ALL
             SELECT 'thread', thread_id, SUM(item_count)
               FROM d.orchestration_v2_projection_thread_item_counts
               WHERE thread_id IN ('thread-root', 'thread-fork') GROUP BY thread_id
             ORDER BY 1, 2`,
          ),
          sourceCounts,
        );

        const found = yield* query<{ message_id: string }>(
          out,
          `SELECT message_id FROM d.orchestration_v2_projection_messages
           WHERE rowid IN (SELECT rowid FROM d.orchestration_v2_message_search
             WHERE orchestration_v2_message_search MATCH 'needle')
           ORDER BY message_id`,
        );
        assert.deepStrictEqual(ids(found, "message_id"), ["message-mac", "message-source"]);
        const [text] = yield* query<{ text: string }>(
          out,
          `SELECT json_extract(payload_json, '$.text') AS text
           FROM d.orchestration_v2_projection_messages WHERE message_id = 'message-source'`,
        );
        assert.equal(text?.text, "source needle in /workspaces/repo/file.ts");

        const macThreadAfter = yield* query<Record<string, unknown>>(
          out,
          "SELECT * FROM d.orchestration_v2_projection_threads WHERE thread_id = 'mac-thread'",
        );
        assert.deepStrictEqual(macThreadAfter, macThreadBefore);
      }),
    );

    it.effect("keeps the Mac's shared session and task folder, and skips outside transfers", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { sharedHome, outDir, macRepo, rules } = yield* makeRoots();
        const folder = (root: string, anchor: string) => (sql: Sql) =>
          sql`INSERT INTO task_folders
            (root, real_root, project_id, project_root, anchor, project_path, project_is_worktree,
              repositories_json, created_at)
            VALUES (${root}, ${root}, ${root.includes("/workspaces/") ? "project-repo" : "mac-project"},
              ${root}, ${anchor}, ${root}, 0, '[]', '2026-08-01')`;
        const volume = yield* createVolume({
          projects: [{ id: "project-repo", root: "/workspaces/repo" }],
          threads: [
            { id: "thread-1", projectId: "project-repo" },
            { id: "thread-2", projectId: "project-repo" },
            { id: "thread-gone", projectId: "project-repo", payload: { deletedAt: "x" } },
          ],
          extra: (sql) =>
            Effect.gen(function* () {
              yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions
                (provider_session_id, thread_id, provider, status, updated_at, payload_json)
                VALUES (${SESSION_ID}, 'thread-1', 'claude', 'stopped', '2026-08-01',
                  '{"marker":"source"}'),
                  ('session-own', 'thread-1', 'claude', 'stopped', '2026-08-01', '{}')`;
              yield* sql`INSERT INTO orchestration_v2_projection_provider_session_bindings
                (provider_session_id, thread_id) VALUES (${SESSION_ID}, 'thread-1')`;
              yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
                (context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at,
                  payload_json)
                VALUES ('transfer-keep', 'thread-1', 'thread-2', 'provider_handoff', 'completed',
                  '2026-08-01', '{}'),
                  ('transfer-skip', 'thread-1', 'thread-gone', 'provider_handoff', 'completed',
                  '2026-08-01', '{}')`;
              yield* folder("/workspaces/repo/tasks/a", "source-anchor")(sql);
              yield* folder("/workspaces/repo/tasks/b", "source-anchor")(sql);
            }),
        });
        const mac = yield* createMac({
          projects: [{ id: "mac-project", root: macRepo }],
          threads: [{ id: "mac-thread", projectId: "mac-project" }],
          extra: (sql) =>
            Effect.gen(function* () {
              yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions
                (provider_session_id, thread_id, provider, status, updated_at, payload_json)
                VALUES (${SESSION_ID}, 'mac-thread', 'claude', 'stopped', '2026-08-01',
                  '{"marker":"mac"}')`;
              yield* folder(path.join(macRepo, "tasks", "a"), "mac-anchor")(sql);
            }),
        });
        const out = path.join(outDir, "merged.sqlite");

        const { merged } = yield* planAndApply({
          snapshotDir: volume.snapshotDir,
          mac,
          rules,
          out,
          sharedHome,
        });

        assert.deepStrictEqual(merged.skippedSessions, [SESSION_ID]);
        assert.equal(merged.skippedContextTransfers, 1);
        assert.equal(merged.skippedTaskFolders, 1);
        const sessions = yield* query<Record<string, unknown>>(
          out,
          `SELECT provider_session_id, thread_id, json_extract(payload_json, '$.marker') AS marker
           FROM d.orchestration_v2_projection_provider_sessions ORDER BY provider_session_id`,
        );
        assert.deepStrictEqual(
          sessions.map((row) => [row.provider_session_id, row.thread_id, row.marker]),
          [
            [SESSION_ID, "mac-thread", "mac"],
            ["session-own", "thread-1", null],
          ],
        );
        const bindings = yield* query<{ thread_id: string }>(
          out,
          `SELECT thread_id FROM d.orchestration_v2_projection_provider_session_bindings
           WHERE provider_session_id = '${SESSION_ID}'`,
        );
        assert.deepStrictEqual(ids(bindings, "thread_id"), ["thread-1"]);
        const transfers = yield* query<{ context_transfer_id: string }>(
          out,
          "SELECT context_transfer_id FROM d.orchestration_v2_projection_context_transfers",
        );
        assert.deepStrictEqual(ids(transfers, "context_transfer_id"), ["transfer-keep"]);
        const folders = yield* query<Record<string, unknown>>(
          out,
          "SELECT root, anchor, project_id FROM d.task_folders ORDER BY root",
        );
        assert.deepStrictEqual(
          folders.map((row) => [row.root, row.anchor, row.project_id]),
          [
            [path.join(macRepo, "tasks", "a"), "mac-anchor", "mac-project"],
            [path.join(macRepo, "tasks", "b"), "source-anchor", "mac-project"],
          ],
        );
      }),
    );

    it.effect("copies project rows and events only for the import action", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { sharedHome, outDir, macRoot, macRepo, rules } = yield* makeRoots();
        const macNew = path.join(macRoot, "new");
        const volume = yield* createVolume({
          projects: [
            { id: "p-existing", root: "/workspaces/repo" },
            {
              id: "p-new",
              root: "/workspaces/new",
              trackedFolders: [{ path: "/workspaces/new/sub", name: "sub" }],
            },
            { id: "p-new-2", root: "/workspaces/new" },
          ],
          threads: [
            { id: "t-existing", projectId: "p-existing" },
            { id: "t-new", projectId: "p-new" },
            { id: "t-merged", projectId: "p-new-2" },
          ],
          extra: (sql) =>
            Effect.gen(function* () {
              for (const [projectId, root] of [
                ["p-existing", "/workspaces/repo"],
                ["p-new", "/workspaces/new"],
                ["p-new-2", "/workspaces/new"],
              ] as const) {
                yield* insertEvent(sql, {
                  id: `event-project-${projectId}`,
                  kind: "project",
                  streamId: projectId,
                  version: 0,
                  type: "project.created",
                  payload: {
                    workspaceRoot: root,
                    trackedFolders: [{ path: `${root}/sub`, name: "sub" }],
                  },
                });
              }
            }),
        });
        const mac = yield* createMac({ projects: [{ id: "mac-project", root: macRepo }] });
        const out = path.join(outDir, "merged.sqlite");

        const { plan, merged } = yield* planAndApply({
          snapshotDir: volume.snapshotDir,
          mac,
          rules,
          out,
          sharedHome,
        });

        assert.deepStrictEqual(
          plan.projects.map((project) => [project.sourceProjectId, project.action]),
          [
            ["p-existing", "map-existing"],
            ["p-new", "import"],
            ["p-new-2", "merge-into-imported"],
          ],
        );
        assert.equal(merged.importedProjects, 1);
        const projects = yield* query<Record<string, unknown>>(
          out,
          `SELECT project_id, workspace_root, json_extract(tracked_folders_json, '$[0].path') AS tracked
           FROM d.projection_projects ORDER BY project_id`,
        );
        assert.deepStrictEqual(
          projects.map((row) => [row.project_id, row.workspace_root, row.tracked]),
          [
            ["mac-project", macRepo, null],
            ["p-new", macNew, `${macNew}/sub`],
          ],
        );
        const projectEvents = yield* query<Record<string, unknown>>(
          out,
          `SELECT stream_id, json_extract(payload_json, '$.workspaceRoot') AS root,
             json_extract(payload_json, '$.trackedFolders[0].path') AS tracked
           FROM d.orchestration_events WHERE aggregate_kind = 'project'`,
        );
        assert.deepStrictEqual(
          projectEvents.map((row) => [row.stream_id, row.root, row.tracked]),
          [["p-new", macNew, `${macNew}/sub`]],
        );
        const threads = yield* query<Record<string, unknown>>(
          out,
          `SELECT thread_id, project_id FROM d.orchestration_v2_projection_threads
           ORDER BY thread_id`,
        );
        assert.deepStrictEqual(
          threads.map((row) => [row.thread_id, row.project_id]),
          [
            ["t-existing", "mac-project"],
            ["t-merged", "p-new"],
            ["t-new", "p-new"],
          ],
        );
      }),
    );

    it.effect("neutralizes resumable threads and never drops them", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { sharedHome, outDir, macRepo, rules } = yield* makeRoots();
        const volume = yield* createVolume({
          projects: [{ id: "project-repo", root: "/workspaces/repo" }],
        });
        const now = yield* DateTime.now;
        const projectId = ProjectId.make("project-repo");
        const thread = (name: string, extra: Partial<OrchestrationV2AppThread> = {}) => {
          const id = ThreadId.make(`thread-${name}`);
          return {
            createdBy: "user",
            creationSource: "web",
            id,
            projectId,
            title: name,
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
            ...extra,
          } satisfies OrchestrationV2AppThread;
        };
        const run = (
          threadId: ThreadId,
          ordinal: number,
          status: OrchestrationV2Run["status"],
          extra: Partial<OrchestrationV2Run> = {},
        ) =>
          ({
            id: RunId.make(`run-${threadId}-${ordinal}`),
            threadId,
            ordinal,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`message-${threadId}-${ordinal}`),
            rootNodeId: null,
            activeAttemptId: null,
            status,
            requestedAt: now,
            startedAt: status === "queued" ? null : now,
            completedAt: status === "completed" ? now : null,
            checkpointId: null,
            contextHandoffId: null,
            ...extra,
          }) satisfies OrchestrationV2Run;

        const names = ["running", "queued", "steer", "cohort", "limit"] as const;
        const threadIds = names.map((name) => ThreadId.make(`thread-${name}`));
        const [runningId, queuedId, steerId, cohortId, limitId] = threadIds as [
          ThreadId,
          ThreadId,
          ThreadId,
          ThreadId,
          ThreadId,
        ];
        const sessionId = ProviderSessionId.make("session-running");
        const taskId = NodeId.make("node-task");
        const cohortRun = run(cohortId, 1, "completed", {
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: {
              generation: 1,
              messageId: MessageId.make("message-delivery"),
              taskIds: [taskId],
            },
          },
        });
        const steerRun = run(steerId, 1, "completed");
        const queuedRun = run(queuedId, 1, "queued", {
          queuePosition: 1,
          userMessageId: MessageId.make("message-queued"),
        });

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          for (const candidate of [
            thread("running"),
            thread("queued"),
            thread("steer"),
            thread("cohort"),
            thread("limit", {
              limitRecovery: {
                runId: RunId.make("run-thread-limit-1"),
                resetAt: DateTime.formatIso(now),
                autoResume: true,
              },
            }),
          ]) {
            yield* projections.apply({
              id: EventId.make(`event-created-${candidate.id}`),
              type: "thread.created",
              threadId: candidate.id,
              occurredAt: now,
              payload: candidate,
            });
            yield* insertEvent(sql, {
              id: `event-created-${candidate.id}`,
              streamId: candidate.id,
              version: 0,
              type: "thread.created",
              payload: candidate,
            });
          }
          for (const record of [
            run(runningId, 1, "running"),
            queuedRun,
            run(queuedId, 2, "completed"),
            steerRun,
            cohortRun,
            run(limitId, 1, "failed"),
          ]) {
            yield* projections.apply({
              id: EventId.make(`event-run-${record.id}`),
              type: "run.created",
              threadId: record.threadId,
              runId: record.id,
              occurredAt: now,
              payload: record,
            });
          }
          yield* projections.apply({
            id: EventId.make("event-session"),
            type: "provider-session.attached",
            threadId: runningId,
            driver,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: sessionId,
              driver,
              providerInstanceId,
              status: "ready",
              cwd: "/workspaces/repo/live",
              model: modelSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          });
          yield* projections.apply({
            id: EventId.make("event-queued-message"),
            type: "message.updated",
            threadId: queuedId,
            runId: queuedRun.id,
            occurredAt: now,
            payload: {
              id: queuedRun.userMessageId,
              threadId: queuedId,
              runId: queuedRun.id,
              nodeId: null,
              role: "user",
              text: "Queued work",
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
              createdBy: "user",
              creationSource: "web",
            },
          });
          yield* projections.apply({
            id: EventId.make("event-steer-item"),
            type: "turn-item.updated",
            threadId: steerId,
            runId: steerRun.id,
            driver,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item-steer"),
              threadId: steerId,
              runId: steerRun.id,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "pending",
              title: null,
              startedAt: null,
              completedAt: null,
              updatedAt: now,
              createdBy: "user",
              creationSource: "web",
              type: "user_message",
              messageId: MessageId.make("message-steer"),
              inputIntent: "steer",
              text: "Also this",
              attachments: [],
            },
          });
          yield* projections.apply({
            id: EventId.make("event-task"),
            type: "subagent.updated",
            threadId: cohortId,
            runId: cohortRun.id,
            nodeId: taskId,
            driver,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: taskId,
              threadId: cohortId,
              runId: cohortRun.id,
              parentNodeId: NodeId.make("node-parent"),
              origin: "app_owned",
              createdBy: "agent",
              driver,
              providerInstanceId,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "Do the work",
              title: "task",
              model: null,
              completionDelivery: { state: "pending", observedByRunId: null },
              status: "completed",
              result: "done",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          });
        }).pipe(
          Effect.provide(
            ProjectionStore.layer.pipe(
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provideMerge(NodeSqliteClient.layer({ filename: volume.databasePath })),
            ),
          ),
        );

        const mac = yield* createMac({ projects: [{ id: "mac-project", root: macRepo }] });
        const sourceItems = yield* query<{ id: string }>(
          volume.databasePath,
          `SELECT turn_item_id AS id FROM d.orchestration_v2_projection_turn_items
           UNION SELECT message_id FROM d.orchestration_v2_projection_messages ORDER BY 1`,
        );
        const stagedBefore = yield* describeTree(volume.snapshotDir);
        const out = path.join(outDir, "merged.sqlite");

        const { plan, merged } = yield* planAndApply({
          snapshotDir: volume.snapshotDir,
          mac,
          rules,
          out,
          sharedHome,
        });

        assert.deepStrictEqual(yield* describeTree(volume.snapshotDir), stagedBefore);
        assert.isAtLeast(plan.resumable.neutralizeOnApply.length, 3);
        assert.equal(merged.importedThreads, 5);
        const outThreads = yield* query<{ thread_id: string }>(
          out,
          "SELECT thread_id FROM d.orchestration_v2_projection_threads ORDER BY thread_id",
        );
        assert.deepStrictEqual(ids(outThreads, "thread_id"), [...threadIds].sort());

        const runs = yield* query<Record<string, unknown>>(
          out,
          `SELECT run_id, status, json_extract(payload_json, '$.completedAt') AS completed,
             json_extract(payload_json, '$.queueHeld') AS held,
             json_extract(payload_json, '$.delegatedCompletion.disposition') AS cohort,
             json_type(payload_json, '$.delegatedCompletion.delivery') AS delivery
           FROM d.orchestration_v2_projection_runs`,
        );
        const runOf = (id: string) => runs.find((row) => row.run_id === id);
        assert.equal(runOf(`run-${runningId}-1`)?.status, "cancelled");
        assert.isNotNull(runOf(`run-${runningId}-1`)?.completed);
        assert.equal(runOf(`run-${queuedId}-1`)?.status, "queued");
        assert.equal(runOf(`run-${queuedId}-1`)?.held, 1);
        assert.equal(runOf(`run-${cohortId}-1`)?.cohort, "stopped");
        assert.equal(runOf(`run-${cohortId}-1`)?.delivery, "null");

        const [session] = yield* query<{ status: string }>(
          out,
          `SELECT status FROM d.orchestration_v2_projection_provider_sessions
           WHERE provider_session_id = 'session-running'`,
        );
        assert.equal(session?.status, "stopped");
        const [steer] = yield* query<Record<string, unknown>>(
          out,
          `SELECT status, json_extract(payload_json, '$.inputIntent') AS intent
           FROM d.orchestration_v2_projection_turn_items WHERE turn_item_id = 'item-steer'`,
        );
        assert.deepStrictEqual([steer?.status, steer?.intent], ["cancelled", "queued_turn"]);
        const [task] = yield* query<{ state: string }>(
          out,
          `SELECT json_extract(payload_json, '$.completionDelivery.state') AS state
           FROM d.orchestration_v2_projection_subagents WHERE subagent_id = 'node-task'`,
        );
        assert.equal(task?.state, "disposed");
        const [limit] = yield* query<{ limit_recovery: string | null }>(
          out,
          `SELECT json_type(payload_json, '$.limitRecovery') AS limit_recovery
           FROM d.orchestration_v2_projection_threads WHERE thread_id = 'thread-limit'`,
        );
        assert.isTrue(limit?.limit_recovery === null || limit?.limit_recovery === "null");

        const outItems = yield* query<{ id: string }>(
          out,
          `SELECT turn_item_id AS id FROM d.orchestration_v2_projection_turn_items
           UNION SELECT message_id FROM d.orchestration_v2_projection_messages ORDER BY 1`,
        );
        const outItemIds = new Set(ids(outItems, "id"));
        for (const row of sourceItems) assert.isTrue(outItemIds.has(row.id), row.id);

        const remaining = yield* importedResumableThreadIds(threadIds).pipe(
          Effect.provide(
            ProjectionStore.layer.pipe(
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provideMerge(NodeSqliteClient.layer({ filename: out })),
            ),
          ),
        );
        assert.deepStrictEqual(remaining.threadIds, []);
      }),
    );

    it.effect("chains two volumes into one output without a leftover -wal", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { sharedHome, outDir, rules } = yield* makeRoots();
        const volumeA = yield* createVolume({
          label: "a",
          projects: [{ id: "project-a", root: "/workspaces/repo" }],
          threads: [{ id: "thread-a", projectId: "project-a" }],
        });
        const volumeB = yield* createVolume({
          label: "b",
          projects: [{ id: "project-b", root: "/workspaces/repo" }],
          threads: [{ id: "thread-b", projectId: "project-b" }],
        });
        const mac = yield* createMac({
          projects: [],
          threads: [{ id: "mac-thread", projectId: "mac-project" }],
        });
        const out1 = path.join(outDir, "one.sqlite");
        const out2 = path.join(outDir, "two.sqlite");

        yield* planAndApply({
          snapshotDir: volumeA.snapshotDir,
          mac,
          rules,
          out: out1,
          sharedHome,
        });
        const [maxOne] = yield* query<{ max: number }>(
          out1,
          "SELECT MAX(sequence) AS max FROM d.orchestration_events",
        );
        const outOneBefore = yield* describeTree(outDir);
        assert.isFalse(outOneBefore.some((entry) => /-wal\|[1-9]/.test(entry)));

        const { plan } = yield* planAndApply({
          snapshotDir: volumeB.snapshotDir,
          mac: out1,
          rules,
          out: out2,
          sharedHome,
        });
        assert.deepStrictEqual(
          plan.projects.map((project) => [project.action, project.macProjectId]),
          [["map-existing", "project-a"]],
        );

        const threads = yield* query<{ thread_id: string }>(
          out2,
          "SELECT thread_id FROM d.orchestration_v2_projection_threads ORDER BY thread_id",
        );
        assert.deepStrictEqual(ids(threads, "thread_id"), ["mac-thread", "thread-a", "thread-b"]);
        const [bSequence] = yield* query<{ sequence: number }>(
          out2,
          "SELECT sequence FROM d.orchestration_events WHERE event_id = 'event-thread-b'",
        );
        assert.isAbove(Number(bSequence?.sequence), Number(maxOne?.max));
        const outOneAfter = (yield* describeTree(outDir)).filter((entry) =>
          entry.startsWith("one.sqlite"),
        );
        assert.deepStrictEqual(
          outOneAfter,
          outOneBefore.filter((entry) => entry.startsWith("one.sqlite")),
        );
        const levels = (file: string) =>
          query<Record<string, unknown>>(
            file,
            "SELECT migration_id, name FROM d.effect_sql_migrations ORDER BY migration_id",
          );
        assert.deepStrictEqual(yield* levels(out2), yield* levels(mac));
      }),
    );

    it.effect("refuses unsafe or failing applies and cleans up what it created", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { sharedHome, outDir, macRoot, macRepo, rules } = yield* makeRoots();
        const projects = [{ id: "project-repo", root: "/workspaces/repo" }];
        const threads = [{ id: "thread-1", projectId: "project-repo" }];
        const volume = yield* createVolume({ projects, threads });
        const mac = yield* createMac({ projects: [{ id: "mac-project", root: macRepo }] });
        const base = { snapshotDir: volume.snapshotDir, mac, rules, sharedHome };
        const failure = (out: string) =>
          planAndApply({ ...base, out }).pipe(
            Effect.flip,
            Effect.map((error) => error._tag),
          );

        const blockedVolume = yield* createVolume({
          projects,
          threads,
          extra: (sql) =>
            sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes
              (scope_id, thread_id, node_id, kind, ordinal_within_parent, advances_app_run_count,
                created_at, payload_json)
              VALUES ('scope-bad', 'thread-1', 'node-1', 'root_run', 0, 1, '2026-08-01',
                '{"cwd":"/elsewhere/checkout"}')`.pipe(Effect.asVoid),
        });
        const pathMap = path.join(macRoot, "path-map.json");
        yield* fs.writeFileString(pathMap, JSON.stringify({ rules }));
        const blockedOut = path.join(outDir, "blocked.sqlite");
        const blocked = yield* runImportContainerThreads(
          {
            snapshot: blockedVolume.snapshotDir,
            mac,
            pathMap,
            volumeMount: VOLUME_MOUNT,
            apply: true,
            out: blockedOut,
          },
          { sharedHome },
        ).pipe(Effect.flip);
        assert.equal(blocked._tag, "ImportContainerThreadsPlanBlockedError");
        yield* absent(blockedOut);

        const existing = path.join(outDir, "existing.sqlite");
        yield* fs.writeFileString(existing, "keep me");
        assert.equal(yield* failure(existing), "ImportContainerThreadsInputError");
        assert.equal(yield* fs.readFileString(existing), "keep me");

        const insideHome = path.join(sharedHome, "deep", "out.sqlite");
        assert.equal(yield* failure(insideHome), "ContainerMigrationSharedHomeError");
        yield* absent(insideHome);
        const link = path.join(outDir, "link-to-home");
        yield* fs.symlink(sharedHome, link);
        const throughLink = path.join(link, "out.sqlite");
        assert.equal(yield* failure(throughLink), "ContainerMigrationSharedHomeError");
        assert.deepStrictEqual(yield* fs.readDirectory(sharedHome), []);

        const behindOut = path.join(outDir, "behind.sqlite");
        const behind = yield* Effect.scoped(
          Effect.gen(function* () {
            const prepared = yield* prepareContainerSource({
              snapshotDatabase: volume.databasePath,
              macDatabase: mac,
            });
            const plan = yield* planContainerImport(
              {
                snapshotDir: volume.snapshotDir,
                macDatabase: mac,
                rules,
                pathMapFile: "/unused/path-map.json",
                volumeMount: VOLUME_MOUNT,
              },
              prepared,
              { sharedHome },
            );
            return yield* writeMergedDatabase(
              { plan, prepared: { ...prepared, macRecordedLatest: LATEST - 1 }, out: behindOut },
              { sharedHome },
            ).pipe(Effect.flip);
          }),
        );
        assert.equal(behind._tag, "ImportContainerThreadsSchemaMismatchError");
        assert.include(behind.message, "The Mac database is older than this checkout");
        assert.include(behind.message, `Update the Mac's T3 to a build at migration ${LATEST}`);
        yield* absent(behindOut);

        const pruned = yield* createVolume({
          projects,
          threads,
          extra: (sql) =>
            insertEvent(sql, {
              id: "event-orphan-anchor",
              streamId: "thread-1",
              version: 1,
              type: "subagent.updated",
              payload: { id: "subagent-1", promptSequence: 99999 },
            }),
        });
        const prunedOut = path.join(outDir, "pruned.sqlite");
        const prunedError = yield* planAndApply({
          ...base,
          snapshotDir: pruned.snapshotDir,
          out: prunedOut,
        }).pipe(Effect.flip);
        assert.equal(prunedError._tag, "ImportContainerThreadsPlanError");
        assert.include(prunedError.message, "event-orphan-anchor");
        yield* absent(prunedOut);
      }),
    );

    it.effect("stages only the planned attachment files and cleans up when one is missing", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { sharedHome, outDir, macRepo, rules } = yield* makeRoots();
        const volume = yield* createVolume({
          projects: [{ id: "project-repo", root: "/workspaces/repo" }],
          threads: [
            { id: "thread-1", projectId: "project-repo" },
            { id: "thread-gone", projectId: "project-repo", payload: { deletedAt: "x" } },
          ],
        });
        const attachments = path.join(volume.snapshotDir, "userdata", "attachments");
        const listed = yield* writeAttachment(attachments, "thread-1", "1");
        yield* writeAttachment(attachments, "thread-gone", "2");
        const sheet = `${toSafeThreadAttachmentSegment("thread-1")}-00000000-0000-4000-8000-000000000003.xlsx`;
        const goneSheet = `${toSafeThreadAttachmentSegment("thread-gone")}-00000000-0000-4000-8000-000000000004.xlsx`;
        for (const name of [sheet, `${sheet}.txt`, goneSheet, `${goneSheet}.txt`]) {
          yield* fs.writeFileString(path.join(attachments, name), "sheet");
        }
        const secret = path.join(outDir, "secret.txt");
        yield* fs.writeFileString(secret, "secret");
        yield* fs.symlink(
          secret,
          path.join(
            attachments,
            `${toSafeThreadAttachmentSegment("thread-1")}-00000000-0000-4000-8000-000000000005.png`,
          ),
        );
        const mac = yield* createMac({ projects: [{ id: "mac-project", root: macRepo }] });
        const base = { snapshotDir: volume.snapshotDir, mac, rules, sharedHome };
        const sourceBefore = yield* describeTree(attachments);

        const out = path.join(outDir, "merged.sqlite");
        const { merged } = yield* planAndApply({ ...base, out });
        assert.equal(merged.stagedAttachments, 3);
        assert.deepStrictEqual([...(yield* fs.readDirectory(`${out}.attachments`))].sort(), [
          listed,
          sheet,
          `${sheet}.txt`,
        ]);
        assert.deepStrictEqual(yield* describeTree(attachments), sourceBefore);

        const failedOut = path.join(outDir, "failed.sqlite");
        const failed = yield* planAndApply(
          { ...base, out: failedOut },
          { beforeApply: () => fs.remove(path.join(attachments, listed)) },
        ).pipe(Effect.flip);
        assert.equal(failed._tag, "ImportContainerThreadsPhaseError");
        yield* absent(failedOut);
      }),
    );
  },
);
