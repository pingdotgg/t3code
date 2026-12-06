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
import { GIT_INDEX_LOCKED_DETAIL } from "../vcs/VcsProcess.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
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
      readonly restore?: (
        attempt: number,
        scopeId: CheckpointScopeId,
        checkpointId: CheckpointId,
      ) => Effect.Effect<void, CheckpointService.CheckpointRestoreError>;
      readonly onAfterRestore?: (threadId: ThreadId) => Effect.Effect<void>;
      readonly rollbackFailure?: { readonly requestId: CommandId; readonly message: string };
      readonly requestId?: CommandId;
      readonly initialProgress?: EffectOutbox.RollbackProgressV2;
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
          ...(options?.initialProgress === undefined ? {} : { progress: options.initialProgress }),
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
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: checkpoint1,
        contextHandoffId: null,
      },
    });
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
    const failVerifyCalls = new Set(options?.failVerifyOnCalls ?? []);
    const failWriteCalls = new Set(options?.failWriteOnCalls ?? []);
    const projectionService: ProjectionStore.ProjectionStoreV2Shape = {
      ...store,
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
            Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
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
              open: () => {
                opens += 1;
                return Effect.succeed({
                  rollbackThread: (
                    rollbackInput: Parameters<
                      ProviderAdapter.ProviderAdapterV2SessionRuntime["rollbackThread"]
                    >[0],
                  ) => {
                    rewinds += 1;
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
                } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime);
              },
            }),
            Layer.mock(CheckpointService.CheckpointServiceV2)({
              restore: () =>
                Effect.gen(function* () {
                  restores += 1;
                  if (options?.restore !== undefined) {
                    yield* options.restore(restores, scopeId, checkpoint0);
                  }
                  if (options?.onAfterRestore !== undefined) {
                    yield* options.onAfterRestore(threadId);
                  }
                }),
              deleteStaleRefs: () => Effect.void,
              discardRepositorySnapshots: () => Effect.void,
            }),
          ),
        ),
      );
    // Rebuilds CheckpointRollbackService on every call to simulate restart / fresh instance.
    const runRollback = (restoreFiles: boolean) =>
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
          }),
        ),
        Effect.provide(Layer.orDie(makeRollbackLayer())),
      );
    return {
      threadId,
      runId,
      requestId,
      effectId,
      latestSeq,
      createdPayloadJson,
      nowIso,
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
        let mutatedCreation = false;
        const changedCreation = yield* setupImportedRollback(
          "changed-creation",
          [originalImportCreationEventId(changedId)],
          {
            onAfterRestore: (targetThreadId) =>
              mutatedCreation
                ? Effect.void
                : Effect.gen(function* () {
                    mutatedCreation = true;
                    const nowIso = DateTime.formatIso(yield* DateTime.now);
                    yield* sql`
                      INSERT INTO orchestration_events (
                        event_id, application_event_version, aggregate_kind, stream_id, stream_version,
                        event_type, occurred_at, command_id, causation_event_id, correlation_id,
                        actor_kind, payload_json, metadata_json
                      )
                      VALUES (
                        ${makeVerifiedReimportCreationEventId(targetThreadId, EventId.make("evt-reimported-mid-rollback"))},
                        2, 'thread', ${targetThreadId}, 99,
                        'thread.created', ${nowIso}, NULL, NULL, NULL,
                        'system', '{}', '{}'
                      )
                    `;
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

        // 2. Transient Git index lock after provider rewind retries ONLY file restore without repeating provider rewind.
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
      }),
  );
});
