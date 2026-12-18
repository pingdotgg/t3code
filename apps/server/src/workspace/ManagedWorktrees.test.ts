import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  GitCommandError,
  MessageId,
  NodeId,
  OrchestrationV2AppThread,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  WorkspaceRootId,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ThreadShell,
  type ThreadWorkspaceRevision,
  type TerminalSummary,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { planWorkspaceBinding } from "../orchestration-v2/WorkspaceBinding.ts";
import { workspaceFixture, workspaceThreadFixture } from "../../testkit/workspaceFixtures.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { layerReaderDatabase, traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { removeWorktreeContents } from "../vcs/worktreeContentsWorker.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ManagedWorktrees from "./ManagedWorktrees.ts";
import * as WorkspaceRepositoryResolver from "./WorkspaceRepositoryResolver.ts";
import { withWorkspaceLease } from "./workspaceLease.ts";

const makeInfrastructure = <E, R>(sqliteLayer: Layer.Layer<SqlClient.SqlClient, E, R>) =>
  Layer.mergeAll(
    GitVcsDriver.layer,
    WorkspaceRepositoryResolver.layer.pipe(
      Layer.provide(GitVcsDriver.layer),
      Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
    ),
    ProjectStore.layer,
  ).pipe(
    Layer.provideMerge(sqliteLayer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "managed-worktrees-" })),
    Layer.provide(VcsProcess.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
const infrastructure = makeInfrastructure(Sqlite.layerMemory);
const readerInfrastructure = makeInfrastructure(layerReaderDatabase);

const encodeThread = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2AppThread));
const decodeIdentity = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String])),
);
const fixture = Effect.fn("test.fixture")(function* (remounted = false, container = "") {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
  const temp = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "manual-worktrees-" }),
  );
  const managed = path.join(temp, "worktrees");
  const base = workspaceFixture();
  const resources: ThreadWorkspaceRevision["resources"][number][] = [];
  const bindings: ThreadWorkspaceRevision["bindings"][number][] = [];
  for (const resource of base.resources) {
    const source = path.join(temp, resource.name);
    const checkout = path.join(managed, container, resource.name);
    yield* fs.makeDirectory(source, { recursive: true });
    yield* git.execute({ operation: "test", cwd: source, args: ["init", "-b", "main"] });
    yield* fs.writeFileString(path.join(source, "file.txt"), resource.name);
    yield* fs.writeFileString(path.join(source, ".gitignore"), ".env\nnode_modules/\n");
    yield* git.execute({ operation: "test", cwd: source, args: ["add", "."] });
    yield* git.execute({
      operation: "test",
      cwd: source,
      args: [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "initial",
      ],
    });
    yield* git.execute({
      operation: "test",
      cwd: source,
      args: ["worktree", "add", "-b", `feature/${resource.name}`, checkout],
    });
    let identity = yield* resolver.inspect(checkout);
    if (remounted) {
      const [dev, ino, birthtime] = decodeIdentity(identity.commonDirIdentity);
      identity = {
        ...identity,
        commonDirIdentity: JSON.stringify([String(Number(dev) + 1), ino, birthtime]),
      };
    }
    resources.push({ ...resource, checkoutRoot: checkout, identity });
    bindings.push({
      ...base.bindings.find((binding) => binding.resourceId === resource.id)!,
      sourcePathAtBind: source,
      executionPath: checkout,
    });
  }
  const workspace = { ...base, resources, bindings };
  const thread = {
    ...workspaceThreadFixture(workspace),
    worktreePath: resources[0]!.checkoutRoot,
    branch: "feature/frontend",
  };
  const projection = yield* Ref.make(
    ProjectionStore.emptyProjection({
      type: "thread.created",
      id: EventId.make("created"),
      threadId: thread.id,
      occurredAt: thread.createdAt,
      payload: thread,
    }),
  );
  const persist = Effect.fn("test.persist")(function* (value: OrchestrationV2AppThread) {
    const payload = yield* encodeThread(value);
    yield* sql`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json) VALUES (${value.id}, ${value.projectId}, ${value.title}, 'codex', 'full-access', 'default', 'now', 'now', ${payload}) ON CONFLICT(thread_id) DO UPDATE SET payload_json = excluded.payload_json`;
  });
  yield* persist(thread);
  yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES (${thread.projectId}, 'Example project', ${bindings[0]!.sourcePathAtBind}, '[]', '2026-10-28T00:00:00Z', '2026-10-28T00:00:00Z')`;
  const rejectBinding = yield* Ref.make(false);
  const sessionLive = yield* Ref.make(false);
  const sessionBusy = yield* Ref.make(false);
  const openTerminals = yield* Ref.make<ReadonlyArray<TerminalSummary>>([]);
  const terminalLists = yield* Ref.make(0);
  const threadRecordReads = yield* Ref.make(0);
  const threadShellReads = yield* Ref.make(0);
  const backgroundShellThreads = yield* Ref.make<ReadonlySet<string>>(new Set());
  const backgroundShellTasks = yield* Ref.make<
    ReadonlyMap<string, ReadonlyArray<OrchestrationV2PendingBackgroundTask>>
  >(new Map());
  const layer = ManagedWorktrees.layer.pipe(
    Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            worktreesDirectory: managed,
          }),
        }),
        Layer.mock(TerminalManager.TerminalManager)({
          listMetadata: Ref.updateAndGet(terminalLists, (count) => count + 1).pipe(
            Effect.andThen(Ref.get(openTerminals)),
          ),
          subscribeMetadata: (listener) =>
            Ref.get(openTerminals).pipe(
              Effect.flatMap((terminals) => listener({ type: "snapshot", terminals })),
              Effect.as(() => {}),
            ),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          isLive: () => Ref.get(sessionLive),
          releaseIfIdle: () =>
            Ref.get(sessionBusy).pipe(
              Effect.flatMap((busy) =>
                busy ? Effect.succeed(false) : Ref.set(sessionLive, false).pipe(Effect.as(true)),
              ),
            ),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords: () =>
            Ref.updateAndGet(threadRecordReads, (count) => count + 1).pipe(
              Effect.andThen(Ref.get(projection)),
            ),
          getThreadShell: (id: ThreadId) =>
            Ref.updateAndGet(threadShellReads, (count) => count + 1).pipe(
              Effect.andThen(
                Effect.all([Ref.get(backgroundShellTasks), Ref.get(backgroundShellThreads)]),
              ),
              Effect.map(([tasksByThread, pending]) => {
                const tasks =
                  tasksByThread.get(id) ??
                  (pending.has(id) ? [{ taskId: "task", kind: "command" as const }] : undefined);
                return tasks
                  ? ({
                      id,
                      pendingBackgroundTasks: tasks,
                    } as unknown as OrchestrationV2ThreadShell)
                  : null;
              }),
            ),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type !== "thread.workspace.bind")
                return yield* Effect.die("Unexpected command");
              if (yield* Ref.getAndSet(rejectBinding, false))
                return yield* new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "interrupted binding",
                });
              const current = yield* Ref.get(projection);
              const bound = Result.getOrThrow(
                planWorkspaceBinding({
                  command,
                  projection: current,
                  now: current.thread.updatedAt,
                }),
              );
              yield* Ref.set(projection, { ...current, thread: bound });
              yield* persist(bound).pipe(Effect.orDie);
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        ServerConfig.layerTest(temp, path.join(temp, "state")),
      ),
    ),
  );
  return {
    temp,
    fs,
    path,
    sql,
    git,
    resolver,
    resources,
    workspace,
    thread,
    projection,
    persist,
    rejectBinding,
    sessionLive,
    sessionBusy,
    openTerminals,
    terminalLists,
    threadRecordReads,
    threadShellReads,
    backgroundShellThreads,
    backgroundShellTasks,
    layer,
  };
});

it.live(
  "cleans selected residual directories after rechecking ownership and directory identity",
  () =>
    Effect.gen(function* () {
      const context = yield* fixture();
      const { fs, path, temp, resources, thread, persist, git } = context;
      const stale = resources[0]!.checkoutRoot;
      const linked = resources[1]!.checkoutRoot;
      yield* persist({ ...thread, deletedAt: thread.createdAt });
      yield* fs.remove(path.join(stale, ".git"));
      for (const root of [stale, linked]) {
        yield* fs.writeFileString(path.join(root, "file.txt"), "local changes");
        yield* fs.writeFileString(path.join(root, "notes.txt"), "untracked");
        yield* fs.writeFileString(path.join(root, ".env"), "ignored");
      }
      const independent = path.join(temp, "worktrees", "legacy", "independent");
      const scratch = path.join(temp, "state", "scratch", "legacy");
      const direct = path.join(temp, "worktrees", "direct-leftover");
      for (const root of [independent, scratch, direct]) {
        yield* fs.makeDirectory(root, { recursive: true });
        yield* fs.writeFileString(path.join(root, "notes.txt"), "local files");
      }
      yield* fs.makeDirectory(path.join(direct, "cache"));
      yield* git.execute({ operation: "test", cwd: independent, args: ["init"] });
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const { directories: rows } = yield* service.listResiduals;
        const target = (root: string) => {
          const row = rows.find((row) => row.path === root);
          assert.isDefined(row);
          assert.isNull(row!.reason);
          return { id: row!.id, fingerprint: row!.fingerprint };
        };
        assert.strictEqual(rows.find((row) => row.path === independent)?.kind, "repository");
        const targets = [stale, linked, independent, scratch, direct].map(target);
        // A newly attached live thread must invalidate the earlier inspection.
        yield* persist({ ...thread, id: ThreadId.make("shared") });
        const blocked = yield* service.removeResiduals({ targets: targets.slice(0, 2) });
        assert.isTrue(blocked.every((result) => result.outcome !== "removed"));
        assert.isTrue(yield* fs.exists(stale));
        yield* persist({ ...thread, id: ThreadId.make("shared"), deletedAt: thread.createdAt });
        const { directories: refreshed } = yield* service.listResiduals;
        const result = yield* service.removeResiduals({
          targets: refreshed
            .filter((row) => [stale, linked, independent, scratch, direct].includes(row.path))
            .map(({ id, fingerprint }) => ({ id, fingerprint })),
        });
        assert.strictEqual(result.length, 5);
        assert.isTrue(result.every((entry) => entry.outcome === "removed"));
        for (const root of [stale, linked, independent, scratch, direct])
          assert.isFalse(yield* fs.exists(root));
        assert.isTrue(yield* fs.exists(context.workspace.bindings[0]!.sourcePathAtBind));
        const branch = yield* git.execute({
          operation: "test",
          cwd: context.workspace.bindings[1]!.sourcePathAtBind,
          args: [
            "show-ref",
            "--verify",
            `refs/heads/${context.workspace.bindings[1]!.launchBranch}`,
          ],
          allowNonZeroExit: true,
        });
        assert.notStrictEqual(branch.exitCode, 0);
        const mainBranch = yield* git.execute({
          operation: "test",
          cwd: context.workspace.bindings[1]!.sourcePathAtBind,
          args: ["show-ref", "--verify", "refs/heads/main"],
        });
        assert.isTrue(mainBranch.stdout.length > 0);
        assert.isTrue(
          (yield* service.removeResiduals({ targets })).every(
            (entry) => entry.outcome === "skipped",
          ),
        );
      }).pipe(Effect.provide(context.layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live.each([
  "locked",
  "missing-metadata-lock",
  "project",
  "preparation",
  "replaced",
  "symlink",
  "repository-dependency",
  "terminal-cwd",
  "terminal-worktree",
  "running-task",
  "provider-session",
  "history",
  "history-workspace",
  "pinned-project-path",
] as const)("retains residual directories when inspection becomes unsafe: %s", (scenario) =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { fs, path, temp, resources, thread, persist, git, sql } = context;
    yield* persist({ ...thread, deletedAt: thread.createdAt });
    let root = resources[0]!.checkoutRoot;
    if (scenario === "repository-dependency") {
      root = path.join(temp, "worktrees", "legacy", "standalone");
      yield* fs.makeDirectory(path.dirname(root), { recursive: true });
      yield* git.execute({
        operation: "test",
        cwd: temp,
        args: ["clone", context.workspace.bindings[0]!.sourcePathAtBind, root],
      });
    }
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const target = (yield* service.listResiduals).directories.find((row) => row.path === root)!;
      assert.isNull(target.reason);
      if (scenario === "locked" || scenario === "missing-metadata-lock") {
        yield* git.execute({
          operation: "test",
          cwd: context.workspace.bindings[0]!.sourcePathAtBind,
          args: ["worktree", "lock", root],
        });
        if (scenario === "missing-metadata-lock") yield* fs.remove(path.join(root, ".git"));
      } else if (scenario === "project") {
        yield* sql`UPDATE projection_projects SET workspace_root = ${root}`;
      } else if (scenario === "preparation") {
        yield* sql`INSERT INTO workspace_preparations (thread_id, payload_json) VALUES ('preparing', ${JSON.stringify({ resources: [{ path: root }] })})`;
      } else if (scenario === "terminal-cwd" || scenario === "terminal-worktree") {
        yield* Ref.set(context.openTerminals, [
          {
            threadId: thread.id,
            terminalId: "occupied",
            status: "running",
            pid: 1,
            exitCode: null,
            exitSignal: null,
            hasRunningSubprocess: false,
            label: "Terminal",
            updatedAt: "2026-11-15T00:00:00Z",
            cwd: scenario === "terminal-cwd" ? root : temp,
            worktreePath: scenario === "terminal-worktree" ? root : null,
          },
        ]);
      } else if (scenario === "running-task") {
        yield* Ref.update(context.projection, (current) => ({
          ...current,
          runs: [{ status: "running" } as (typeof current.runs)[number]],
        }));
      } else if (scenario === "provider-session") {
        const payload = JSON.stringify({
          id: "session-1",
          driver: "codex",
          providerInstanceId: "codex",
          status: "ready",
          cwd: root,
          model: null,
          createdAt: "2026-10-28T00:00:00Z",
          updatedAt: "2026-10-28T00:00:00Z",
          lastError: null,
        });
        yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions (provider_session_id, provider, status, updated_at, payload_json) VALUES ('session-1', 'codex', 'ready', 'now', ${payload})`;
        yield* Ref.set(context.sessionLive, true);
      } else if (
        scenario === "history" ||
        scenario === "history-workspace" ||
        scenario === "pinned-project-path"
      ) {
        yield* persist({
          ...thread,
          id: ThreadId.make("history-thread"),
          workspace: undefined,
          worktreePath: null,
          ...(scenario === "pinned-project-path" ? { projectWorkspaceRoot: root } : {}),
        });
        if (scenario === "history" || scenario === "history-workspace") {
          const payload =
            scenario === "history-workspace"
              ? JSON.stringify({
                  workspace: {
                    ...context.workspace,
                    resources: [{ ...resources[0]!, checkoutRoot: root }],
                  },
                })
              : JSON.stringify({ cwd: root });
          yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes (scope_id, thread_id, node_id, kind, ordinal_within_parent, advances_app_run_count, created_at, payload_json) VALUES ('history', 'history-thread', 'node', 'root', 0, 0, 'now', ${payload})`;
        }
      } else if (scenario === "repository-dependency") {
        yield* git.execute({
          operation: "test",
          cwd: root,
          args: ["worktree", "add", "--detach", path.join(temp, "dependent")],
        });
      } else {
        yield* fs.rename(root, `${root}-previous`);
        if (scenario === "symlink") yield* fs.symlink(`${root}-previous`, root);
        else {
          yield* fs.makeDirectory(root);
          yield* fs.writeFileString(path.join(root, "file.txt"), "replacement files");
        }
      }
      const [result] = yield* service.removeResiduals({ targets: [target] });
      assert.strictEqual(result!.outcome, scenario === "symlink" ? "skipped" : "failed");
      assert.isTrue(yield* fs.exists(root));
      assert.isTrue(result!.detail.length > 0);
      if (scenario === "locked") {
        yield* git.execute({
          operation: "test",
          cwd: context.workspace.bindings[0]!.sourcePathAtBind,
          args: ["worktree", "unlock", root],
        });
        const refreshed = (yield* service.listResiduals).directories.find(
          (row) => row.path === root,
        )!;
        assert.strictEqual(
          (yield* service.removeResiduals({ targets: [refreshed] }))[0]!.outcome,
          "removed",
        );
      }
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("lists nested repositories separately and protects their dependent worktrees", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { fs, path, temp, git, workspace } = context;
    const container = path.join(temp, "state", "scratch", "container");
    const repository = path.join(container, "repo");
    const dependent = path.join(temp, "dependent");
    yield* fs.makeDirectory(container, { recursive: true });
    yield* fs.writeFileString(path.join(container, "notes.txt"), "keep until selected");
    yield* git.execute({
      operation: "test",
      cwd: temp,
      args: ["clone", workspace.bindings[0]!.sourcePathAtBind, repository],
    });
    yield* git.execute({
      operation: "test",
      cwd: repository,
      args: ["worktree", "add", "--detach", dependent],
    });
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const { directories } = yield* service.listResiduals;
      const parent = directories.find((row) => row.path === container)!;
      const child = directories.find((row) => row.path === repository)!;
      assert.isNotNull(parent.reason);
      assert.isDefined(child);
      assert.strictEqual(child.kind, "repository");
      assert.include(child.reason!, "depend");
      assert.isTrue(
        (yield* service.removeResiduals({ targets: [parent, child] })).every(
          (row) => row.outcome === "failed",
        ),
      );
      assert.isTrue(yield* fs.exists(path.join(repository, ".git")));
      yield* git.execute({
        operation: "test",
        cwd: repository,
        args: ["worktree", "remove", dependent],
      });
      const refreshed = (yield* service.listResiduals).directories.find(
        (row) => row.path === repository,
      )!;
      assert.isNull(refreshed.reason);
      assert.strictEqual(
        (yield* service.removeResiduals({ targets: [refreshed] }))[0]!.outcome,
        "removed",
      );
      assert.isTrue(yield* fs.exists(path.join(container, "notes.txt")));
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("isolates broken source registrations from unrelated scratch cleanup", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { fs, path, temp, workspace, resources, persist, thread } = context;
    yield* persist({ ...thread, deletedAt: thread.createdAt });
    const scratch = path.join(temp, "state", "scratch", "unrelated");
    yield* fs.makeDirectory(scratch, { recursive: true });
    const source = workspace.bindings[0]!.sourcePathAtBind;
    yield* fs.rename(path.join(source, ".git"), path.join(source, ".git-saved"));
    yield* fs.writeFileString(path.join(source, ".git"), `gitdir: ${path.join(temp, "missing")}\n`);
    yield* fs.remove(path.join(resources[0]!.checkoutRoot, ".git"));
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const rows = (yield* service.listResiduals).directories;
      assert.isNotNull(rows.find((row) => row.path === resources[0]!.checkoutRoot)!.reason);
      const target = rows.find((row) => row.path === scratch)!;
      assert.isNull(target.reason);
      assert.strictEqual(
        (yield* service.removeResiduals({ targets: [target] }))[0]!.outcome,
        "removed",
      );
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("does not hold the directory lease while waiting for checkout cleanup", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const root = context.resources[0]!.checkoutRoot;
    yield* context.persist({ ...context.thread, deletedAt: context.thread.createdAt });
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const target = (yield* service.listResiduals).directories.find((row) => row.path === root)!;
      yield* withWorkspaceLease(
        `checkout:${root}`,
        Effect.gen(function* () {
          const cleanup = yield* Effect.forkChild(service.removeResiduals({ targets: [target] }), {
            startImmediately: true,
          });
          const available = yield* Effect.forkChild(
            withWorkspaceLease(root, Effect.succeed("available")),
            { startImmediately: true },
          );
          assert.strictEqual(available.pollUnsafe()?._tag, "Success");
          yield* Fiber.interrupt(cleanup);
        }),
      );
    }).pipe(
      Effect.provide(context.layer),
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.make({
          ...context.fs,
          realPath: (target) =>
            target === root ? Effect.succeed(root) : context.fs.realPath(target),
        }),
      ),
    );
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("releases idle providers only for eligible automatic cleanup and retains busy groups", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { sql, resources, sessionLive, sessionBusy, fs } = context;
    const payload = JSON.stringify({
      id: "session-1",
      driver: "codex",
      providerInstanceId: "codex",
      status: "ready",
      cwd: resources[0]!.checkoutRoot,
      model: null,
      capabilities: CodexProviderCapabilities,
      createdAt: "2026-10-28T00:00:00Z",
      updatedAt: "2026-10-28T00:00:00Z",
      lastError: null,
    });
    yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions (provider_session_id, provider, status, updated_at, payload_json) VALUES ('session-1', 'codex', 'ready', 'now', ${payload})`;
    yield* Ref.set(sessionLive, true);
    yield* Ref.set(sessionBusy, true);
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const [group] = yield* service.list({});
      assert.equal(group!.status, "blocked");
      assert.equal(
        (yield* service.remove({ targets: [group!], deleteIgnoredFiles: false }))[0]!.outcome,
        "failed",
      );
      assert.isTrue(yield* Ref.get(sessionLive));
      const options = {
        beforeRemove: Effect.void,
        releaseIdleSessions: true,
        keepWhen: "uncommitted-changes" as const,
      };
      assert.equal(
        (yield* service.remove({ targets: [group!], deleteIgnoredFiles: false }, options))[0]!
          .outcome,
        "failed",
      );
      assert.isTrue(yield* Ref.get(sessionLive));
      yield* Ref.set(sessionBusy, false);
      const [removed] = yield* service.remove(
        { targets: [group!], deleteIgnoredFiles: false },
        options,
      );
      assert.equal(removed!.outcome, "removed", removed!.detail);
      assert.isFalse(yield* Ref.get(sessionLive));
      for (const resource of resources) assert.isFalse(yield* fs.exists(resource.checkoutRoot));
      assert.isTrue((yield* service.list({}))[0]!.actions!.restore);
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("reports inspection failures instead of masking them with occupied task reasons", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { thread, workspace, persist, projection } = context;
    yield* persist({
      ...thread,
      workspace: {
        ...workspace,
        resources: workspace.resources.map((resource) => ({
          ...resource,
          identity: { ...resource.identity, gitDir: "replaced" },
        })),
      },
    });
    yield* Ref.update(projection, (current) => ({
      ...current,
      runs: [{ status: "waiting" } as (typeof current.runs)[number]],
    }));
    const warnings: string[] = [];
    const captureWarnings = Logger.layer([
      Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn" && String(message).includes("Worktree inspection failed")) {
          warnings.push(String(message));
        }
      }),
    ]);
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      let firstPassWarnings = 0;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const [group] = yield* service.list({});
        assert.equal(group!.status, "failed");
        assert.equal(
          group!.reason,
          "Could not inspect this checkout. Check the server logs and retry.",
        );
        assert.isFalse(group!.actions!.remove);
        if (attempt === 0) firstPassWarnings = warnings.length;
      }
      // Persistent failures warn once per cooldown window instead of every inspection pass.
      assert.isAbove(firstPassWarnings, 0);
      assert.lengthOf(warnings, firstPassWarnings);
    }).pipe(Effect.provide(Layer.mergeAll(context.layer, captureWarnings)));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("uses the current identity when a persisted snapshot directory identity drifted", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { thread, workspace, persist, projection } = context;
    const drifted = (identity: string) => {
      const [dev, ino, birthtime] = decodeIdentity(identity);
      return JSON.stringify([dev, String(Number(ino) + 1), birthtime]);
    };
    yield* persist({
      ...thread,
      workspace: {
        ...workspace,
        resources: workspace.resources.map((resource) => ({
          ...resource,
          identity: {
            ...resource.identity,
            gitDirIdentity: drifted(resource.identity.gitDirIdentity),
            commonDirIdentity: drifted(resource.identity.commonDirIdentity),
          },
        })),
      },
    });
    yield* Ref.update(projection, (current) => ({ ...current }));
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const [group] = yield* service.list({});
      assert.equal(group!.status, "ready", group!.reason ?? undefined);
      assert.isTrue(group!.actions!.remove);
      const [removed] = yield* service.remove({
        targets: [group!],
        deleteIgnoredFiles: false,
      });
      assert.equal(removed!.outcome, "removed", removed!.detail);
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("stops the background index refresh before removing each managed checkout", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { fs, git, resources } = context;
    const stopped: Array<string> = [];
    const layer = context.layer.pipe(
      Layer.provide(
        Layer.succeed(
          GitVcsDriver.GitVcsDriver,
          GitVcsDriver.GitVcsDriver.of({
            ...git,
            stopWorktreeIndexRefresh: (checkout) =>
              Effect.gen(function* () {
                assert.isTrue(yield* fs.exists(checkout).pipe(Effect.orDie));
                stopped.push(checkout);
                yield* git.stopWorktreeIndexRefresh(checkout);
              }),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const [group] = yield* service.list({});
      const canonical = yield* Effect.forEach(resources, (entry) =>
        fs.realPath(entry.checkoutRoot),
      );
      const [removed] = yield* service.remove({ targets: [group!], deleteIgnoredFiles: true });
      assert.equal(removed!.outcome, "removed", removed!.detail);
      assert.deepEqual(stopped.toSorted(), canonical.toSorted());
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live.each([
  { keepWhen: "tracked-changes", files: "untracked", removed: true },
  { keepWhen: "tracked-changes", files: "readonly-untracked", removed: true },
  { keepWhen: "uncommitted-changes", files: "readonly-ignored", removed: true },
  { keepWhen: "uncommitted-changes", files: "untracked", removed: false },
  { keepWhen: "any-local-files", files: "dependencies", removed: true },
  { keepWhen: "any-local-files", files: "ignored", removed: false },
  { keepWhen: "uncommitted-changes", files: "ignored", removed: true },
  { keepWhen: "tracked-changes", files: "tracked", removed: false },
  { keepWhen: "tracked-changes", files: "tracked-during-clean", removed: false },
] as const)(
  "honors automatic local-file retention: $keepWhen / $files",
  ({ keepWhen, files, removed }) =>
    Effect.gen(function* () {
      const context = yield* fixture();
      const { fs, path, resources, git } = context;
      const firstCheckout = resources.map((resource) => resource.checkoutRoot).sort()[0]!;
      const layer =
        files === "tracked-during-clean"
          ? context.layer.pipe(
              Layer.provide(
                Layer.succeed(
                  GitVcsDriver.GitVcsDriver,
                  GitVcsDriver.GitVcsDriver.of({
                    ...git,
                    execute: (input) =>
                      Effect.gen(function* () {
                        if (
                          input.operation === "ManagedWorktrees.cleanUntracked" &&
                          input.cwd === firstCheckout
                        )
                          yield* fs
                            .writeFileString(
                              path.join(firstCheckout, "file.txt"),
                              "new tracked edit",
                            )
                            .pipe(Effect.orDie);
                        return yield* git.execute(input);
                      }),
                  }),
                ),
              ),
            )
          : context.layer;
      const checkout = resources[1]!.checkoutRoot;
      const target = path.join(
        checkout,
        files === "dependencies"
          ? "node_modules/package/index.js"
          : files === "readonly-ignored"
            ? "node_modules/cache/bin"
            : files === "readonly-untracked"
              ? ".t3/tools/cache/bin"
              : files === "ignored"
                ? ".env"
                : files === "tracked"
                  ? "file.txt"
                  : "notes.txt",
      );
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, "preserve according to policy");
      if (files === "readonly-untracked" || files === "readonly-ignored") {
        yield* fs.chmod(target, 0o400);
        yield* fs.chmod(path.dirname(target), 0o500);
      }
      if (files === "dependencies")
        yield* Effect.forEach(
          Array.from({ length: 5_000 }, (_, index) =>
            path.join(path.dirname(target), `${index}-${"dependency".repeat(23)}.js`),
          ),
          (file) => fs.writeFileString(file, ""),
          { concurrency: 32, discard: true },
        );
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const [group] = yield* service.list({});
        if (files === "dependencies") {
          assert.equal(group!.status, "ready", group!.reason ?? undefined);
          assert.isTrue(group!.resources.some((resource) => resource.ignoredFiles));
          assert.isTrue(group!.resources.every((resource) => resource.branchSource === "git"));
        }
        if (files === "untracked") {
          assert.equal(
            (yield* service.remove({ targets: [group!], deleteIgnoredFiles: true }))[0]!.outcome,
            "failed",
          );
          assert.isTrue(yield* fs.exists(target));
        }
        const [result] = yield* service.remove(
          { targets: [group!], deleteIgnoredFiles: keepWhen !== "any-local-files" },
          {
            beforeRemove: Effect.void,
            releaseIdleSessions: true,
            keepWhen,
          },
        );
        assert.equal(result!.outcome, removed ? "removed" : "failed", result!.detail);
        for (const resource of resources)
          assert.equal(yield* fs.exists(resource.checkoutRoot), !removed);
        if (!removed && files !== "tracked-during-clean")
          assert.equal(yield* fs.readFileString(target), "preserve according to policy");
        if (files === "tracked-during-clean")
          assert.equal(
            yield* fs.readFileString(path.join(firstCheckout, "file.txt")),
            "new tracked edit",
          );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "cleans empty gitlinks on older Git but retains files hidden inside uninitialized submodules",
  () =>
    Effect.gen(function* () {
      const context = yield* fixture();
      const { fs, path, git, resources } = context;
      const checkout = resources[0]!.checkoutRoot;
      const head = yield* git.resolveCommit({ cwd: checkout, revision: "HEAD" });
      const replacementCharacter = "empty \uFFFD module";
      const gitlinks = ["empty\nmodule", "empty module", replacementCharacter];
      for (const name of gitlinks)
        yield* git.execute({
          operation: "test",
          cwd: checkout,
          args: ["update-index", "--add", "--cacheinfo", `160000,${head.commitSha},${name}`],
        });
      yield* git.execute({
        operation: "test",
        cwd: checkout,
        args: [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "--quiet",
          "-m",
          "gitlinks",
        ],
      });
      for (const name of gitlinks) yield* fs.makeDirectory(path.join(checkout, name));
      const empty = path.join(checkout, replacementCharacter);
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const [initial] = yield* service.list({});
        assert.equal(initial!.status, "ready", initial!.reason ?? undefined);
        const local = path.join(empty, "local.txt");
        yield* fs.writeFileString(local, "keep");
        const [blocked] = yield* service.list({});
        assert.isFalse(blocked!.actions!.remove);
        yield* fs.remove(local);
        const rechecks = yield* Ref.make(0);
        const [raced] = yield* service.remove(
          { targets: [initial!], deleteIgnoredFiles: true },
          {
            beforeRemove: Ref.updateAndGet(rechecks, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === 2 ? fs.writeFileString(local, "keep").pipe(Effect.orDie) : Effect.void,
              ),
            ),
            releaseIdleSessions: true,
            keepWhen: "uncommitted-changes",
          },
        );
        assert.equal(raced!.outcome, "failed");
        assert.equal(yield* fs.readFileString(local), "keep");
        yield* fs.remove(local);
        const [refreshed] = yield* service.list({});
        const [removed] = yield* service.remove(
          { targets: [refreshed!], deleteIgnoredFiles: true },
          { beforeRemove: Effect.void, releaseIdleSessions: true, keepWhen: "uncommitted-changes" },
        );
        assert.equal(removed!.outcome, "removed", removed!.detail);
        assert.isFalse(yield* fs.exists(checkout));
      }).pipe(
        Effect.provide(
          context.layer.pipe(
            Layer.provide(
              Layer.succeed(GitVcsDriver.GitVcsDriver, {
                ...git,
                execute: (input) =>
                  input.args.includes("ls-files") &&
                  input.args.some((arg) => arg.startsWith("--format"))
                    ? Effect.fail(
                        new GitCommandError({
                          operation: input.operation,
                          command: "git",
                          cwd: input.cwd,
                          exitCode: 129,
                          detail: "unknown option `format'",
                        }),
                      )
                    : git.execute(input),
              }),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("inspects large indexes and retains submodules beyond the output buffer", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { fs, path, git, resources, workspace } = context;
    const checkout = resources[0]!.checkoutRoot;
    yield* Effect.forEach(
      Array.from({ length: 10_000 }, (_, index) =>
        path.join(checkout, `${index}-${"tracked-file".repeat(6)}.txt`),
      ),
      (file) => fs.writeFileString(file, ""),
      { concurrency: 32, discard: true },
    );
    const command = (args: ReadonlyArray<string>) =>
      git.execute({ operation: "test", cwd: checkout, args });
    const commit = command([
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--quiet",
      "-m",
      "fixture",
    ]);
    yield* command(["add", "."]);
    yield* commit;
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const [group] = yield* service.list({});
      assert.equal(group!.status, "ready", group!.reason ?? undefined);
      yield* command([
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        workspace.bindings[1]!.sourcePathAtBind,
        "z-submodule",
      ]);
      yield* commit;
      const [blocked] = yield* service.list({});
      assert.equal(blocked!.status, "blocked");
      assert.equal(blocked!.reason, "Worktrees containing submodules must be cleaned manually.");
      assert.equal(
        (yield* service.remove({ targets: [blocked!], deleteIgnoredFiles: true }))[0]!.outcome,
        "failed",
      );
      assert.isTrue(yield* fs.exists(path.join(checkout, "z-submodule", "file.txt")));
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "preflights the whole group, rejects stale selections, retains branches and rebuilds every repository after an interrupted binding",
  () =>
    Effect.gen(function* () {
      const context = yield* fixture(true);
      const { fs, path, git, resources, thread, projection, rejectBinding, resolver, sql } =
        context;
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const [initial] = yield* service.list({});
        assert.equal(initial?.status, "ready");
        assert.lengthOf(initial!.resources, 2);
        yield* fs.writeFileString(path.join(resources[1]!.checkoutRoot, "untracked.txt"), "keep");
        const [blocked] = yield* service.list({});
        assert.equal(blocked!.status, "blocked");
        assert.equal(
          (yield* service.remove({ targets: [initial!], deleteIgnoredFiles: false }))[0]!.outcome,
          "failed",
        );
        for (const resource of resources) assert.isTrue(yield* fs.exists(resource.checkoutRoot));
        yield* fs.remove(path.join(resources[1]!.checkoutRoot, "untracked.txt"));
        yield* git.execute({
          operation: "test",
          cwd: resources[1]!.checkoutRoot,
          args: ["worktree", "lock", resources[1]!.checkoutRoot],
        });
        assert.equal((yield* service.list({}))[0]!.status, "blocked");
        yield* git.execute({
          operation: "test",
          cwd: resources[1]!.checkoutRoot,
          args: ["worktree", "unlock", resources[1]!.checkoutRoot],
        });
        yield* fs.writeFileString(
          path.join(resources[0]!.checkoutRoot, ".env"),
          "LOCAL_VALUE=fixture",
        );
        const [withIgnored] = yield* service.list({});
        assert.isTrue(withIgnored!.resources.some((resource) => resource.ignoredFiles));
        assert.equal(
          (yield* service.remove({ targets: [withIgnored!], deleteIgnoredFiles: false }))[0]!
            .outcome,
          "failed",
        );
        const result = yield* service.remove({ targets: [withIgnored!], deleteIgnoredFiles: true });
        assert.equal(result[0]!.outcome, "removed", result[0]!.detail);
        assert.equal((yield* service.list({}))[0]!.status, "removed");
        for (const resource of resources) {
          assert.isFalse(yield* fs.exists(resource.checkoutRoot));
          yield* git.execute({
            operation: "test",
            cwd: resource.identity.commonDir,
            args: [
              "--git-dir",
              resource.identity.commonDir,
              "rev-parse",
              `refs/heads/feature/${resource.name}`,
            ],
          });
        }
        yield* Ref.set(rejectBinding, true);
        yield* service.restore({ threadId: thread.id }).pipe(Effect.flip);
        assert.lengthOf(yield* sql`SELECT * FROM managed_worktree_snapshots`, 1);
        yield* fs.writeFileString(path.join(resources[0]!.checkoutRoot, "recovery.txt"), "keep");
        const [pending] = yield* service.list({});
        assert.equal(pending!.status, "blocked");
        assert.isTrue(pending!.recoveryPending);
        yield* service.restore({ threadId: thread.id });
        assert.equal(
          yield* fs.readFileString(path.join(resources[0]!.checkoutRoot, "recovery.txt")),
          "keep",
        );
        yield* fs.remove(path.join(resources[0]!.checkoutRoot, "recovery.txt"));
        const restored = (yield* Ref.get(projection)).thread.workspace!;
        assert.notEqual(restored.id, context.workspace.id);
        for (const resource of restored.resources) {
          yield* resolver.verify(resource.identity);
          assert.equal(
            resource.identity.commonDirIdentity,
            resources.find((entry) => entry.id === resource.id)!.identity.commonDirIdentity,
          );
          assert.equal(
            yield* fs.readFileString(path.join(resource.checkoutRoot, "file.txt")),
            resource.name,
          );
          assert.equal(resource.generation, 2);
        }
        assert.lengthOf(yield* sql`SELECT * FROM managed_worktree_snapshots`, 0);
        assert.equal((yield* service.list({}))[0]!.status, "ready");
      }).pipe(Effect.provide(context.layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("deduplicates shared checkouts, protects nested project roots and filters by project", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { thread, persist, sql, resources, fs, path, git } = context;
    yield* persist({
      ...thread,
      id: ThreadId.make("shared"),
      workspace: undefined,
      title: "Shared",
      worktreePath: resources[0]!.checkoutRoot,
    });
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const scratch = path.join(context.temp, "scratch");
      yield* fs.makeDirectory(scratch);
      yield* persist({
        ...thread,
        id: ThreadId.make("scratch"),
        workspace: undefined,
        branch: null,
        worktreePath: scratch,
      });
      const groups = yield* service.list({});
      assert.lengthOf(groups, 1);
      assert.lengthOf(groups[0]!.threads, 2);
      assert.lengthOf(groups[0]!.resources, 2);
      assert.lengthOf(yield* service.list({ projectIds: [] }), 0);
      const nested = path.join(resources[1]!.checkoutRoot, "nested");
      yield* fs.makeDirectory(nested);
      yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES ('nested', 'Nested', ${nested}, '[]', '2026-10-28T00:00:00Z', '2026-10-28T00:00:00Z')`;
      const [blocked] = yield* service.list({});
      assert.equal(blocked!.status, "blocked");
      assert.include(blocked!.reason!, "project checkout");
      for (const resource of resources) assert.isTrue(yield* fs.exists(resource.checkoutRoot));
      yield* sql`DELETE FROM projection_projects WHERE project_id = 'nested'`;
      const nestedCheckout = path.join(resources[0]!.checkoutRoot, "node_modules", "nested");
      yield* git.execute({
        operation: "test",
        cwd: resources[1]!.checkoutRoot,
        args: ["worktree", "add", "--detach", nestedCheckout, "HEAD"],
      });
      yield* persist({
        ...thread,
        id: ThreadId.make("nested-thread"),
        workspace: undefined,
        worktreePath: nestedCheckout,
      });
      const nestedGroups = yield* service.list({});
      assert.lengthOf(nestedGroups, 1);
      assert.equal(nestedGroups[0]!.status, "blocked");
      assert.include(nestedGroups[0]!.reason!, "Nested worktrees");
      assert.equal(
        (yield* service.remove({ targets: [nestedGroups[0]!], deleteIgnoredFiles: true }))[0]!
          .outcome,
        "failed",
      );
      assert.isTrue(yield* fs.exists(nestedCheckout));
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("classifies missing and leftover worktrees without losing historical branches", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { resources, git, fs, path, workspace } = context;
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      for (const resource of resources) {
        yield* git.execute({
          operation: "test",
          cwd: resource.identity.commonDir,
          args: [
            "--git-dir",
            resource.identity.commonDir,
            "worktree",
            "remove",
            resource.checkoutRoot,
          ],
        });
        const [group] = yield* service.list({});
        assert.equal(group!.status, resource === resources[0] ? "blocked" : "removed");
        assert.propertyVal(
          group!.resources.find((entry) => entry.path === resource.checkoutRoot)!,
          "inspection",
          "missing",
        );
        assert.equal(
          group!.resources.find((entry) => entry.path === resource.checkoutRoot)!.branch,
          workspace.bindings.find((binding) => binding.resourceId === resource.id)!.launchBranch,
        );
      }
      const [missing] = yield* service.list({});
      assert.isFalse(missing!.recoveryPending);
      assert.deepEqual(missing!.actions, { remove: false, restore: false });
      const leftover = resources[0]!.checkoutRoot;
      yield* fs.makeDirectory(leftover);
      yield* fs.writeFileString(path.join(leftover, "notes.txt"), "keep");
      const [retained] = yield* service.list({});
      assert.equal(retained!.status, "blocked");
      assert.propertyVal(
        retained!.resources.find((entry) => entry.path === leftover)!,
        "inspection",
        "non-git",
      );
      assert.equal(
        (yield* service.remove({ targets: [retained!], deleteIgnoredFiles: true }))[0]!.outcome,
        "failed",
      );
      assert.equal(yield* fs.readFileString(path.join(leftover, "notes.txt")), "keep");
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live.each([
  { truncated: false, parentUse: "none" },
  { truncated: true, parentUse: "project" },
  { truncated: false, parentUse: "unknown" },
])(
  "verifies retained refs and prunes only an unused container (truncated=$truncated, parentUse=$parentUse)",
  ({ truncated, parentUse }) =>
    Effect.gen(function* () {
      const context = yield* fixture(false, "workspace-00000000-0000-4000-8000-000000000001");
      const parent = context.path.dirname(context.resources[0]!.checkoutRoot);
      if (parentUse === "project") {
        yield* context.sql`UPDATE projection_projects SET workspace_root = ${parent}`;
      } else if (parentUse === "unknown") {
        const broken = context.path.join(context.temp, "unreadable-repo");
        yield* context.fs.makeDirectory(context.path.join(broken, ".git"), { recursive: true });
        yield* context.sql`UPDATE projection_projects SET workspace_root = ${broken}`;
      }
      const { resources, git } = context;
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const [initial] = yield* service.list({});
        const [removed] = yield* service.remove({
          targets: [initial!],
          deleteIgnoredFiles: true,
        });
        assert.equal(removed!.outcome, "removed", removed!.detail);
        assert.equal(yield* context.fs.exists(parent), parentUse !== "none");
        const [restorable] = yield* service.list({});
        assert.equal(restorable!.status, "removed");
        assert.isTrue(restorable!.actions!.restore);

        yield* git.execute({
          operation: "test",
          cwd: resources[0]!.identity.commonDir,
          args: [
            "--git-dir",
            resources[0]!.identity.commonDir,
            "branch",
            "-D",
            `feature/${resources[0]!.name}`,
          ],
        });

        const [unrecoverable] = yield* service.list({});
        assert.equal(unrecoverable!.status, "removed");
        assert.isFalse(unrecoverable!.actions!.restore);
        assert.include(unrecoverable!.reason!, "cannot be rebuilt");
      }).pipe(
        Effect.provide(context.layer),
        Effect.provideService(GitVcsDriver.GitVcsDriver, {
          ...git,
          execute: (input) =>
            git
              .execute(input)
              .pipe(
                Effect.map((result) =>
                  truncated && input.operation === "ManagedWorktrees.inspectRecoveryRefs"
                    ? { ...result, stdout: "", stdoutTruncated: true }
                    : result,
                ),
              ),
        }),
      );
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("keeps a leftover directory without .git restorable", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { fs, path, resources } = context;
    const leftover = resources[0]!.checkoutRoot;
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const [initial] = yield* service.list({});
      const [removed] = yield* service.remove({
        targets: [initial!],
        deleteIgnoredFiles: true,
      });
      assert.equal(removed!.outcome, "removed", removed!.detail);
      yield* fs.makeDirectory(leftover, { recursive: true });
      yield* fs.writeFileString(path.join(leftover, "CLAUDE.md"), "leftover");
      const [group] = yield* service.list({});
      assert.isTrue(group!.actions!.restore);
      assert.equal(
        group!.resources.find((entry) => entry.path === leftover)!.inspection,
        "non-git",
      );
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("preloads provider sessions and terminals once for a multi-group listing", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { fs, path, git, resources, thread, persist, sql, sessionLive } = context;
    yield* Ref.set(sessionLive, true);
    const second = path.join(path.dirname(resources[0]!.checkoutRoot), "second");
    yield* git.execute({
      operation: "test",
      cwd: resources[0]!.checkoutRoot,
      args: ["worktree", "add", "--detach", second, "HEAD"],
    });
    yield* persist({
      ...thread,
      id: ThreadId.make("second"),
      workspace: undefined,
      title: "Second",
      worktreePath: second,
      branch: null,
    });
    // Session cwds stay off the thread paths, so only the listing preload canonicalizes them.
    const sessionCwds = [
      path.join(resources[0]!.checkoutRoot, "provider"),
      path.join(second, "provider"),
    ];
    for (const [index, cwd] of sessionCwds.entries()) {
      const payload = JSON.stringify({
        id: `session-${index}`,
        driver: "codex",
        providerInstanceId: "codex",
        status: "ready",
        cwd,
        model: null,
        capabilities: CodexProviderCapabilities,
        createdAt: "2026-10-28T00:00:00Z",
        updatedAt: "2026-10-28T00:00:00Z",
        lastError: null,
      });
      yield* sql`INSERT INTO orchestration_v2_projection_provider_sessions (provider_session_id, provider, status, updated_at, payload_json) VALUES (${`session-${index}`}, 'codex', 'ready', 'now', ${payload})`;
    }
    let sessionCanonicalizations = 0;
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const groups = yield* service.list({});
      assert.lengthOf(groups, 2);
      assert.equal(yield* Ref.get(context.terminalLists), 1);
      // Listing reads runs and pending requests in one query rather than per thread.
      assert.equal(yield* Ref.get(context.threadRecordReads), 0);
    }).pipe(
      Effect.provide(context.layer),
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.make({
          ...fs,
          realPath: (target: string) => {
            if (sessionCwds.includes(target)) sessionCanonicalizations += 1;
            return fs.realPath(target);
          },
        }),
      ),
    );
    // Once per session, rather than once per group that may contain it.
    assert.equal(sessionCanonicalizations, sessionCwds.length);
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("ignores a damaged session that is no longer live while listing", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    // A dead row can outlive its payload; only a live session's cwd matters to the listing.
    yield* context.sql`INSERT INTO orchestration_v2_projection_provider_sessions (provider_session_id, provider, status, updated_at, payload_json) VALUES ('session-damaged', 'codex', 'ready', 'now', '{"id":')`;
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const [group] = yield* service.list({});
      assert.equal(group?.status, "ready");
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("keeps a checkout if its branch changes at the same commit just before removal", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { git, fs } = context;
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const [group] = yield* service.list({ skipBlockedInspection: true });
      const checkout = group!.resources[0]!.path;
      const checks = yield* Ref.make(0);
      const [result] = yield* service.remove(
        { targets: [group!], deleteIgnoredFiles: false },
        {
          beforeRemove: Ref.updateAndGet(checks, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 2
                ? git
                    .execute({
                      operation: "test",
                      cwd: checkout,
                      args: ["checkout", "-b", "changed"],
                    })
                    .pipe(Effect.orDie, Effect.asVoid)
                : Effect.void,
            ),
          ),
          releaseIdleSessions: true,
          keepWhen: "any-local-files",
        },
      );
      assert.equal(result?.outcome, "failed");
      assert.include(result?.detail ?? "", "branch or commit changed");
      assert.isTrue(yield* fs.exists(checkout));
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "deduplicates repository verification and combines HEAD branch and commit resolution during list",
  () =>
    Effect.gen(function* () {
      const context = yield* fixture();
      const { git, resolver } = context;
      let inspectCalls = 0;
      let verifyCalls = 0;
      let verifyRepoCalls = 0;
      let resolveHeadCalls = 0;
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const [initial] = yield* service.list({});
        assert.equal(initial?.status, "ready");
        // Each present checkout is inspected once without re-running resolver.verify on the same path.
        assert.equal(inspectCalls, initial!.resources.length);
        assert.equal(verifyCalls, 0);
        const removed = yield* service.remove({ targets: [initial!], deleteIgnoredFiles: true });
        assert.equal(removed[0]!.outcome, "removed");
        verifyRepoCalls = 0;
        resolveHeadCalls = 0;
        const listed = yield* service.list({});
        assert.equal(listed[0]!.status, "removed");
        // Both resources in the fixture come from distinct repositories, so verifyRepository runs
        // once per distinct repository (2 total) and never re-runs resolveCommit for HEAD.
        assert.equal(verifyRepoCalls, listed[0]!.resources.length);
        assert.equal(resolveHeadCalls, 0);
      }).pipe(
        Effect.provide(context.layer),
        Effect.provideService(WorkspaceRepositoryResolver.WorkspaceRepositoryResolver, {
          ...resolver,
          inspect: (cwd) =>
            Effect.sync(() => {
              inspectCalls += 1;
            }).pipe(Effect.andThen(resolver.inspect(cwd))),
          verify: (identity) =>
            Effect.sync(() => {
              verifyCalls += 1;
            }).pipe(Effect.andThen(resolver.verify(identity))),
          verifyRepository: (identity) =>
            Effect.sync(() => {
              verifyRepoCalls += 1;
            }).pipe(Effect.andThen(resolver.verifyRepository(identity))),
        }),
        Effect.provideService(GitVcsDriver.GitVcsDriver, {
          ...git,
          resolveCommit: (input) =>
            Effect.sync(() => {
              if (input.revision === "HEAD") resolveHeadCalls += 1;
            }).pipe(Effect.andThen(git.resolveCommit(input))),
        }),
      );
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("lists without reading per-thread projection shells when nothing is pending", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const [group] = yield* service.list({});
      assert.equal(group?.status, "ready");
      assert.equal(yield* Ref.get(context.threadShellReads), 0);
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("blocks a group with a pending background task without scanning every thread", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const { sql, thread } = context;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, thread_id, provider, status, updated_at, payload_json) VALUES ('provider-thread-1', ${thread.id}, 'codex', 'ready', 'now', ${JSON.stringify({ pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" }] })})`;
    yield* Ref.set(context.backgroundShellThreads, new Set([thread.id]));
    yield* Effect.gen(function* () {
      const { queries, trace } = traceSqlRouting();
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const [group] = yield* trace(service.list({}));
      assert.equal(group?.status, "blocked");
      assert.equal(group?.reason, `${thread.title}: background tasks are still running.`);
      // One indexed candidate was confirmed through the projection store.
      assert.equal(yield* Ref.get(context.threadShellReads), 1);

      const backgroundQuery = queries.find((entry) =>
        entry.query.includes("FROM orchestration_v2_projection_subagents task"),
      )?.query;
      assert.isDefined(backgroundQuery);
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${backgroundQuery}`,
      )).map((row) => row.detail);
      assert.isFalse(plan.includes("SCAN i"));
      const taskStep = plan.findIndex(
        (detail) => detail.startsWith("SCAN task") || detail.startsWith("SEARCH task "),
      );
      assert.isAtLeast(taskStep, 0);
      const [taskLookup, runLookup, itemLookup] = plan.slice(taskStep, taskStep + 3);
      assert.include(taskLookup ?? "", "orchestration_v2_projection_subagents_owed_delivery_idx");
      assert.include(
        runLookup ?? "",
        "SEARCH r USING INDEX sqlite_autoindex_orchestration_v2_projection_runs_1",
      );
      assert.include(
        itemLookup ?? "",
        "SEARCH i USING INDEX orchestration_v2_projection_turn_items_node_ordinal_idx",
      );
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live("blocks a group with an active pull request watch from memory", () =>
  Effect.gen(function* () {
    const context = yield* fixture();
    const linkedAt = DateTime.formatIso(context.thread.createdAt);
    yield* context.persist({
      ...context.thread,
      pullRequests: [
        {
          host: "github.com",
          repository: "owner/repo",
          number: 1,
          url: "https://github.com/owner/repo/pull/1",
          source: "agent",
          linkedAt,
          snapshot: null,
          stack: null,
          watch: {
            startedAt: linkedAt,
            headSha: null,
            failedChecks: [],
            passed: false,
            passedChecks: [],
            remarksThrough: linkedAt,
            remarkIds: [],
            conflicting: false,
            wakes: 0,
          },
        },
      ],
    });
    yield* Effect.gen(function* () {
      const service = yield* ManagedWorktrees.ManagedWorktrees;
      const [group] = yield* service.list({});
      assert.equal(group?.status, "blocked");
      assert.equal(group?.reason, `${context.thread.title}: background tasks are still running.`);
      assert.equal(yield* Ref.get(context.threadShellReads), 0);
    }).pipe(Effect.provide(context.layer));
  }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "skips blocked checkout git inspection for automatic cleanup but keeps manual inspection",
  () =>
    Effect.gen(function* () {
      const context = yield* fixture();
      const { fs, git, path, resources, workspace, thread, persist, resolver } = context;
      yield* persist({
        ...thread,
        workspace: {
          ...workspace,
          resources: workspace.resources.map((resource) => ({
            ...resource,
            ownership: "borrowed" as const,
          })),
        },
      });
      let inspectCalls = 0;
      const operations: string[] = [];
      const layer = context.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(
              WorkspaceRepositoryResolver.WorkspaceRepositoryResolver,
              WorkspaceRepositoryResolver.WorkspaceRepositoryResolver.of({
                ...resolver,
                inspect: (cwd) =>
                  Effect.sync(() => {
                    inspectCalls += 1;
                  }).pipe(Effect.andThen(resolver.inspect(cwd))),
              }),
            ),
            Layer.succeed(
              GitVcsDriver.GitVcsDriver,
              GitVcsDriver.GitVcsDriver.of({
                ...git,
                execute: (input) =>
                  Effect.sync(() => {
                    operations.push(input.operation);
                  }).pipe(Effect.andThen(git.execute(input))),
              }),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const [automatic] = yield* service.list({ skipBlockedInspection: true });
        assert.equal(automatic?.status, "blocked");
        assert.include(automatic?.reason ?? "", "Borrowed repositories");
        assert.equal(inspectCalls, 0);
        assert.notInclude(operations, "ManagedWorktrees.inspect");
        assert.notInclude(operations, "ManagedWorktrees.submodules");
        assert.notInclude(operations, "ManagedWorktrees.branch");

        inspectCalls = 0;
        operations.length = 0;
        const [manual] = yield* service.list({});
        assert.include(manual?.reason ?? "", "Borrowed repositories");
        assert.equal(inspectCalls, resources.length);
        assert.isTrue(manual?.resources.every((resource) => resource.branchSource === "git"));
        assert.notInclude(operations, "ManagedWorktrees.inspect");
        assert.notInclude(operations, "ManagedWorktrees.submodules");
        assert.include(operations, "ManagedWorktrees.branch");

        // Checkouts blocked by local changes skip branch/submodule scans for automatic cleanup,
        // stay ready for untracked-only under `tracked-changes`, and keep branch resolution manually.
        yield* persist(thread);
        const untrackedFiles = resources.map((resource) =>
          path.join(resource.checkoutRoot, "untracked.txt"),
        );
        for (const untrackedFile of untrackedFiles) {
          yield* fs.writeFileString(untrackedFile, "draft");
        }

        operations.length = 0;
        const [dirtyBlocked] = yield* service.list({
          skipBlockedInspection: true,
          resolveKeepWhen: () => "uncommitted-changes",
        });
        assert.equal(dirtyBlocked?.status, "blocked");
        assert.equal(dirtyBlocked?.reason, "This worktree has local changes or untracked files.");
        assert.include(operations, "ManagedWorktrees.inspect");
        assert.notInclude(operations, "ManagedWorktrees.branch");
        assert.notInclude(operations, "ManagedWorktrees.submodules");

        operations.length = 0;
        const [trackedOnly] = yield* service.list({
          skipBlockedInspection: true,
          resolveKeepWhen: () => "tracked-changes",
        });
        assert.equal(trackedOnly?.status, "ready");
        assert.isTrue(trackedOnly?.resources.every((resource) => resource.branchSource === "git"));
        assert.include(operations, "ManagedWorktrees.inspect");
        assert.include(operations, "ManagedWorktrees.branch");

        operations.length = 0;
        const [manualDirty] = yield* service.list({});
        assert.equal(manualDirty?.status, "blocked");
        assert.equal(manualDirty?.reason, "This worktree has local changes or untracked files.");
        assert.isTrue(manualDirty?.resources.every((resource) => resource.branchSource === "git"));
        assert.include(operations, "ManagedWorktrees.inspect");
        assert.include(operations, "ManagedWorktrees.branch");
        assert.notInclude(operations, "ManagedWorktrees.submodules");
        for (const untrackedFile of untrackedFiles) {
          yield* fs.remove(untrackedFile);
        }

        // Checkouts blocked inside the checked block (e.g. locked worktrees) also skip status and submodule scans.
        for (const resource of resources) {
          yield* fs.writeFileString(path.join(resource.identity.gitDir, "locked"), "manual lock");
        }
        inspectCalls = 0;
        operations.length = 0;
        const [locked] = yield* service.list({});
        assert.equal(locked?.status, "blocked");
        assert.equal(locked?.reason, "This worktree is locked.");
        assert.equal(inspectCalls, resources.length);
        assert.isTrue(locked?.resources.every((resource) => resource.branchSource === "git"));
        assert.notInclude(operations, "ManagedWorktrees.inspect");
        assert.notInclude(operations, "ManagedWorktrees.submodules");
        assert.include(operations, "ManagedWorktrees.branch");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "allows residual cleanup when workspace_preparations already finished for a deleted thread",
  () =>
    Effect.gen(function* () {
      const container = "workspace-00000000-0000-4000-8000-000000000002";
      const context = yield* fixture(false, container);
      const { fs, path, sql, resources, thread, persist } = context;
      const root = resources[0]!.checkoutRoot;
      const parent = path.dirname(root);
      yield* persist({ ...thread, deletedAt: thread.createdAt });
      yield* sql`INSERT INTO workspace_preparations (thread_id, payload_json) VALUES (${thread.id}, ${JSON.stringify({ resources: [{ path: root, ready: true, setup: "running" }] })})`;
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const targets = (yield* service.listResiduals).directories.filter((row) =>
          resources.some((resource) => resource.checkoutRoot === row.path),
        );
        assert.equal(targets.length, resources.length);
        for (const target of targets) assert.isNull(target.reason);
        const removed = yield* service.removeResiduals({ targets });
        assert.isTrue(removed.every((entry) => entry.outcome === "removed"));
        // Once the last worktree inside the generated workspace container is removed, the empty parent is pruned too.
        assert.isFalse(yield* fs.exists(parent));
      }).pipe(Effect.provide(context.layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "surfaces and removes a settled thread's damaged worktree whose .git metadata is missing",
  () =>
    Effect.gen(function* () {
      const context = yield* fixture();
      const { fs, path, resources, thread, persist } = context;
      const root = resources[0]!.checkoutRoot;
      yield* persist({ ...thread, settledAt: thread.createdAt });
      yield* fs.remove(path.join(root, ".git"));
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const target = (yield* service.listResiduals).directories.find((row) => row.path === root);
        assert.isDefined(target);
        assert.isNull(target!.reason);
        assert.equal(target!.kind, "folder");
        const [removed] = yield* service.removeResiduals({ targets: [target!] });
        assert.equal(removed?.outcome, "removed");
        assert.isFalse(yield* fs.exists(root));
      }).pipe(Effect.provide(context.layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "keeps healthy settled workspace containers with extra files out of residuals and protects pinned damaged checkouts",
  () =>
    Effect.gen(function* () {
      const container = "workspace-00000000-0000-4000-8000-000000000003";
      const context = yield* fixture(false, container);
      const { fs, path, resources, thread, persist } = context;
      const root = resources[0]!.checkoutRoot;
      const parent = path.dirname(root);
      yield* persist({ ...thread, settledAt: thread.createdAt });
      // A top-level file like macOS .DS_Store inside a healthy settled container must not surface it as a residual.
      yield* fs.writeFileString(path.join(parent, ".DS_Store"), "finder");
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const listed = (yield* service.listResiduals).directories;
        assert.isUndefined(listed.find((row) => row.path === parent));
      }).pipe(Effect.provide(context.layer));

      // Even if .git is missing, a pinned settled thread must stay protected.
      yield* persist({ ...thread, settledAt: thread.createdAt, pinnedAt: thread.createdAt });
      yield* fs.remove(path.join(root, ".git"));
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const listed = (yield* service.listResiduals).directories;
        assert.isUndefined(listed.find((row) => row.path === root));
      }).pipe(Effect.provide(context.layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "restores a removed worktree when the only pending background work is an owed delegated completion",
  () =>
    Effect.gen(function* () {
      const context = yield* fixture();
      const { fs, resources, thread, projection, backgroundShellTasks } = context;
      const runId = RunId.make("run:owed-restore");
      const rootNodeId = NodeId.make("node:owed-restore:root");
      const taskId = NodeId.make("node:delegated-task:owed-restore");
      const childThreadId = ThreadId.make("thread:owed-restore:child");
      const now = thread.createdAt;
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const [initial] = yield* service.list({});
        const [removed] = yield* service.remove({
          targets: [{ id: initial!.id, fingerprint: initial!.fingerprint }],
          deleteIgnoredFiles: true,
        });
        assert.equal(removed?.outcome, "removed");
        assert.isFalse(yield* fs.exists(resources[0]!.checkoutRoot));

        yield* Ref.update(projection, (current) => ({
          ...current,
          runs: [
            {
              id: runId,
              threadId: thread.id,
              ordinal: 1,
              providerInstanceId: thread.providerInstanceId,
              modelSelection: thread.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("message:owed-restore:user"),
              rootNodeId,
              activeAttemptId: null,
              status: "completed" as const,
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
              delegatedCompletion: {
                disposition: "open" as const,
                nextGeneration: 2,
                delivery: {
                  generation: 1,
                  messageId: MessageId.make("message:owed-restore:delivery"),
                  taskIds: [taskId],
                },
              },
            },
          ],
          subagents: [
            {
              id: taskId,
              threadId: thread.id,
              runId,
              parentNodeId: rootNodeId,
              origin: "app_owned" as const,
              createdBy: "agent" as const,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: ProviderInstanceId.make("codex"),
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: null,
              prompt: "review",
              title: "Review",
              model: null,
              completionDelivery: { state: "claimed" as const, observedByRunId: null },
              status: "completed" as const,
              result: "done",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          ],
        }));

        // A live background command still blocks restore.
        yield* Ref.set(
          backgroundShellTasks,
          new Map([
            [
              thread.id,
              [
                { taskId, kind: "subagent", childThreadId },
                { taskId: "cmd-1", kind: "command" },
              ],
            ],
          ]),
        );
        const blocked = yield* service.restore({ threadId: thread.id }).pipe(Effect.flip);
        assert.equal(blocked.message, `${thread.title}: background tasks are still running.`);

        // Once only the owed delegated completion remains, restore succeeds.
        yield* Ref.set(
          backgroundShellTasks,
          new Map([[thread.id, [{ taskId, kind: "subagent", childThreadId }]]]),
        );
        yield* service.restore({ threadId: thread.id });
        assert.isTrue(yield* fs.exists(resources[0]!.checkoutRoot));
      }).pipe(Effect.provide(context.layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "restore and targeted list query snapshots on reader connections without decoding unrelated snapshots",
  () =>
    Effect.gen(function* () {
      const context = yield* fixture();
      const { fs, persist, resources, sql, thread } = context;
      const memberThread = {
        ...thread,
        id: ThreadId.make(`${thread.id}-member`),
        workspace: undefined,
        worktreePath: resources[0]!.checkoutRoot,
      };
      yield* persist(memberThread);

      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const [group] = yield* service.list({});
        assert.isDefined(group);
        const removed = yield* service.remove({ targets: [group!], deleteIgnoredFiles: true });
        assert.equal(removed[0]!.outcome, "removed", removed[0]!.detail);

        // Unrelated rows: one matches the member thread ID by prefix only, and one is invalid JSON.
        // Targeted SQL filtering must reject both before Schema decoding runs.
        yield* sql`
          INSERT INTO managed_worktree_snapshots (group_id, payload_json)
          VALUES
            (${"prefix-match-group"}, ${JSON.stringify({
              id: "prefix-match-group",
              threads: [{ id: `${memberThread.id}-sibling` }],
              resources: "invalid",
            })}),
            (${"unmatched-corrupt-group"}, ${"{not-json"})
        `;

        const { queries, trace } = traceSqlRouting();

        yield* trace(service.restore({ threadId: ThreadId.make(`${memberThread.id}-missing`) }));
        const listed = yield* trace(service.list({}));
        assert.lengthOf(listed, 1);
        assert.equal(listed[0]!.id, group!.id);

        yield* trace(service.restore({ threadId: memberThread.id }));

        for (const resource of resources) {
          assert.isTrue(yield* fs.exists(resource.checkoutRoot));
        }
        const remainingGroups = yield* sql<{ group_id: string }>`
          SELECT group_id FROM managed_worktree_snapshots ORDER BY group_id
        `;
        assert.deepEqual(
          remainingGroups.map((row) => row.group_id),
          ["prefix-match-group", "unmatched-corrupt-group"],
        );

        const snapshotReads = queries.filter(
          (entry) =>
            entry.query.trimStart().startsWith("SELECT") &&
            entry.query.includes("managed_worktree_snapshots"),
        );
        assert.lengthOf(snapshotReads, 4);
        for (const entry of snapshotReads) {
          assert.include(entry.query, "WHERE");
          assert.equal(entry.connection, "reader");
        }

        const scopeReads = queries.filter((entry) =>
          entry.query.includes("orchestration_v2_projection_checkpoint_scopes"),
        );
        assert.lengthOf(scopeReads, 1);
        assert.equal(scopeReads[0]!.connection, "reader");
        assert.include(scopeReads[0]!.query, "AS checkout_path");
        assert.include(scopeReads[0]!.query, "AS invalid");
        assert.notMatch(scopeReads[0]!.query, /(?:SELECT|,)\s*(?:s\.)?payload_json\b/i);
      }).pipe(Effect.provide(context.layer));
    }).pipe(Effect.provide(readerInfrastructure), Effect.scoped),
);

it.live(
  "blocks cleanup for workspace and legacy checkpoint scopes and fails closed on corrupt scope payloads",
  () =>
    Effect.gen(function* () {
      const context = yield* fixture();
      const { persist, resources, sql, thread, workspace } = context;
      const otherThreadId = ThreadId.make("other-history-thread");
      const deletedThreadId = ThreadId.make("deleted-history-thread");
      yield* persist({
        ...thread,
        id: otherThreadId,
        workspace: undefined,
        worktreePath: null,
      });
      yield* persist({
        ...thread,
        id: deletedThreadId,
        deletedAt: thread.createdAt,
        workspace: undefined,
        worktreePath: null,
      });
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${DateTime.formatIso(thread.createdAt)} WHERE thread_id = ${deletedThreadId}`;

      // Corrupt scopes on deleted threads and a valid workspace on another path (even with cwd) must not block or fail.
      yield* sql`
        INSERT INTO orchestration_v2_projection_checkpoint_scopes
          (scope_id, thread_id, node_id, kind, ordinal_within_parent, advances_app_run_count, created_at, payload_json)
        VALUES
          ('deleted-corrupt', ${deletedThreadId}, 'node', 'root', 0, 0, 'now', '{not-json'),
          ('other-workspace', ${otherThreadId}, 'node', 'root', 1, 0, 'now', ${JSON.stringify({
            cwd: resources[0]!.checkoutRoot,
            workspace: {
              ...workspace,
              resources: [
                { ...resources[0]!, checkoutRoot: `${resources[0]!.checkoutRoot}-other` },
              ],
            },
          })})
      `;

      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;

        const [unblocked] = yield* service.list({});
        assert.equal(unblocked?.status, "ready");
        assert.isNull(unblocked?.reason);

        yield* sql`
          INSERT INTO orchestration_v2_projection_checkpoint_scopes
            (scope_id, thread_id, node_id, kind, ordinal_within_parent, advances_app_run_count, created_at, payload_json)
          VALUES ('live-workspace', ${otherThreadId}, 'node', 'root', 2, 0, 'now', ${JSON.stringify(
            {
              workspace,
            },
          )})
        `;
        const [blockedByWorkspace] = yield* service.list({});
        assert.equal(blockedByWorkspace?.status, "blocked");
        assert.equal(
          blockedByWorkspace?.reason,
          "Another task's history still uses this worktree.",
        );

        yield* sql`
          UPDATE orchestration_v2_projection_checkpoint_scopes
          SET payload_json = ${JSON.stringify({ cwd: resources[0]!.checkoutRoot })}
          WHERE scope_id = 'live-workspace'
        `;
        const [blockedByCwd] = yield* service.list({});
        assert.equal(blockedByCwd?.status, "blocked");
        assert.equal(blockedByCwd?.reason, "Another task's history still uses this worktree.");

        for (const corruptPayload of [
          "{not-json",
          JSON.stringify({ workspace: { ...workspace, resources: "invalid" } }),
          JSON.stringify({
            cwd: resources[0]!.checkoutRoot,
            workspace: { ...workspace, resources: [] },
          }),
          JSON.stringify({
            workspace: { ...workspace, resources: [{ ...resources[0]!, checkoutRoot: "" }] },
          }),
          JSON.stringify({
            workspace: { ...workspace, resources: [{ ...resources[0]!, checkoutRoot: "   " }] },
          }),
        ]) {
          yield* sql`
            UPDATE orchestration_v2_projection_checkpoint_scopes
            SET payload_json = ${corruptPayload}
            WHERE scope_id = 'live-workspace'
          `;
          const failed = yield* service.list({}).pipe(Effect.flip);
          assert.equal(failed.detail, "Invalid checkpoint scope payload.");
        }
      }).pipe(Effect.provide(context.layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "scopes listWorktreePaths with matchPath on targeted list and remove including container siblings",
  () =>
    Effect.gen(function* () {
      const container = "workspace-00000000-0000-4000-8000-000000000004";
      const context = yield* fixture(false, container);
      const { fs, path, git, resources, workspace, thread, temp } = context;
      const source = workspace.bindings[0]!.sourcePathAtBind;
      const containerDir = path.join(temp, "worktrees", container);
      const sibling = path.join(containerDir, "sibling");
      const unrelated = path.join(temp, "worktrees", "unrelated");
      yield* git.execute({
        operation: "test",
        cwd: source,
        args: ["worktree", "add", "-b", "feature/sibling", sibling],
      });
      yield* git.execute({
        operation: "test",
        cwd: source,
        args: ["worktree", "add", "-b", "feature/unrelated", unrelated],
      });

      const recordedCalls: Array<{
        cwd: string;
        options: GitVcsDriver.ListWorktreePathsOptions | undefined;
      }> = [];
      const layer = context.layer.pipe(
        Layer.provide(
          Layer.succeed(GitVcsDriver.GitVcsDriver, {
            ...git,
            listWorktreePaths: (cwd, options) => {
              recordedCalls.push({ cwd, options });
              return git.listWorktreePaths(cwd, options);
            },
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const listed = yield* service.list({ threadIds: new Set([thread.id]) });
        assert.equal(listed.length, 1);

        const listCall = recordedCalls.find((call) => call.cwd === source);
        assert.isDefined(listCall?.options?.matchPath);
        assert.isTrue(listCall!.options!.matchPath!(resources[0]!.checkoutRoot));
        assert.isTrue(listCall!.options!.matchPath!(sibling));
        assert.isFalse(listCall!.options!.matchPath!(unrelated));

        recordedCalls.length = 0;
        const [removed] = yield* service.remove({
          targets: [{ id: listed[0]!.id, fingerprint: listed[0]!.fingerprint }],
          deleteIgnoredFiles: true,
        });
        assert.equal(removed?.outcome, "removed");

        const removeCall = recordedCalls.find((call) => call.cwd === source);
        assert.isDefined(removeCall?.options?.matchPath);
        assert.isTrue(removeCall!.options!.matchPath!(resources[0]!.checkoutRoot));
        assert.isTrue(removeCall!.options!.matchPath!(sibling));
        assert.isFalse(removeCall!.options!.matchPath!(unrelated));
        assert.isTrue(yield* fs.exists(containerDir));
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "groups nested paths without merging hyphenated siblings and removes multiple groups from one repo safely",
  () =>
    Effect.gen(function* () {
      const context = yield* fixture(false);
      const { fs, path, git, workspace, thread, temp, persist } = context;
      const source = workspace.bindings[0]!.sourcePathAtBind;
      const worktreesRoot = path.join(temp, "worktrees");
      const basePath = path.join(worktreesRoot, "prefix");
      const siblingPath = path.join(worktreesRoot, "prefix-2");
      const nestedPath = path.join(basePath, "nested");
      const batchPath = path.join(worktreesRoot, "prefix-3");

      yield* git.execute({
        operation: "test",
        cwd: source,
        args: ["worktree", "add", "-b", "feature/prefix-base", basePath],
      });
      yield* git.execute({
        operation: "test",
        cwd: source,
        args: ["worktree", "add", "-b", "feature/prefix-sibling", siblingPath],
      });
      yield* git.execute({
        operation: "test",
        cwd: source,
        args: ["worktree", "add", "-b", "feature/prefix-batch", batchPath],
      });
      yield* fs.makeDirectory(nestedPath, { recursive: true });

      const { workspace: _omitWorkspace, ...threadWithoutWorkspace } = thread;
      const makeThread = (id: string, title: string, worktreePath: string, branch: string) => ({
        ...threadWithoutWorkspace,
        id: ThreadId.make(id),
        title,
        branch,
        worktreePath,
      });

      yield* persist(makeThread("thread-prefix-base", "Base", basePath, "feature/prefix-base"));
      yield* persist(
        makeThread("thread-prefix-sibling", "Sibling", siblingPath, "feature/prefix-sibling"),
      );
      yield* persist(
        makeThread("thread-prefix-nested", "Nested", nestedPath, "feature/prefix-base"),
      );
      yield* persist(makeThread("thread-prefix-batch", "Batch", batchPath, "feature/prefix-batch"));

      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const listed = yield* service.list({});
        const canonicalBase = yield* fs.realPath(basePath);
        const canonicalNested = yield* fs.realPath(nestedPath);
        const canonicalSibling = yield* fs.realPath(siblingPath);
        const canonicalBatch = yield* fs.realPath(batchPath);

        const baseGroup = listed.find((group) =>
          group.resources.some((resource) => resource.path === canonicalBase),
        );
        const siblingGroup = listed.find((group) =>
          group.resources.some((resource) => resource.path === canonicalSibling),
        );
        const batchGroup = listed.find((group) =>
          group.resources.some((resource) => resource.path === canonicalBatch),
        );
        assert.isDefined(baseGroup);
        assert.isDefined(siblingGroup);
        assert.isDefined(batchGroup);
        assert.notEqual(baseGroup!.id, siblingGroup!.id);
        assert.isTrue(baseGroup!.resources.some((resource) => resource.path === canonicalNested));
        assert.isFalse(
          siblingGroup!.resources.some((resource) => resource.path === canonicalNested),
        );

        const removed = yield* service.remove({
          targets: [
            { id: siblingGroup!.id, fingerprint: siblingGroup!.fingerprint },
            { id: batchGroup!.id, fingerprint: batchGroup!.fingerprint },
          ],
          deleteIgnoredFiles: true,
        });
        assert.deepEqual(
          removed.map((entry) => ({ id: entry.id, outcome: entry.outcome })),
          [
            { id: siblingGroup!.id, outcome: "removed" },
            { id: batchGroup!.id, outcome: "removed" },
          ],
        );
        assert.isFalse(yield* fs.exists(siblingPath));
        assert.isFalse(yield* fs.exists(batchPath));
      }).pipe(Effect.provide(context.layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "merges transitive ancestor and multi-path workspace overlaps into sorted groups without merging prefix siblings",
  () =>
    Effect.gen(function* () {
      const context = yield* fixture();
      const { fs, path, temp, resources, workspace, thread, persist, sql } = context;
      const managed = path.join(temp, "worktrees");
      const app = path.join(managed, "app");
      const appNested = path.join(app, "nested");
      const side = path.join(managed, "side");
      const appExtra = path.join(managed, "app-extra");
      for (const dir of [app, appNested, side, appExtra]) {
        yield* fs.makeDirectory(dir, { recursive: true });
      }
      yield* sql`DELETE FROM orchestration_v2_projection_threads`;

      const threadC = {
        ...thread,
        id: ThreadId.make("thread-c"),
        title: "Thread C",
        workspace: undefined,
        worktreePath: app,
        branch: "feature/app",
      };
      const threadB = {
        ...thread,
        id: ThreadId.make("thread-b"),
        title: "Thread B",
        workspace: undefined,
        worktreePath: side,
        branch: "feature/side",
      };
      const threadA = {
        ...thread,
        id: ThreadId.make("thread-a"),
        title: "Thread A",
        worktreePath: appNested,
        branch: "feature/nested",
        workspace: {
          ...workspace,
          resources: [
            {
              ...resources[0]!,
              checkoutRoot: appNested,
              identity: { ...resources[0]!.identity, checkoutRoot: appNested },
            },
            {
              ...resources[1]!,
              checkoutRoot: side,
              identity: { ...resources[1]!.identity, checkoutRoot: side },
            },
          ],
        },
      };
      const threadD = {
        ...thread,
        id: ThreadId.make("thread-d"),
        title: "Thread D",
        workspace: undefined,
        worktreePath: appExtra,
        branch: "feature/app-extra",
      };
      for (const entry of [threadC, threadB, threadA, threadD]) {
        yield* persist(entry);
      }

      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const groups = yield* service.list({});
        assert.strictEqual(groups.length, 2);

        const mergedGroup = groups.find((group) =>
          group.threads.some((member) => member.id === threadA.id),
        );
        const siblingGroup = groups.find((group) =>
          group.threads.some((member) => member.id === threadD.id),
        );
        assert.isDefined(mergedGroup);
        assert.isDefined(siblingGroup);

        assert.deepStrictEqual(
          mergedGroup!.threads.map((member) => member.id),
          [threadA.id, threadB.id, threadC.id],
        );
        assert.deepStrictEqual(
          mergedGroup!.resources.map((resource) => resource.path),
          [app, appNested, side].sort(),
        );
        assert.deepStrictEqual(
          siblingGroup!.threads.map((member) => member.id),
          [threadD.id],
        );
        assert.deepStrictEqual(
          siblingGroup!.resources.map((resource) => resource.path),
          [appExtra],
        );
      }).pipe(Effect.provide(context.layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "removeResiduals preserves branches referenced by live local threads and workspace primary thread.branch",
  () =>
    Effect.gen(function* () {
      const context = yield* fixture();
      const { path, temp, resources, workspace, thread, persist, git } = context;
      yield* persist({ ...thread, deletedAt: thread.createdAt });

      // Live local/project-root thread referencing `feature/frontend` on the project repository.
      yield* persist({
        ...thread,
        id: ThreadId.make("live-local"),
        workspace: undefined,
        worktreePath: null,
        branch: "feature/frontend",
      });

      // Live multi-repo workspace thread whose primary root is `backend` and whose `thread.branch`
      // (`feature/backend`) differs from its primary binding's `launchBranch`.
      const liveFrontend = path.join(temp, "other-worktrees", "frontend");
      const liveBackend = path.join(temp, "other-worktrees", "backend");
      yield* persist({
        ...thread,
        id: ThreadId.make("live-multi-repo"),
        worktreePath: liveBackend,
        branch: "feature/backend",
        workspace: {
          ...workspace,
          primaryRootId: WorkspaceRootId.make("backend"),
          resources: [
            {
              ...resources[0]!,
              checkoutRoot: liveFrontend,
              identity: { ...resources[0]!.identity, checkoutRoot: liveFrontend },
            },
            {
              ...resources[1]!,
              checkoutRoot: liveBackend,
              identity: { ...resources[1]!.identity, checkoutRoot: liveBackend },
            },
          ],
          bindings: workspace.bindings.map((binding, index) => ({
            ...binding,
            executionPath: index === 0 ? liveFrontend : liveBackend,
            launchBranch: index === 0 ? "feature/frontend-other" : "feature/backend-other",
          })),
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;
        const targets = (yield* service.listResiduals).directories
          .filter((row) => resources.some((resource) => resource.checkoutRoot === row.path))
          .map(({ id, fingerprint }) => ({ id, fingerprint }));
        assert.strictEqual(targets.length, 2);
        const removed = yield* service.removeResiduals({ targets });
        assert.isTrue(removed.every((entry) => entry.outcome === "removed"));

        for (const [index, branch] of [
          [0, "feature/frontend"],
          [1, "feature/backend"],
        ] as const) {
          const ref = yield* git.execute({
            operation: "test",
            cwd: workspace.bindings[index]!.sourcePathAtBind,
            args: ["show-ref", "--verify", `refs/heads/${branch}`],
          });
          assert.isTrue(ref.stdout.length > 0);
        }
      }).pipe(Effect.provide(context.layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "removeWorktreeContents pre-checks and restores permissions before detaching on POSIX",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      if (path.sep !== "/") return;
      const nodeFs = process.getBuiltinModule("node:fs");
      const temp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "worktree-contents-" }),
      );

      const removable = path.join(temp, "removable");
      const removableNested = path.join(removable, "nested");
      const removableEmptyChild = path.join(removable, "empty-readonly");
      yield* fs.makeDirectory(removableNested, { recursive: true });
      yield* fs.makeDirectory(removableEmptyChild, { recursive: true });
      yield* fs.writeFileString(path.join(removableNested, "file.txt"), "data");
      yield* fs.chmod(removableNested, 0o500);
      yield* fs.chmod(removableEmptyChild, 0o555);
      yield* fs.chmod(removable, 0o500);
      yield* Effect.addFinalizer(() =>
        Effect.all([
          fs.chmod(removable, 0o700).pipe(Effect.ignore),
          fs.chmod(removableNested, 0o700).pipe(Effect.ignore),
          fs.chmod(removableEmptyChild, 0o700).pipe(Effect.ignore),
        ]),
      );
      const emptyChildUnchmoddableFs: typeof nodeFs = {
        ...nodeFs,
        chmodSync: (target, mode) => {
          if (String(target) === removableEmptyChild) {
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          }
          return nodeFs.chmodSync(target, mode);
        },
      };
      removeWorktreeContents(removable, { makeWritable: true, fs: emptyChildUnchmoddableFs });
      assert.isFalse(yield* fs.exists(removable));
      assert.deepStrictEqual(
        (yield* fs.readDirectory(temp)).filter((name) => name.includes(".removing-")),
        [],
      );

      const blocked = path.join(temp, "blocked");
      const recoverable = path.join(blocked, "recoverable");
      const unrecoverable = path.join(recoverable, "unrecoverable");
      yield* fs.makeDirectory(unrecoverable, { recursive: true });
      yield* fs.writeFileString(path.join(recoverable, "keep.txt"), "keep-recoverable");
      yield* fs.writeFileString(path.join(unrecoverable, "keep.txt"), "keep-unrecoverable");
      yield* fs.chmod(unrecoverable, 0o500);
      yield* fs.chmod(recoverable, 0o500);
      yield* fs.chmod(blocked, 0o500);
      yield* Effect.addFinalizer(() =>
        Effect.all([
          fs.chmod(blocked, 0o700).pipe(Effect.ignore),
          fs.chmod(recoverable, 0o700).pipe(Effect.ignore),
          fs.chmod(unrecoverable, 0o700).pipe(Effect.ignore),
        ]),
      );

      const wrappedFs: typeof nodeFs = {
        ...nodeFs,
        chmodSync: (target, mode) => {
          if (String(target) === unrecoverable) {
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          }
          return nodeFs.chmodSync(target, mode);
        },
      };
      assert.throws(() => removeWorktreeContents(blocked, { makeWritable: true, fs: wrappedFs }));
      assert.isTrue(yield* fs.exists(blocked));
      assert.strictEqual(
        yield* fs.readFileString(path.join(recoverable, "keep.txt")),
        "keep-recoverable",
      );
      assert.strictEqual(
        yield* fs.readFileString(path.join(unrecoverable, "keep.txt")),
        "keep-unrecoverable",
      );
      assert.strictEqual(nodeFs.statSync(blocked).mode & 0o777, 0o500);
      assert.strictEqual(nodeFs.statSync(recoverable).mode & 0o777, 0o500);
      assert.deepStrictEqual(
        (yield* fs.readDirectory(temp)).filter((name) => name.includes(".removing-")),
        [],
      );

      const renameBlocked = path.join(temp, "rename-blocked");
      const renameBlockedNested = path.join(renameBlocked, "recoverable");
      yield* fs.makeDirectory(renameBlockedNested, { recursive: true });
      yield* fs.writeFileString(path.join(renameBlockedNested, "keep.txt"), "keep-rename-failed");
      yield* fs.chmod(renameBlockedNested, 0o500);
      yield* fs.chmod(renameBlocked, 0o500);
      yield* Effect.addFinalizer(() =>
        Effect.all([
          fs.chmod(renameBlocked, 0o700).pipe(Effect.ignore),
          fs.chmod(renameBlockedNested, 0o700).pipe(Effect.ignore),
        ]),
      );
      const widenedDirs: string[] = [];
      const renameBlockedFs: typeof nodeFs = {
        ...nodeFs,
        chmodSync: (target, mode) => {
          if ((Number(mode) & 0o200) !== 0) {
            widenedDirs.push(String(target));
          }
          return nodeFs.chmodSync(target, mode);
        },
        renameSync: (from, to) => {
          if (String(from) === renameBlocked) {
            throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          }
          return nodeFs.renameSync(from, to);
        },
      };
      assert.throws(() =>
        removeWorktreeContents(renameBlocked, { makeWritable: true, fs: renameBlockedFs }),
      );
      assert.isTrue(widenedDirs.includes(renameBlocked));
      assert.isTrue(widenedDirs.includes(renameBlockedNested));
      assert.isTrue(yield* fs.exists(renameBlocked));
      assert.strictEqual(
        yield* fs.readFileString(path.join(renameBlockedNested, "keep.txt")),
        "keep-rename-failed",
      );
      assert.strictEqual(nodeFs.statSync(renameBlocked).mode & 0o777, 0o500);
      assert.strictEqual(nodeFs.statSync(renameBlockedNested).mode & 0o777, 0o500);
      assert.deepStrictEqual(
        (yield* fs.readDirectory(temp)).filter((name) => name.includes(".removing-")),
        [],
      );
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);

it.live(
  "scopes registration scans to target repositories with fallback for cross-repo worktrees and full scans for container removal",
  () =>
    Effect.gen(function* () {
      const container = "workspace-00000000-0000-4000-8000-000000000005";
      const context = yield* fixture(false, container);
      const { fs, path, sql, git, workspace, thread, temp, persist } = context;
      const targetRepos = new Set(workspace.bindings.map((binding) => binding.sourcePathAtBind));
      const containerDir = path.join(temp, "worktrees", container);
      const unrelatedRepo = path.join(temp, "unrelated-project-repo");
      const unrelatedContainerSibling = path.join(containerDir, "unrelated-sibling");

      yield* fs.makeDirectory(unrelatedRepo, { recursive: true });
      yield* git.execute({ operation: "test", cwd: unrelatedRepo, args: ["init", "-b", "main"] });
      yield* fs.writeFileString(path.join(unrelatedRepo, "file.txt"), "unrelated");
      yield* git.execute({ operation: "test", cwd: unrelatedRepo, args: ["add", "."] });
      yield* git.execute({
        operation: "test",
        cwd: unrelatedRepo,
        args: [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-m",
          "initial",
        ],
      });
      yield* git.execute({
        operation: "test",
        cwd: unrelatedRepo,
        args: ["worktree", "add", "-b", "feature/unrelated-sibling", unrelatedContainerSibling],
      });
      yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES ('unrelated-project', 'Unrelated project', ${unrelatedRepo}, '[]', '2026-10-28T00:00:00Z', '2026-10-28T00:00:00Z')`;

      const recordedCalls: Array<{
        cwd: string;
        options: GitVcsDriver.ListWorktreePathsOptions | undefined;
      }> = [];
      const layer = context.layer.pipe(
        Layer.provide(
          Layer.succeed(GitVcsDriver.GitVcsDriver, {
            ...git,
            listWorktreePaths: (cwd, options) => {
              recordedCalls.push({ cwd, options });
              return git.listWorktreePaths(cwd, options);
            },
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* ManagedWorktrees.ManagedWorktrees;

        // (a) Targeted and unfiltered lists skip unrelated project repositories when target worktrees match.
        const targeted = yield* service.list({ threadIds: new Set([thread.id]) });
        assert.strictEqual(targeted.length, 1);
        assert.strictEqual(targeted[0]!.status, "ready");
        assert.isTrue(recordedCalls.some((call) => targetRepos.has(call.cwd)));
        assert.isFalse(recordedCalls.some((call) => call.cwd === unrelatedRepo));

        recordedCalls.length = 0;
        const listedAll = yield* service.list({});
        assert.strictEqual(listedAll.length, 1);
        assert.isTrue(recordedCalls.some((call) => targetRepos.has(call.cwd)));
        assert.isFalse(recordedCalls.some((call) => call.cwd === unrelatedRepo));

        // (b) Cross-project worktree under the target project triggers fallback scan and resolves as registered.
        const crossCheckout = path.join(temp, "worktrees", "cross-project-worktree");
        yield* git.execute({
          operation: "test",
          cwd: unrelatedRepo,
          args: ["worktree", "add", "-b", "feature/cross-project", crossCheckout],
        });
        const { workspace: _omitWorkspace, ...threadWithoutWorkspace } = thread;
        const crossThread = {
          ...threadWithoutWorkspace,
          id: ThreadId.make("thread-cross-project"),
          title: "Cross-project thread",
          worktreePath: crossCheckout,
          branch: "feature/cross-project",
        };
        yield* persist(crossThread);

        recordedCalls.length = 0;
        const crossListed = yield* service.list({ threadIds: new Set([crossThread.id]) });
        assert.strictEqual(crossListed.length, 1);
        assert.strictEqual(crossListed[0]!.status, "ready");
        assert.isNull(crossListed[0]!.reason);
        assert.strictEqual(
          recordedCalls.filter((call) => call.cwd === workspace.bindings[0]!.sourcePathAtBind)
            .length,
          1,
        );
        assert.strictEqual(recordedCalls.filter((call) => call.cwd === unrelatedRepo).length, 1);

        const standalone = path.join(temp, "worktrees", "standalone");
        const source = workspace.bindings[0]!.sourcePathAtBind;
        yield* git.execute({
          operation: "test",
          cwd: source,
          args: ["worktree", "add", "-b", "standalone", standalone],
        });
        const standaloneId = ThreadId.make("thread-standalone");
        yield* persist({
          ...threadWithoutWorkspace,
          id: standaloneId,
          worktreePath: standalone,
          branch: "standalone",
        });
        const [candidate] = yield* service.list({
          threadIds: new Set([standaloneId]),
          skipBlockedInspection: true,
        });
        recordedCalls.length = 0;
        const [cleaned] = yield* service.remove({
          targets: [candidate!],
          deleteIgnoredFiles: true,
        });
        assert.strictEqual(cleaned?.outcome, "removed", cleaned?.detail);
        assert.isTrue(recordedCalls.some((call) => call.cwd === source));
        assert.isFalse(recordedCalls.some((call) => call.cwd === unrelatedRepo));

        recordedCalls.length = 0;
        const [removed] = yield* service.remove({
          targets: [{ id: targeted[0]!.id, fingerprint: targeted[0]!.fingerprint }],
          deleteIgnoredFiles: true,
        });
        assert.strictEqual(removed?.outcome, "removed");
        assert.isTrue(recordedCalls.some((call) => call.cwd === unrelatedRepo));
        assert.isTrue(yield* fs.exists(containerDir));
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(infrastructure), Effect.scoped),
);
