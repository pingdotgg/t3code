import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  EventId,
  NodeId,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import { isCheckpointRestoreIsolated } from "./CheckpointRestoreSafety.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { CheckpointServiceV2 } from "./CheckpointService.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ProjectionStoreV2, type ProjectionCheckpointRollbackContext } from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import { layerNoTaskFolders } from "./ProviderTurnStartService.testkit.ts";

const NOW = DateTime.makeUnsafe("2026-09-20T00:00:00.000Z");
const CODEX = ProviderInstanceId.make("codex");

const makeIsolationStoreLayer = () => {
  const databaseLayer = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layerSecureRandom,
    databaseLayer,
    ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provideMerge(databaseLayer),
    ),
    ProjectStore.layer.pipe(Layer.provide(databaseLayer)),
  );
};

const threadCreated = (
  eventId: string,
  id: ThreadId,
  overrides: Partial<OrchestrationV2AppThread>,
) => ({
  id: EventId.make(eventId),
  type: "thread.created" as const,
  threadId: id,
  providerInstanceId: CODEX,
  occurredAt: NOW,
  payload: {
    id,
    createdBy: "user" as const,
    creationSource: "web" as const,
    projectId: ProjectId.make("restore-project"),
    title: "Other thread",
    providerInstanceId: CODEX,
    modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  },
});

const isolationThreads =
  (threads: ReadonlyArray<{ readonly id: ThreadId; readonly worktreePath: string | null }>) =>
  (threadId: ThreadId, worktreePath: string) =>
    Effect.succeed({
      threads,
      peers: threads.filter(
        (thread) => thread.id !== threadId && thread.worktreePath === worktreePath,
      ),
    } as never);

it.effect.each([
  "nested",
  "ancestor",
  "provider",
  "sibling",
  "shared-provider",
  "conversation",
] as const)("preserves overlapping workspace files, owner=%s", (owner) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-restore-" });
    const cwd = path.join(parent, "worktree");
    const nested = path.join(cwd, "nested");
    const sibling = path.join(parent, "worktree2");
    yield* fs.makeDirectory(nested, { recursive: true });
    yield* fs.makeDirectory(sibling);
    const otherFile = path.join(nested, "other-thread.txt");
    yield* fs.writeFileString(otherFile, "other thread's uncommitted work");
    const threadId = ThreadId.make("restore-current");
    const otherId = ThreadId.make("restore-other");
    const projectId = ProjectId.make("restore-project");
    const providerThreadId = ProviderThreadId.make("restore-provider");
    const providerSessionId = ProviderSessionId.make("restore-session");
    const instanceId = ProviderInstanceId.make("restore-instance");
    const checkpointId = CheckpointId.make("restore-checkpoint");
    const scopeId = CheckpointScopeId.make("restore-scope");
    const calls: string[] = [];
    const providerThread = {
      id: providerThreadId,
      providerSessionId,
      providerInstanceId: instanceId,
      nativeThreadRef: { nativeId: "restore-native-thread" },
    };
    const otherThread = {
      id: otherId,
      projectId,
      deletedAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: otherId },
      worktreePath:
        owner === "ancestor" || owner === "conversation"
          ? parent
          : owner === "nested"
            ? nested
            : sibling,
    };
    const projection = {
      thread: {
        id: threadId,
        projectId,
        worktreePath: cwd,
        activeProviderThreadId: providerThreadId,
        modelSelection: { instanceId, model: "test" },
        deletedAt: null,
      },
      providerThread,
      providerSession: undefined,
      providerTurns: [],
      rootNodes: [],
      targetAttempt: undefined,
      rolledBackAttemptIds: [],
      staleCheckpoints: [],
      checkpoint: {
        id: checkpointId,
        scopeId,
        status: "ready",
        runId: null,
        ordinalWithinScope: 0,
        appRunOrdinal: null,
      },
      scope: { id: scopeId, cwd },
      runsToRollback: [{ id: "later-run", ordinal: 1, status: "completed", rootNodeId: null }],
    } as unknown as ProjectionCheckpointRollbackContext;
    const layerTest = CheckpointRollbackService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ServerConfig.ServerConfig)({ worktreesDir: "/synthetic-worktrees" } as never),
          ServerSettings.layerTest(),
          ThreadCommandExecutor.layer,
          IdAllocator.layer,
          layerNoTaskFolders,
          Layer.mock(GitWorkflowService.GitWorkflowService)({}),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            get: () => Effect.succeedSome({ workspaceRoot: parent } as never),
          }),
          Layer.mock(ProjectionStoreV2)({
            getThread: () => Effect.succeed(projection.thread),
            getCheckpointRollbackContext: () => Effect.succeed(projection),
            getRestoreIsolationThreads: isolationThreads([otherThread]),
            getCheckpointContext: () =>
              Effect.succeed({
                runs: [],
                checkpoints: [],
                checkpointScopes: [],
              }),
            getCheckpointScopeCwds: () => Effect.succeed(new Map()),
            getLiveSessionCwds: () =>
              Effect.succeed(
                owner === "provider" ? new Map([[otherId, [{ cwd: nested }]]]) : new Map(),
              ),
            getThreadProviderContext: () =>
              Effect.succeed({
                thread: otherThread as never,
                providerThreads: [],
                providerSessions:
                  owner === "provider" || owner === "shared-provider"
                    ? ([
                        {
                          cwd: owner === "shared-provider" ? cwd : nested,
                          status: "running",
                          capabilities: {
                            sessions: {
                              supportsMultipleProviderThreadsPerSession:
                                owner === "shared-provider",
                            },
                          },
                        },
                      ] as never)
                    : [],
              }),
          }),
          Layer.mock(CheckpointServiceV2)({
            discardRepositorySnapshots: () => Effect.void,
            restore: () =>
              Effect.gen(function* () {
                calls.push("files");
                yield* fs.remove(otherFile).pipe(Effect.orDie);
              }),
          }),
          Layer.mock(EventSinkV2)({ write: () => Effect.succeed([]) }),
          Layer.mock(ProviderSessionManagerV2)({
            open: () =>
              Effect.succeed({
                rollbackThread: () =>
                  Effect.sync(() => {
                    calls.push("provider");
                    return { providerThread };
                  }),
              } as never),
          }),
          Layer.mock(RuntimePolicyV2)({ resolve: () => Effect.succeed({} as never) }),
        ),
      ),
    );
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2.pipe(
      Effect.provide(layerTest),
    );
    const restoreFiles = owner !== "conversation";
    const rejected = !["sibling", "shared-provider", "conversation"].includes(owner);
    if (rejected) {
      const error = yield* service
        .execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles })
        .pipe(Effect.flip);
      assert.equal(error.reason, "shared-workspace");
      assert.deepEqual(calls, []);
      assert.equal(yield* fs.readFileString(otherFile), "other thread's uncommitted work");
    } else {
      yield* service.execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles });
      assert.deepEqual(calls, restoreFiles ? ["provider", "files"] : ["provider"]);
      assert.equal(yield* fs.exists(otherFile), !restoreFiles);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lets rollback recreate a worktree storage cleanup removed", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-v2-restore-removed-" });
    const worktreePath = path.join(parent, "worktree");
    const isolated = yield* isCheckpointRestoreIsolated(
      { id: ThreadId.make("restore-removed"), worktreePath },
      { cwd: worktreePath },
      null,
      {
        fileSystem,
        path,
        projections: {
          getRestoreIsolationThreads: isolationThreads([]),
          getCheckpointScopeCwds: () => Effect.succeed(new Map()),
          getLiveSessionCwds: () => Effect.succeed(new Map()),
        } as never,
        projects: {} as never,
      },
    );
    assert.isTrue(isolated);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("counts a task folder's repository worktrees as part of what a restore changes", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-v2-restore-task-folder-" }),
    );
    // The worktrees directory is reached through a symlink; the other thread holds the real path.
    const real = path.join(parent, "real", "task");
    const named = path.join(parent, "linked", "task");
    yield* fileSystem.makeDirectory(path.join(real, "shop"), { recursive: true });
    yield* fileSystem.makeDirectory(path.join(real, "web"));
    yield* fileSystem.symlink(path.join(parent, "real"), path.join(parent, "linked"));
    const worktreePath = path.join(named, "shop");
    const other = {
      id: ThreadId.make("restore-task-folder-other"),
      projectId: ProjectId.make("restore-project"),
      deletedAt: null,
      worktreePath: path.join(real, "web"),
      activeRunId: null,
      lineage: {},
    };
    const isolated = (repositories: ReadonlyArray<string>) =>
      isCheckpointRestoreIsolated(
        { id: ThreadId.make("restore-task-folder"), worktreePath },
        { cwd: path.join(real, "shop") },
        {
          repositories: repositories.map((folder) => ({
            repositoryPath: "/tracked/web",
            worktreePath: folder,
            name: "web",
          })),
        },
        {
          fileSystem,
          path,
          projections: {
            getRestoreIsolationThreads: isolationThreads([other]),
            getCheckpointContext: () => Effect.succeed({ checkpointScopes: [] }),
            getCheckpointScopeCwds: () => Effect.succeed(new Map()),
            getLiveSessionCwds: () => Effect.succeed(new Map()),
            getThreadProviderContext: () => Effect.succeed({ providerSessions: [] }),
          } as never,
          projects: {} as never,
        },
      );

    assert.isTrue(yield* isolated([]));
    assert.isFalse(yield* isolated([path.join(named, "web")]));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("counts another thread's checkpoint scope folders as shared", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const parent = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-v2-restore-scope-cwd-" }),
    );
    const restored = path.join(parent, "restored");
    const otherWorktree = path.join(parent, "other");
    yield* fileSystem.makeDirectory(restored);
    yield* fileSystem.makeDirectory(otherWorktree);
    const otherId = ThreadId.make("restore-scope-cwd-other");
    const providerThreadId = ProviderThreadId.make("restore-scope-cwd-provider-thread");
    yield* projections.apply(
      threadCreated("seed:scope-cwd:other", otherId, {
        worktreePath: otherWorktree,
        activeProviderThreadId: providerThreadId,
        // Archived threads keep their checkouts, so their folders still count.
        archivedAt: NOW,
      }),
    );
    const check = isCheckpointRestoreIsolated(
      { id: ThreadId.make("restore-scope-cwd"), worktreePath: restored },
      { cwd: restored },
      null,
      { fileSystem, path, projections, projects },
    );

    assert.isTrue(yield* check);
    yield* projections.apply({
      id: EventId.make("seed:scope-cwd:other:scope"),
      type: "checkpoint-scope.created",
      threadId: otherId,
      providerInstanceId: CODEX,
      occurredAt: NOW,
      payload: {
        id: CheckpointScopeId.make("restore-scope-cwd-other"),
        threadId: otherId,
        runId: RunId.make("restore-scope-cwd-run"),
        nodeId: NodeId.make("restore-scope-cwd-node"),
        parentScopeId: null,
        providerThreadId,
        kind: "manual",
        ordinalWithinParent: 0,
        advancesAppRunCount: false,
        cwd: restored,
        createdAt: NOW,
      },
    });
    assert.isFalse(yield* check);
  }).pipe(Effect.scoped, Effect.provide(makeIsolationStoreLayer())),
);

it.effect("builds full thread shells only for threads in the restored worktree", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-v2-restore-shells-" }),
    );
    const worktreePath = path.join(parent, "restored");
    yield* fileSystem.makeDirectory(worktreePath);
    const parentId = ThreadId.make("restore-shells-parent");
    yield* projections.apply(
      threadCreated("seed:shells:side-chat", ThreadId.make("restore-shells-side-chat"), {
        worktreePath,
        lineage: {
          parentThreadId: parentId,
          relationshipToParent: "fork",
          rootThreadId: parentId,
          sideChat: true,
        },
      }),
    );
    for (const [index, archived] of [false, false, true].entries()) {
      yield* projections.apply(
        threadCreated(
          `seed:shells:other:${index}`,
          ThreadId.make(`restore-shells-other-${index}`),
          {
            worktreePath: path.join(parent, `other-${index}`),
            archivedAt: archived ? NOW : null,
          },
        ),
      );
    }
    let shellsBuilt = 0;
    const isolated = yield* isCheckpointRestoreIsolated(
      { id: parentId, worktreePath },
      { cwd: worktreePath },
      null,
      {
        fileSystem,
        path,
        projects: yield* ProjectStore.ProjectStoreV2,
        projections: {
          ...projections,
          getShellSnapshot: (options) =>
            projections.getShellSnapshot(options).pipe(
              Effect.tap((snapshot) =>
                Effect.sync(() => {
                  shellsBuilt += snapshot.threads.length + snapshot.archivedThreads.length;
                }),
              ),
            ),
          getRestoreIsolationThreads: (threadId, peerPath) =>
            projections.getRestoreIsolationThreads(threadId, peerPath).pipe(
              Effect.tap(({ peers }) =>
                Effect.sync(() => {
                  shellsBuilt += peers.length;
                }),
              ),
            ),
        },
      },
    );
    assert.isTrue(isolated);
    assert.equal(shellsBuilt, 1, "full shells built for threads outside the restored worktree");
  }).pipe(Effect.scoped, Effect.provide(makeIsolationStoreLayer())),
);

it.effect.each([
  { sideChat: "answering questions", running: false, toolItems: 0, isolated: true },
  { sideChat: "running", running: true, toolItems: 0, isolated: false },
  { sideChat: "after running tools", running: false, toolItems: 1, isolated: false },
] as const)(
  "a side chat $sideChat shares the parent's worktree: $isolated",
  ({ running, toolItems, isolated }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktreePath = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-v2-restore-side-chat-",
      });
      const parentId = ThreadId.make("restore-side-chat-parent");
      const sideChat = {
        id: ThreadId.make("restore-side-chat"),
        projectId: ProjectId.make("restore-project"),
        deletedAt: null,
        worktreePath,
        activeRunId: running ? "side-chat-run" : null,
        lineage: {
          parentThreadId: parentId,
          relationshipToParent: "fork",
          rootThreadId: parentId,
          sideChat: true,
        },
      };
      const result = yield* isCheckpointRestoreIsolated(
        { id: parentId, worktreePath },
        { cwd: worktreePath },
        null,
        {
          fileSystem,
          path,
          projections: {
            getRestoreIsolationThreads: isolationThreads([sideChat]),
            getThreadRecords: () =>
              Effect.succeed({
                turnItems: Array.from({ length: toolItems }, () => ({ type: "command_execution" })),
              }),
            getCheckpointContext: () => Effect.succeed({ checkpointScopes: [] }),
            getCheckpointScopeCwds: () => Effect.succeed(new Map()),
            getLiveSessionCwds: () => Effect.succeed(new Map()),
            getThreadProviderContext: () => Effect.succeed({ providerSessions: [] }),
          } as never,
          projects: {} as never,
        },
      );
      assert.equal(result, isolated);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { name: "completed child", isolated: true },
  { name: "completed native child", isolated: true },
  { name: "interrupted native child", isolated: true },
  { name: "native child with failed task", isolated: false },
  { name: "cancelled child", isolated: true },
  { name: "interrupted child with running file change", isolated: false },
  { name: "native child with running tool", isolated: false },
  { name: "native child with provider background task", isolated: false },
  { name: "native child with parent background task", isolated: false },
  { name: "native child with another provider parent task", isolated: true },
  { name: "native child grandchild with root background task", isolated: false },
  { name: "missing task record", isolated: false },
  { name: "task belongs to another child", isolated: false },
  { name: "completed child with pending task", isolated: false },
  { name: "grandchild through fork", isolated: false },
  { name: "completed grandchild", isolated: true },
  { name: "unrelated child", isolated: false },
  { name: "running child", isolated: false },
  { name: "held queue", isolated: false },
  { name: "failed child", isolated: false },
  { name: "cyclic ancestry", isolated: false },
] as const)("parent file restore with $name: $isolated", ({ name, isolated }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-restore-child-" });
    const parentId = ThreadId.make("restore-parent");
    const childId = ThreadId.make("restore-child");
    const ancestorId = ThreadId.make("restore-ancestor");
    const child = {
      id: childId,
      projectId: ProjectId.make("restore-project"),
      deletedAt: null,
      worktreePath,
      activeRunId: name === "running child" ? "child-run" : null,
      activityRunStatus: null,
      latestRunId: name.includes("native child") ? null : "child-run",
      creationSource: name.includes("native child") ? "provider" : "user",
      forkedFrom: { type: "node", nodeId: "child-task" },
      status: name.includes("native child")
        ? "idle"
        : name === "running child"
          ? "running"
          : name === "failed child"
            ? "failed"
            : name === "interrupted child with running file change"
              ? "interrupted"
              : name === "cancelled child"
                ? "cancelled"
                : "completed",
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      lineage: {
        parentThreadId:
          name === "completed grandchild" ||
          name === "native child grandchild with root background task" ||
          name === "grandchild through fork" ||
          name === "cyclic ancestry"
            ? ancestorId
            : name === "unrelated child"
              ? ThreadId.make("another-parent")
              : parentId,
        relationshipToParent: "subagent",
        rootThreadId: parentId,
      },
    };
    const ancestor = {
      ...child,
      id: ancestorId,
      forkedFrom: { type: "node", nodeId: "ancestor-task" },
      lineage: {
        ...child.lineage,
        relationshipToParent: name === "grandchild through fork" ? "fork" : "subagent",
        parentThreadId: name === "cyclic ancestry" ? childId : parentId,
      },
    };
    const children =
      name === "completed grandchild" ||
      name === "native child grandchild with root background task" ||
      name === "grandchild through fork" ||
      name === "cyclic ancestry"
        ? [child, ancestor]
        : [child];
    const projections = {
      getRestoreIsolationThreads: isolationThreads(children),
      getCheckpointContext: () =>
        Effect.succeed({
          checkpointScopes: [],
          runs: name === "held queue" ? [{ status: "queued" }] : [],
        }),
      getCheckpointScopeCwds: () => Effect.succeed(new Map()),
      getLiveSessionCwds: () => Effect.succeed(new Map()),
      getThreadProviderContext: () => Effect.succeed({ providerSessions: [] }),
      getThreadRecords: (
        _threadId: unknown,
        _fields: readonly string[],
        filter: { subagentIds?: string[]; turnItemStatuses?: string[] } = {},
      ) =>
        Effect.succeed({
          providerThreads:
            _threadId === parentId &&
            (name.includes("parent") ||
              name === "native child grandchild with root background task") &&
            name.includes("native child")
              ? [
                  {
                    providerInstanceId:
                      name === "native child with another provider parent task"
                        ? "other-provider"
                        : "claude",
                    status: "idle",
                    pendingBackgroundTasks: [{ taskId: "background", kind: "command" }],
                  },
                ]
              : name === "native child with provider background task"
                ? [{ status: "idle", pendingBackgroundTasks: [{ taskId: "background" }] }]
                : [],
          turnItems:
            filter.turnItemStatuses === undefined
              ? []
              : name === "native child with running tool"
                ? [{ type: "command_execution", status: "running" }]
                : name === "interrupted child with running file change"
                  ? [{ type: "file_change", status: "running" }]
                  : [],
          subagents:
            name === "missing task record"
              ? []
              : [
                  {
                    id: filter.subagentIds?.[0],
                    providerInstanceId: "claude",
                    nativeTaskRef: { nativeId: "native-task" },
                    childThreadId:
                      name === "task belongs to another child"
                        ? "another-child"
                        : filter.subagentIds?.[0] === "ancestor-task"
                          ? ancestorId
                          : childId,
                    origin: name.includes("native child") ? "provider_native" : "app_owned",
                    status:
                      name === "completed child with pending task"
                        ? "running"
                        : name.startsWith("interrupted")
                          ? "interrupted"
                          : name === "cancelled child"
                            ? "cancelled"
                            : name === "native child with failed task"
                              ? "failed"
                              : "completed",
                  },
                ],
        }),
    };
    const result = yield* isCheckpointRestoreIsolated(
      { id: parentId, worktreePath },
      { cwd: worktreePath },
      null,
      { fileSystem, path, projections: projections as never, projects: {} as never },
    );
    assert.equal(result, isolated);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "keeps ignored files when a file rewind recreates a worktree that lost its checkout",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-v2-restore-leftover-" }),
      );
      const worktreesDir = path.join(parent, "worktrees");
      const worktreePath = path.join(worktreesDir, "repo", "feature");
      yield* fs.makeDirectory(worktreePath, { recursive: true });
      // The removal that stopped partway took `.git`; the ignored file is still there.
      yield* fs.writeFileString(path.join(worktreePath, ".env.local"), "SECRET=1\n");
      const threadId = ThreadId.make("restore-leftover");
      const projectId = ProjectId.make("restore-project");
      const providerThreadId = ProviderThreadId.make("restore-provider");
      const instanceId = ProviderInstanceId.make("restore-instance");
      const checkpointId = CheckpointId.make("restore-checkpoint");
      const scopeId = CheckpointScopeId.make("restore-scope");
      const providerThread = {
        id: providerThreadId,
        providerSessionId: ProviderSessionId.make("restore-session"),
        providerInstanceId: instanceId,
        nativeThreadRef: { nativeId: "restore-native-thread" },
      };
      const projection = {
        thread: {
          id: threadId,
          projectId,
          worktreePath,
          branch: "feature",
          activeProviderThreadId: providerThreadId,
          modelSelection: { instanceId, model: "test" },
          deletedAt: null,
        },
        providerThread,
        providerSession: undefined,
        providerTurns: [],
        rootNodes: [],
        targetAttempt: undefined,
        rolledBackAttemptIds: [],
        staleCheckpoints: [],
        checkpoint: {
          id: checkpointId,
          scopeId,
          status: "ready",
          runId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
        },
        scope: { id: scopeId, cwd: worktreePath },
        runsToRollback: [{ id: "later-run", ordinal: 1, status: "completed", rootNodeId: null }],
      } as unknown as ProjectionCheckpointRollbackContext;
      const layerTest = CheckpointRollbackService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(ServerConfig.ServerConfig)({ worktreesDir } as never),
            ServerSettings.layerTest(),
            ThreadCommandExecutor.layer,
            IdAllocator.layer,
            layerNoTaskFolders,
            Layer.mock(GitWorkflowService.GitWorkflowService)({
              pruneWorktrees: () => Effect.void,
              createWorktree: (input: { path: string }) =>
                fs
                  .makeDirectory(input.path, { recursive: true })
                  .pipe(
                    Effect.andThen(
                      fs.writeFileString(path.join(input.path, ".git"), "gitdir: x\n"),
                    ),
                    Effect.orDie,
                    Effect.as({} as never),
                  ),
            } as never),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeedSome({ workspaceRoot: parent } as never),
            }),
            Layer.mock(ProjectionStoreV2)({
              getThread: () => Effect.succeed(projection.thread),
              getCheckpointRollbackContext: () => Effect.succeed(projection),
              getRestoreIsolationThreads: () => Effect.succeed({ threads: [], peers: [] }),
              getCheckpointContext: () =>
                Effect.succeed({ runs: [], checkpoints: [], checkpointScopes: [] }),
              getCheckpointScopeCwds: () => Effect.succeed(new Map()),
              getLiveSessionCwds: () => Effect.succeed(new Map()),
              getThreadProviderContext: () =>
                Effect.succeed({
                  thread: projection.thread as never,
                  providerThreads: [],
                  providerSessions: [],
                }),
            }),
            Layer.mock(CheckpointServiceV2)({
              discardRepositorySnapshots: () => Effect.void,
              // A real restore leaves ignored files alone.
              restore: () => Effect.void,
            }),
            Layer.mock(EventSinkV2)({ write: () => Effect.succeed([]) }),
            Layer.mock(ProviderSessionManagerV2)({
              open: () =>
                Effect.succeed({
                  rollbackThread: () => Effect.succeed({ providerThread }),
                } as never),
            }),
            Layer.mock(RuntimePolicyV2)({ resolve: () => Effect.succeed({} as never) }),
          ),
        ),
      );
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2.pipe(
        Effect.provide(layerTest),
      );
      yield* service.execute({
        threadId,
        providerThreadId,
        checkpointId,
        scopeId,
        restoreFiles: true,
      });
      assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
      assert.equal(yield* fs.readFileString(path.join(worktreePath, ".env.local")), "SECRET=1\n");
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom)),
    ),
);
