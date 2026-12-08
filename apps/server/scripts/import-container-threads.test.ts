import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { toSafeThreadAttachmentSegment } from "../src/attachmentStore.ts";
import { migrationManifest, runMigrations } from "../src/persistence/Migrations.ts";
import type { ContainerPathMapRule } from "./containerMigrationPaths.ts";
import {
  findContainerWorktreeRecords,
  formatContainerImportPlan,
  immutableDatabaseUri,
  planContainerImport,
  prepareContainerSource,
  runImportContainerThreads,
  selectImportFamilies,
} from "./import-container-threads.ts";

const withDatabase = <A, E, R>(
  databasePath: string,
  effect: Effect.Effect<A, E, R | SqlClient.SqlClient>,
) => effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));

const LATEST = Math.max(...migrationManifest.map(([id]) => id));
const VOLUME_MOUNT = "/mnt/t3-state";
const SESSION_ID = "provider-session:provider-instance:codex:shared";

interface FixtureProject {
  readonly id: string;
  readonly root: string;
  readonly createdAt?: string;
  readonly deletedAt?: string | null;
}

interface FixtureThread {
  readonly id: string;
  readonly projectId: string;
  readonly payload?: Record<string, unknown>;
  readonly runStatus?: string;
  readonly providerInstanceId?: string;
}

interface FixtureOptions {
  readonly upTo?: number;
  readonly projects: ReadonlyArray<FixtureProject>;
  readonly threads?: ReadonlyArray<FixtureThread>;
  readonly extra?:
    | ((sql: SqlClient.SqlClient) => Effect.Effect<void, SqlError.SqlError>)
    | undefined;
}

const populate = Effect.fn("populateFixture")(function* (
  sql: SqlClient.SqlClient,
  options: FixtureOptions,
) {
  yield* runMigrations({ toMigrationInclusive: options.upTo });
  for (const project of options.projects) {
    yield* sql`INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
      VALUES (${project.id}, ${project.id}, ${project.root}, '[]',
        ${project.createdAt ?? "2026-08-01"}, '2026-08-01', ${project.deletedAt ?? null})`;
  }
  for (const thread of options.threads ?? []) {
    const deleted = thread.payload?.deletedAt === undefined ? null : "2026-08-02";
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at,
        updated_at, deleted_at, payload_json, provider_instance_id)
      VALUES (${thread.id}, ${thread.projectId}, ${thread.id}, 'codex', 'full-access', 'default',
        '2026-08-01', '2026-08-01', ${deleted}, ${JSON.stringify(thread.payload ?? {})},
        ${thread.providerInstanceId ?? null})`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES (${`run-${thread.id}`}, ${thread.id}, 1, 'codex', ${thread.runStatus ?? "completed"},
        '2026-08-01', '{}')`;
    yield* sql`INSERT INTO orchestration_events
      (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind,
        payload_json, metadata_json, application_event_version)
      VALUES (${`event-${thread.id}`}, 'thread', ${thread.id}, 0, 'thread.created', '2026-08-01',
        'user', '{}', '{}', 2)`;
  }
  if (options.extra !== undefined) yield* options.extra(sql);
});

const createDatabase = Effect.fn("createFixtureDatabase")(function* (
  file: string,
  options: FixtureOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* withDatabase(
    file,
    Effect.gen(function* () {
      yield* populate(yield* SqlClient.SqlClient, options);
    }),
  );
  return file;
});

const createVolume = Effect.fn("createFixtureVolume")(function* (
  options: FixtureOptions & { readonly label?: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = yield* fs.makeTempDirectoryScoped({ prefix: "import-container-volume-" });
  const snapshotDir = path.join(parent, options.label ?? "volume");
  const databasePath = path.join(snapshotDir, "userdata", "statev2.sqlite");
  yield* createDatabase(databasePath, options);
  return { snapshotDir, databasePath };
});

const createMac = Effect.fn("createFixtureMac")(function* (options: FixtureOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "import-container-mac-" });
  return yield* createDatabase(path.join(dir, "statev2.sqlite"), options);
});

const rulesFor = (macRepo: string, macWorktrees: string): ReadonlyArray<ContainerPathMapRule> => [
  { from: "/workspaces/repo", to: macRepo },
  { from: `${VOLUME_MOUNT}/worktrees`, to: macWorktrees },
];

const planVolume = Effect.fn("planVolume")(function* (
  input: {
    readonly snapshotDir: string;
    readonly macDatabase: string;
    readonly rules: ReadonlyArray<ContainerPathMapRule>;
    readonly macSettings?: string;
    readonly macAttachments?: string;
  },
  sharedHome: string,
) {
  const path = yield* Path.Path;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const prepared = yield* prepareContainerSource({
        snapshotDatabase: path.join(input.snapshotDir, "userdata", "statev2.sqlite"),
        macDatabase: input.macDatabase,
      });
      const plan = yield* planContainerImport(
        {
          snapshotDir: input.snapshotDir,
          macDatabase: input.macDatabase,
          rules: input.rules,
          pathMapFile: "/unused/path-map.json",
          macSettings: input.macSettings,
          macAttachments: input.macAttachments,
          volumeMount: VOLUME_MOUNT,
        },
        prepared,
        { sharedHome },
      );
      return { plan, prepared };
    }),
  );
});

const sharedHomeDir = (fs: FileSystem.FileSystem) =>
  fs.makeTempDirectoryScoped({ prefix: "import-container-shared-" });

const describeTree = Effect.fn("describeTree")(function* (dir: string) {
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

const problemCodes = (plan: { readonly problems: ReadonlyArray<{ readonly code: string }> }) =>
  plan.problems.map((problem) => problem.code);

const writeAttachment = Effect.fn("writeAttachment")(function* (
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

const gitIn =
  (cwd: string) =>
  (...args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const handle = yield* spawner.spawn(
          ChildProcess.make(
            "git",
            [
              "-c",
              "user.name=t",
              "-c",
              "user.email=t@example.com",
              "-c",
              "commit.gpgsign=false",
              ...args,
            ],
            { cwd },
          ),
        );
        yield* Stream.runDrain(handle.stdout);
        const exitCode = yield* handle.exitCode;
        assert.equal(Number(exitCode), 0, `git ${args.join(" ")}`);
      }),
    );

const CONTAINER_WORKTREES = "/home/vscode/workspaces/worktrees";

// The Mac repo sits deep enough that the five `..` of a record written in the container stay in
// the temp folder. Each record is added for real, then its gitdir is rewritten and its folder removed.
const buildRelativeRecordRepo = Effect.fn("buildRelativeRecordRepo")(function* (
  goneRecords: Readonly<Record<string, string>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "import-container-git-" }),
  );
  const macParent = path.join(root, "a", "b");
  const macRepo = path.join(macParent, "mac-repo");
  const macWorktrees = path.join(root, "mac-wt");
  yield* fs.makeDirectory(macRepo, { recursive: true });
  const git = gitIn(macRepo);
  yield* git("init", "-q", "-b", "main");
  yield* git("commit", "-q", "--allow-empty", "-m", "init");
  yield* git("config", "worktree.useRelativePaths", "true");
  const records = path.join(macRepo, ".git", "worktrees");
  for (const [id, gitdir] of Object.entries(goneRecords)) {
    const made = path.join(root, "made", id);
    yield* git("worktree", "add", "-q", "-b", id, made);
    yield* fs.writeFileString(path.join(records, id, "gitdir"), `${gitdir}\n`);
    yield* fs.remove(made, { recursive: true });
  }
  const rules: ReadonlyArray<ContainerPathMapRule> = [
    { from: "/workspaces/repo", to: macRepo },
    { from: "/workspaces/wt", to: path.join(macParent, "wt") },
    { from: CONTAINER_WORKTREES, to: macWorktrees },
  ];
  return { root, macParent, macRepo, macWorktrees, records, rules, git };
});

const flaggedRecordIds = (plan: {
  readonly problems: ReadonlyArray<{ readonly code: string; readonly message: string }>;
}) =>
  plan.problems
    .filter((problem) => problem.code === "unlocked-prunable-worktree-record")
    .map((problem) => /record (\S+) in /.exec(problem.message)?.[1])
    .sort();

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "import-container-threads",
  (it) => {
    it.effect("plans families, projects, rewrites, attachments and volume-only worktrees", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* sharedHomeDir(fs);
        const macRoot = yield* fs.makeTempDirectoryScoped({ prefix: "import-container-macroot-" });
        const macRepo = path.join(macRoot, "repo");
        const rules = rulesFor(macRepo, path.join(macRoot, "worktrees"));
        const stagedWorktree = "/mnt/t3-state/worktrees/repo/d";
        const volume = yield* createVolume({
          projects: [{ id: "project-repo", root: "/workspaces/repo" }],
          threads: [
            {
              id: "thread-a",
              projectId: "project-repo",
              payload: { worktreePath: "/workspaces/repo/.worktrees/a" },
            },
            {
              id: "thread-a-child",
              projectId: "project-repo",
              payload: {
                lineage: {
                  parentThreadId: "thread-a",
                  relationshipToParent: "subagent",
                  rootThreadId: "thread-a",
                },
              },
            },
            { id: "thread-b", projectId: "project-repo", payload: { archivedAt: "2026-08-01" } },
            { id: "thread-c", projectId: "project-repo", payload: { deletedAt: "2026-08-02" } },
            {
              id: "thread-d",
              projectId: "project-repo",
              payload: { worktreePath: stagedWorktree },
            },
          ],
          extra: (sql) =>
            sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes
                (scope_id, thread_id, node_id, kind, ordinal_within_parent, advances_app_run_count,
                  created_at, payload_json)
                VALUES ('scope-a', 'thread-a', 'node-a', 'app', 0, 1, '2026-08-01',
                  '{"cwd":"/workspaces/repo/.worktrees/a"}')`.pipe(Effect.asVoid),
        });
        yield* fs.makeDirectory(path.join(volume.snapshotDir, "worktrees", "repo", "d"), {
          recursive: true,
        });
        const attachments = path.join(volume.snapshotDir, "userdata", "attachments");
        const attachmentA = yield* writeAttachment(attachments, "thread-a", "1");
        yield* writeAttachment(attachments, "thread-c", "2");
        const mac = yield* createMac({
          projects: [{ id: "mac-old", root: macRepo, deletedAt: "2026-07-01" }],
        });

        const { plan } = yield* planVolume(
          { snapshotDir: volume.snapshotDir, macDatabase: mac, rules },
          sharedHome,
        );

        assert.deepStrictEqual(plan.threads.importThreadIds, [
          "thread-a",
          "thread-a-child",
          "thread-b",
          "thread-d",
        ]);
        assert.deepStrictEqual(plan.threads.skipped, [
          { threadId: "thread-c", rootThreadId: "thread-c", reason: "root-deleted" },
        ]);
        const attached = yield* withDatabase(
          ":memory:",
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`ATTACH DATABASE ${immutableDatabaseUri(volume.databasePath)} AS src`;
            return yield* selectImportFamilies();
          }),
        );
        assert.deepStrictEqual(attached.importThreadIds, plan.threads.importThreadIds);
        assert.deepStrictEqual(attached.skipped, plan.threads.skipped);

        const familyA = plan.threads.families.find((family) => family.rootThreadId === "thread-a");
        assert.equal(familyA?.subagents, 1);
        assert.equal(
          plan.threads.families.find((f) => f.rootThreadId === "thread-b")?.archived,
          true,
        );

        assert.deepStrictEqual(plan.projects, [
          {
            sourceProjectId: "project-repo",
            sourceWorkspaceRoot: "/workspaces/repo",
            macWorkspaceRoot: macRepo,
            action: "import",
            macProjectId: "project-repo",
            softDeletedMacProjectIds: ["mac-old"],
            macRootExists: false,
            threadCount: 4,
          },
        ]);

        const worktreeRewrite = plan.rewrites.find(
          (entry) => entry.table.endsWith("_threads") && entry.key === "thread-a",
        );
        assert.equal(worktreeRewrite?.rewritten, `${macRepo}/.worktrees/a`);
        assert.equal(worktreeRewrite?.rule, "/workspaces/repo");
        const scopeRewrite = plan.rewrites.find((entry) => entry.key === "scope-a");
        assert.equal(scopeRewrite?.field, "$.cwd");
        assert.equal(scopeRewrite?.rewritten, `${macRepo}/.worktrees/a`);
        assert.deepStrictEqual(plan.unmatched, []);

        assert.deepStrictEqual(
          plan.attachments.files.map((file) => ({ name: file.name, threadId: file.threadId })),
          [{ name: attachmentA, threadId: "thread-a" }],
        );
        assert.equal(plan.attachments.checked, true);

        assert.deepStrictEqual(
          plan.volumeWorktrees.map((worktree) => ({
            sourcePath: worktree.sourcePath,
            macPath: worktree.macPath,
            threads: worktree.threads,
          })),
          [
            {
              sourcePath: stagedWorktree,
              macPath: path.join(macRoot, "worktrees", "repo", "d"),
              threads: 1,
            },
          ],
        );
        assert.equal(plan.ok, true);
      }),
    );

    it.effect("maps chained volumes onto the earlier import and flags a repeated volume", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* sharedHomeDir(fs);
        const macRoot = yield* fs.makeTempDirectoryScoped({ prefix: "import-container-macroot-" });
        const macRepo = path.join(macRoot, "repo");
        const rules = rulesFor(macRepo, path.join(macRoot, "worktrees"));
        const first = yield* createVolume({
          label: "first",
          projects: [{ id: "project-first", root: "/workspaces/repo" }],
          threads: [{ id: "thread-first", projectId: "project-first" }],
        });
        const second = yield* createVolume({
          label: "second",
          projects: [{ id: "project-second", root: "/workspaces/repo" }],
          threads: [{ id: "thread-second", projectId: "project-second" }],
        });
        const mac = yield* createMac({
          projects: [{ id: "project-first", root: macRepo }],
          threads: [{ id: "thread-first", projectId: "project-first" }],
        });

        const { plan } = yield* planVolume(
          { snapshotDir: second.snapshotDir, macDatabase: mac, rules },
          sharedHome,
        );
        assert.equal(plan.projects[0]?.action, "map-existing");
        assert.equal(plan.projects[0]?.macProjectId, "project-first");

        const pathMap = path.join(macRoot, "path-map.json");
        yield* fs.writeFileString(pathMap, JSON.stringify({ rules }));
        const blocked = yield* runImportContainerThreads(
          { snapshot: first.snapshotDir, mac, pathMap, volumeMount: VOLUME_MOUNT },
          { sharedHome },
        ).pipe(Effect.flip);
        assert.equal(blocked._tag, "ImportContainerThreadsPlanBlockedError");
        assert.include(blocked.message, "already imported");

        const { plan: repeated } = yield* planVolume(
          { snapshotDir: first.snapshotDir, macDatabase: mac, rules },
          sharedHome,
        );
        const threadCollision = repeated.collisions.find(
          (collision) => collision.kind === "thread-id",
        );
        assert.equal(threadCollision?.count, 1);
        assert.equal(repeated.ok, false);
      }),
    );

    it.effect("blocks on unmatched structural paths and only warns on semi-structural ones", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* sharedHomeDir(fs);
        const macRoot = yield* fs.makeTempDirectoryScoped({ prefix: "import-container-macroot-" });
        const rules = rulesFor(path.join(macRoot, "repo"), path.join(macRoot, "worktrees"));
        const mac = yield* createMac({ projects: [] });
        const subagent = (sql: SqlClient.SqlClient) =>
          sql`INSERT INTO orchestration_v2_projection_subagents
            (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
            VALUES ('subagent-1', 'thread-1', 'node-1', 'codex', 'delegated', 'completed',
              '2026-08-01', '{"workflow":{"runHandles":{"transcriptDir":"/elsewhere/transcripts"}}}')`;
        const base = {
          projects: [{ id: "project-repo", root: "/workspaces/repo" }],
        };

        const warningOnly = yield* createVolume({
          ...base,
          threads: [{ id: "thread-1", projectId: "project-repo" }],
          extra: (sql) => subagent(sql).pipe(Effect.asVoid),
        });
        const { plan: warned } = yield* planVolume(
          { snapshotDir: warningOnly.snapshotDir, macDatabase: mac, rules },
          sharedHome,
        );
        assert.equal(warned.ok, true);
        assert.deepStrictEqual(
          warned.unmatched.map((entry) => [entry.field, entry.severity]),
          [["$.workflow.runHandles.transcriptDir", "warning"]],
        );
        assert.deepStrictEqual(
          warned.problems
            .filter((problem) => problem.code === "path-unmatched")
            .map((p) => p.severity),
          ["warning"],
        );

        const badScope = yield* createVolume({
          ...base,
          threads: [{ id: "thread-1", projectId: "project-repo" }],
          extra: (sql) =>
            sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes
              (scope_id, thread_id, node_id, kind, ordinal_within_parent, advances_app_run_count,
                created_at, payload_json)
              VALUES ('scope-bad', 'thread-1', 'node-1', 'app', 0, 1, '2026-08-01',
                '{"cwd":"/elsewhere/checkout"}')`.pipe(Effect.asVoid),
        });
        const { plan: blocked } = yield* planVolume(
          { snapshotDir: badScope.snapshotDir, macDatabase: mac, rules },
          sharedHome,
        );
        assert.equal(blocked.ok, false);
        const entry = blocked.unmatched.find((candidate) => candidate.key === "scope-bad");
        assert.equal(entry?.table, "orchestration_v2_projection_checkpoint_scopes");
        assert.equal(entry?.field, "$.cwd");
        const problem = blocked.problems.find((candidate) => candidate.code === "path-unmatched");
        assert.equal(problem?.severity, "error");
        assert.include(problem?.message ?? "", "orchestration_v2_projection_checkpoint_scopes");
        assert.include(problem?.message ?? "", "scope-bad");
        assert.include(problem?.message ?? "", "$.cwd");

        const macCwd = path.join(macRoot, "repo", "checkout");
        const macScope = yield* createVolume({
          ...base,
          threads: [{ id: "thread-1", projectId: "project-repo" }],
          extra: (sql) =>
            sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes
              (scope_id, thread_id, node_id, kind, ordinal_within_parent, advances_app_run_count,
                created_at, payload_json)
              VALUES ('scope-mac', 'thread-1', 'node-1', 'app', 0, 1, '2026-08-01',
                ${JSON.stringify({ cwd: macCwd })})`.pipe(Effect.asVoid),
        });
        const { plan: alreadyMac } = yield* planVolume(
          { snapshotDir: macScope.snapshotDir, macDatabase: mac, rules },
          sharedHome,
        );
        assert.deepStrictEqual(alreadyMac.unmatched, []);
        assert.notInclude(problemCodes(alreadyMac), "path-unmatched");
        assert.isFalse(alreadyMac.rewrites.some((rewrite) => rewrite.value === macCwd));

        const unstaged = yield* createVolume({
          ...base,
          threads: [
            {
              id: "thread-1",
              projectId: "project-repo",
              payload: { worktreePath: "/mnt/t3-state/worktrees/repo/gone" },
            },
          ],
        });
        const { plan: missing } = yield* planVolume(
          { snapshotDir: unstaged.snapshotDir, macDatabase: mac, rules },
          sharedHome,
        );
        assert.equal(missing.ok, false);
        assert.include(problemCodes(missing), "worktree-not-staged");
      }),
    );

    it.effect("reports unmatched paths in the event payloads the apply step rewrites", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* sharedHomeDir(fs);
        const macRoot = yield* fs.makeTempDirectoryScoped({ prefix: "import-container-macroot-" });
        const rules = rulesFor(path.join(macRoot, "repo"), path.join(macRoot, "worktrees"));
        const mac = yield* createMac({ projects: [] });
        const insertEvent = (
          sql: SqlClient.SqlClient,
          id: string,
          version: number,
          type: string,
          payload: unknown,
        ) =>
          sql`INSERT INTO orchestration_events
            (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
              actor_kind, payload_json, metadata_json, application_event_version)
            VALUES (${id}, 'thread', 'thread-1', ${version}, ${type}, '2026-08-01', 'user',
              ${JSON.stringify(payload)}, '{}', 2)`;
        const volume = yield* createVolume({
          projects: [{ id: "project-repo", root: "/workspaces/repo" }],
          threads: [{ id: "thread-1", projectId: "project-repo" }],
          extra: (sql) =>
            Effect.gen(function* () {
              yield* insertEvent(sql, "event-subagent", 1, "subagent.updated", {
                workflow: { runHandles: { transcriptDir: "/elsewhere/transcripts" } },
              });
              yield* insertEvent(sql, "event-provider-thread", 2, "provider-thread.updated", {
                nativeMetadata: { cursorStoreCwd: "/elsewhere/checkout" },
              });
            }),
        });

        const { plan } = yield* planVolume(
          { snapshotDir: volume.snapshotDir, macDatabase: mac, rules },
          sharedHome,
        );
        assert.deepStrictEqual(
          plan.unmatched
            .map((entry) => [entry.key, entry.field, entry.severity])
            .sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
          [
            [
              "event-provider-thread",
              "provider-thread.updated:$.nativeMetadata.cursorStoreCwd",
              "error",
            ],
            ["event-subagent", "subagent.updated:$.workflow.runHandles.transcriptDir", "warning"],
          ],
        );
        assert.equal(plan.ok, false);
      }),
    );

    it.effect("treats a provider session id on both sides as a warning", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sharedHome = yield* sharedHomeDir(fs);
        const macRoot = yield* fs.makeTempDirectoryScoped({ prefix: "import-container-macroot-" });
        const insertSession = (threadId: string) => (sql: SqlClient.SqlClient) =>
          sql`INSERT INTO orchestration_v2_projection_provider_sessions
            (provider_session_id, thread_id, provider, status, updated_at, payload_json)
            VALUES (${SESSION_ID}, ${threadId}, 'codex', 'stopped', '2026-08-01', '{}')`.pipe(
            Effect.asVoid,
          );
        const volume = yield* createVolume({
          projects: [{ id: "project-repo", root: "/workspaces/repo" }],
          threads: [{ id: "thread-1", projectId: "project-repo" }],
          extra: insertSession("thread-1"),
        });
        const mac = yield* createMac({
          projects: [],
          threads: [{ id: "thread-mac", projectId: "project-mac" }],
          extra: insertSession("thread-mac"),
        });

        const { plan } = yield* planVolume(
          {
            snapshotDir: volume.snapshotDir,
            macDatabase: mac,
            rules: [{ from: "/workspaces/repo", to: `${macRoot}/repo` }],
          },
          sharedHome,
        );
        const collision = plan.collisions.find(
          (candidate) => candidate.kind === "shared-provider-session",
        );
        assert.deepStrictEqual(collision?.sampleKeys, [SESSION_ID]);
        assert.equal(
          plan.problems.find((problem) => problem.code === "collision-shared-provider-session")
            ?.severity,
          "warning",
        );
        assert.equal(plan.ok, true);
      }),
    );

    it.effect("reports resumable threads without blocking", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sharedHome = yield* sharedHomeDir(fs);
        const macRoot = yield* fs.makeTempDirectoryScoped({ prefix: "import-container-macroot-" });
        const volume = yield* createVolume({
          projects: [{ id: "project-repo", root: "/workspaces/repo" }],
          threads: [
            { id: "running-thread", projectId: "project-repo", runStatus: "running" },
            { id: "steer-thread", projectId: "project-repo" },
            { id: "failed-thread", projectId: "project-repo", runStatus: "failed" },
            { id: "calm-thread", projectId: "project-repo" },
          ],
          extra: (sql) =>
            sql`INSERT INTO orchestration_v2_projection_turn_items
              (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
              VALUES ('steer-item', 'steer-thread', 'run-steer-thread', 2, 'user_message', 'pending',
                '2026-08-09', '{"inputIntent":"steer"}')`.pipe(Effect.asVoid),
        });
        const mac = yield* createMac({ projects: [] });

        const { plan } = yield* planVolume(
          {
            snapshotDir: volume.snapshotDir,
            macDatabase: mac,
            rules: [{ from: "/workspaces/repo", to: `${macRoot}/repo` }],
          },
          sharedHome,
        );
        assert.equal(plan.ok, true);
        assert.deepStrictEqual(
          plan.resumable.neutralizeOnApply.map((entry) => entry.threadId),
          ["running-thread", "steer-thread"],
        );
        assert.deepStrictEqual(plan.resumable.other, [
          { threadId: "failed-thread", reason: "failed-latest-run" },
        ]);
        assert.include(plan.resumable.neutralizeOnApply[1]?.kind ?? "", "unread-steers");
        const summary = formatContainerImportPlan(plan);
        assert.include(summary, "2 startup-recovery threads");
        assert.include(summary, "will be neutralized on apply");
      }),
    );

    it.effect("leaves the inputs untouched and refuses unsafe outputs", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* sharedHomeDir(fs);
        const macRoot = yield* fs.makeTempDirectoryScoped({ prefix: "import-container-macroot-" });
        const outDir = yield* fs.makeTempDirectoryScoped({ prefix: "import-container-out-" });
        const rules = rulesFor(path.join(macRoot, "repo"), path.join(macRoot, "worktrees"));
        const volume = yield* createVolume({
          upTo: LATEST - 2,
          projects: [{ id: "project-repo", root: "/workspaces/repo" }],
          threads: [{ id: "thread-1", projectId: "project-repo" }],
        });
        const mac = yield* createMac({
          projects: [{ id: "project-mac", root: "/Users/me/other" }],
        });
        const pathMap = path.join(outDir, "path-map.json");
        yield* fs.writeFileString(pathMap, JSON.stringify({ rules }));
        const input = {
          snapshot: volume.snapshotDir,
          mac,
          pathMap,
          volumeMount: VOLUME_MOUNT,
        };

        const before = [
          yield* describeTree(volume.snapshotDir),
          yield* describeTree(path.dirname(mac)),
        ];
        const planOut = path.join(outDir, "plan.json");
        const result = yield* runImportContainerThreads({ ...input, planOut }, { sharedHome });
        assert.equal(result.plan.ok, true);
        const after = [
          yield* describeTree(volume.snapshotDir),
          yield* describeTree(path.dirname(mac)),
        ];
        assert.deepStrictEqual(after, before);
        assert.isFalse(after.flat().some((entry) => /-(shm|wal)\|/.test(entry)));
        assert.equal(JSON.parse(yield* fs.readFileString(planOut)).version, 1);

        const again = yield* runImportContainerThreads({ ...input, planOut }, { sharedHome }).pipe(
          Effect.flip,
        );
        assert.equal(again._tag, "ImportContainerThreadsInputError");
        assert.equal(
          again._tag === "ImportContainerThreadsInputError" && again.reason,
          "output-exists",
        );

        const insideHome = yield* runImportContainerThreads(
          { ...input, planOut: path.join(sharedHome, "deep", "plan.json") },
          { sharedHome },
        ).pipe(Effect.flip);
        assert.equal(insideHome._tag, "ContainerMigrationSharedHomeError");

        yield* fs.writeFileString(`${mac}-wal`, "pending");
        const walled = yield* runImportContainerThreads(input, { sharedHome }).pipe(Effect.flip);
        assert.equal(walled._tag, "ImportContainerThreadsInputError");
        assert.equal(
          walled._tag === "ImportContainerThreadsInputError" && walled.reason,
          "wal-present",
        );
      }),
    );

    it.effect("reads committed rows that only live in the staged -wal", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* sharedHomeDir(fs);
        const macRoot = yield* fs.makeTempDirectoryScoped({ prefix: "import-container-macroot-" });
        const volume = yield* createVolume({
          projects: [{ id: "project-repo", root: "/workspaces/repo" }],
          threads: [{ id: "thread-in-main", projectId: "project-repo" }],
        });
        yield* withDatabase(
          volume.databasePath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA journal_mode = WAL`;
            yield* sql`PRAGMA wal_autocheckpoint = 0`;
            yield* sql`INSERT INTO orchestration_v2_projection_threads
              (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
                created_at, updated_at, payload_json)
              VALUES ('thread-in-wal', 'project-repo', 'wal', 'codex', 'full-access', 'default',
                '2026-08-01', '2026-08-01', '{}')`;
            yield* sql`INSERT INTO orchestration_events
              (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
                actor_kind, payload_json, metadata_json, application_event_version)
              VALUES ('event-thread-in-wal', 'thread', 'thread-in-wal', 0, 'thread.created',
                '2026-08-01', 'user', '{}', '{}', 2)`;
            const stagedDir = path.join(path.dirname(path.dirname(volume.databasePath)), "staged");
            yield* fs.makeDirectory(path.join(stagedDir, "userdata"), { recursive: true });
            yield* fs.copyFile(
              volume.databasePath,
              path.join(stagedDir, "userdata", "statev2.sqlite"),
            );
            yield* fs.copyFile(
              `${volume.databasePath}-wal`,
              path.join(stagedDir, "userdata", "statev2.sqlite-wal"),
            );
          }),
        );
        const stagedDir = path.join(path.dirname(path.dirname(volume.databasePath)), "staged");
        const mac = yield* createMac({ projects: [] });

        const { plan } = yield* planVolume(
          {
            snapshotDir: stagedDir,
            macDatabase: mac,
            rules: [{ from: "/workspaces/repo", to: `${macRoot}/repo` }],
          },
          sharedHome,
        );
        assert.deepStrictEqual(plan.threads.importThreadIds, ["thread-in-main", "thread-in-wal"]);
        assert.isAbove(plan.inputs.snapshotDatabase.walSizeBytes, 0);
      }),
    );

    it.effect("compares migration levels before touching the volume", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sharedHome = yield* sharedHomeDir(fs);
        const macRoot = yield* fs.makeTempDirectoryScoped({ prefix: "import-container-macroot-" });
        const rules = [{ from: "/workspaces/repo", to: `${macRoot}/repo` }];
        const projects = [{ id: "project-repo", root: "/workspaces/repo" }];
        const threads = [{ id: "thread-1", projectId: "project-repo" }];
        const expectedApplied = migrationManifest.filter(([id]) => id > LATEST - 2).length;

        const cases = [
          { label: "behind", sourceUpTo: LATEST - 2, macUpTo: LATEST },
          { label: "equal", sourceUpTo: LATEST, macUpTo: LATEST },
          { label: "newer", sourceUpTo: LATEST, macUpTo: LATEST - 2 },
          { label: "mac-unknown", sourceUpTo: LATEST, macUpTo: LATEST, macExtraRow: true },
        ] as const;
        for (const testCase of cases) {
          const volume = yield* createVolume({ upTo: testCase.sourceUpTo, projects, threads });
          const mac = yield* createMac({
            upTo: testCase.macUpTo,
            projects: [],
            extra:
              "macExtraRow" in testCase
                ? (sql) =>
                    sql`INSERT INTO effect_sql_migrations (migration_id, name)
                      VALUES (999, 'Bogus')`.pipe(Effect.asVoid)
                : undefined,
          });
          const stagedBefore = yield* describeTree(volume.snapshotDir);

          const outcome = yield* planVolume(
            { snapshotDir: volume.snapshotDir, macDatabase: mac, rules },
            sharedHome,
          ).pipe(Effect.result);
          assert.deepStrictEqual(
            yield* describeTree(volume.snapshotDir),
            stagedBefore,
            testCase.label,
          );

          switch (testCase.label) {
            case "behind": {
              assert.equal(outcome._tag, "Success", testCase.label);
              if (outcome._tag !== "Success") break;
              const { plan } = outcome.success;
              assert.equal(plan.schema.sourceMigratedForward, true);
              assert.equal(plan.schema.sourceMigrationsApplied.length, expectedApplied);
              assert.equal(plan.schema.sourceRecordedLatest, LATEST - 2);
              assert.equal(plan.schema.macRecordedLatest, LATEST);
              assert.include(formatContainerImportPlan(plan), "migrated forward");
              break;
            }
            case "equal": {
              assert.equal(outcome._tag, "Success", testCase.label);
              if (outcome._tag !== "Success") break;
              assert.equal(outcome.success.plan.schema.sourceMigratedForward, false);
              assert.deepStrictEqual(outcome.success.plan.schema.sourceMigrationsApplied, []);
              assert.include(
                formatContainerImportPlan(outcome.success.plan),
                "same level as the Mac",
              );
              break;
            }
            default: {
              assert.equal(outcome._tag, "Failure", testCase.label);
              if (outcome._tag !== "Failure") break;
              const failure = outcome.failure;
              assert.equal(failure._tag, "ImportContainerThreadsSchemaMismatchError");
              assert.equal(
                failure._tag === "ImportContainerThreadsSchemaMismatchError" && failure.role,
                testCase.label === "newer" ? "source" : "mac",
              );
              if (testCase.label === "mac-unknown") {
                assert.include(
                  failure.message,
                  "This checkout does not know the Mac database's migrations",
                );
              }
            }
          }
        }
      }),
    );

    it.effect("reports how each Mac worktree is registered and never prunes", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* sharedHomeDir(fs);
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "import-container-git-" }),
        );
        const macRepo = path.join(root, "mac-repo");
        const macWorktrees = path.join(root, "mac-wt");
        const containerRoot = path.join(root, "container-fs");
        const mappedContainerRoot = path.join(root, "mac-b");
        yield* fs.makeDirectory(macRepo, { recursive: true });
        yield* fs.makeDirectory(path.join(mappedContainerRoot, "b"), { recursive: true });
        const git = gitIn(macRepo);
        yield* git("init", "-q", "-b", "main");
        yield* git("commit", "-q", "--allow-empty", "-m", "init");
        const worktreeA = path.join(macWorktrees, "repo", "a");
        const worktreeB = path.join(containerRoot, "b");
        yield* git("worktree", "add", "-q", "-b", "wt-a", worktreeA);
        yield* git("worktree", "add", "-q", "-b", "wt-b", worktreeB);
        yield* fs.remove(worktreeA, { recursive: true });
        yield* fs.remove(worktreeB, { recursive: true });

        const settings = path.join(root, "settings.json");
        yield* fs.writeFileString(settings, JSON.stringify({ worktreesDirectory: macWorktrees }));
        const rules: ReadonlyArray<ContainerPathMapRule> = [
          { from: "/workspaces/repo", to: macRepo },
          { from: "/workspaces/wt", to: macWorktrees },
          { from: containerRoot, to: mappedContainerRoot },
        ];
        const volume = yield* createVolume({
          projects: [{ id: "project-repo", root: "/workspaces/repo" }],
          threads: [
            {
              id: "thread-a",
              projectId: "project-repo",
              payload: { worktreePath: "/workspaces/wt/repo/a" },
            },
            { id: "thread-b", projectId: "project-repo", payload: { worktreePath: worktreeB } },
          ],
        });
        const mac = yield* createMac({ projects: [] });
        const recordIds = () =>
          fs
            .readDirectory(path.join(macRepo, ".git", "worktrees"))
            .pipe(Effect.map((ids) => [...ids].sort()));

        const { plan: unlocked } = yield* planVolume(
          { snapshotDir: volume.snapshotDir, macDatabase: mac, rules, macSettings: settings },
          sharedHome,
        );
        const bySource = new Map(
          unlocked.worktrees.map((worktree) => [worktree.sourcePath, worktree]),
        );
        assert.equal(bySource.get("/workspaces/wt/repo/a")?.registration, "registered-prunable");
        assert.equal(bySource.get("/workspaces/wt/repo/a")?.managed, true);
        assert.equal(bySource.get(worktreeB)?.registration, "registered-under-container-path");
        assert.equal(bySource.get(worktreeB)?.managed, false);
        assert.equal(unlocked.ok, false);
        const lockProblem = unlocked.problems.find(
          (problem) => problem.code === "unlocked-prunable-worktree-record",
        );
        assert.equal(lockProblem?.severity, "error");
        assert.include(lockProblem?.message ?? "", "unlocked prunable worktree record b in");
        assert.deepStrictEqual(
          unlocked.worktreeRecords.map((record) => [record.path, record.locked]),
          [[worktreeB, false]],
        );
        assert.deepStrictEqual(yield* recordIds(), ["a", "b"]);

        yield* git("worktree", "lock", "--reason", "switchover", worktreeB);
        const { plan: locked } = yield* planVolume(
          { snapshotDir: volume.snapshotDir, macDatabase: mac, rules, macSettings: settings },
          sharedHome,
        );
        assert.notInclude(problemCodes(locked), "unlocked-prunable-worktree-record");
        assert.equal(locked.ok, true);
        assert.deepStrictEqual(yield* recordIds(), ["a", "b"]);
      }),
    );

    it.effect("reads relative worktree records against the repo's container path", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* sharedHomeDir(fs);
        const repo = yield* buildRelativeRecordRepo({
          "feat-rel": `../../../../..${CONTAINER_WORKTREES}/repo/feat-rel/.git`,
          "feat-abs": `${CONTAINER_WORKTREES}/repo/feat-abs/.git`,
          "in-repo": "../../../.worktrees/in-repo/.git",
          "mac-made": "../../../../../worktrees/mac-made/.git",
        });
        const live = path.join(repo.macParent, "wt", "live");
        yield* repo.git("worktree", "add", "-q", "-b", "live", live);
        assert.equal(
          (yield* fs.readFileString(path.join(repo.records, "live", "gitdir"))).trim(),
          "../../../../wt/live/.git",
        );
        const volume = yield* createVolume({
          projects: [{ id: "project-repo", root: "/workspaces/repo" }],
          threads: [
            {
              id: "thread-live",
              projectId: "project-repo",
              payload: { worktreePath: "/workspaces/wt/live" },
            },
          ],
        });
        const mac = yield* createMac({ projects: [] });
        const plan = () =>
          planVolume(
            { snapshotDir: volume.snapshotDir, macDatabase: mac, rules: repo.rules },
            sharedHome,
          ).pipe(Effect.map((planned) => planned.plan));
        const macTarget = (name: string) => path.join(repo.macWorktrees, "repo", name);

        const unlocked = yield* plan();
        assert.deepStrictEqual(
          unlocked.worktreeRecords
            .map((record) => [record.id, record.path, record.macPath, record.locked])
            .sort(),
          [
            ["feat-abs", `${CONTAINER_WORKTREES}/repo/feat-abs`, macTarget("feat-abs"), false],
            ["feat-rel", `${CONTAINER_WORKTREES}/repo/feat-rel`, macTarget("feat-rel"), false],
          ],
        );
        assert.deepStrictEqual(flaggedRecordIds(unlocked), ["feat-abs", "feat-rel"]);
        assert.equal(unlocked.ok, false);
        assert.equal(
          unlocked.worktrees.find((worktree) => worktree.sourcePath === "/workspaces/wt/live")
            ?.registration,
          "registered",
        );
        assert.include(
          formatContainerImportPlan(unlocked),
          `container-made prunable record feat-rel in ${repo.macRepo}: UNLOCKED (${CONTAINER_WORKTREES}/repo/feat-rel -> ${macTarget("feat-rel")})`,
        );

        const { listings } = yield* findContainerWorktreeRecords([repo.macRepo], repo.rules);
        const listed = (listings.get(repo.macRepo) ?? []).map((entry) => entry.path);
        assert.include(listed, live);
        assert.include(listed, path.join(repo.root, "a", "worktrees", "mac-made"));
        assert.include(listed, path.join(repo.macRepo, ".worktrees", "in-repo"));

        const macFrameRecord = path.join(repo.root, "a", ...CONTAINER_WORKTREES.split("/"));
        yield* repo.git(
          "worktree",
          "lock",
          "--reason",
          "switchover",
          path.join(macFrameRecord, "repo", "feat-rel"),
        );
        yield* repo.git(
          "worktree",
          "lock",
          "--reason",
          "switchover",
          `${CONTAINER_WORKTREES}/repo/feat-abs`,
        );
        const locked = yield* plan();
        assert.deepStrictEqual(flaggedRecordIds(locked), []);
        assert.equal(locked.ok, true);
      }),
    );

    // Accepted: a Mac-made record that only looks container-made costs a lock, never a lost record.
    it.effect("flags a prunable relative record that resolves under a container prefix", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sharedHome = yield* sharedHomeDir(fs);
        const repo = yield* buildRelativeRecordRepo({
          "mac-sibling": "../../../../mac-sibling/.git",
        });
        const volume = yield* createVolume({
          projects: [{ id: "project-repo", root: "/workspaces/repo" }],
          threads: [{ id: "thread-1", projectId: "project-repo" }],
        });
        const mac = yield* createMac({ projects: [] });

        const { plan } = yield* planVolume(
          { snapshotDir: volume.snapshotDir, macDatabase: mac, rules: repo.rules },
          sharedHome,
        );
        assert.deepStrictEqual(flaggedRecordIds(plan), ["mac-sibling"]);
        assert.deepStrictEqual(
          plan.worktreeRecords.map((record) => [record.path, record.macPath]),
          [["/workspaces/mac-sibling", null]],
        );
      }),
    );
  },
);
