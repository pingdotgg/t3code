import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import { isCheckpointRestoreIsolated } from "./CheckpointRestoreSafety.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { layerNoTaskFolders } from "./ProviderTurnStartService.testkit.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import {
  checkpointStoreTestLayer,
  makeRollbackAdapter,
  workspaceFoldersTestLayer,
} from "./testkit/checkpointFixtures.ts";

const NOW = DateTime.makeUnsafe("2026-09-20T00:00:00.000Z");

const makeStoredThread = (
  id: ThreadId,
  projectId: ProjectId,
  instanceId: ProviderInstanceId,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => ({
  id,
  projectId,
  title: id,
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model: "test" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: NOW,
  updatedAt: NOW,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  ...overrides,
});

const makeRollbackTestLayer = (options: {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly worktreesDir: string;
  readonly instanceId: ProviderInstanceId;
  readonly seed: Effect.Effect<void, EventSink.EventSinkV2Error, EventSink.EventSinkV2>;
  readonly onRollbackThread?: () => void;
  readonly onRestore: () => Effect.Effect<void>;
  readonly decorateWorkflow?: (
    workflow: GitWorkflowService.GitWorkflowService["Service"],
  ) => GitWorkflowService.GitWorkflowService["Service"];
}) => {
  const driver = ProviderDriverKind.make("codex");
  const databaseLayer = SqlitePersistence.layerMemory;
  const serverConfigLayer = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      worktreesDir: options.worktreesDir,
    })),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-restore-safety-" })),
    Layer.provide(NodeServices.layer),
  );
  const vcsLayer = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer.pipe(Layer.provide(NodeServices.layer))),
  );
  const gitDriverLayer = GitVcsDriver.layer.pipe(
    Layer.provide(serverConfigLayer),
    Layer.provide(NodeServices.layer),
  );
  const baseWorkflowLayer = GitWorkflowService.layerGitOnly.pipe(
    Layer.provide(vcsLayer),
    Layer.provide(gitDriverLayer),
    Layer.provide(NodeServices.layer),
  );
  const workflowLayer =
    options.decorateWorkflow === undefined
      ? baseWorkflowLayer
      : Layer.effect(
          GitWorkflowService.GitWorkflowService,
          Effect.map(GitWorkflowService.GitWorkflowService, options.decorateWorkflow),
        ).pipe(Layer.provide(baseWorkflowLayer));

  const projectStoreLayer = ProjectStore.layer.pipe(Layer.provide(databaseLayer));
  const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "checkpoint-restore-safety" },
    ProviderAdapterRegistry.layerFromAdapters([
      makeRollbackAdapter({
        instanceId: options.instanceId,
        driver,
        onRollbackThread: () => Effect.sync(() => options.onRollbackThread?.()),
      }),
    ]),
    {
      databaseLayer,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [options.instanceId]: { driver, enabled: true },
        },
      },
    },
  ).pipe(Layer.provide(NodeCrypto.layer), Layer.provide(NodeServices.layer));

  const seedLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      yield* projects.apply({
        sequence: 0,
        eventId: EventId.make(`seed:project:${options.projectId}`),
        aggregateKind: "project",
        aggregateId: options.projectId,
        occurredAt: DateTime.formatIso(NOW),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: options.projectId,
          title: "Restore Project",
          workspaceRoot: options.workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: DateTime.formatIso(NOW),
          updatedAt: DateTime.formatIso(NOW),
        },
      });
      yield* options.seed.pipe(Effect.orDie);
    }),
  ).pipe(Layer.provide(Layer.mergeAll(projectStoreLayer, runtimeLayer)));

  const baseCheckpointsLayer = Layer.fresh(CheckpointService.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        NodeServices.layer,
        checkpointStoreTestLayer(),
        workspaceFoldersTestLayer(),
      ),
    ),
    Layer.provide(NodeCrypto.layer),
  );
  const checkpointsLayer = Layer.effect(
    CheckpointService.CheckpointServiceV2,
    Effect.map(CheckpointService.CheckpointServiceV2, (checkpoints) =>
      CheckpointService.CheckpointServiceV2.of({
        ...checkpoints,
        discardRepositorySnapshots: () => Effect.void,
        restore: () => options.onRestore(),
      }),
    ),
  ).pipe(Layer.provide(baseCheckpointsLayer));

  return Layer.fresh(CheckpointRollbackService.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        seedLayer,
        NodeServices.layer,
        serverConfigLayer,
        ServerSettings.layerTest(),
        ThreadCommandExecutor.layer,
        IdAllocator.layer,
        layerNoTaskFolders,
        workflowLayer,
        projectStoreLayer,
        runtimeLayer,
        checkpointsLayer,
      ),
    ),
    Layer.provide(NodeCrypto.layer),
  );
};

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
    const otherProviderThreadId = ProviderThreadId.make("restore-other-provider");
    const otherProviderSessionId = ProviderSessionId.make("restore-other-session");
    const instanceId = ProviderInstanceId.make("restore-instance");
    const checkpointId = CheckpointId.make("restore-checkpoint");
    const scopeId = CheckpointScopeId.make("restore-scope");
    const calls: string[] = [];
    const driver = ProviderDriverKind.make("codex");
    const otherWorktreePath =
      owner === "ancestor" || owner === "conversation"
        ? parent
        : owner === "nested"
          ? nested
          : sibling;
    const layerTest = makeRollbackTestLayer({
      projectId,
      workspaceRoot: parent,
      worktreesDir: "/synthetic-worktrees",
      instanceId,
      onRollbackThread: () => {
        calls.push("provider");
      },
      onRestore: () =>
        Effect.gen(function* () {
          calls.push("files");
          yield* fs.remove(otherFile).pipe(Effect.orDie);
        }),
      seed: Effect.gen(function* () {
        const eventSink = yield* EventSink.EventSinkV2;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:current:thread"),
              type: "thread.created",
              threadId,
              occurredAt: NOW,
              payload: makeStoredThread(threadId, projectId, instanceId, {
                worktreePath: cwd,
                activeProviderThreadId: providerThreadId,
              }),
            },
            {
              id: EventId.make("seed:current:provider-thread"),
              type: "provider-thread.updated",
              threadId,
              occurredAt: NOW,
              payload: {
                id: providerThreadId,
                driver,
                providerInstanceId: instanceId,
                providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver,
                  nativeId: "restore-native-thread",
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                createdAt: NOW,
                updatedAt: NOW,
              },
            },
            {
              id: EventId.make("seed:current:scope"),
              type: "checkpoint-scope.created",
              threadId,
              occurredAt: NOW,
              payload: {
                id: scopeId,
                threadId,
                runId: null,
                nodeId: NodeId.make("restore-node-0"),
                parentScopeId: null,
                providerThreadId,
                kind: "root_run",
                ordinalWithinParent: 0,
                advancesAppRunCount: true,
                cwd,
                createdAt: NOW,
              },
            },
            {
              id: EventId.make("seed:current:checkpoint"),
              type: "checkpoint.captured",
              threadId,
              occurredAt: NOW,
              payload: {
                id: checkpointId,
                threadId,
                scopeId,
                runId: null,
                nodeId: NodeId.make("restore-node-0"),
                parentCheckpointId: null,
                ordinalWithinScope: 0,
                appRunOrdinal: null,
                ref: CheckpointRef.make("refs/t3/checkpoints/restore-0"),
                status: "ready",
                files: [],
                capturedAt: NOW,
              },
            },
            {
              id: EventId.make("seed:current:run"),
              type: "run.created",
              threadId,
              runId: RunId.make("later-run"),
              occurredAt: NOW,
              payload: {
                id: RunId.make("later-run"),
                threadId,
                ordinal: 1,
                providerInstanceId: instanceId,
                modelSelection: { instanceId, model: "test" },
                providerThreadId,
                userMessageId: MessageId.make("later-message"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed",
                requestedAt: NOW,
                startedAt: NOW,
                completedAt: NOW,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:other:thread"),
              type: "thread.created",
              threadId: otherId,
              occurredAt: NOW,
              payload: makeStoredThread(otherId, projectId, instanceId, {
                worktreePath: otherWorktreePath,
                ...(owner === "provider" || owner === "shared-provider"
                  ? { activeProviderThreadId: otherProviderThreadId }
                  : {}),
              }),
            },
            ...(owner === "provider" || owner === "shared-provider"
              ? ([
                  {
                    id: EventId.make("seed:other:provider-session"),
                    type: "provider-session.attached",
                    threadId: otherId,
                    occurredAt: NOW,
                    payload: {
                      id: otherProviderSessionId,
                      driver,
                      providerInstanceId: instanceId,
                      status: "running",
                      cwd: owner === "shared-provider" ? cwd : nested,
                      model: "test",
                      capabilities: {
                        ...CodexProviderCapabilitiesV2,
                        sessions: {
                          ...CodexProviderCapabilitiesV2.sessions,
                          supportsMultipleProviderThreadsPerSession: owner === "shared-provider",
                        },
                      },
                      createdAt: NOW,
                      updatedAt: NOW,
                      lastError: null,
                    },
                  },
                  {
                    id: EventId.make("seed:other:provider-thread"),
                    type: "provider-thread.updated",
                    threadId: otherId,
                    occurredAt: NOW,
                    payload: {
                      id: otherProviderThreadId,
                      driver,
                      providerInstanceId: instanceId,
                      providerSessionId: otherProviderSessionId,
                      appThreadId: otherId,
                      ownerNodeId: null,
                      nativeThreadRef: {
                        driver,
                        nativeId: "restore-other-native-thread",
                        strength: "strong",
                      },
                      nativeConversationHeadRef: null,
                      status: "idle",
                      firstRunOrdinal: 1,
                      lastRunOrdinal: 1,
                      handoffIds: [],
                      forkedFrom: null,
                      createdAt: NOW,
                      updatedAt: NOW,
                    },
                  },
                ] as const)
              : []),
          ],
        });
      }),
    });
    const restoreFiles = owner !== "conversation";
    const rejected = !["sibling", "shared-provider", "conversation"].includes(owner);
    yield* Effect.gen(function* () {
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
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
    }).pipe(Effect.provide(layerTest));
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom)),
  ),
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
          getShellSnapshot: () => Effect.succeed({ threads: [], archivedThreads: [] }),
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
            getShellSnapshot: () => Effect.succeed({ threads: [other], archivedThreads: [] }),
            getCheckpointContext: () => Effect.succeed({ checkpointScopes: [] }),
            getThreadProviderContext: () => Effect.succeed({ providerSessions: [] }),
          } as never,
          projects: {} as never,
        },
      );

    assert.isTrue(yield* isolated([]));
    assert.isFalse(yield* isolated([path.join(named, "web")]));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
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
            getShellSnapshot: () => Effect.succeed({ threads: [sideChat], archivedThreads: [] }),
            getThreadRecords: () =>
              Effect.succeed({
                turnItems: Array.from({ length: toolItems }, () => ({ type: "command_execution" })),
              }),
            getCheckpointContext: () => Effect.succeed({ checkpointScopes: [] }),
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
      getShellSnapshot: () =>
        Effect.succeed({
          threads: children,
          archivedThreads: [],
        }),
      getCheckpointContext: () =>
        Effect.succeed({
          checkpointScopes: [],
          runs: name === "held queue" ? [{ status: "queued" }] : [],
        }),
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
      const providerSessionId = ProviderSessionId.make("restore-session");
      const instanceId = ProviderInstanceId.make("restore-instance");
      const checkpointId = CheckpointId.make("restore-checkpoint");
      const scopeId = CheckpointScopeId.make("restore-scope");
      const driver = ProviderDriverKind.make("codex");
      const layerTest = makeRollbackTestLayer({
        projectId,
        workspaceRoot: parent,
        worktreesDir,
        instanceId,
        // A real restore leaves ignored files alone.
        onRestore: () => Effect.void,
        decorateWorkflow: (workflow) => ({
          ...workflow,
          pruneWorktrees: () => Effect.void,
          createWorktree: (input) => {
            const targetPath = input.path ?? worktreePath;
            return fs.makeDirectory(targetPath, { recursive: true }).pipe(
              Effect.andThen(fs.writeFileString(path.join(targetPath, ".git"), "gitdir: x\n")),
              Effect.orDie,
              Effect.as({
                worktree: {
                  path: targetPath,
                  refName: input.newRefName ?? input.refName,
                },
              }),
            );
          },
        }),
        seed: Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("seed:leftover:thread"),
                type: "thread.created",
                threadId,
                occurredAt: NOW,
                payload: makeStoredThread(threadId, projectId, instanceId, {
                  worktreePath,
                  branch: "feature",
                  activeProviderThreadId: providerThreadId,
                }),
              },
              {
                id: EventId.make("seed:leftover:provider-thread"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: NOW,
                payload: {
                  id: providerThreadId,
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver,
                    nativeId: "restore-native-thread",
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: NOW,
                  updatedAt: NOW,
                },
              },
              {
                id: EventId.make("seed:leftover:scope"),
                type: "checkpoint-scope.created",
                threadId,
                occurredAt: NOW,
                payload: {
                  id: scopeId,
                  threadId,
                  runId: null,
                  nodeId: NodeId.make("restore-leftover-node-0"),
                  parentScopeId: null,
                  providerThreadId,
                  kind: "root_run",
                  ordinalWithinParent: 0,
                  advancesAppRunCount: true,
                  cwd: worktreePath,
                  createdAt: NOW,
                },
              },
              {
                id: EventId.make("seed:leftover:checkpoint"),
                type: "checkpoint.captured",
                threadId,
                occurredAt: NOW,
                payload: {
                  id: checkpointId,
                  threadId,
                  scopeId,
                  runId: null,
                  nodeId: NodeId.make("restore-leftover-node-0"),
                  parentCheckpointId: null,
                  ordinalWithinScope: 0,
                  appRunOrdinal: null,
                  ref: CheckpointRef.make("refs/t3/checkpoints/restore-leftover-0"),
                  status: "ready",
                  files: [],
                  capturedAt: NOW,
                },
              },
              {
                id: EventId.make("seed:leftover:run"),
                type: "run.created",
                threadId,
                runId: RunId.make("later-run"),
                occurredAt: NOW,
                payload: {
                  id: RunId.make("later-run"),
                  threadId,
                  ordinal: 1,
                  providerInstanceId: instanceId,
                  modelSelection: { instanceId, model: "test" },
                  providerThreadId,
                  userMessageId: MessageId.make("later-leftover-message"),
                  rootNodeId: null,
                  activeAttemptId: null,
                  status: "completed",
                  requestedAt: NOW,
                  startedAt: NOW,
                  completedAt: NOW,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
            ],
          });
        }),
      });
      yield* CheckpointRollbackService.CheckpointRollbackServiceV2.use((service) =>
        service.execute({
          threadId,
          providerThreadId,
          checkpointId,
          scopeId,
          restoreFiles: true,
        }),
      ).pipe(Effect.provide(layerTest));
      assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
      assert.equal(yield* fs.readFileString(path.join(worktreePath, ".env.local")), "SECRET=1\n");
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom)),
    ),
);
