import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  ContextTransferId,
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
  TurnItemId,
} from "@t3tools/contracts";
import {
  NATIVE_HISTORY_ITEM_PREFIX,
  TURN_ITEM_RUN_POSITION_RANGE,
} from "@t3tools/shared/orchestrationV2Timeline";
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

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { withTurnStartReservation, withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import { resolveCodexRollbackTurnCount } from "./Adapters/CodexAdapterV2.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import { layerNoTaskFolders } from "./ProviderTurnStartService.testkit.ts";

const unrelatedProject = Option.some({
  workspaceRoot: "/nonexistent/t3-rollback-project",
} as never);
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

it.effect.each(["initial", "waiting"])(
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

it.effect.each([
  { restoreFiles: true, status: "ready" },
  { restoreFiles: false, status: "ready" },
  // A failed capture still pins the conversation.
  { restoreFiles: false, status: "error" },
])(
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

interface RollbackHistoryOptions {
  readonly checkNative?: (
    input: ProviderAdapter.ProviderAdapterV2RollbackThreadInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterRollbackThreadError>;
  readonly beforeCommit?: Effect.Effect<void>;
}

const makeRollbackHistory = Effect.fnUntraced(function* (options: RollbackHistoryOptions = {}) {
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
    nativeThreadRef: {
      driver,
      nativeId: "rollback-history-native-thread",
      strength: "strong" as const,
    },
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
          nativeTurnRef: {
            driver,
            nativeId: `native-turn-${attemptOrdinal}`,
            strength: "strong",
          },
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
  const adapterInputs: ProviderAdapter.ProviderAdapterV2RollbackThreadInput[] = [];
  const restored: CheckpointId[] = [];
  const deletedRefs: CheckpointId[] = [];
  const discardedRepositoryOrdinals: number[] = [];
  const committed: OrchestrationV2DomainEvent[] = [];
  const committedBatches: Array<ReadonlyArray<OrchestrationV2DomainEvent>> = [];
  const commands = yield* ThreadCommandExecutor.make;
  // Stands in for the folder lock a running turn-end capture holds.
  const cleanupLock = { wait: Effect.void };
  const serviceLayer = layerCheckpointRollbackService.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ThreadCommandExecutor.ThreadCommandExecutor, commands),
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
              if (options.beforeCommit !== undefined) yield* options.beforeCommit;
              for (const event of events) yield* store.apply(event);
              committed.push(...events);
              committedBatches.push(events);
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
                  adapterInputs.push(input);
                  if (options.checkNative !== undefined) yield* options.checkNative(input);
                  rollbackCounts.push(yield* resolveCodexRollbackTurnCount(input));
                  return { providerThread: input.providerThread };
                }),
            } as never),
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({ resolve: () => Effect.succeed({} as never) }),
      ),
    ),
  );
  const rollback = (
    ordinal: number,
    restoreFiles?: boolean,
    confirmedCodexTurnRefs?: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      yield* service.execute({
        threadId,
        providerThreadId,
        scopeId,
        checkpointId: checkpointId(ordinal),
        ...(restoreFiles === undefined ? {} : { restoreFiles }),
        ...(confirmedCodexTurnRefs === undefined ? {} : { confirmedCodexTurnRefs }),
      });
    }).pipe(Effect.provide(serviceLayer));

  return {
    store,
    now,
    threadId,
    runId,
    nodeId,
    checkpointId,
    apply,
    providerThread,
    adapterInputs,
    commands,
    rollback,
    rollbackCounts,
    restored,
    deletedRefs,
    discardedRepositoryOrdinals,
    repositoryScopeId,
    committed,
    committedBatches,
    cleanupLock,
  };
});
const seedRollbackHistory = makeRollbackHistory();

const layerProjections = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

type RollbackHistory = Effect.Success<typeof seedRollbackHistory>;
const seedMirror = Effect.fnUntraced(function* (
  history: RollbackHistory,
  name: string,
  afterRun: number,
  overrides: {
    readonly threadId?: ThreadId;
    readonly nativeThreadId?: string;
    readonly strength?: "strong" | "weak";
  } = {},
) {
  const { store, now, providerThread } = history;
  const threadId = overrides.threadId ?? history.threadId;
  const key = (...parts: ReadonlyArray<string>) => parts.map(encodeURIComponent).join(":");
  const fingerprint = key(
    overrides.nativeThreadId ?? providerThread.nativeThreadRef.nativeId,
    name,
  );
  const itemId = TurnItemId.make(
    NATIVE_HISTORY_ITEM_PREFIX + key(threadId, providerThread.id, fingerprint, name),
  );
  const messageId = MessageId.make(itemId);
  yield* store.apply({
    id: EventId.make("seed-mirror-message:" + itemId),
    type: "message.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: messageId,
      threadId,
      runId: null,
      nodeId: null,
      role: "assistant",
      createdBy: "agent",
      creationSource: "server",
      text: name,
      attachments: [],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* store.apply({
    id: EventId.make("seed-mirror-item:" + itemId),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: itemId,
      threadId,
      runId: null,
      nodeId: null,
      messageId,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      parentItemId: null,
      nativeItemRef: {
        driver: providerThread.driver,
        nativeId: name,
        strength: overrides.strength ?? "strong",
        fingerprint,
      },
      ordinal: afterRun * TURN_ITEM_RUN_POSITION_RANGE + 900_000,
      status: "completed",
      title: null,
      type: "assistant_message",
      text: name,
      streaming: false,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  });
  return { fingerprint, itemId, messageId };
});

const seedLinkedThread = Effect.fnUntraced(function* (
  history: RollbackHistory,
  threadId: ThreadId,
  forkRun: RunId | null,
) {
  const source = yield* history.store.getThread(history.threadId);
  yield* history.store.apply({
    id: EventId.make("seed-linked-thread:" + threadId),
    type: "thread.created",
    threadId,
    occurredAt: history.now,
    payload: {
      ...source,
      id: threadId,
      activeProviderThreadId: null,
      lineage: {
        rootThreadId: forkRun === null ? threadId : source.id,
        parentThreadId: forkRun === null ? null : source.id,
        relationshipToParent: forkRun === null ? null : "fork",
      },
      forkedFrom: forkRun === null ? null : { type: "run", threadId: source.id, runId: forkRun },
    },
  });
  if (forkRun === null) return;
  yield* history.store.apply({
    id: EventId.make("seed-linked-transfer:" + threadId),
    type: "context-transfer.created",
    threadId,
    occurredAt: history.now,
    payload: {
      id: ContextTransferId.make("transfer:" + threadId),
      type: "fork",
      sourceThreadId: source.id,
      targetThreadId: threadId,
      sourcePoint: { threadId: source.id, runId: forkRun },
      basePoint: null,
      sourceProviderInstanceId: source.providerInstanceId,
      targetProviderInstanceId: source.providerInstanceId,
      targetRunId: null,
      status: "consumed",
      resolution: null,
      createdBy: "user",
      error: null,
      createdAt: history.now,
      updatedAt: history.now,
      consumedAt: history.now,
    },
  });
});

it.effect(
  "passes only current, strong Codex mirrors beyond the cutoff and removes them with rollback",
  () =>
    Effect.gen(function* () {
      const history = yield* seedRollbackHistory;
      const otherThread = ThreadId.make("rollback-other-thread");
      yield* seedLinkedThread(history, otherThread, null);
      const before = yield* seedMirror(history, "before cutoff", 1);
      const committed = yield* seedMirror(history, "B", 2);
      const weak = yield* seedMirror(history, "unverified", 3, { strength: "weak" });
      const old = yield* seedMirror(history, "stale binding", 4, {
        nativeThreadId: "previous-native-thread",
      });
      const foreign = yield* seedMirror(history, "foreign thread", 5, { threadId: otherThread });
      yield* history.rollback(2, false, [
        before.fingerprint,
        committed.fingerprint,
        weak.fingerprint,
        foreign.fingerprint,
        old.fingerprint,
        history.providerThread.nativeThreadRef.nativeId + ":forged",
      ]);
      assert.deepStrictEqual(
        history.adapterInputs.map((value) => value.confirmedCodexTurnRefs),
        [[committed.fingerprint]],
      );
      assert.lengthOf(history.committedBatches, 1);
      const removal = history.committedBatches[0]?.find(
        (event) => event.type === "native-history.items-removed",
      );
      assert.deepStrictEqual(removal?.payload.items, [
        { turnItemId: committed.itemId, messageId: committed.messageId },
      ]);
      assert.isTrue(history.committedBatches[0]?.some((event) => event.type === "run.updated"));
      const records = yield* history.store.getThreadRecords(history.threadId, [
        "turnItems",
        "messages",
      ]);
      assert.sameMembers(
        records.turnItems.map((item) => item.id),
        [before.itemId, weak.itemId, old.itemId],
      );
      assert.sameMembers(
        records.messages.map((message) => message.id),
        [before.messageId, weak.messageId, old.messageId],
      );
      assert.strictEqual(
        (yield* history.store.getTurnItem({ threadId: otherThread, itemId: foreign.itemId }))?.id,
        foreign.itemId,
      );
    }).pipe(Effect.provide(Layer.fresh(layerProjections))),
);

it.effect(
  "preserves filesystem checkpoints and projections when the native guard rejects the rewind",
  () =>
    Effect.gen(function* () {
      const history = yield* makeRollbackHistory({
        checkNative: ({ providerThread }) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver: providerThread.driver,
              providerThreadId: providerThread.id,
              reason: "native-history-changed",
            }),
          ),
      });
      const mirror = yield* seedMirror(history, "B", 2);
      const fields = ["runs", "checkpoints", "turnItems", "messages"] as const;
      const before = yield* history.store.getThreadRecords(history.threadId, fields);
      const error = yield* history.rollback(2, undefined, [mirror.fingerprint]).pipe(Effect.flip);
      if (error._tag !== "CheckpointRollbackExecutionError") return yield* error;
      assert.match(
        CheckpointRollbackService.rollbackFailureClientMessage(error),
        /Codex history could not be confirmed/,
      );
      assert.lengthOf(history.adapterInputs, 1);
      assert.deepStrictEqual(
        yield* history.store.getThreadRecords(history.threadId, fields),
        before,
      );
      assert.deepStrictEqual(
        [
          history.restored,
          history.deletedRefs,
          history.discardedRepositoryOrdinals,
          history.committedBatches,
        ],
        [[], [], [], []],
      );
    }).pipe(Effect.provide(Layer.fresh(layerProjections))),
);

it.effect("preserves a live fork and its source if a confirmed Codex mirror belongs to both", () =>
  Effect.gen(function* () {
    const history = yield* seedRollbackHistory;
    const mirror = yield* seedMirror(history, "B", 2);
    const fork = ThreadId.make("rollback-live-fork");
    yield* seedLinkedThread(history, fork, history.runId(3));
    const error = yield* history.rollback(2, undefined, [mirror.fingerprint]).pipe(Effect.flip);
    if (error._tag !== "CheckpointRollbackExecutionError") return yield* error;
    assert.strictEqual(error.reason, "codex-fork-keeps-history");
    assert.deepStrictEqual(
      [history.adapterInputs, history.restored, history.committedBatches],
      [[], [], []],
    );
    const visible = (yield* history.store.getThreadProjection(fork)).visibleTurnItems;
    assert.isTrue(visible.some((row) => row.item.id === mirror.itemId));
    assert.strictEqual(
      (yield* history.store.getTurnItem({ threadId: history.threadId, itemId: mirror.itemId }))?.id,
      mirror.itemId,
    );
  }).pipe(Effect.provide(Layer.fresh(layerProjections))),
);

it.effect.each(["queued", "running"] as const)(
  "rejects a %s T3 run before checking native history",
  (status) =>
    Effect.gen(function* () {
      const history = yield* seedRollbackHistory;
      const { runs } = yield* history.store.getThreadRecords(history.threadId, ["runs"]);
      const run = runs.find((value) => value.id === history.runId(6))!;
      yield* history.apply({ type: "run.updated", payload: { ...run, status } });
      const error = yield* history.rollback(2).pipe(Effect.flip);
      if (error._tag !== "CheckpointRollbackExecutionError") return yield* error;
      assert.strictEqual(error.reason, "codex-run-in-progress");
      assert.deepStrictEqual(
        [history.adapterInputs, history.restored, history.committedBatches],
        [[], [], []],
      );
    }).pipe(Effect.provide(Layer.fresh(layerProjections))),
);

it.effect(
  "keeps the thread command lock from checking native history through committing the rewind",
  () =>
    Effect.gen(function* () {
      const checkingNative = yield* Deferred.make<void>();
      const releaseNative = yield* Deferred.make<void>();
      const committing = yield* Deferred.make<void>();
      const releaseCommit = yield* Deferred.make<void>();
      const dispatchRan = yield* Deferred.make<void>();
      const history = yield* makeRollbackHistory({
        checkNative: () =>
          Deferred.succeed(checkingNative, undefined).pipe(
            Effect.andThen(Deferred.await(releaseNative)),
          ),
        beforeCommit: Deferred.succeed(committing, undefined).pipe(
          Effect.andThen(Deferred.await(releaseCommit)),
        ),
      });
      const rollback = yield* history
        .rollback(2, false)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(checkingNative);
      const dispatch = yield* history.commands
        .withLock(
          history.threadId,
          Effect.gen(function* () {
            assert.lengthOf(history.committedBatches, 1);
            yield* Deferred.succeed(dispatchRan, undefined);
          }),
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.isFalse(yield* Deferred.isDone(dispatchRan));
      yield* Deferred.succeed(releaseNative, undefined);
      yield* Deferred.await(committing);
      assert.isFalse(yield* Deferred.isDone(dispatchRan));
      yield* Deferred.succeed(releaseCommit, undefined);
      yield* Fiber.join(rollback);
      yield* Fiber.join(dispatch);
      assert.isTrue(yield* Deferred.isDone(dispatchRan));
    }).pipe(Effect.provide(Layer.fresh(layerProjections))),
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

  it.effect("checks Codex before restoring the newest checkpoint with no later T3 run", () =>
    Effect.gen(function* () {
      const history = yield* seedRollbackHistory;

      yield* history.rollback(6);

      assert.deepEqual(history.rollbackCounts, [0]);
      assert.deepEqual(history.restored, [history.checkpointId(6)]);
      assert.isFalse(history.committed.some((event) => event.type === "run.updated"));
    }),
  );

  it.effect("commits a rewind to an earlier prompt while its ref cleanup waits on a capture", () =>
    Effect.gen(function* () {
      const history = yield* seedRollbackHistory;
      const cleanupStarted = yield* Deferred.make<void>();
      const captureDone = yield* Deferred.make<void>();
      history.cleanupLock.wait = Deferred.succeed(cleanupStarted, undefined).pipe(
        Effect.andThen(Deferred.await(captureDone)),
      );

      const rollback = yield* Effect.forkChild(history.rollback(2, false));
      yield* Deferred.await(cleanupStarted);

      assert.sameMembers(
        history.committed
          .filter((event) => event.type === "run.updated")
          .map((event) => event.payload.status === "rolled_back" && event.payload.id),
        [3, 4, 5, 6].map(history.runId),
      );
      assert.deepEqual(history.deletedRefs, []);
      yield* history.commands.withLock(history.threadId, Effect.void);

      yield* Deferred.succeed(captureDone, undefined);
      yield* Fiber.join(rollback);
      assert.sameMembers(history.deletedRefs, [3, 4, 5, 6].map(history.checkpointId));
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

      assert.deepEqual(history.rollbackCounts, [1, 3, 3, 0]);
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

  it.effect("skips a pending rollback once the thread is deleted", () =>
    Effect.gen(function* () {
      const history = yield* seedRollbackHistory;
      const thread = yield* history.store.getThread(history.threadId);
      yield* history.store.apply({
        id: EventId.make("rollback-history-deleted"),
        type: "thread.deleted",
        threadId: history.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: history.now,
        payload: { ...thread, deletedAt: history.now, updatedAt: history.now },
      });

      yield* history.rollback(2);

      assert.deepEqual(history.rollbackCounts, []);
      assert.deepEqual(history.restored, []);
      assert.deepEqual(history.committed, []);
    }),
  );
});
