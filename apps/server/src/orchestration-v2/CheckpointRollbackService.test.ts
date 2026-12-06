import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  ProviderDriverKind,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  CheckpointScopeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  VcsProcessExitError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as SqlClient from "effect/sql/SqlClient";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { withTurnStartReservation, withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import { resolveCodexRollbackTurnCount } from "./Adapters/CodexAdapterV2.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import {
  makeVerifiedReimportCreationEventId,
  originalImportCreationEventId,
} from "./importedThreadHistory.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { GIT_INDEX_LOCKED_DETAIL } from "../vcs/VcsProcess.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import { layerNoTaskFolders } from "./ProviderTurnStartService.testkit.ts";

const unrelatedProject = Option.some({
  workspaceRoot: "/nonexistent/t3-rollback-project",
} as never);
const layerNoopEffectOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
  getRollbackProgress: () => Effect.succeedNone,
  setRollbackProgress: () => Effect.succeed(false),
});
const layerCheckpointRollbackService = CheckpointRollbackService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      NodeServices.layer,
      layerNoTaskFolders,
      Layer.mock(ServerConfig.ServerConfig)({ worktreesDir: "/synthetic-worktrees" } as never),
      ServerSettings.layerTest(),
      Layer.mock(GitWorkflow.GitWorkflowService)({}),
      Layer.mock(ProjectStore.ProjectStoreV2)({ get: () => Effect.succeed(unrelatedProject) }),
    ),
  ),
);

it.effect.each(["waiting"])(
  "rejects a non-ready checkpoint from %s before opening a session or restoring files",
  (state) => {
    const threadId = ThreadId.make("thread:rollback-non-ready");
    const providerThreadId = ProviderThreadId.make("provider-thread:rollback-non-ready");
    const providerSessionId = ProviderSessionId.make("provider-session:rollback-non-ready");
    const checkpointId = CheckpointId.make("checkpoint:rollback-non-ready");
    const scopeId = CheckpointScopeId.make("checkpoint-scope:rollback-non-ready");
    const providerInstanceId = ProviderInstanceId.make("provider_rollback_non_ready");
    const restore = vi.fn(() => Effect.die("checkpoint restore must not run"));
    const open = vi.fn(() => Effect.die("provider session open must not run"));
    const resolveRuntimePolicy = vi.fn(() => Effect.die("runtime policy resolution must not run"));
    const readEntered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    let projection = {
      thread: {
        worktreePath: process.cwd(),
        activeProviderThreadId: providerThreadId,
        modelSelection: { instanceId: providerInstanceId, model: "test-model" },
        deletedAt: null,
      },
      providerThread: { id: providerThreadId, providerSessionId, providerInstanceId },
      checkpoint: {
        id: checkpointId,
        scopeId,
        status: state === "waiting" ? "ready" : "stale",
        appRunOrdinal: 0,
      },
      scope: { id: scopeId, cwd: process.cwd() },
    } as unknown as ProjectionStore.ProjectionCheckpointRollbackContext;
    const getThread = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThread"]>(() =>
      Deferred.succeed(readEntered, undefined).pipe(Effect.as(projection.thread)),
    );
    const getCheckpointRollbackContext = vi.fn(() => Effect.succeed(projection));
    const testLayer = layerCheckpointRollbackService.pipe(
      Layer.provide(
        Layer.mergeAll(
          ThreadCommandExecutor.layer,
          layerNoopEffectOutbox,
          Layer.mock(CheckpointService.CheckpointServiceV2)({
            validateRestoreTargets: () => Effect.void,
            prepareRestore: () => Effect.succeed({ cleanup: Effect.void }),
            restore,
            discardRepositorySnapshots: () => Effect.void,
          }),
          Layer.mock(EventSink.EventSinkV2)({}),
          IdAllocator.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread,
            getCheckpointRollbackContext,
            getShellSnapshot: () =>
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: [],
                archivedThreads: [],
              }),
          }),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ open }),
          Layer.mock(RuntimePolicy.RuntimePolicyV2)({ resolve: resolveRuntimePolicy }),
        ),
      ),
    );

    return Effect.gen(function* () {
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      const holder =
        state === "waiting"
          ? yield* withWorkspaceLease(process.cwd(), Deferred.await(release)).pipe(
              Effect.forkChild({ startImmediately: true }),
            )
          : undefined;
      const rollback = yield* service
        .execute({
          threadId,
          providerThreadId,
          checkpointId,
          scopeId,
        })
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      if (state === "waiting") {
        yield* Deferred.await(readEntered);
        projection = {
          ...projection,
          checkpoint: { ...projection.checkpoint!, status: "stale" },
        };
        yield* Deferred.succeed(release, undefined);
        if (holder !== undefined) yield* Fiber.join(holder);
      }
      const error = yield* Fiber.join(rollback);

      assert.deepEqual(getThread.mock.calls, [[threadId]]);
      assert.deepEqual(getCheckpointRollbackContext.mock.calls, [
        [
          threadId,
          {
            threadId,
            providerThreadId,
            checkpointId,
            scopeId,
          },
        ],
      ]);
      assert.equal(error.reason, "rollback-target-invalid");
      assert.equal(
        error.message,
        `Rollback target ${checkpointId} for provider thread ${providerThreadId} on thread ${threadId} is incomplete or invalid.`,
      );
      assert.equal(error.cause, undefined);
      assert.equal(resolveRuntimePolicy.mock.calls.length, 0);
      assert.equal(open.mock.calls.length, 0);
      assert.equal(restore.mock.calls.length, 0);
    }).pipe(Effect.provide(testLayer));
  },
);

it.effect.each([
  { order: "cleanup-first", restoreFiles: true },
  { order: "rollback-first", restoreFiles: true },
  { order: "cleanup-first", restoreFiles: false, unmanaged: true },
  { order: "cleanup-first", restoreFiles: true, leavesFolder: true },
  { order: "cleanup-first", restoreFiles: false, leavesFolder: true },
  { order: "cleanup-first", restoreFiles: true, leavesFolder: true, shared: true },
  { order: "cleanup-first", restoreFiles: true, leavesFolder: true, createFails: true },
  // Grok ACP threads: the adapter is gone, or a cursor instance took over its id.
  { order: "cleanup-first", restoreFiles: true, leavesFolder: true, provider: "retired" },
  { order: "cleanup-first", restoreFiles: true, leavesFolder: true, provider: "reused" },
  // Reconcile hands the instance to cursor after the check, while the checkout is recreated.
  { order: "cleanup-first", restoreFiles: true, leavesFolder: true, provider: "reconciled" },
])("locks rollback with %s", (row) =>
  Effect.gen(function* () {
    const { order, restoreFiles, unmanaged, leavesFolder, shared, createFails, provider } = row;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspaceRoot = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rollback-" }),
    );
    const worktreesDir = path.join(workspaceRoot, "worktrees");
    const worktreePath = unmanaged
      ? path.join(workspaceRoot, "elsewhere", "feature")
      : path.join(worktreesDir, "repo", "feature");
    yield* fileSystem.makeDirectory(path.join(worktreePath, ".git"), { recursive: true });
    const threadId = ThreadId.make("rollback-worktree");
    const projectId = ProjectId.make("rollback-worktree-project");
    const providerThreadId = ProviderThreadId.make("rollback-worktree-provider-thread");
    const providerSessionId = ProviderSessionId.make("rollback-worktree-provider-session");
    const providerInstanceId = ProviderInstanceId.make(
      provider === undefined ? "rollback-worktree-provider-instance" : "grok",
    );
    const driver = ProviderDriverKind.make(provider === undefined ? "codex" : "grok");
    const registeredDrivers = new Map<string, string>([
      ["rollback-worktree-provider-instance", "codex"],
      ...(provider === "reused" ? [["grok", "cursor"] as const] : []),
      ...(provider === "reconciled" ? [["grok", "grok"] as const] : []),
    ]);
    const checkpointId = CheckpointId.make("rollback-worktree-checkpoint");
    const scopeId = CheckpointScopeId.make("rollback-worktree-scope");
    const branch = "feature/rollback";
    const release = Deferred.makeUnsafe<void>();
    const openEntered = Deferred.makeUnsafe<void>();
    const calls: string[] = [];
    let cleanupEntered = false;
    const providerThread = { id: providerThreadId, providerSessionId, providerInstanceId, driver };
    const projection = {
      thread: {
        id: threadId,
        projectId,
        worktreePath,
        branch,
        activeProviderThreadId: providerThreadId,
        modelSelection: { instanceId: providerInstanceId, model: "test-model" },
        deletedAt: null,
      },
      providerThread,
      providerSession: undefined,
      checkpoint: { id: checkpointId, scopeId, status: "ready", appRunOrdinal: 0 },
      scope: { id: scopeId, cwd: worktreePath },
      runsToRollback: [],
      targetAttempt: undefined,
      rolledBackAttemptIds: [],
      staleCheckpoints: [],
      rootNodes: [],
      providerTurns: [],
    } as unknown as ProjectionStore.ProjectionCheckpointRollbackContext;
    const testLayer = CheckpointRollbackService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ThreadCommandExecutor.layer,
          layerNoopEffectOutbox,
          NodeServices.layer,
          layerNoTaskFolders,
          Layer.mock(ServerConfig.ServerConfig)({ worktreesDir } as never),
          ServerSettings.layerTest(),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: (id) => {
              assert.equal(id, projectId);
              return Effect.succeedSome({ workspaceRoot } as never);
            },
          }),
          Layer.mock(GitWorkflow.GitWorkflowService)({
            pruneWorktrees: (input) =>
              Effect.sync(() => {
                assert.deepEqual(input, { cwd: workspaceRoot });
                calls.push("prune");
              }),
            createWorktree: (input) =>
              Effect.gen(function* () {
                assert.deepEqual(input, {
                  cwd: workspaceRoot,
                  refName: branch,
                  path: worktreePath,
                });
                calls.push("create");
                if (provider === "reconciled") registeredDrivers.set("grok", "cursor");
                if (createFails) return yield* Effect.die("the branch is gone");
                yield* fileSystem
                  .makeDirectory(path.join(worktreePath, ".git"), { recursive: true })
                  .pipe(Effect.orDie);
                return {} as never;
              }),
          }),
          Layer.mock(CheckpointService.CheckpointServiceV2)({
            discardRepositorySnapshots: () => Effect.void,
            validateRestoreTargets: () => Effect.void,
            prepareRestore: () => Effect.succeed({ cleanup: Effect.void }),
            restore: () =>
              Effect.gen(function* () {
                assert.isTrue(
                  yield* fileSystem.exists(path.join(worktreePath, ".git")).pipe(Effect.orDie),
                );
                calls.push("files");
              }),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            write: () =>
              Effect.sync(() => {
                calls.push("projection");
                return [];
              }),
          }),
          IdAllocator.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () => Effect.succeed(projection.thread),
            getCheckpointRollbackContext: () => Effect.succeed(projection),
            getShellSnapshot: () =>
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: shared
                  ? [
                      {
                        id: ThreadId.make("rollback-worktree-sharer"),
                        projectId,
                        worktreePath,
                        deletedAt: null,
                        lineage: {},
                      },
                    ]
                  : [],
                archivedThreads: [],
              } as never),
            getCheckpointContext: () => Effect.succeed({ checkpointScopes: [] } as never),
            getThreadProviderContext: () => Effect.succeed({ providerSessions: [] } as never),
          }),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            checkCompatible: (input) =>
              registeredDrivers.get(input.instanceId) === input.expectedDriver
                ? Effect.void
                : Effect.fail(
                    new ProviderSessionManager.ProviderSessionOpenError({
                      instanceId: input.instanceId,
                      providerSessionId: input.providerSessionId,
                    }),
                  ),
            open: (input) =>
              Effect.gen(function* () {
                assert.equal(input.runtimePolicy.cwd, worktreePath);
                if (!(yield* fileSystem.exists(worktreePath).pipe(Effect.orDie))) {
                  return yield* new ProviderWorkspaceMissingError({
                    threadId,
                    cwd: worktreePath,
                  });
                }
                if (
                  registeredDrivers.get(input.modelSelection.instanceId) !== input.expectedDriver
                ) {
                  return yield* new ProviderSessionManager.ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: input.providerSessionId,
                  });
                }
                calls.push("session");
                yield* Deferred.succeed(openEntered, undefined);
                if (order === "rollback-first") yield* Deferred.await(release);
                return {} as never;
              }),
          }),
          Layer.mock(RuntimePolicy.RuntimePolicyV2)({
            resolve: ({ thread }) => {
              assert.equal(thread.worktreePath, worktreePath);
              return Effect.succeed({ cwd: thread.worktreePath } as never);
            },
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      const cleanupEffect = withWorkspaceLease(
        worktreePath,
        Effect.gen(function* () {
          cleanupEntered = true;
          if (order === "cleanup-first") yield* Deferred.await(release);
          yield* fileSystem.remove(worktreePath, { recursive: true, force: true });
          // A failed `git worktree remove` can leave the folder without its checkout.
          if (leavesFolder) {
            yield* fileSystem.makeDirectory(worktreePath);
            yield* fileSystem.writeFileString(path.join(worktreePath, "unsaved.txt"), "keep");
          }
          calls.push("cleanup");
        }),
      );
      const cleanup =
        order === "cleanup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      const rollback = yield* service
        .execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles })
        .pipe(Effect.forkChild({ startImmediately: true }));
      if (order === "cleanup-first") assert.deepEqual(calls, []);
      if (order === "rollback-first") yield* Deferred.await(openEntered);
      const laterCleanup =
        order === "rollback-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      if (order === "rollback-first") assert.isFalse(cleanupEntered);
      yield* Deferred.succeed(release, undefined);
      if (cleanup !== undefined) yield* Fiber.join(cleanup);
      if (unmanaged || shared) {
        const error = yield* Fiber.join(rollback).pipe(Effect.flip);
        assert.equal(error._tag, "CheckpointRollbackExecutionError");
        assert.deepEqual(calls, ["cleanup"]);
        if (shared) {
          assert.equal(error.reason, "shared-workspace");
          assert.isTrue(yield* fileSystem.exists(path.join(worktreePath, "unsaved.txt")));
        }
        return;
      }
      if (provider !== undefined) {
        const error = yield* Fiber.join(rollback).pipe(Effect.flip);
        assert.equal(error._tag, "CheckpointRollbackExecutionError");
        // No session or snapshot restore, and the folder is as it was: never checked out, or
        // its checkout replaced by the set-aside files once the session refused to open.
        assert.deepEqual(
          calls,
          provider === "reconciled" ? ["cleanup", "prune", "create"] : ["cleanup"],
        );
        assert.deepEqual(yield* fileSystem.readDirectory(worktreePath), ["unsaved.txt"]);
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktreePath, "unsaved.txt")),
          "keep",
        );
        assert.deepEqual(yield* fileSystem.readDirectory(path.dirname(worktreePath)), ["feature"]);
        return;
      }
      if (createFails) {
        yield* Fiber.join(rollback).pipe(Effect.exit);
        assert.deepEqual(calls, ["cleanup", "prune", "create"]);
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktreePath, "unsaved.txt")),
          "keep",
        );
        assert.deepEqual(yield* fileSystem.readDirectory(path.dirname(worktreePath)), ["feature"]);
        return;
      }
      yield* Fiber.join(rollback);
      if (laterCleanup !== undefined) yield* Fiber.join(laterCleanup);
      const rollbackCalls = restoreFiles
        ? ["session", "files", "projection"]
        : ["session", "projection"];
      const recreates = !leavesFolder || restoreFiles;
      assert.deepEqual(
        calls,
        order === "cleanup-first"
          ? ["cleanup", ...(recreates ? ["prune", "create"] : []), ...rollbackCalls]
          : [...rollbackCalls, "cleanup"],
      );
      if (!recreates) {
        assert.isTrue(yield* fileSystem.exists(path.join(worktreePath, "unsaved.txt")));
      }
      // A recreated checkout's set-aside folder is gone once the session opens.
      assert.isFalse(
        (yield* fileSystem.readDirectory(path.dirname(worktreePath))).some((entry) =>
          entry.startsWith(".t3-replaced-"),
        ),
      );
    }).pipe(Effect.provide(testLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([{ restoreFiles: true, status: "ready" }])(
  "holds turn starts inside the worktree during rollback with restoreFiles $restoreFiles to a $status checkpoint",
  ({ restoreFiles, status }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceRoot = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rollback-reservation-" }),
      );
      const worktreesDir = path.join(workspaceRoot, "worktrees");
      const worktreePath = path.join(worktreesDir, "repo", "feature");
      yield* fileSystem.makeDirectory(path.join(worktreePath, ".git"), { recursive: true });
      const threadId = ThreadId.make("rollback-reservation");
      const providerThreadId = ProviderThreadId.make("rollback-reservation-provider-thread");
      const providerInstanceId = ProviderInstanceId.make("rollback-reservation-provider");
      const checkpointId = CheckpointId.make("rollback-reservation-checkpoint");
      const scopeId = CheckpointScopeId.make("rollback-reservation-scope");
      const release = Deferred.makeUnsafe<void>();
      const openEntered = Deferred.makeUnsafe<void>();
      const restoreEntered = Deferred.makeUnsafe<void>();
      const releaseRestore = Deferred.makeUnsafe<void>();
      const calls: string[] = [];
      const projection = {
        thread: {
          id: threadId,
          projectId: ProjectId.make("rollback-reservation-project"),
          worktreePath,
          branch: "feature/rollback-reservation",
          activeProviderThreadId: providerThreadId,
          modelSelection: { instanceId: providerInstanceId, model: "test-model" },
          deletedAt: null,
        },
        providerThread: {
          id: providerThreadId,
          providerSessionId: ProviderSessionId.make("rollback-reservation-session"),
          providerInstanceId,
        },
        providerSession: undefined,
        checkpoint: { id: checkpointId, scopeId, status, appRunOrdinal: 0 },
        scope: { id: scopeId, cwd: worktreePath },
        runsToRollback: [],
        targetAttempt: undefined,
        rolledBackAttemptIds: [],
        staleCheckpoints: [],
        rootNodes: [],
        providerTurns: [],
      } as unknown as ProjectionStore.ProjectionCheckpointRollbackContext;
      const testLayer = CheckpointRollbackService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ThreadCommandExecutor.layer,
            layerNoopEffectOutbox,
            NodeServices.layer,
            Layer.mock(ServerConfig.ServerConfig)({ worktreesDir } as never),
            ServerSettings.layerTest(),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeedSome({ workspaceRoot } as never),
            }),
            layerNoTaskFolders,
            Layer.mock(GitWorkflow.GitWorkflowService)({}),
            Layer.mock(CheckpointService.CheckpointServiceV2)({
              discardRepositorySnapshots: () => Effect.void,
              validateRestoreTargets: () => Effect.void,
              prepareRestore: () => Effect.succeed({ cleanup: Effect.void }),
              restore: () =>
                Deferred.succeed(restoreEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseRestore)),
                  Effect.andThen(Effect.sync(() => calls.push("files"))),
                ),
            }),
            Layer.mock(EventSink.EventSinkV2)({ write: () => Effect.succeed([]) }),
            IdAllocator.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThread: () => Effect.succeed(projection.thread),
              getCheckpointRollbackContext: () => Effect.succeed(projection),
              getShellSnapshot: () =>
                Effect.succeed({
                  schemaVersion: 1,
                  snapshotSequence: 0,
                  threads: [],
                  archivedThreads: [],
                }),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              open: () =>
                Deferred.succeed(openEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as({} as never),
                ),
            }),
            Layer.mock(RuntimePolicy.RuntimePolicyV2)({
              resolve: () => Effect.succeed({ cwd: worktreePath } as never),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
        const rollback = yield* service
          .execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(openEntered);
        // A synchronous realPath lets the forked start reach the reservation
        // before the next assertion, so "not entered" means "waiting".
        const startTurn = withTurnStartReservation(
          FileSystem.makeNoop({ realPath: (target) => Effect.succeed(target) }),
          path,
          path.join(worktreePath, "packages", "app"),
          Effect.sync(() => calls.push("turn start")),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        const turnStart = yield* startTurn;
        if (restoreFiles) {
          assert.deepEqual(calls, []);
          yield* Deferred.succeed(release, undefined);
          // The reservation must still be held while files are being restored,
          // not only while the provider rollback is in flight.
          yield* Deferred.await(restoreEntered);
          const duringRestore = yield* startTurn;
          assert.deepEqual(calls, []);
          yield* Deferred.succeed(releaseRestore, undefined);
          yield* Fiber.join(duringRestore);
        } else {
          // Nothing is rewritten, so the turn start must not wait for the provider.
          yield* Fiber.join(turnStart);
          yield* Deferred.succeed(release, undefined);
        }
        yield* Fiber.join(rollback);
        yield* Fiber.join(turnStart);
        assert.deepEqual(
          calls,
          restoreFiles ? ["files", "turn start", "turn start"] : ["turn start"],
        );
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const seedRollbackHistory = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make("rollback-history");
  const providerThreadId = ProviderThreadId.make("rollback-history-provider");
  const providerSessionId = ProviderSessionId.make("rollback-history-session");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const driver = ProviderDriverKind.make("codex");
  const modelSelection = { instanceId: providerInstanceId, model: "test" };
  const scopeId = CheckpointScopeId.make("rollback-history-root");
  const otherScopeId = CheckpointScopeId.make("rollback-history-child");
  const repositoryScopeId = CheckpointScopeId.make("rollback-history-repository");
  const runId = (ordinal: number) => RunId.make(`rollback-history-run-${ordinal}`);
  const nodeId = (ordinal: number) => NodeId.make(`rollback-history-node-${ordinal}`);
  const attemptId = (ordinal: number) => RunAttemptId.make(`rollback-history-attempt-${ordinal}`);
  const turnId = (ordinal: number) => ProviderTurnId.make(`rollback-history-turn-${ordinal}`);
  const checkpointId = (ordinal: number) =>
    CheckpointId.make(`rollback-history-checkpoint-${ordinal}`);
  type EventInput<Event = OrchestrationV2DomainEvent> = Event extends OrchestrationV2DomainEvent
    ? Omit<Event, "id" | "occurredAt" | "threadId">
    : never;
  let sequence = 0;
  const apply = (event: EventInput) =>
    store.apply({
      ...event,
      id: EventId.make(`rollback-history-event-${sequence++}`),
      threadId,
      occurredAt: now,
    } as OrchestrationV2DomainEvent);
  yield* apply({
    type: "thread.created",
    payload: {
      id: threadId,
      createdBy: "user",
      creationSource: "web",
      projectId: ProjectId.make("rollback-history-project"),
      title: "Rollback history",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
      activeProviderThreadId: providerThreadId,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  const providerThread = {
    id: providerThreadId,
    driver,
    providerInstanceId,
    providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "idle" as const,
    firstRunOrdinal: 1,
    lastRunOrdinal: 6,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  yield* apply({ type: "provider-thread.updated", payload: providerThread });
  for (const id of [scopeId, otherScopeId]) {
    yield* apply({
      type: "checkpoint-scope.created",
      payload: {
        id,
        threadId,
        runId: runId(1),
        nodeId: nodeId(1),
        parentScopeId: id === scopeId ? null : scopeId,
        providerThreadId,
        kind: id === scopeId ? "root_run" : "subagent",
        ordinalWithinParent: 0,
        advancesAppRunCount: id === scopeId,
        cwd: process.cwd(),
        createdAt: now,
      },
    });
  }
  const statuses = [
    "completed",
    "completed",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
    "rolled_back",
  ] as const;
  for (const [index, status] of statuses.entries()) {
    const ordinal = index + 1;
    yield* apply({
      type: "run.created",
      payload: {
        id: runId(ordinal),
        threadId,
        ordinal,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make(`rollback-history-message-${ordinal}`),
        rootNodeId: nodeId(ordinal),
        activeAttemptId: attemptId(ordinal),
        status,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: checkpointId(ordinal),
        contextHandoffId: null,
      },
    });
    yield* apply({
      type: "node.updated",
      payload: {
        id: nodeId(ordinal),
        threadId,
        runId: runId(ordinal),
        parentNodeId: null,
        rootNodeId: nodeId(ordinal),
        kind: "root_turn",
        status,
        countsForRun: true,
        providerThreadId,
        providerTurnId: turnId(ordinal),
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: scopeId,
        startedAt: now,
        completedAt: now,
      },
    });
    // Rollback must exclude every attempt of discarded runs, including an inactive retry.
    for (const attemptOrdinal of ordinal === 7 ? [6.5, 7] : [ordinal]) {
      yield* apply({
        type: "run-attempt.created",
        runId: runId(ordinal),
        payload: {
          id: attemptId(attemptOrdinal),
          runId: runId(ordinal),
          attemptOrdinal: attemptOrdinal === ordinal ? 2 : 1,
          rootNodeId: nodeId(ordinal),
          providerInstanceId,
          providerThreadId,
          providerTurnId: turnId(attemptOrdinal),
          reason: "initial",
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* apply({
        type: "provider-turn.updated",
        payload: {
          id: turnId(attemptOrdinal),
          providerThreadId,
          nodeId: nodeId(ordinal),
          runAttemptId: attemptId(attemptOrdinal),
          nativeTurnRef: { driver, nativeId: `native-turn-${attemptOrdinal}`, strength: "strong" },
          ordinal: attemptOrdinal * 2,
          status: status === "rolled_back" ? "completed" : status,
          startedAt: now,
          completedAt: now,
        },
      });
    }
  }
  // A continuation shares the target attempt; its first provider turn is no longer the boundary.
  yield* apply({
    type: "provider-turn.updated",
    payload: {
      id: turnId(2.5),
      providerThreadId,
      nodeId: nodeId(2),
      runAttemptId: attemptId(2),
      nativeTurnRef: { driver, nativeId: "native-turn-2-continuation", strength: "strong" },
      ordinal: 5,
      status: "completed",
      startedAt: now,
      completedAt: now,
    },
  });
  for (let ordinal = 0; ordinal <= 8; ordinal++) {
    yield* apply({
      type: "checkpoint.captured",
      payload: {
        id: checkpointId(ordinal),
        threadId,
        scopeId: ordinal === 8 ? otherScopeId : scopeId,
        runId: ordinal === 0 ? null : runId(Math.min(ordinal, 7)),
        nodeId: nodeId(Math.max(1, Math.min(ordinal, 7))),
        parentCheckpointId: null,
        ordinalWithinScope: ordinal,
        appRunOrdinal: ordinal === 0 ? null : ordinal,
        ref: CheckpointRef.make(`refs/t3/rollback-history/${ordinal}`),
        status: ordinal === 7 ? "stale" : "ready",
        files: [],
        capturedAt: now,
      },
    });
  }

  // A tracked repository records only the turns that changed it: runs 2 and 4 here.
  yield* apply({
    type: "checkpoint-scope.created",
    payload: {
      id: repositoryScopeId,
      threadId,
      runId: runId(2),
      nodeId: nodeId(2),
      parentScopeId: scopeId,
      providerThreadId,
      kind: "manual",
      ordinalWithinParent: 1,
      advancesAppRunCount: false,
      cwd: process.cwd(),
      label: "api",
      repositoryPath: process.cwd(),
      createdAt: now,
    },
  });
  for (const ordinal of [2, 4]) {
    yield* apply({
      type: "checkpoint.captured",
      payload: {
        id: CheckpointId.make(`rollback-history-repository-checkpoint-${ordinal}`),
        threadId,
        scopeId: repositoryScopeId,
        runId: runId(ordinal),
        nodeId: nodeId(ordinal),
        parentCheckpointId: null,
        ordinalWithinScope: ordinal,
        appRunOrdinal: null,
        ref: CheckpointRef.make(`refs/t3/rollback-history/repository/${ordinal}`),
        status: "ready",
        files: [],
        capturedAt: now,
      },
    });
  }

  const rollbackCounts: number[] = [];
  const restored: CheckpointId[] = [];
  const deletedRefs: CheckpointId[] = [];
  const discardedRepositoryOrdinals: number[] = [];
  const committed: OrchestrationV2DomainEvent[] = [];
  // Stands in for the folder lock a running turn-end capture holds.
  const cleanupLock = { wait: Effect.void };
  const serviceLayer = layerCheckpointRollbackService.pipe(
    Layer.provide(
      Layer.mergeAll(
        ThreadCommandExecutor.layer,
        EffectOutbox.layer,
        IdAllocator.layer,
        Layer.mock(CheckpointService.CheckpointServiceV2)({
          validateRestoreTargets: () => Effect.void,
          prepareRestore: () => Effect.succeed({ cleanup: Effect.void }),
          restore: ({ targets }) =>
            Effect.sync(() => {
              restored.push(
                ...targets.map((target) => checkpointId(target.checkpoint.ordinalWithinScope)),
              );
            }),
          deleteStaleRefs: ({ checkpoints }) =>
            Effect.suspend(() => cleanupLock.wait).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  deletedRefs.push(...checkpoints.map((checkpoint) => checkpoint.id));
                }),
              ),
            ),
          discardRepositorySnapshots: ({ ordinals }) =>
            Effect.suspend(() => cleanupLock.wait).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  discardedRepositoryOrdinals.push(...ordinals);
                }),
              ),
            ),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          write: ({ events }) =>
            Effect.gen(function* () {
              for (const event of events) yield* store.apply(event);
              committed.push(...events);
              return [];
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new EventSink.EventSinkWriteError({
                    eventCount: events.length,
                    cause,
                  }),
              ),
            ),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open: () =>
            Effect.succeed({
              rollbackThread: (input: ProviderAdapter.ProviderAdapterV2RollbackThreadInput) =>
                Effect.gen(function* () {
                  rollbackCounts.push(yield* resolveCodexRollbackTurnCount(input));
                  return { providerThread: input.providerThread };
                }),
            } as never),
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({ resolve: () => Effect.succeed({} as never) }),
      ),
    ),
  );
  const rollback = (ordinal: number, restoreFiles?: boolean) =>
    Effect.gen(function* () {
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      yield* service.execute({
        threadId,
        providerThreadId,
        scopeId,
        checkpointId: checkpointId(ordinal),
        ...(restoreFiles === undefined ? {} : { restoreFiles }),
      });
    }).pipe(Effect.provide(serviceLayer));

  return {
    store,
    now,
    threadId,
    runId,
    nodeId,
    checkpointId,
    rollback,
    rollbackCounts,
    restored,
    deletedRefs,
    discardedRepositoryOrdinals,
    repositoryScopeId,
    committed,
    cleanupLock,
  };
});

const layerProjections = Layer.merge(ProjectionStore.layer, EffectOutbox.layer).pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.layer(layerProjections)("rollback history reads", (it) => {
  it.effect("rolls back later terminal runs despite obsolete unrelated SQLite payloads", () =>
    Effect.gen(function* () {
      const history = yield* seedRollbackHistory;
      const sql = yield* SqlClient.SqlClient;
      const { threadId, runId, nodeId, checkpointId } = history;
      yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES ('rollback-obsolete-transcript', ${threadId}, ${runId(1)}, ${nodeId(1)},
            NULL, NULL, NULL, 1, 'assistant_message', 'completed', ${DateTime.formatIso(history.now)},
            '{"obsolete":"transcript"}')`;
      yield* sql`UPDATE orchestration_v2_projection_runs
          SET payload_json = '{"obsolete":"run"}' WHERE run_id = ${runId(1)}`;
      yield* sql`UPDATE orchestration_v2_projection_nodes
          SET payload_json = '{"obsolete":"node"}' WHERE node_id = ${nodeId(1)}`;
      yield* sql`UPDATE orchestration_v2_projection_checkpoints
          SET payload_json = json_set(payload_json, '$.files', 'obsolete file summary')
          WHERE checkpoint_id IN (${checkpointId(0)}, ${checkpointId(1)}, ${checkpointId(7)}, ${checkpointId(8)})`;
      assert.equal(
        (yield* Effect.exit(history.store.getThreadProjection(threadId)))._tag,
        "Failure",
      );

      yield* history.rollback(2);

      assert.deepEqual(history.rollbackCounts, [4]);
      assert.deepEqual(history.restored, [checkpointId(2)]);
      assert.sameMembers(history.deletedRefs, [3, 4, 5, 6].map(checkpointId));
      const runs = yield* sql<{ ordinal: number; status: string }>`
          SELECT ordinal, status FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} ORDER BY ordinal`;
      assert.deepEqual(
        runs.map((run) => run.status),
        [
          "completed",
          "completed",
          "rolled_back",
          "rolled_back",
          "rolled_back",
          "rolled_back",
          "rolled_back",
        ],
      );
      const nodes = yield* sql<{ status: string }>`
          SELECT status FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId} ORDER BY node_id`;
      assert.deepEqual(
        nodes.map((node) => node.status),
        runs.map((run) => run.status),
      );
      const checkpoints = yield* sql<{ status: string }>`
          SELECT status FROM orchestration_v2_projection_checkpoints
          WHERE thread_id = ${threadId} AND scope_id != ${history.repositoryScopeId}
          ORDER BY ordinal_within_scope`;
      assert.deepEqual(
        checkpoints.map((checkpoint) => checkpoint.status),
        ["ready", "ready", "ready", "stale", "stale", "stale", "stale", "stale", "ready"],
      );
      // The repository keeps its state at the target and loses what the discarded runs recorded,
      // including the snapshots that have no record.
      const repositoryCheckpoints = yield* sql<{ status: string }>`
          SELECT status FROM orchestration_v2_projection_checkpoints
          WHERE scope_id = ${history.repositoryScopeId} ORDER BY ordinal_within_scope`;
      assert.deepEqual(
        repositoryCheckpoints.map((checkpoint) => checkpoint.status),
        ["ready", "stale"],
      );
      assert.deepEqual(history.discardedRepositoryOrdinals, [3, 4, 5, 6]);
    }),
  );

  it.effect("rewinds the conversation to a run whose snapshot capture failed", () =>
    Effect.gen(function* () {
      const history = yield* seedRollbackHistory;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_checkpoints
          SET status = 'error', payload_json = json_set(payload_json, '$.status', 'error')
          WHERE checkpoint_id = ${history.checkpointId(2)}`;

      yield* history.rollback(2, false);

      assert.deepEqual(history.rollbackCounts, [4]);
      assert.deepEqual(history.restored, []);
    }),
  );

  it.effect("rewinds stopped runs repeatedly without counting discarded provider turns again", () =>
    Effect.gen(function* () {
      const history = yield* seedRollbackHistory;
      yield* history.rollback(5);
      yield* history.rollback(2);
      yield* history.rollback(0);
      yield* history.rollback(0);

      assert.deepEqual(history.rollbackCounts, [1, 3, 3]);
      assert.sameMembers(history.deletedRefs, [1, 2, 3, 4, 5, 6].map(history.checkpointId));
      assert.sameMembers(
        history.committed
          .filter((event) => event.type === "run.updated")
          .map((event) => event.payload.id),
        [1, 2, 3, 4, 5, 6].map(history.runId),
      );
      const records = yield* history.store.getThreadRecords(history.threadId, [
        "runs",
        "nodes",
        "checkpoints",
      ]);
      assert.isTrue(records.runs.every((run) => run.status === "rolled_back"));
      assert.isTrue(records.nodes.every((node) => node.status === "rolled_back"));
      assert.sameMembers(
        records.checkpoints
          .filter((checkpoint) => checkpoint.status === "ready")
          .map((checkpoint) => checkpoint.id),
        [history.checkpointId(0), history.checkpointId(8)],
      );
    }),
  );

  const setupImportedRollback = Effect.fn(function* (
    sessionKey: string,
    creationEventIds: ReadonlyArray<EventId>,
    options?: {
      readonly addDeleteReceiptAfterLatest?: boolean;
      readonly addLegacyNoopDeleteReceipt?: boolean;
      readonly moveToProjectId?: ProjectId;
      readonly failVerifyOnCalls?: ReadonlyArray<number>;
      readonly failWriteOnCalls?: ReadonlyArray<number>;
      readonly failGetContextOnCalls?: ReadonlyArray<number>;
      readonly failGetProgressOnCalls?: ReadonlyArray<number>;
      readonly omitRun?: boolean;
      readonly runStatus?: "completed" | "rolled_back";
      readonly openSession?: (
        attempt: number,
      ) => Effect.Effect<void, ProviderWorkspaceMissingError>;
      readonly rollbackThread?: (
        attempt: number,
        input: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["rollbackThread"]>[0],
      ) => Effect.Effect<
        ProviderAdapter.ProviderAdapterV2ThreadSnapshot,
        ProviderAdapter.ProviderAdapterV2Error
      >;
      readonly restore?: (
        attempt: number,
        scopeId: CheckpointScopeId,
        checkpointId: CheckpointId,
      ) => Effect.Effect<void, CheckpointService.CheckpointRestoreError>;
      readonly onAfterRestore?: (info: {
        readonly threadId: ThreadId;
        readonly createdPayloadJson: string;
        readonly requestId: CommandId;
      }) => Effect.Effect<void>;
      readonly rollbackFailure?: { readonly requestId: CommandId; readonly message: string };
      readonly requestId?: CommandId;
      readonly initialProgress?: EffectOutbox.RollbackProgressV2;
      readonly legacyUnstamped?: boolean;
    },
  ) {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const providerInstanceId = ProviderInstanceId.make("codex");
    const driver = ProviderDriverKind.make("codex");
    const projectId = ProjectId.make("rollback-import-project");

    const threadId = ThreadId.make(`import:${providerInstanceId}:${sessionKey}`);
    const providerThreadId = ProviderThreadId.make(`pt:${sessionKey}`);
    const providerSessionId = ProviderSessionId.make(`ps:${sessionKey}`);
    const scopeId = CheckpointScopeId.make(`scope:${sessionKey}`);
    const runId = RunId.make(`run:${sessionKey}`);
    const nodeId = NodeId.make(`node:${sessionKey}`);
    const attemptId = RunAttemptId.make(`attempt:${sessionKey}`);
    const turnId = ProviderTurnId.make(`turn:${sessionKey}`);
    const checkpoint0 = CheckpointId.make(`cp0:${sessionKey}`);
    const checkpoint1 = CheckpointId.make(`cp1:${sessionKey}`);
    const requestId = options?.requestId ?? CommandId.make(`cmd:rollback:${sessionKey}`);
    const effectId = `effect:${requestId}:provider-thread.rollback:${providerThreadId}:${checkpoint0}`;
    const threadWorktree = `/synthetic-worktrees/import-${sessionKey}`;
    const threadPayload = {
      id: threadId,
      createdBy: "system" as const,
      creationSource: "server" as const,
      projectId,
      title: "Imported chat",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "test" },
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      branch: null,
      worktreePath: threadWorktree,
      activeProviderThreadId: providerThreadId,
      historyOrigin: "v1_import" as const,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      rollbackRequestId: requestId,
      ...(options?.rollbackFailure === undefined
        ? {}
        : { rollbackFailure: options.rollbackFailure }),
      deletedAt: null,
    };
    const createdPayloadJson = JSON.stringify({
      ...threadPayload,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    let latestSeq = 0;
    for (const [idx, eventId] of creationEventIds.entries()) {
      const inserted = yield* sql<{ readonly sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, application_event_version, aggregate_kind, stream_id, stream_version,
          event_type, occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        )
        VALUES (
          ${eventId}, 2, 'thread', ${threadId}, ${idx + 1},
          'thread.created', ${nowIso}, NULL, NULL, NULL,
          'system', ${createdPayloadJson}, '{}'
        )
        RETURNING sequence
      `;
      latestSeq = inserted[0]!.sequence;
    }
    if (options?.addDeleteReceiptAfterLatest) {
      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, command_type,
          accepted_at, result_sequence, status, error
        )
        VALUES (
          ${`cmd-delete-${sessionKey}`}, 'thread', ${threadId}, 'thread.delete',
          ${nowIso}, ${latestSeq + 1}, 'accepted', NULL
        )
      `;
    }
    yield* sql`
      INSERT INTO orchestration_command_receipts (
        command_id, aggregate_kind, aggregate_id, command_type,
        accepted_at, result_sequence, status, error
      )
      VALUES (
        ${requestId}, 'thread', ${threadId}, 'checkpoint.rollback',
        ${nowIso}, ${latestSeq}, 'accepted', NULL
      )
    `;
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: requestId,
        threadId,
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: checkpoint0,
          scopeId,
          restoreFiles: true,
          ...(options?.legacyUnstamped === true
            ? {}
            : { progress: options?.initialProgress ?? { stage: "pending" } }),
        },
      },
    ]);
    if (options?.addLegacyNoopDeleteReceipt) {
      const nonDeleteEvent = yield* sql<{ readonly sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, application_event_version, aggregate_kind, stream_id, stream_version,
          event_type, occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        )
        VALUES (
          ${`evt-msg-${sessionKey}`}, 2, 'thread', ${threadId}, ${creationEventIds.length + 1},
          'message.appended', ${nowIso}, ${`cmd-msg-${sessionKey}`}, NULL, NULL,
          'user', '{}', '{}'
        )
        RETURNING sequence
      `;
      const headEvent = yield* sql<{ readonly sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, application_event_version, aggregate_kind, stream_id, stream_version,
          event_type, occurred_at, command_id, causation_event_id, correlation_id,
          actor_kind, payload_json, metadata_json
        )
        VALUES (
          ${`evt-msg-head-${sessionKey}`}, 2, 'thread', ${threadId}, ${creationEventIds.length + 2},
          'message.appended', ${nowIso}, ${`cmd-msg-head-${sessionKey}`}, NULL, NULL,
          'user', '{}', '{}'
        )
        RETURNING sequence
      `;
      latestSeq = headEvent[0]!.sequence;
      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, command_type,
          accepted_at, result_sequence, status, error
        )
        VALUES (
          ${`cmd-noop-delete-${sessionKey}`}, 'thread', ${threadId}, 'thread.delete',
          ${nowIso}, ${nonDeleteEvent[0]!.sequence}, 'accepted', NULL
        )
      `;
      yield* sql`
        INSERT INTO orchestration_command_receipts (
          command_id, aggregate_kind, aggregate_id, command_type,
          accepted_at, result_sequence, status, error
        )
        VALUES (
          ${`cmd-new-noop-delete-${sessionKey}`}, 'thread', ${threadId}, 'thread.delete.noop',
          ${nowIso}, ${nonDeleteEvent[0]!.sequence + 10}, 'accepted', NULL
        )
      `;
    }
    let seq = 0;
    const apply = (event: Omit<OrchestrationV2DomainEvent, "id" | "occurredAt" | "threadId">) =>
      store.apply({
        ...event,
        id: EventId.make(`${sessionKey}:evt:${seq++}`),
        threadId,
        occurredAt: now,
      } as OrchestrationV2DomainEvent);
    yield* apply({ type: "thread.created", payload: threadPayload });
    if (options?.moveToProjectId !== undefined) {
      yield* apply({
        type: "thread.metadata-updated",
        payload: { ...threadPayload, projectId: options.moveToProjectId },
      });
    }
    yield* apply({
      type: "provider-thread.updated",
      payload: {
        id: providerThreadId,
        driver,
        providerInstanceId,
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    yield* apply({
      type: "checkpoint-scope.created",
      payload: {
        id: scopeId,
        threadId,
        runId,
        nodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: threadWorktree,
        createdAt: now,
      },
    });
    if (options?.omitRun !== true) {
      yield* apply({
        type: "run.created",
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "test" },
          providerThreadId,
          userMessageId: MessageId.make(`msg:${sessionKey}`),
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          status: options?.runStatus ?? "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: checkpoint1,
          contextHandoffId: null,
        },
      });
    }
    yield* apply({
      type: "run-attempt.updated",
      runId,
      payload: {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId,
        providerThreadId,
        providerTurnId: turnId,
        reason: "initial",
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    yield* apply({
      type: "provider-turn.updated",
      payload: {
        id: turnId,
        providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: { driver, nativeId: `native:${sessionKey}`, strength: "strong" },
        ordinal: 1,
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    yield* apply({
      type: "checkpoint.captured",
      payload: {
        id: checkpoint0,
        threadId,
        scopeId,
        runId: null,
        nodeId,
        parentCheckpointId: null,
        ordinalWithinScope: 0,
        appRunOrdinal: null,
        ref: CheckpointRef.make(`refs/t3/${sessionKey}/0`),
        status: "ready",
        files: [],
        capturedAt: now,
      },
    });
    yield* apply({
      type: "checkpoint.captured",
      payload: {
        id: checkpoint1,
        threadId,
        scopeId,
        runId,
        nodeId,
        parentCheckpointId: checkpoint0,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        ref: CheckpointRef.make(`refs/t3/${sessionKey}/1`),
        status: "ready",
        files: [],
        capturedAt: now,
      },
    });

    let opens = 0;
    let rewinds = 0;
    let restores = 0;
    let verifyCalls = 0;
    let writeCalls = 0;
    let getContextCalls = 0;
    let getProgressCalls = 0;
    const failVerifyCalls = new Set(options?.failVerifyOnCalls ?? []);
    const failWriteCalls = new Set(options?.failWriteOnCalls ?? []);
    const failGetContextCalls = new Set(options?.failGetContextOnCalls ?? []);
    const failGetProgressCalls = new Set(options?.failGetProgressOnCalls ?? []);
    const outboxService: EffectOutbox.EffectOutboxV2Shape = {
      ...outbox,
      getRollbackProgress: (progressInput) =>
        Effect.suspend(() => {
          getProgressCalls += 1;
          if (failGetProgressCalls.has(getProgressCalls)) {
            return Effect.fail(
              new EffectOutbox.EffectOutboxError({
                operation: "get-rollback-progress",
                ...(progressInput.effectId === undefined
                  ? {}
                  : { effectId: progressInput.effectId }),
                cause: new Error(`simulated SQLITE_BUSY on progress ${getProgressCalls}`),
              }),
            );
          }
          return outbox.getRollbackProgress(progressInput);
        }),
    };
    const projectionService: ProjectionStore.ProjectionStoreV2Shape = {
      ...store,
      getCheckpointRollbackContext: (targetThreadId, target) =>
        Effect.suspend(() => {
          getContextCalls += 1;
          if (failGetContextCalls.has(getContextCalls)) {
            return Effect.fail(
              new ProjectionStore.ProjectionStoreReadError({
                threadId: targetThreadId,
                cause: new Error(`simulated SQLITE_BUSY on context ${getContextCalls}`),
              }),
            );
          }
          return store.getCheckpointRollbackContext(targetThreadId, target);
        }),
      verifyImportedThreadRollbackHistory: (verifyInput) =>
        Effect.suspend(() => {
          verifyCalls += 1;
          if (failVerifyCalls.has(verifyCalls)) {
            return Effect.fail(
              new ProjectionStore.ProjectionStoreReadError({
                threadId: verifyInput.threadId,
                cause: new Error(`simulated SQLITE_BUSY on verify ${verifyCalls}`),
              }),
            );
          }
          return store.verifyImportedThreadRollbackHistory(verifyInput);
        }),
    };
    const makeRollbackLayer = () =>
      layerCheckpointRollbackService.pipe(
        Layer.provide(
          Layer.mergeAll(
            ThreadCommandExecutor.layer,
            Layer.succeed(EffectOutbox.EffectOutboxV2, outboxService),
            Layer.succeed(ProjectionStore.ProjectionStoreV2, projectionService),
            IdAllocator.layer,
            Layer.mock(EventSink.EventSinkV2)({
              write: (writeInput) =>
                Effect.suspend(() => {
                  writeCalls += 1;
                  if (failWriteCalls.has(writeCalls)) {
                    return Effect.fail(
                      new EventSink.EventSinkWriteError({
                        eventCount: writeInput.events.length,
                        cause: new Error(`simulated SQLITE_BUSY on write ${writeCalls}`),
                      }),
                    );
                  }
                  return sql
                    .withTransaction(
                      Effect.forEach(writeInput.events, (event) => store.apply(event), {
                        discard: true,
                      }),
                    )
                    .pipe(
                      Effect.as([]),
                      Effect.mapError(
                        (cause) =>
                          new EventSink.EventSinkWriteError({
                            eventCount: writeInput.events.length,
                            cause,
                          }),
                      ),
                    );
                }),
            }),
            Layer.mock(RuntimePolicy.RuntimePolicyV2)({
              resolve: () =>
                Effect.succeed({
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  cwd: threadWorktree,
                }),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              open: () =>
                Effect.gen(function* () {
                  opens += 1;
                  if (options?.openSession !== undefined) {
                    yield* options.openSession(opens);
                  }
                  return {
                    rollbackThread: (
                      rollbackInput: Parameters<
                        ProviderAdapter.ProviderAdapterV2SessionRuntime["rollbackThread"]
                      >[0],
                    ) => {
                      rewinds += 1;
                      if (options?.rollbackThread !== undefined) {
                        return options.rollbackThread(rewinds, rollbackInput);
                      }
                      return Effect.succeed({
                        providerThread: {
                          ...rollbackInput.providerThread,
                          nativeThreadRef: {
                            driver,
                            nativeId: `rewound:${sessionKey}:${rewinds}`,
                            strength: "strong" as const,
                          },
                        },
                      });
                    },
                  } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
                }),
            }),
            Layer.mock(CheckpointService.CheckpointServiceV2)({
              validateRestoreTargets: () => Effect.void,
              prepareRestore: () => Effect.succeed({ cleanup: Effect.void }),
              restore: () =>
                Effect.gen(function* () {
                  restores += 1;
                  if (options?.restore !== undefined) {
                    yield* options.restore(restores, scopeId, checkpoint0);
                  }
                  if (options?.onAfterRestore !== undefined) {
                    yield* options.onAfterRestore({ threadId, createdPayloadJson, requestId });
                  }
                }),
              deleteStaleRefs: () => Effect.void,
              discardRepositorySnapshots: () => Effect.void,
            }),
          ),
        ),
      );
    // Rebuilds CheckpointRollbackService on every call to simulate restart / fresh instance.
    const runRollback = (
      restoreFiles: boolean,
      runOptions?: {
        readonly attemptCount?: number;
        readonly claimedProgress?: EffectOutbox.RollbackProgressV2;
      },
    ) =>
      CheckpointRollbackService.CheckpointRollbackServiceV2.pipe(
        Effect.flatMap((service) =>
          service.execute({
            threadId,
            providerThreadId,
            checkpointId: checkpoint0,
            scopeId,
            restoreFiles,
            requestId,
            effectId,
            ...(runOptions?.attemptCount === undefined
              ? {}
              : { attemptCount: runOptions.attemptCount }),
            ...(runOptions?.claimedProgress === undefined
              ? {}
              : { claimedProgress: runOptions.claimedProgress }),
          }),
        ),
        Effect.provide(Layer.orDie(makeRollbackLayer())),
      );
    return {
      threadId,
      providerThreadId,
      providerSessionId,
      runId,
      requestId,
      effectId,
      latestSeq,
      createdPayloadJson,
      now,
      nowIso,
      threadPayload,
      runRollback,
      mutations: () => ({ opens, rewinds, restores }),
    };
  });

  it.effect(
    "allows rollback for original, moved, verified clean reimport, and compacted no-op delete imports, while refusing unverified or deleted reimports before external mutations",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const providerInstanceId = ProviderInstanceId.make("codex");

        const origId = ThreadId.make(`import:${providerInstanceId}:orig`);
        const orig = yield* setupImportedRollback("orig", [originalImportCreationEventId(origId)]);
        yield* orig.runRollback(true);
        assert.deepEqual(orig.mutations(), { opens: 1, rewinds: 1, restores: 1 });
        assert.equal(
          (yield* store.getThread(orig.threadId)).rollbackCompletedRequestId,
          orig.requestId,
        );
        assert.equal((yield* store.getRun(orig.threadId, orig.runId))?.status, "rolled_back");

        const verifiedId = ThreadId.make(`import:${providerInstanceId}:verified`);
        const verified = yield* setupImportedRollback("verified", [
          originalImportCreationEventId(verifiedId),
          makeVerifiedReimportCreationEventId(verifiedId, EventId.make("evt-verified-2")),
        ]);
        yield* verified.runRollback(true);
        assert.deepEqual(verified.mutations(), { opens: 1, rewinds: 1, restores: 1 });
        assert.equal(
          (yield* store.getThread(verified.threadId)).rollbackCompletedRequestId,
          verified.requestId,
        );

        const movedId = ThreadId.make(`import:${providerInstanceId}:moved-project`);
        const moved = yield* setupImportedRollback(
          "moved-project",
          [originalImportCreationEventId(movedId)],
          { moveToProjectId: ProjectId.make("moved-target-project") },
        );
        yield* moved.runRollback(true);
        assert.deepEqual(moved.mutations(), { opens: 1, rewinds: 1, restores: 1 });

        const noopId = ThreadId.make(`import:${providerInstanceId}:noop-delete`);
        const noopDelete = yield* setupImportedRollback(
          "noop-delete",
          [originalImportCreationEventId(noopId)],
          { addLegacyNoopDeleteReceipt: true },
        );
        yield* sql`
          INSERT INTO orchestration_v2_projection_metadata (
            projection_name, schema_version, last_sequence, updated_at
          )
          VALUES (
            'thread-projections',
            ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
            ${noopDelete.latestSeq},
            ${noopDelete.nowIso}
          )
          ON CONFLICT(projection_name) DO UPDATE SET
            last_sequence = excluded.last_sequence,
            updated_at = excluded.updated_at
        `;
        yield* Effect.gen(function* () {
          const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
          yield* maintenance.pruneEventStore();
          yield* TestClock.adjust("2 days");
          yield* maintenance.pruneEventStore();
        }).pipe(Effect.provide(ProjectionMaintenance.layer));
        const remainingWitness = yield* sql<{ readonly sequence: number }>`
          SELECT sequence FROM orchestration_events WHERE event_id = 'evt-msg-noop-delete'
        `;
        assert.deepEqual(remainingWitness, []);
        const reclassified = yield* sql<{ readonly command_type: string }>`
          SELECT command_type FROM orchestration_command_receipts
          WHERE command_id = 'cmd-noop-delete-noop-delete'
        `;
        assert.equal(reclassified[0]?.command_type, "thread.delete.noop");
        yield* noopDelete.runRollback(true);
        assert.deepEqual(noopDelete.mutations(), { opens: 1, rewinds: 1, restores: 1 });

        const unverifiedId = ThreadId.make(`import:${providerInstanceId}:unverified`);
        const unverified = yield* setupImportedRollback("unverified", [
          originalImportCreationEventId(unverifiedId),
          EventId.make("evt-legacy-unverified"),
        ]);
        assert.equal(
          (yield* Effect.flip(unverified.runRollback(true))).reason,
          "reimported-history-ambiguous",
        );
        assert.equal(
          (yield* Effect.flip(unverified.runRollback(false))).reason,
          "reimported-history-ambiguous",
        );
        assert.deepEqual(unverified.mutations(), { opens: 0, rewinds: 0, restores: 0 });

        const deletedId = ThreadId.make(`import:${providerInstanceId}:deleted-after`);
        const deletedAfter = yield* setupImportedRollback(
          "deleted-after",
          [originalImportCreationEventId(deletedId)],
          { addDeleteReceiptAfterLatest: true },
        );
        assert.equal(
          (yield* Effect.flip(deletedAfter.runRollback(true))).reason,
          "reimported-history-ambiguous",
        );
        assert.deepEqual(deletedAfter.mutations(), { opens: 0, rewinds: 0, restores: 0 });
      }),
  );

  it.effect(
    "does not repeat provider rewind or file restore across service restarts after commit, failed commit, or mid-mutation crash",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const providerInstanceId = ProviderInstanceId.make("codex");

        // 1. Replay after commit (simulating failed outbox ack or restart after eventSink.write).
        const committedId = ThreadId.make(`import:${providerInstanceId}:replay-after-commit`);
        const committed = yield* setupImportedRollback("replay-after-commit", [
          originalImportCreationEventId(committedId),
        ]);
        yield* committed.runRollback(true);
        assert.deepEqual(committed.mutations(), { opens: 1, rewinds: 1, restores: 1 });
        yield* committed.runRollback(true);
        assert.deepEqual(committed.mutations(), { opens: 1, rewinds: 1, restores: 1 });

        // 2. After 3 failed eventSink writes + fresh service rebuild, replay resumes commit-only.
        const resumeId = ThreadId.make(`import:${providerInstanceId}:resume-after-restart`);
        const resumeCommit = yield* setupImportedRollback(
          "resume-after-restart",
          [originalImportCreationEventId(resumeId)],
          { failWriteOnCalls: [1, 2, 3] },
        );
        const firstErr = yield* Effect.flip(resumeCommit.runRollback(true));
        assert.equal(firstErr.reason, "rollback-commit-failed");
        assert.equal(
          CheckpointRollbackService.rollbackFailureClientMessage(firstErr),
          CheckpointRollbackService.PARTIAL_ROLLBACK_RECORDING_FAILED_MESSAGE,
        );
        assert.deepEqual(resumeCommit.mutations(), { opens: 1, rewinds: 1, restores: 1 });

        yield* resumeCommit.runRollback(true);
        assert.deepEqual(resumeCommit.mutations(), { opens: 1, rewinds: 1, restores: 1 });
        assert.equal(
          (yield* store.getThread(resumeCommit.threadId)).rollbackCompletedRequestId,
          resumeCommit.requestId,
        );
        assert.equal(
          (yield* store.getRun(resumeCommit.threadId, resumeCommit.runId))?.status,
          "rolled_back",
        );

        // 3. Process crash while mutating provider leaves durable guard so restart never repeats mutations.
        const crashId = ThreadId.make(`import:${providerInstanceId}:crash-mid-provider`);
        const crashedMidProvider = yield* setupImportedRollback(
          "crash-mid-provider",
          [originalImportCreationEventId(crashId)],
          { initialProgress: { stage: "mutating-provider", verifiedCreation: null } },
        );
        const crashErr = yield* Effect.flip(crashedMidProvider.runRollback(true));
        assert.equal(crashErr.reason, "rollback-partially-applied");
        assert.deepEqual(crashedMidProvider.mutations(), { opens: 0, rewinds: 0, restores: 0 });

        // 4. A replayed rollback whose failure notice already committed skips provider and file work.
        const failedId = ThreadId.make(`import:${providerInstanceId}:already-failed`);
        const alreadyFailedRequestId = CommandId.make("cmd:rollback:already-failed");
        const alreadyFailed = yield* setupImportedRollback(
          "already-failed",
          [originalImportCreationEventId(failedId)],
          {
            requestId: alreadyFailedRequestId,
            rollbackFailure: {
              requestId: alreadyFailedRequestId,
              message: CheckpointRollbackService.PARTIAL_ROLLBACK_RECORDING_FAILED_MESSAGE,
            },
          },
        );
        yield* alreadyFailed.runRollback(true);
        assert.deepEqual(alreadyFailed.mutations(), { opens: 0, rewinds: 0, restores: 0 });
      }),
  );

  it.effect(
    "handles post-mutation verification failures and changed creation identity with a real requestId without repeating external mutations",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const providerInstanceId = ProviderInstanceId.make("codex");

        // 1. Transient post-rewind verification read failure retries in place and succeeds.
        const transientId = ThreadId.make(`import:${providerInstanceId}:transient-post-read`);
        const transientPostRead = yield* setupImportedRollback(
          "transient-post-read",
          [originalImportCreationEventId(transientId)],
          { failVerifyOnCalls: [2] },
        );
        yield* transientPostRead.runRollback(true);
        assert.deepEqual(transientPostRead.mutations(), { opens: 1, rewinds: 1, restores: 1 });
        assert.equal(
          (yield* store.getThread(transientPostRead.threadId)).rollbackCompletedRequestId,
          transientPostRead.requestId,
        );

        // 2. Persistent post-rewind verification read failure (with real requestId) stays commit-retryable without re-rewinding.
        const persistentId = ThreadId.make(`import:${providerInstanceId}:persistent-post-read`);
        const persistentPostRead = yield* setupImportedRollback(
          "persistent-post-read",
          [originalImportCreationEventId(persistentId)],
          { failVerifyOnCalls: [2, 3, 4] },
        );
        const commitErr = yield* Effect.flip(persistentPostRead.runRollback(true));
        assert.equal(commitErr.reason, "rollback-commit-failed");
        assert.equal(
          CheckpointRollbackService.rollbackFailureClientMessage(commitErr),
          CheckpointRollbackService.PARTIAL_ROLLBACK_RECORDING_FAILED_MESSAGE,
        );
        assert.deepEqual(persistentPostRead.mutations(), { opens: 1, rewinds: 1, restores: 1 });
        yield* persistentPostRead.runRollback(true);
        assert.deepEqual(persistentPostRead.mutations(), { opens: 1, rewinds: 1, restores: 1 });
        assert.equal(
          (yield* store.getThread(persistentPostRead.threadId)).rollbackCompletedRequestId,
          persistentPostRead.requestId,
        );

        // 3. Creation identity changing after external mutation aborts as partially applied and never re-runs on replay.
        const changedId = ThreadId.make(`import:${providerInstanceId}:changed-creation`);
        const newCreationEventId = makeVerifiedReimportCreationEventId(
          changedId,
          EventId.make("evt-reimported-mid-rollback"),
        );
        let mutatedCreation = false;
        const changedCreation = yield* setupImportedRollback(
          "changed-creation",
          [originalImportCreationEventId(changedId)],
          {
            onAfterRestore: ({ threadId: targetThreadId, createdPayloadJson, requestId }) =>
              mutatedCreation
                ? Effect.void
                : Effect.gen(function* () {
                    mutatedCreation = true;
                    const nowIso = DateTime.formatIso(yield* DateTime.now);
                    const inserted = yield* sql<{ readonly sequence: number }>`
                      INSERT INTO orchestration_events (
                        event_id, application_event_version, aggregate_kind, stream_id, stream_version,
                        event_type, occurred_at, command_id, causation_event_id, correlation_id,
                        actor_kind, payload_json, metadata_json
                      )
                      VALUES (
                        ${newCreationEventId},
                        2, 'thread', ${targetThreadId}, 99,
                        'thread.created', ${nowIso}, NULL, NULL, NULL,
                        'system', ${createdPayloadJson}, '{}'
                      )
                      RETURNING sequence
                    `;
                    const newSeq = inserted[0]!.sequence;
                    // Advance receipt sequence so verifyImportedThreadRollbackHistory returns a valid,
                    // non-null, different creation identity and exercises the identity comparison directly.
                    yield* sql`
                      UPDATE orchestration_command_receipts
                      SET result_sequence = ${newSeq}
                      WHERE command_id = ${requestId}
                    `;
                    const secondVerification = yield* store.verifyImportedThreadRollbackHistory({
                      threadId: targetThreadId,
                      historyOrigin: "v1_import",
                      requestId,
                    });
                    assert.isNotNull(secondVerification);
                    assert.equal(secondVerification.creationEventId, newCreationEventId);
                    assert.equal(secondVerification.creationSequence, newSeq);
                  }).pipe(Effect.orDie),
          },
        );
        const abortedErr = yield* Effect.flip(changedCreation.runRollback(true));
        assert.equal(abortedErr.reason, "rollback-partially-applied");
        assert.equal(
          CheckpointRollbackService.rollbackFailureClientMessage(abortedErr),
          CheckpointRollbackService.PARTIAL_ROLLBACK_RECORDING_FAILED_MESSAGE,
        );
        assert.deepEqual(changedCreation.mutations(), { opens: 1, rewinds: 1, restores: 1 });
        // Replaying on a rebuilt service stays aborted-after-mutation with zero additional external mutations.
        const replayedAbortedErr = yield* Effect.flip(changedCreation.runRollback(true));
        assert.equal(replayedAbortedErr.reason, "rollback-partially-applied");
        assert.deepEqual(changedCreation.mutations(), { opens: 1, rewinds: 1, restores: 1 });
      }),
  );

  it.effect(
    "preserves durable provider rewind progress when file restore fails and never repeats the provider rewind",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const providerInstanceId = ProviderInstanceId.make("codex");

        // 1. Missing checkpoint ref after provider rewind reports partial application and never repeats provider rewind or restore.
        const missingRefId = ThreadId.make(`import:${providerInstanceId}:missing-ref-after-rewind`);
        const missingRef = yield* setupImportedRollback(
          "missing-ref-after-rewind",
          [originalImportCreationEventId(missingRefId)],
          {
            restore: (_attempt, scopeId, checkpointId) =>
              Effect.fail(
                new CheckpointService.CheckpointRestoreError({
                  scopeId,
                  checkpointId,
                  cause: "Checkpoint ref is unavailable.",
                  workspaceUnchanged: true,
                }),
              ),
          },
        );
        const partialErr = yield* Effect.flip(missingRef.runRollback(true));
        assert.equal(partialErr.reason, "rollback-partially-applied");
        assert.equal(
          CheckpointRollbackService.rollbackFailureClientMessage(partialErr),
          CheckpointRollbackService.PARTIAL_ROLLBACK_RECORDING_FAILED_MESSAGE,
        );
        assert.deepEqual(missingRef.mutations(), { opens: 1, rewinds: 1, restores: 1 });
        const replayedPartialErr = yield* Effect.flip(missingRef.runRollback(true));
        assert.equal(replayedPartialErr.reason, "rollback-partially-applied");
        assert.deepEqual(missingRef.mutations(), { opens: 1, rewinds: 1, restores: 1 });

        // 2. Confirmed-unchanged Git index lock after provider rewind retries ONLY file restore without repeating provider rewind.
        const lockedId = ThreadId.make(`import:${providerInstanceId}:index-lock-after-rewind`);
        const indexLocked = yield* setupImportedRollback(
          "index-lock-after-rewind",
          [originalImportCreationEventId(lockedId)],
          {
            restore: (attempt, scopeId, checkpointId) =>
              attempt === 1
                ? Effect.fail(
                    new CheckpointService.CheckpointRestoreError({
                      scopeId,
                      checkpointId,
                      workspaceUnchanged: true,
                      cause: new VcsProcessExitError({
                        operation: "GitVcsDriverCore.restoreCheckpoint",
                        command: "git",
                        cwd: "/synthetic-worktrees/import-index-lock-after-rewind",
                        exitCode: 128,
                        detail: GIT_INDEX_LOCKED_DETAIL,
                        failureKind: "command-failed",
                      }),
                    }),
                  )
                : Effect.void,
          },
        );
        const lockErr = yield* Effect.flip(indexLocked.runRollback(true));
        assert.equal(lockErr.reason, "rollback-commit-failed");
        assert.deepEqual(indexLocked.mutations(), { opens: 1, rewinds: 1, restores: 1 });

        // Rebuilt service resumes from durable provider-rewound stage, skips provider rewind, restores files, and commits.
        yield* indexLocked.runRollback(true);
        assert.deepEqual(indexLocked.mutations(), { opens: 1, rewinds: 1, restores: 2 });
        assert.equal(
          (yield* store.getThread(indexLocked.threadId)).rollbackCompletedRequestId,
          indexLocked.requestId,
        );
        assert.equal(
          (yield* store.getRun(indexLocked.threadId, indexLocked.runId))?.status,
          "rolled_back",
        );

        // 3. Late Git index lock with failed compensation (workspaceUnchanged: false) aborts without repeating restore.
        const lateLockId = ThreadId.make(`import:${providerInstanceId}:late-index-lock`);
        const lateLock = yield* setupImportedRollback(
          "late-index-lock",
          [originalImportCreationEventId(lateLockId)],
          {
            restore: (_attempt, scopeId, checkpointId) =>
              Effect.fail(
                new CheckpointService.CheckpointRestoreError({
                  scopeId,
                  checkpointId,
                  workspaceUnchanged: false,
                  cause: new VcsProcessExitError({
                    operation: "GitVcsDriver.checkpoints.restoreCheckpoint",
                    command: "git",
                    cwd: "/synthetic-worktrees/import-late-index-lock",
                    exitCode: 128,
                    detail: GIT_INDEX_LOCKED_DETAIL,
                    failureKind: "command-failed",
                  }),
                }),
              ),
          },
        );
        assert.equal(
          (yield* Effect.flip(lateLock.runRollback(true))).reason,
          "rollback-partially-applied",
        );
        assert.deepEqual(lateLock.mutations(), { opens: 1, rewinds: 1, restores: 1 });
        assert.equal(
          (yield* Effect.flip(lateLock.runRollback(true))).reason,
          "rollback-partially-applied",
        );
        assert.deepEqual(lateLock.mutations(), { opens: 1, rewinds: 1, restores: 1 });

        // 4. File-only rollback (zero provider rewinds) retries only on confirmed-unchanged lock and aborts otherwise.
        const fileOnlyFailId = ThreadId.make(`import:${providerInstanceId}:file-only-fail`);
        const fileOnlyFail = yield* setupImportedRollback(
          "file-only-fail",
          [originalImportCreationEventId(fileOnlyFailId)],
          {
            omitRun: true,
            restore: (_attempt, scopeId, checkpointId) =>
              Effect.fail(
                new CheckpointService.CheckpointRestoreError({
                  scopeId,
                  checkpointId,
                  workspaceUnchanged: false,
                  cause: new Error("simulated partial restore failure"),
                }),
              ),
          },
        );
        assert.equal(
          (yield* Effect.flip(fileOnlyFail.runRollback(true))).reason,
          "rollback-partially-applied",
        );
        assert.deepEqual(fileOnlyFail.mutations(), { opens: 1, rewinds: 0, restores: 1 });
        assert.equal(
          (yield* Effect.flip(fileOnlyFail.runRollback(true))).reason,
          "rollback-partially-applied",
        );
        assert.deepEqual(fileOnlyFail.mutations(), { opens: 1, rewinds: 0, restores: 1 });

        const fileOnlyLockId = ThreadId.make(`import:${providerInstanceId}:file-only-lock`);
        const fileOnlyLock = yield* setupImportedRollback(
          "file-only-lock",
          [originalImportCreationEventId(fileOnlyLockId)],
          {
            omitRun: true,
            restore: (attempt, scopeId, checkpointId) =>
              attempt === 1
                ? Effect.fail(
                    new CheckpointService.CheckpointRestoreError({
                      scopeId,
                      checkpointId,
                      workspaceUnchanged: true,
                      cause: new VcsProcessExitError({
                        operation: "GitVcsDriver.checkpoints.restoreCheckpoint",
                        command: "git",
                        cwd: "/synthetic-worktrees/import-file-only-lock",
                        exitCode: 128,
                        detail: GIT_INDEX_LOCKED_DETAIL,
                        failureKind: "command-failed",
                      }),
                    }),
                  )
                : Effect.void,
          },
        );
        const fileOnlyLockErr = yield* Effect.flip(fileOnlyLock.runRollback(true));
        assert.equal(fileOnlyLockErr.reason, "unexpected-failure");
        assert.equal(
          CheckpointRollbackService.rollbackFailureClientMessage(fileOnlyLockErr),
          GIT_INDEX_LOCKED_DETAIL,
        );
        yield* fileOnlyLock.runRollback(true);
        assert.deepEqual(fileOnlyLock.mutations(), { opens: 2, rewinds: 0, restores: 2 });
        assert.equal(
          (yield* store.getThread(fileOnlyLock.threadId)).rollbackCompletedRequestId,
          fileOnlyLock.requestId,
        );
      }),
  );

  it.effect(
    "aborts resumed rollbacks without restoring files or falsely completing when the active provider switched",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const providerInstanceId = ProviderInstanceId.make("codex");
        const switchedInstanceId = ProviderInstanceId.make("claude");

        const switchThreadProvider = (fixture: {
          readonly threadId: ThreadId;
          readonly threadPayload: {
            readonly [key: string]: unknown;
            readonly id: ThreadId;
            readonly projectId: ProjectId;
          };
          readonly now: DateTime.Utc;
        }) =>
          store.apply({
            id: EventId.make(`evt-switch:${fixture.threadId}`),
            type: "thread.provider-switched",
            threadId: fixture.threadId,
            providerInstanceId: switchedInstanceId,
            occurredAt: fixture.now,
            payload: {
              ...fixture.threadPayload,
              providerInstanceId: switchedInstanceId,
              modelSelection: { instanceId: switchedInstanceId, model: "claude-sonnet-4-6" },
            },
          } as OrchestrationV2DomainEvent);

        // 1. Resuming ready-to-commit after provider switch must abort without writing rollbackCompletedRequestId.
        const readySwitchId = ThreadId.make(`import:${providerInstanceId}:switch-ready-commit`);
        const readySwitch = yield* setupImportedRollback(
          "switch-ready-commit",
          [originalImportCreationEventId(readySwitchId)],
          { failWriteOnCalls: [1, 2, 3] },
        );
        assert.equal(
          (yield* Effect.flip(readySwitch.runRollback(true))).reason,
          "rollback-commit-failed",
        );
        assert.deepEqual(readySwitch.mutations(), { opens: 1, rewinds: 1, restores: 1 });
        yield* switchThreadProvider(readySwitch);

        assert.equal(
          (yield* Effect.flip(readySwitch.runRollback(true))).reason,
          "rollback-partially-applied",
        );
        assert.deepEqual(readySwitch.mutations(), { opens: 1, rewinds: 1, restores: 1 });
        assert.isUndefined(
          (yield* store.getThread(readySwitch.threadId)).rollbackCompletedRequestId,
        );
        assert.equal(
          (yield* store.getRun(readySwitch.threadId, readySwitch.runId))?.status,
          "completed",
        );

        // 2. Resuming provider-rewound after provider switch must abort BEFORE restoring files.
        const rewoundSwitchId = ThreadId.make(
          `import:${providerInstanceId}:switch-provider-rewound`,
        );
        const rewoundSwitch = yield* setupImportedRollback(
          "switch-provider-rewound",
          [originalImportCreationEventId(rewoundSwitchId)],
          {
            restore: (attempt, scopeId, checkpointId) =>
              attempt === 1
                ? Effect.fail(
                    new CheckpointService.CheckpointRestoreError({
                      scopeId,
                      checkpointId,
                      workspaceUnchanged: true,
                      cause: new VcsProcessExitError({
                        operation: "GitVcsDriver.checkpoints.restoreCheckpoint",
                        command: "git",
                        cwd: "/synthetic-worktrees/import-switch-provider-rewound",
                        exitCode: 128,
                        detail: GIT_INDEX_LOCKED_DETAIL,
                        failureKind: "command-failed",
                      }),
                    }),
                  )
                : Effect.void,
          },
        );
        assert.equal(
          (yield* Effect.flip(rewoundSwitch.runRollback(true))).reason,
          "rollback-commit-failed",
        );
        assert.deepEqual(rewoundSwitch.mutations(), { opens: 1, rewinds: 1, restores: 1 });
        yield* switchThreadProvider(rewoundSwitch);

        assert.equal(
          (yield* Effect.flip(rewoundSwitch.runRollback(true))).reason,
          "rollback-partially-applied",
        );
        // Must not issue a second file restore or mark rollbackCompletedRequestId.
        assert.deepEqual(rewoundSwitch.mutations(), { opens: 1, rewinds: 1, restores: 1 });
        assert.isUndefined(
          (yield* store.getThread(rewoundSwitch.threadId)).rollbackCompletedRequestId,
        );
        assert.equal(
          (yield* store.getRun(rewoundSwitch.threadId, rewoundSwitch.runId))?.status,
          "completed",
        );
      }),
  );

  it.effect(
    "treats previously attempted legacy rollback outbox rows as uncertain while executing unclaimed legacy rows normally",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const providerInstanceId = ProviderInstanceId.make("codex");
        // Earlier tests in this shared layer enqueue rows without claiming them via claimNext.
        yield* sql`DELETE FROM orchestration_v2_effect_outbox`;

        // 1. Legacy row already attempted before upgrade (e.g. crashed after committing rolled_back without rollbackCompletedRequestId).
        const attemptedId = ThreadId.make(`import:${providerInstanceId}:legacy-attempted`);
        const attempted = yield* setupImportedRollback(
          "legacy-attempted",
          [originalImportCreationEventId(attemptedId)],
          { legacyUnstamped: true, runStatus: "rolled_back" },
        );
        const firstClaim = Option.getOrUndefined(
          yield* outbox.claimNext({ workerId: "old-server" }),
        );
        assert.isDefined(firstClaim);
        assert.equal(firstClaim.id, attempted.effectId);
        yield* outbox.reconcileAfterProcessLoss;
        const secondClaim = Option.getOrUndefined(
          yield* outbox.claimNext({ workerId: "new-server" }),
        );
        assert.isDefined(secondClaim);
        assert.equal(secondClaim.attemptCount, 2);

        const err = yield* Effect.flip(
          attempted.runRollback(true, { attemptCount: secondClaim.attemptCount }),
        );
        assert.equal(err.reason, "rollback-partially-applied");
        assert.deepEqual(attempted.mutations(), { opens: 0, rewinds: 0, restores: 0 });
        assert.isTrue(yield* outbox.succeed({ effectId: secondClaim.id, workerId: "new-server" }));

        // 2. Unclaimed legacy row (first claim, attemptCount === 1) executes normally and commits.
        const unclaimedId = ThreadId.make(`import:${providerInstanceId}:legacy-unclaimed`);
        const unclaimed = yield* setupImportedRollback(
          "legacy-unclaimed",
          [originalImportCreationEventId(unclaimedId)],
          { legacyUnstamped: true },
        );
        const claim = Option.getOrUndefined(yield* outbox.claimNext({ workerId: "new-server" }));
        assert.isDefined(claim);
        assert.equal(claim.id, unclaimed.effectId);
        assert.equal(claim.attemptCount, 1);

        yield* unclaimed.runRollback(true, { attemptCount: claim.attemptCount });
        assert.deepEqual(unclaimed.mutations(), { opens: 1, rewinds: 1, restores: 1 });
        assert.equal(
          (yield* store.getThread(unclaimed.threadId)).rollbackCompletedRequestId,
          unclaimed.requestId,
        );
        assert.isTrue(yield* outbox.succeed({ effectId: claim.id, workerId: "new-server" }));
      }),
  );

  it.effect(
    "does not repeat provider rewind after an ambiguous provider error while keeping pre-invocation failures retryable",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const providerInstanceId = ProviderInstanceId.make("codex");
        const driver = ProviderDriverKind.make("codex");

        // 1. Failure inside session.rollbackThread leaves mutating-provider/aborted-after-mutation and never rewinds twice.
        const ambiguousId = ThreadId.make(`import:${providerInstanceId}:ambiguous-provider-err`);
        const ambiguous = yield* setupImportedRollback(
          "ambiguous-provider-err",
          [originalImportCreationEventId(ambiguousId)],
          {
            rollbackThread: () =>
              Effect.fail(
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver,
                  detail: "Post-fork session update failed after remote mutation.",
                }),
              ),
          },
        );
        const firstErr = yield* Effect.flip(ambiguous.runRollback(true));
        assert.equal(firstErr.reason, "rollback-partially-applied");
        assert.equal(
          CheckpointRollbackService.rollbackFailureClientMessage(firstErr),
          CheckpointRollbackService.PARTIAL_ROLLBACK_RECORDING_FAILED_MESSAGE,
        );
        assert.deepEqual(ambiguous.mutations(), { opens: 1, rewinds: 1, restores: 0 });
        const replayErr = yield* Effect.flip(ambiguous.runRollback(true));
        assert.equal(replayErr.reason, "rollback-partially-applied");
        assert.deepEqual(ambiguous.mutations(), { opens: 1, rewinds: 1, restores: 0 });

        // 2. Failure before session.rollbackThread (e.g. session open) stays retryable and succeeds on retry.
        const preflightId = ThreadId.make(`import:${providerInstanceId}:preflight-open-err`);
        const preflight = yield* setupImportedRollback(
          "preflight-open-err",
          [originalImportCreationEventId(preflightId)],
          {
            openSession: (attempt) =>
              attempt === 1
                ? Effect.fail(
                    new ProviderWorkspaceMissingError({
                      threadId: preflightId,
                      cwd: "/synthetic-worktrees/import-preflight-open-err",
                    }),
                  )
                : Effect.void,
          },
        );
        const openErr = yield* Effect.flip(preflight.runRollback(true));
        assert.equal(openErr.reason, "unexpected-failure");
        assert.deepEqual(preflight.mutations(), { opens: 1, rewinds: 0, restores: 0 });
        yield* preflight.runRollback(true);
        assert.deepEqual(preflight.mutations(), { opens: 2, rewinds: 1, restores: 1 });
        assert.equal(
          (yield* store.getThread(preflight.threadId)).rollbackCompletedRequestId,
          preflight.requestId,
        );
      }),
  );

  it.effect(
    "preserves rollback-commit-failed when resumed projection or progress reads fail after provider rewind",
    () =>
      Effect.gen(function* () {
        const providerInstanceId = ProviderInstanceId.make("codex");
        const driver = ProviderDriverKind.make("codex");
        const rewoundThreadId = ThreadId.make(`import:${providerInstanceId}:resumed-read-fail`);
        const snapshotProviderThread = {
          id: ProviderThreadId.make("pt:resumed-read-fail"),
          driver,
          providerInstanceId,
          providerSessionId: ProviderSessionId.make("ps:resumed-read-fail"),
          appThreadId: rewoundThreadId,
          ownerNodeId: null,
          nativeThreadRef: {
            driver,
            nativeId: "rewound:resumed-read-fail:1",
            strength: "strong" as const,
          },
          nativeConversationHeadRef: null,
          status: "idle" as const,
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: yield* DateTime.now,
          updatedAt: yield* DateTime.now,
        };
        const claimedProgress: EffectOutbox.RollbackProgressV2 = {
          stage: "provider-rewound",
          verifiedCreation: null,
          snapshotProviderThread,
          unrestorableLabels: [],
        };
        const resumedReadFail = yield* setupImportedRollback(
          "resumed-read-fail",
          [originalImportCreationEventId(rewoundThreadId)],
          {
            initialProgress: claimedProgress,
            // Exhaust getCheckpointRollbackContext retries on both resumed attempts and fail outbox reload on attempt 2.
            failGetContextOnCalls: [1, 2, 3, 4, 5, 6],
            failGetProgressOnCalls: [2],
          },
        );

        const err1 = yield* Effect.flip(resumedReadFail.runRollback(true));
        assert.equal(err1.reason, "rollback-commit-failed");
        assert.equal(
          CheckpointRollbackService.rollbackFailureClientMessage(err1),
          CheckpointRollbackService.PARTIAL_ROLLBACK_RECORDING_FAILED_MESSAGE,
        );
        assert.deepEqual(resumedReadFail.mutations(), { opens: 0, rewinds: 0, restores: 0 });

        // Even when reloading progress from the outbox fails, claimedProgress preserves rollback-commit-failed.
        const err2 = yield* Effect.flip(
          resumedReadFail.runRollback(true, { attemptCount: 2, claimedProgress }),
        );
        assert.equal(err2.reason, "rollback-commit-failed");
        assert.equal(
          CheckpointRollbackService.rollbackFailureClientMessage(err2),
          CheckpointRollbackService.PARTIAL_ROLLBACK_RECORDING_FAILED_MESSAGE,
        );
        assert.deepEqual(resumedReadFail.mutations(), { opens: 0, rewinds: 0, restores: 0 });
      }),
  );

  it.effect(
    "refuses rollback execution and persisted resume while an active run is in progress",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const providerInstanceId = ProviderInstanceId.make("codex");
        const driver = ProviderDriverKind.make("codex");

        const seedActiveRun = (
          threadId: ThreadId,
          providerThreadId: ProviderThreadId,
          status: "preparing" | "starting" | "running" | "waiting",
        ) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const activeRunId = RunId.make(`run:${threadId}:active-${status}`);
            yield* store.apply({
              id: EventId.make(`event:${threadId}:active-${status}`),
              type: "run.created",
              threadId,
              runId: activeRunId,
              providerInstanceId,
              occurredAt: now,
              payload: {
                id: activeRunId,
                threadId,
                ordinal: 2,
                providerInstanceId,
                modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
                providerThreadId,
                userMessageId: MessageId.make(`msg:${threadId}:active-${status}`),
                rootNodeId: NodeId.make(`node:${threadId}:active-${status}`),
                activeAttemptId: RunAttemptId.make(`attempt:${threadId}:active-${status}`),
                status,
                requestedAt: now,
                startedAt: status === "preparing" ? null : now,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            });
          });

        // 1. Pending rollback refused before opening session or restoring files when a run is active.
        const freshId = ThreadId.make(`import:${providerInstanceId}:active-run-fresh`);
        const fresh = yield* setupImportedRollback("active-run-fresh", [
          originalImportCreationEventId(freshId),
        ]);
        yield* seedActiveRun(fresh.threadId, fresh.providerThreadId, "running");
        const freshErr = yield* Effect.flip(fresh.runRollback(true));
        assert.equal(freshErr.reason, "active-run-in-progress");
        assert.equal(
          CheckpointRollbackService.rollbackFailureClientMessage(freshErr),
          CheckpointRollbackService.ACTIVE_RUN_ROLLBACK_MESSAGE,
        );
        assert.deepEqual(fresh.mutations(), { opens: 0, rewinds: 0, restores: 0 });
        assert.isUndefined((yield* store.getThread(fresh.threadId)).rollbackCompletedRequestId);

        // 2. Resuming from provider-rewound refuses to restore files or commit while a run is active.
        const rewoundId = ThreadId.make(`import:${providerInstanceId}:active-run-rewound`);
        const snapshotThread = (id: ThreadId, providerThreadId: ProviderThreadId) => ({
          id: providerThreadId,
          driver,
          providerInstanceId,
          providerSessionId: ProviderSessionId.make(`ps:${id}`),
          appThreadId: id,
          ownerNodeId: null,
          nativeThreadRef: { driver, nativeId: `rewound:${id}`, strength: "strong" as const },
          nativeConversationHeadRef: null,
          status: "idle" as const,
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
          updatedAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
        });
        const rewound = yield* setupImportedRollback(
          "active-run-rewound",
          [originalImportCreationEventId(rewoundId)],
          {
            initialProgress: {
              stage: "provider-rewound",
              verifiedCreation: null,
              snapshotProviderThread: snapshotThread(
                rewoundId,
                ProviderThreadId.make("pt:active-run-rewound"),
              ),
              unrestorableLabels: [],
            },
          },
        );
        yield* seedActiveRun(rewound.threadId, rewound.providerThreadId, "starting");
        const rewoundErr = yield* Effect.flip(rewound.runRollback(true));
        assert.equal(rewoundErr.reason, "rollback-partially-applied");
        assert.deepEqual(rewound.mutations(), { opens: 0, rewinds: 0, restores: 0 });
        assert.isUndefined((yield* store.getThread(rewound.threadId)).rollbackCompletedRequestId);

        // 3. Resuming from ready-to-commit refuses to commit while a run is active.
        const commitId = ThreadId.make(`import:${providerInstanceId}:active-run-commit`);
        const readyCommit = yield* setupImportedRollback(
          "active-run-commit",
          [originalImportCreationEventId(commitId)],
          {
            initialProgress: {
              stage: "ready-to-commit",
              verifiedCreation: null,
              mutatedExternalState: true,
              snapshotProviderThread: snapshotThread(
                commitId,
                ProviderThreadId.make("pt:active-run-commit"),
              ),
              unrestorableLabels: [],
            },
          },
        );
        yield* seedActiveRun(readyCommit.threadId, readyCommit.providerThreadId, "preparing");
        const commitErr = yield* Effect.flip(readyCommit.runRollback(true));
        assert.equal(commitErr.reason, "rollback-partially-applied");
        assert.deepEqual(readyCommit.mutations(), { opens: 0, rewinds: 0, restores: 0 });
        assert.isUndefined(
          (yield* store.getThread(readyCommit.threadId)).rollbackCompletedRequestId,
        );
      }),
  );

  it.effect(
    "revalidates imported-history creation identity before resuming file restoration after an index-lock retry",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const providerInstanceId = ProviderInstanceId.make("codex");

        // 1. Creation history becomes ambiguous (verifier returns null) before resuming provider-rewound.
        const ambiguousId = ThreadId.make(
          `import:${providerInstanceId}:resume-ambiguous-after-lock`,
        );
        const ambiguous = yield* setupImportedRollback(
          "resume-ambiguous-after-lock",
          [originalImportCreationEventId(ambiguousId)],
          {
            restore: (attempt, scopeId, checkpointId) =>
              attempt === 1
                ? Effect.fail(
                    new CheckpointService.CheckpointRestoreError({
                      scopeId,
                      checkpointId,
                      workspaceUnchanged: true,
                      cause: new VcsProcessExitError({
                        operation: "GitVcsDriver.checkpoints.restoreCheckpoint",
                        command: "git",
                        cwd: "/synthetic-worktrees/import-resume-ambiguous-after-lock",
                        exitCode: 128,
                        detail: GIT_INDEX_LOCKED_DETAIL,
                        failureKind: "command-failed",
                      }),
                    }),
                  )
                : Effect.void,
          },
        );
        const lockErr = yield* Effect.flip(ambiguous.runRollback(true));
        assert.equal(lockErr.reason, "rollback-commit-failed");
        assert.deepEqual(ambiguous.mutations(), { opens: 1, rewinds: 1, restores: 1 });

        // Insert an unverified creation event so imported-history verification now returns null.
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO orchestration_events (
            event_id, application_event_version, aggregate_kind, stream_id, stream_version,
            event_type, occurred_at, command_id, causation_event_id, correlation_id,
            actor_kind, payload_json, metadata_json
          )
          VALUES (
            'evt-unverified-reimport-before-resume',
            2, 'thread', ${ambiguous.threadId}, 99,
            'thread.created', ${nowIso}, NULL, NULL, NULL,
            'system', ${ambiguous.createdPayloadJson}, '{}'
          )
        `;
        const verifiedNow = yield* store.verifyImportedThreadRollbackHistory({
          threadId: ambiguous.threadId,
          historyOrigin: "v1_import",
          requestId: ambiguous.requestId,
        });
        assert.isNull(verifiedNow);

        // Resuming from provider-rewound must abort BEFORE invoking file restoration again.
        const resumeErr = yield* Effect.flip(ambiguous.runRollback(true));
        assert.equal(resumeErr.reason, "rollback-partially-applied");
        assert.deepEqual(ambiguous.mutations(), { opens: 1, rewinds: 1, restores: 1 });
        assert.isUndefined((yield* store.getThread(ambiguous.threadId)).rollbackCompletedRequestId);
        assert.equal(
          (yield* store.getRun(ambiguous.threadId, ambiguous.runId))?.status,
          "completed",
        );

        // Subsequent replays stay aborted without invoking file restoration.
        const replayErr = yield* Effect.flip(ambiguous.runRollback(true));
        assert.equal(replayErr.reason, "rollback-partially-applied");
        assert.deepEqual(ambiguous.mutations(), { opens: 1, rewinds: 1, restores: 1 });
      }),
  );
});

it.live(
  "captures complete recovery snapshots before provider rewind (failing closed on 0o000 files and escaping .gitmodules with 0 provider calls) and cleans up prepared recovery refs on provider failure",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        vcsProcess.run({ operation: "test.git", command: "git", cwd, args });

      const parentDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rb-precap-" });
      const repo = path.join(parentDir, "repo");
      const sibling = path.join(parentDir, "sibling");
      yield* fileSystem.makeDirectory(repo, { recursive: true });
      yield* git(repo, ["init", "-b", "main"]);
      yield* git(repo, ["config", "user.email", "test@example.com"]);
      yield* git(repo, ["config", "user.name", "Test"]);
      yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "v0\n");
      yield* git(repo, ["add", "."]);
      yield* git(repo, ["commit", "-m", "initial"]);

      // Sibling worktree with unsaved edits and untracked files to confirm containment.
      yield* git(repo, ["worktree", "add", "-b", "sibling-branch", sibling, "HEAD"]);
      yield* fileSystem.writeFileString(path.join(sibling, "file.txt"), "sibling-unsaved\n");
      yield* fileSystem.writeFileString(path.join(sibling, "extra.txt"), "sibling-untracked\n");

      const listRecoveryRefs = () =>
        git(repo, ["for-each-ref", "--format=%(refname)", "refs/t3/orchestration-v2/"]).pipe(
          Effect.map((result) =>
            result.stdout
              .split("\n")
              .filter(
                (line) =>
                  line.includes("/pre-rewind-attempts/") ||
                  line.includes("/pre-rewind-index-attempts/"),
              ),
          ),
        );

      const sqliteLayer = SqlitePersistence.layerMemory.pipe(
        Layer.provideMerge(NodeServices.layer),
      );
      const projectionStoreLayer = ProjectionStore.layer.pipe(
        Layer.provide(Layer.mergeAll(sqliteLayer, NodeCrypto.layerDigest)),
        Layer.provideMerge(NodeServices.layer),
      );
      const outboxLayer = EffectOutbox.layer.pipe(Layer.provide(sqliteLayer));
      const eventSinkLayer = Layer.unwrap(
        Effect.gen(function* () {
          const store = yield* ProjectionStore.ProjectionStoreV2;
          return Layer.mock(EventSink.EventSinkV2)({
            write: ({ events }) =>
              Effect.forEach(events, (event) => store.apply(event)).pipe(
                Effect.orDie,
                Effect.as(
                  events.map((event, index) => ({
                    sequence: index + 1,
                    commandId: null,
                    event,
                  })),
                ),
              ),
          });
        }),
      ).pipe(Layer.provide(projectionStoreLayer));
      const checkpointStoreLayer = CheckpointStore.layer.pipe(
        Layer.provide(
          VcsDriverRegistry.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(VcsProcess.VcsProcess, vcsProcess),
                ServerConfig.ServerConfig.layerTest(repo, { prefix: "t3-rb-precap-cfg-" }),
              ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
            ),
          ),
        ),
      );
      const realCheckpointServiceLayer = CheckpointService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            checkpointStoreLayer,
            IdAllocator.layer,
            Layer.mock(WorkspaceFolders.WorkspaceFolders)({
              forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
              submodules: () => Effect.succeed([]),
            }),
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );

      let providerRollbackCalls = 0;
      let failProviderRollback = false;
      const driver = ProviderDriverKind.make("codex");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const threadId = ThreadId.make("thread:real-precap");
      const providerThreadId = ProviderThreadId.make("pt:real-precap");
      const providerSessionId = ProviderSessionId.make("ps:real-precap");
      const projectId = ProjectId.make("project:real-precap");
      const scopeId = CheckpointScopeId.make("scope:real-precap");
      const checkpoint0Id = CheckpointId.make("cp:real-precap:0");
      const checkpoint1Id = CheckpointId.make("cp:real-precap:1");
      const run1Id = RunId.make("run:real-precap:1");
      const node1Id = NodeId.make("node:real-precap:1");
      const attempt1Id = RunAttemptId.make("attempt:real-precap:1");
      const providerTurn1Id = ProviderTurnId.make("turn:real-precap:1");
      const targetRef = CheckpointRef.make("refs/t3/checkpoints/real-precap/0");
      const now = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");

      const serviceLayer = CheckpointRollbackService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            ThreadCommandExecutor.layer,
            sqliteLayer,
            projectionStoreLayer,
            outboxLayer,
            eventSinkLayer,
            realCheckpointServiceLayer,
            IdAllocator.layer,
            layerNoTaskFolders,
            Layer.mock(ServerConfig.ServerConfig)({ worktreesDir: parentDir } as never),
            ServerSettings.layerTest(),
            Layer.mock(GitWorkflow.GitWorkflowService)({}),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeedSome({ workspaceRoot: repo } as never),
            }),
            Layer.mock(RuntimePolicy.RuntimePolicyV2)({
              resolve: () => Effect.succeed({} as never),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              open: () =>
                Effect.succeed({
                  rollbackThread: (
                    rollbackInput: Parameters<
                      ProviderAdapter.ProviderAdapterV2SessionRuntime["rollbackThread"]
                    >[0],
                  ) => {
                    providerRollbackCalls += 1;
                    if (failProviderRollback) {
                      return Effect.fail(
                        new ProviderAdapter.ProviderAdapterProtocolError({
                          driver,
                          detail: "simulated provider rollback failure",
                        }),
                      );
                    }
                    return Effect.succeed({
                      providerThread: {
                        ...rollbackInput.providerThread,
                        nativeThreadRef: {
                          driver,
                          nativeId: `rewound:real-precap:${providerRollbackCalls}`,
                          strength: "strong" as const,
                        },
                      },
                    });
                  },
                } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const rollbackService = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;

        // Capture real Git baseline checkpoint 0.
        yield* checkpointStore.captureCheckpoint({
          cwd: repo,
          checkpointRef: targetRef,
          strictSubmodules: true,
        });
        yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "edited-v1\n");

        const seedEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            id: EventId.make("evt:real-precap:thread"),
            type: "thread.created",
            threadId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: threadId,
              createdBy: "user",
              creationSource: "web",
              projectId,
              title: "Real pre-capture test",
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: "main",
              worktreePath: repo,
              activeProviderThreadId: providerThreadId,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          },
          {
            id: EventId.make("evt:real-precap:pt"),
            type: "provider-thread.updated",
            threadId,
            driver,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: providerThreadId,
              driver,
              providerInstanceId,
              providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "native:real-precap", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("evt:real-precap:run"),
            type: "run.created",
            threadId,
            runId: run1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: run1Id,
              threadId,
              ordinal: 1,
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
              providerThreadId,
              userMessageId: MessageId.make("msg:real-precap:1"),
              rootNodeId: node1Id,
              activeAttemptId: attempt1Id,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: checkpoint1Id,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make("evt:real-precap:node"),
            type: "node.updated",
            threadId,
            runId: run1Id,
            nodeId: node1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: node1Id,
              threadId,
              runId: run1Id,
              parentNodeId: null,
              rootNodeId: node1Id,
              kind: "root_turn",
              status: "completed",
              countsForRun: true,
              providerThreadId,
              providerTurnId: providerTurn1Id,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: scopeId,
              startedAt: now,
              completedAt: now,
            },
          },
          {
            id: EventId.make("evt:real-precap:attempt"),
            type: "run-attempt.created",
            threadId,
            runId: run1Id,
            nodeId: node1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: attempt1Id,
              runId: run1Id,
              attemptOrdinal: 1,
              rootNodeId: node1Id,
              providerInstanceId,
              providerThreadId,
              providerTurnId: providerTurn1Id,
              reason: "initial",
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          },
          {
            id: EventId.make("evt:real-precap:turn"),
            type: "provider-turn.updated",
            threadId,
            runId: run1Id,
            nodeId: node1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: providerTurn1Id,
              providerThreadId,
              nodeId: node1Id,
              runAttemptId: attempt1Id,
              nativeTurnRef: { driver, nativeId: "native-turn:1", strength: "strong" },
              ordinal: 1,
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          },
          {
            id: EventId.make("evt:real-precap:scope"),
            type: "checkpoint-scope.created",
            threadId,
            runId: run1Id,
            nodeId: node1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: scopeId,
              threadId,
              runId: run1Id,
              nodeId: node1Id,
              parentScopeId: null,
              providerThreadId,
              kind: "root_run",
              ordinalWithinParent: 0,
              advancesAppRunCount: true,
              cwd: repo,
              createdAt: now,
            },
          },
          {
            id: EventId.make("evt:real-precap:cp0"),
            type: "checkpoint.captured",
            threadId,
            nodeId: node1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: checkpoint0Id,
              threadId,
              scopeId,
              runId: null,
              nodeId: node1Id,
              parentCheckpointId: null,
              ordinalWithinScope: 0,
              appRunOrdinal: null,
              ref: targetRef,
              status: "ready",
              files: [],
              capturedAt: now,
            },
          },
          {
            id: EventId.make("evt:real-precap:cp1"),
            type: "checkpoint.captured",
            threadId,
            runId: run1Id,
            nodeId: node1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: checkpoint1Id,
              threadId,
              scopeId,
              runId: run1Id,
              nodeId: node1Id,
              parentCheckpointId: checkpoint0Id,
              ordinalWithinScope: 1,
              appRunOrdinal: 1,
              ref: CheckpointRef.make("refs/t3/checkpoints/real-precap/1"),
              status: "ready",
              files: [],
              capturedAt: now,
            },
          },
        ];
        for (const event of seedEvents) {
          yield* store.apply(event);
        }

        // 1. Unreadable `0o000` untracked file fails rollback BEFORE invoking provider rollback
        //    (0 provider rollback calls, no `rollback-partially-applied`, no dangling recovery refs).
        const unreadablePath = path.join(repo, "unreadable-secret.txt");
        yield* fileSystem.writeFileString(unreadablePath, "keep-me\n");
        yield* fileSystem.chmod(unreadablePath, 0o000);
        const unreadableErr = yield* rollbackService
          .execute({
            threadId,
            providerThreadId,
            checkpointId: checkpoint0Id,
            scopeId,
            restoreFiles: true,
            requestId: CommandId.make("cmd:real-precap:unreadable"),
          })
          .pipe(
            Effect.flip,
            Effect.ensuring(fileSystem.chmod(unreadablePath, 0o644).pipe(Effect.ignore)),
          );
        assert.equal(unreadableErr.reason, "unexpected-failure");
        assert.notEqual(unreadableErr.reason, "rollback-partially-applied");
        assert.equal(providerRollbackCalls, 0);
        assert.equal(yield* fileSystem.readFileString(unreadablePath), "keep-me\n");
        assert.equal(yield* fileSystem.readFileString(path.join(repo, "file.txt")), "edited-v1\n");
        assert.deepEqual(yield* listRecoveryRefs(), []);
        yield* fileSystem.remove(unreadablePath);

        // 2. Escaping `.gitmodules` (`path = ../sibling`) fails BEFORE invoking provider rollback
        //    and leaves the sibling worktree completely untouched.
        const gitmodulesPath = path.join(repo, ".gitmodules");
        yield* fileSystem.writeFileString(
          gitmodulesPath,
          '[submodule "escape"]\n\tpath = ../sibling\n\turl = https://example.com/escape.git\n',
        );
        const escapeErr = yield* rollbackService
          .execute({
            threadId,
            providerThreadId,
            checkpointId: checkpoint0Id,
            scopeId,
            restoreFiles: true,
            requestId: CommandId.make("cmd:real-precap:escape"),
          })
          .pipe(Effect.flip);
        assert.equal(escapeErr.reason, "unexpected-failure");
        assert.equal(providerRollbackCalls, 0);
        assert.equal(
          yield* fileSystem.readFileString(path.join(sibling, "file.txt")),
          "sibling-unsaved\n",
        );
        assert.equal(
          yield* fileSystem.readFileString(path.join(sibling, "extra.txt")),
          "sibling-untracked\n",
        );
        assert.deepEqual(yield* listRecoveryRefs(), []);
        yield* fileSystem.remove(gitmodulesPath);

        // 2b. Staged-only `.gitmodules` (`path = ../sibling`, removed from worktree) also fails
        //     BEFORE invoking provider rollback and leaves sibling untouched.
        yield* fileSystem.writeFileString(
          gitmodulesPath,
          '[submodule "staged-escape"]\n\tpath = ../sibling\n\turl = https://example.com/escape.git\n',
        );
        yield* git(repo, ["add", ".gitmodules"]);
        yield* fileSystem.remove(gitmodulesPath);
        const stagedEscapeErr = yield* rollbackService
          .execute({
            threadId,
            providerThreadId,
            checkpointId: checkpoint0Id,
            scopeId,
            restoreFiles: true,
            requestId: CommandId.make("cmd:real-precap:staged-escape"),
          })
          .pipe(Effect.flip);
        assert.equal(stagedEscapeErr.reason, "unexpected-failure");
        assert.equal(providerRollbackCalls, 0);
        assert.deepEqual(yield* listRecoveryRefs(), []);
        yield* git(repo, ["rm", "--cached", ".gitmodules"]);

        // 3. When provider rollback fails after recovery snapshots are prepared, unused prepared
        //    recovery refs are cleaned up cleanly.
        failProviderRollback = true;
        const providerErr = yield* rollbackService
          .execute({
            threadId,
            providerThreadId,
            checkpointId: checkpoint0Id,
            scopeId,
            restoreFiles: true,
            requestId: CommandId.make("cmd:real-precap:provider-fail"),
          })
          .pipe(Effect.flip);
        failProviderRollback = false;
        assert.equal(providerErr.reason, "rollback-partially-applied");
        assert.equal(providerRollbackCalls, 1);
        assert.deepEqual(yield* listRecoveryRefs(), []);

        // 4. Clean rollback succeeds using the prepared recovery snapshots and deletes recovery refs.
        yield* rollbackService.execute({
          threadId,
          providerThreadId,
          checkpointId: checkpoint0Id,
          scopeId,
          restoreFiles: true,
          requestId: CommandId.make("cmd:real-precap:success"),
        });
        assert.equal(providerRollbackCalls, 2);
        assert.equal(yield* fileSystem.readFileString(path.join(repo, "file.txt")), "v0\n");
        assert.deepEqual(yield* listRecoveryRefs(), []);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            serviceLayer,
            projectionStoreLayer,
            checkpointStoreLayer,
            IdAllocator.layer,
            NodeServices.layer,
          ),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          VcsProcess.layer.pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    ),
);

it.live(
  "blocks regular .git redirects and target-tree symlink submodules before provider rewind, and preserves files created during provider rewind on multi-repo compensation",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        vcsProcess.run({ operation: "test.git", command: "git", cwd, args });

      const parentDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-rb-rewind-gap-" });
      const repoA = path.join(parentDir, "repo-a");
      const repoB = path.join(parentDir, "repo-b");
      const subSrc = path.join(parentDir, "sub-src");
      const sibling = path.join(parentDir, "sibling");
      const outside = path.join(parentDir, "outside");
      yield* fileSystem.makeDirectory(outside, { recursive: true });

      const initRepo = Effect.fn("initRollbackGapRepo")(function* (cwd: string, file: string) {
        yield* fileSystem.makeDirectory(cwd, { recursive: true });
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["config", "user.email", "test@example.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(cwd, file), "v0\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "initial"]);
      });

      yield* initRepo(subSrc, "sub.txt");
      yield* initRepo(repoA, "a.txt");
      yield* initRepo(repoB, "b.txt");
      yield* initRepo(sibling, "sib.txt");

      // Sibling staged-only edit that must never be touched.
      yield* fileSystem.writeFileString(path.join(sibling, "staged-only.txt"), "sib-staged\n");
      yield* git(sibling, ["add", "staged-only.txt"]);
      yield* fileSystem.remove(path.join(sibling, "staged-only.txt"));

      yield* git(repoA, ["-c", "protocol.file.allow=always", "submodule", "add", subSrc, "sub"]);
      yield* git(repoA, ["commit", "-m", "add submodule"]);

      const listRecoveryRefs = (cwd: string) =>
        git(cwd, ["for-each-ref", "--format=%(refname)", "refs/t3/orchestration-v2/"]).pipe(
          Effect.map((result) =>
            result.stdout
              .split("\n")
              .filter(
                (line) =>
                  line.includes("/pre-rewind-attempts/") ||
                  line.includes("/pre-rewind-index-attempts/"),
              ),
          ),
        );

      const sqliteLayer = SqlitePersistence.layerMemory.pipe(
        Layer.provideMerge(NodeServices.layer),
      );
      const projectionStoreLayer = ProjectionStore.layer.pipe(
        Layer.provide(Layer.mergeAll(sqliteLayer, NodeCrypto.layerDigest)),
        Layer.provideMerge(NodeServices.layer),
      );
      const outboxLayer = EffectOutbox.layer.pipe(Layer.provide(sqliteLayer));
      const eventSinkLayer = Layer.unwrap(
        Effect.gen(function* () {
          const store = yield* ProjectionStore.ProjectionStoreV2;
          return Layer.mock(EventSink.EventSinkV2)({
            write: ({ events }) =>
              Effect.forEach(events, (event) => store.apply(event)).pipe(
                Effect.orDie,
                Effect.as(
                  events.map((event, index) => ({
                    sequence: index + 1,
                    commandId: null,
                    event,
                  })),
                ),
              ),
          });
        }),
      ).pipe(Layer.provide(projectionStoreLayer));
      const checkpointStoreLayer = CheckpointStore.layer.pipe(
        Layer.provide(
          VcsDriverRegistry.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(VcsProcess.VcsProcess, vcsProcess),
                ServerConfig.ServerConfig.layerTest(repoA, { prefix: "t3-rb-gap-cfg-" }),
              ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
            ),
          ),
        ),
      );
      const realCheckpointServiceLayer = CheckpointService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            checkpointStoreLayer,
            IdAllocator.layer,
            Layer.mock(WorkspaceFolders.WorkspaceFolders)({
              forThread: () =>
                Effect.succeed({
                  folders: [
                    {
                      name: "repo-b",
                      path: repoB,
                      repositoryPath: repoB,
                      isGitRepository: true,
                    },
                  ],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );

      let providerRollbackCalls = 0;
      let onDuringProviderRollback: (() => Effect.Effect<void>) | undefined;
      const driver = ProviderDriverKind.make("codex");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const threadId = ThreadId.make("thread:rb-gap");
      const providerThreadId = ProviderThreadId.make("pt:rb-gap");
      const providerSessionId = ProviderSessionId.make("ps:rb-gap");
      const projectId = ProjectId.make("project:rb-gap");
      const scopeAId = CheckpointScopeId.make("scope:rb-gap:a");
      const cpA0Id = CheckpointId.make("cp:rb-gap:a:0");
      const cpA1Id = CheckpointId.make("cp:rb-gap:a:1");
      const cpB0Id = CheckpointId.make("cp:rb-gap:b:0");
      const cpASymlinkId = CheckpointId.make("cp:rb-gap:a:symlink");
      const run1Id = RunId.make("run:rb-gap:1");
      const node1Id = NodeId.make("node:rb-gap:1");
      const attempt1Id = RunAttemptId.make("attempt:rb-gap:1");
      const providerTurn1Id = ProviderTurnId.make("turn:rb-gap:1");
      const targetRefA = CheckpointRef.make("refs/t3/checkpoints/rb-gap/a/0");
      const targetRefB = CheckpointRef.make("refs/t3/checkpoints/rb-gap/b/0");
      const targetRefASymlink = CheckpointRef.make("refs/t3/checkpoints/rb-gap/a/symlink");
      const now = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");

      const serviceLayer = CheckpointRollbackService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            ThreadCommandExecutor.layer,
            sqliteLayer,
            projectionStoreLayer,
            outboxLayer,
            eventSinkLayer,
            realCheckpointServiceLayer,
            IdAllocator.layer,
            Layer.mock(TaskFolders.TaskFolders)({
              find: () =>
                Effect.succeed({
                  repositories: [
                    {
                      name: "repo-b",
                      repositoryPath: repoB,
                      worktreePath: repoB,
                    },
                  ],
                } as never),
              restore: () => Effect.void,
            }),
            Layer.mock(ServerConfig.ServerConfig)({ worktreesDir: parentDir } as never),
            ServerSettings.layerTest(),
            Layer.mock(GitWorkflow.GitWorkflowService)({}),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeedSome({ workspaceRoot: repoA } as never),
            }),
            Layer.mock(RuntimePolicy.RuntimePolicyV2)({
              resolve: () => Effect.succeed({} as never),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              checkCompatible: () => Effect.void,
              open: () =>
                Effect.succeed({
                  rollbackThread: (
                    rollbackInput: Parameters<
                      ProviderAdapter.ProviderAdapterV2SessionRuntime["rollbackThread"]
                    >[0],
                  ) =>
                    Effect.gen(function* () {
                      providerRollbackCalls += 1;
                      if (onDuringProviderRollback !== undefined) {
                        yield* onDuringProviderRollback();
                      }
                      return {
                        providerThread: {
                          ...rollbackInput.providerThread,
                          nativeThreadRef: {
                            driver,
                            nativeId: `rewound:rb-gap:${providerRollbackCalls}`,
                            strength: "strong" as const,
                          },
                        },
                      };
                    }),
                } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const checkpointStore = yield* CheckpointStore.CheckpointStore;
        const rollbackService = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const scopeBId = yield* idAllocator.allocate.checkpointScope({
          threadId,
          name: `repository:${repoB}`,
        });

        // Capture a target checkpoint containing symlink `linked -> ../outside` + `path = linked/missing`.
        const originalGitmodules = yield* fileSystem.readFileString(
          path.join(repoA, ".gitmodules"),
        );
        yield* fileSystem.symlink("../outside", path.join(repoA, "linked"));
        yield* fileSystem.writeFileString(
          path.join(repoA, ".gitmodules"),
          `${originalGitmodules}\n[submodule "bad"]\n\tpath = linked/missing\n\turl = https://example.com/bad.git\n`,
        );
        yield* checkpointStore.captureCheckpoint({
          cwd: repoA,
          checkpointRef: targetRefASymlink,
        });
        yield* fileSystem.remove(path.join(repoA, "linked"));
        yield* fileSystem.writeFileString(path.join(repoA, ".gitmodules"), originalGitmodules);

        // Capture clean baseline checkpoints for Repo A and Repo B.
        yield* checkpointStore.captureCheckpoint({
          cwd: repoA,
          checkpointRef: targetRefA,
          strictSubmodules: true,
        });
        yield* checkpointStore.captureCheckpoint({
          cwd: repoB,
          checkpointRef: targetRefB,
          strictSubmodules: true,
        });
        yield* fileSystem.writeFileString(path.join(repoA, "a.txt"), "edited-a\n");

        const seedEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            id: EventId.make("evt:rb-gap:thread"),
            type: "thread.created",
            threadId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: threadId,
              createdBy: "user",
              creationSource: "web",
              projectId,
              title: "Rollback gap safety",
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: "main",
              worktreePath: repoA,
              activeProviderThreadId: providerThreadId,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          },
          {
            id: EventId.make("evt:rb-gap:pt"),
            type: "provider-thread.updated",
            threadId,
            driver,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: providerThreadId,
              driver,
              providerInstanceId,
              providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "native:rb-gap", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("evt:rb-gap:run"),
            type: "run.created",
            threadId,
            runId: run1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: run1Id,
              threadId,
              ordinal: 1,
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
              providerThreadId,
              userMessageId: MessageId.make("msg:rb-gap:1"),
              rootNodeId: node1Id,
              activeAttemptId: attempt1Id,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: cpA1Id,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make("evt:rb-gap:node"),
            type: "node.updated",
            threadId,
            runId: run1Id,
            nodeId: node1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: node1Id,
              threadId,
              runId: run1Id,
              parentNodeId: null,
              rootNodeId: node1Id,
              kind: "root_turn",
              status: "completed",
              countsForRun: true,
              providerThreadId,
              providerTurnId: providerTurn1Id,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: scopeAId,
              startedAt: now,
              completedAt: now,
            },
          },
          {
            id: EventId.make("evt:rb-gap:attempt"),
            type: "run-attempt.created",
            threadId,
            runId: run1Id,
            nodeId: node1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: attempt1Id,
              runId: run1Id,
              attemptOrdinal: 1,
              rootNodeId: node1Id,
              providerInstanceId,
              providerThreadId,
              providerTurnId: providerTurn1Id,
              reason: "initial",
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          },
          {
            id: EventId.make("evt:rb-gap:turn"),
            type: "provider-turn.updated",
            threadId,
            runId: run1Id,
            nodeId: node1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: providerTurn1Id,
              providerThreadId,
              nodeId: node1Id,
              runAttemptId: attempt1Id,
              nativeTurnRef: { driver, nativeId: "native-turn:rb-gap:1", strength: "strong" },
              ordinal: 1,
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          },
          {
            id: EventId.make("evt:rb-gap:scope-a"),
            type: "checkpoint-scope.created",
            threadId,
            runId: run1Id,
            nodeId: node1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: scopeAId,
              threadId,
              runId: run1Id,
              nodeId: node1Id,
              parentScopeId: null,
              providerThreadId,
              kind: "root_run",
              ordinalWithinParent: 0,
              advancesAppRunCount: true,
              cwd: repoA,
              createdAt: now,
            },
          },
          {
            id: EventId.make("evt:rb-gap:scope-b"),
            type: "checkpoint-scope.created",
            threadId,
            runId: run1Id,
            nodeId: node1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: scopeBId,
              threadId,
              runId: run1Id,
              nodeId: node1Id,
              parentScopeId: scopeAId,
              providerThreadId,
              kind: "manual",
              ordinalWithinParent: 1,
              advancesAppRunCount: false,
              cwd: repoB,
              label: "repo-b",
              repositoryPath: repoB,
              createdAt: now,
            },
          },
          {
            id: EventId.make("evt:rb-gap:cp-a-symlink"),
            type: "checkpoint.captured",
            threadId,
            nodeId: node1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: cpASymlinkId,
              threadId,
              scopeId: scopeAId,
              runId: null,
              nodeId: node1Id,
              parentCheckpointId: null,
              ordinalWithinScope: 0,
              appRunOrdinal: null,
              ref: targetRefASymlink,
              status: "ready",
              files: [],
              capturedAt: now,
            },
          },
          {
            id: EventId.make("evt:rb-gap:cp-a0"),
            type: "checkpoint.captured",
            threadId,
            nodeId: node1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: cpA0Id,
              threadId,
              scopeId: scopeAId,
              runId: null,
              nodeId: node1Id,
              parentCheckpointId: cpASymlinkId,
              ordinalWithinScope: 1,
              appRunOrdinal: null,
              ref: targetRefA,
              status: "ready",
              files: [],
              capturedAt: now,
            },
          },
          {
            id: EventId.make("evt:rb-gap:cp-b0"),
            type: "checkpoint.captured",
            threadId,
            nodeId: node1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: cpB0Id,
              threadId,
              scopeId: scopeBId,
              runId: null,
              nodeId: node1Id,
              parentCheckpointId: null,
              ordinalWithinScope: 1,
              appRunOrdinal: null,
              ref: targetRefB,
              status: "ready",
              files: [],
              capturedAt: now,
            },
          },
          {
            id: EventId.make("evt:rb-gap:cp-a1"),
            type: "checkpoint.captured",
            threadId,
            runId: run1Id,
            nodeId: node1Id,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: cpA1Id,
              threadId,
              scopeId: scopeAId,
              runId: run1Id,
              nodeId: node1Id,
              parentCheckpointId: cpA0Id,
              ordinalWithinScope: 2,
              appRunOrdinal: 1,
              ref: CheckpointRef.make("refs/t3/checkpoints/rb-gap/a/1"),
              status: "ready",
              files: [],
              capturedAt: now,
            },
          },
        ];
        for (const event of seedEvents) {
          yield* store.apply(event);
        }

        // 1. Target tree containing symlink `linked -> ../outside` + `path = linked/missing` fails
        //    BEFORE provider rewind (0 provider calls) without checking out `linked`.
        const symlinkTargetErr = yield* rollbackService
          .execute({
            threadId,
            providerThreadId,
            checkpointId: cpASymlinkId,
            scopeId: scopeAId,
            restoreFiles: true,
            requestId: CommandId.make("cmd:rb-gap:symlink-target"),
          })
          .pipe(Effect.flip);
        assert.equal(symlinkTargetErr.reason, "unexpected-failure");
        assert.equal(providerRollbackCalls, 0);
        assert.isFalse(yield* fileSystem.exists(path.join(repoA, "linked")));
        assert.deepEqual(yield* listRecoveryRefs(repoA), []);

        // 2. Regular `.git` file pointing to unrelated sibling repo (`gitdir: <sibling>/.git`)
        //    fails BEFORE provider rewind and leaves sibling staged-only edits untouched.
        const subDotGit = path.join(repoA, "sub", ".git");
        const originalSubDotGit = yield* fileSystem.readFileString(subDotGit);
        yield* fileSystem.writeFileString(subDotGit, `gitdir: ${path.join(sibling, ".git")}\n`);
        const redirectErr = yield* rollbackService
          .execute({
            threadId,
            providerThreadId,
            checkpointId: cpA0Id,
            scopeId: scopeAId,
            restoreFiles: true,
            requestId: CommandId.make("cmd:rb-gap:gitdir-redirect"),
          })
          .pipe(
            Effect.flip,
            Effect.ensuring(
              fileSystem.writeFileString(subDotGit, originalSubDotGit).pipe(Effect.ignore),
            ),
          );
        assert.equal(redirectErr.reason, "unexpected-failure");
        assert.equal(providerRollbackCalls, 0);
        assert.equal((yield* git(sibling, ["show", ":staged-only.txt"])).stdout, "sib-staged\n");
        assert.deepEqual(yield* listRecoveryRefs(repoA), []);

        // 3. File created DURING provider rewind (inside `rollbackThread`) is preserved when
        //    Repo B fails (`index.lock`) and compensation runs, with retryable `rollback-commit-failed`.
        const createdDuringRewind = path.join(repoA, "created-during-provider-rewind.txt");
        const repoBLock = path.join(repoB, ".git", "index.lock");
        onDuringProviderRollback = () =>
          Effect.gen(function* () {
            yield* fileSystem.writeFileString(
              createdDuringRewind,
              "written-during-provider-rewind\n",
            );
            yield* fileSystem.writeFileString(repoBLock, "");
          }).pipe(Effect.orDie);
        const duringRewindErr = yield* rollbackService
          .execute({
            threadId,
            providerThreadId,
            checkpointId: cpA0Id,
            scopeId: scopeAId,
            restoreFiles: true,
            requestId: CommandId.make("cmd:rb-gap:during-rewind"),
          })
          .pipe(
            Effect.flip,
            Effect.ensuring(fileSystem.remove(repoBLock, { force: true }).pipe(Effect.ignore)),
          );
        onDuringProviderRollback = undefined;
        assert.equal(providerRollbackCalls, 1);
        const isRestoreError = Schema.is(CheckpointService.CheckpointRestoreError);
        assert.isTrue(isRestoreError(duringRewindErr.cause));
        if (isRestoreError(duringRewindErr.cause)) {
          assert.isTrue(duringRewindErr.cause.workspaceUnchanged);
        }
        assert.equal(
          yield* fileSystem.readFileString(createdDuringRewind),
          "written-during-provider-rewind\n",
        );
        assert.equal(yield* fileSystem.readFileString(path.join(repoA, "a.txt")), "edited-a\n");
        assert.deepEqual(yield* listRecoveryRefs(repoA), []);
        assert.deepEqual(yield* listRecoveryRefs(repoB), []);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            serviceLayer,
            projectionStoreLayer,
            checkpointStoreLayer,
            IdAllocator.layer,
            NodeServices.layer,
          ),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          VcsProcess.layer.pipe(
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    ),
);
