import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  ExecutionResourceId,
  type ManagedPolicySummary,
  type ModelSelection,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings as ServerSettingsValue,
  ThreadId,
  WorkspaceRevisionId,
} from "@t3tools/contracts";
import { acpPermissionDisposition } from "@t3tools/provider-acp/server/clientPolicy";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkspaceRepositoryResolver from "../workspace/WorkspaceRepositoryResolver.ts";
import * as WorkspaceRestore from "../workspace/WorkspaceRestore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import { workspaceFixture } from "../../testkit/workspaceFixtures.ts";

const projectId = ProjectId.make("project:runtime-policy");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.5",
} satisfies ModelSelection;

function makeThread(input: {
  readonly now: DateTime.Utc;
  readonly worktreePath: string | null;
  readonly runtimeMode?: RuntimeMode;
}): OrchestrationV2AppThread {
  const threadId = ThreadId.make("thread:runtime-policy");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Runtime policy",
    providerInstanceId,
    modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const grokInstanceId = ProviderInstanceId.make("grok");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");
const supportedRuntimeModesByInstance = new Map<ProviderInstanceId, ReadonlyArray<RuntimeMode>>([
  [grokInstanceId, ["approval-required", "auto", "full-access"]],
  [antigravityInstanceId, ["approval-required", "auto-accept-edits", "full-access"]],
]);
const providerInstanceFor = (instanceId: ProviderInstanceId) =>
  ({
    orchestrationAdapter: {
      getCapabilities: () =>
        Effect.succeed({
          workspace: { multipleRoots: instanceId === providerInstanceId, readOnlyRoots: false },
          runtimePolicy: { supportsReadOnly: instanceId === providerInstanceId },
        }),
    },
    snapshot: {
      getSnapshot: Effect.succeed({
        supportedRuntimeModes: supportedRuntimeModesByInstance.get(instanceId),
      } as ServerProvider),
    },
  }) as unknown as ProviderInstance;

const noWorkspace = { folders: [], extraRoots: [] };
const trackedWorkspace = {
  folders: [
    { name: "api", path: "/project-root/api", isGitRepository: true },
    { name: "docs", path: "/elsewhere/docs", isGitRepository: false },
  ],
  extraRoots: ["/elsewhere/docs"],
};

const layerWorkspaceFoldersTest = Layer.succeed(
  WorkspaceFolders.WorkspaceFolders,
  WorkspaceFolders.WorkspaceFolders.of({
    forThread: (input) =>
      Effect.succeed(input.worktreePath === null ? trackedWorkspace : noWorkspace),
    submodules: () => Effect.succeed([]),
    list: () => Effect.succeed({ folders: [] }),
    scan: () =>
      Effect.succeed({
        workspaceRoot: "/project-root",
        isGitRepository: false,
        codeWorkspaceFile: null,
        folders: [],
      }),
  }),
);

function seededProjectStoreLayer(
  trackedFolders: ReadonlyArray<{ readonly name: string; readonly path: string }> = [],
  database: typeof SqlitePersistence.layerMemory = SqlitePersistence.layerMemory,
) {
  const store = ProjectStore.layer.pipe(Layer.provide(database));
  return Layer.effect(
    ProjectStore.ProjectStoreV2,
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      yield* projects.apply({
        sequence: 1,
        eventId: EventId.make("event:runtime-policy:project"),
        type: "project.created",
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-06-21T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/project-root",
          defaultModelSelection: null,
          scripts: [],
          trackedFolders: [...trackedFolders],
          createdAt: "2026-06-21T00:00:00.000Z",
          updatedAt: "2026-06-21T00:00:00.000Z",
        },
      });
      return projects;
    }),
  ).pipe(Layer.provide(store), Layer.provideMerge(database), Layer.orDie);
}

const layerWithPolicy = (
  policy?: ManagedPolicySummary,
  options?: {
    readonly settings?: Partial<ServerSettingsValue>;
    readonly workspaceFolders?: Layer.Layer<WorkspaceFolders.WorkspaceFolders>;
    readonly trackedFolders?: ReadonlyArray<{ readonly name: string; readonly path: string }>;
    readonly database?: typeof SqlitePersistence.layerMemory;
  },
) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(ServerSettings.layerTest(options?.settings ?? {}, policy)),
    Layer.provide(options?.workspaceFolders ?? layerWorkspaceFoldersTest),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(seededProjectStoreLayer(options?.trackedFolders, options?.database)),
  );

const layerTest = layerWithPolicy();

it.effect.each([
  { settings: {}, mode: "global" },
  { settings: { worktreeSharedDependencies: false }, mode: "project" },
  {
    settings: {
      worktreeSharedDependencies: false,
      projectSettingsOverrides: { [projectId]: { worktreeSharedDependencies: true } },
    },
    mode: "global",
  },
])("resolves worktree install environment as $mode", ({ settings, mode }) =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const now = yield* DateTime.now;
    const thread = makeThread({ now, worktreePath: null });
    const workspace = workspaceFixture({ projectId });
    for (const bound of [
      { ...thread, worktreePath: "/worktree" },
      { ...thread, workspace },
    ]) {
      const resolved = yield* policy.resolve({ thread: bound, modelSelection });
      assert.deepEqual(resolved.environment, { PNPM_CONFIG_VIRTUAL_STORE_TYPE: mode });
    }
    const ordinary = yield* policy.resolve({ thread, modelSelection });
    assert.isUndefined(ordinary.environment);
  }).pipe(Effect.provide(layerWithPolicy(undefined, { settings }))),
);

// The real folder resolution over a recorded task folder, for a project that tracks `/tracked/api`.
const layerTaskFolderDb = seededProjectStoreLayer([{ name: "api", path: "/tracked/api" }]);
const layerTaskFolderStore = TaskFolderStore.layer.pipe(
  Layer.provide(layerTaskFolderDb),
  Layer.provide(NodeServices.layer),
);
const layerRealGitDriver = GitVcsDriver.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(
    ServerConfig.layerTest(process.cwd(), { prefix: "runtime-policy-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

const projectionSnapshotLayer = (
  getShellSnapshot: ProjectionStore.ProjectionStoreV2Shape["getShellSnapshot"],
  database: typeof SqlitePersistence.layerMemory = SqlitePersistence.layerMemory,
) => {
  const projectionStore = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(database),
  );
  return Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.map(ProjectionStore.ProjectionStoreV2, (store) =>
      ProjectionStore.ProjectionStoreV2.of({
        ...store,
        getShellSnapshot,
      }),
    ),
  ).pipe(Layer.provide(projectionStore));
};

const workspaceRepositoryResolverTestLayer = (
  overrides: Partial<WorkspaceRepositoryResolver.WorkspaceRepositoryResolver["Service"]>,
) =>
  Layer.succeed(
    WorkspaceRepositoryResolver.WorkspaceRepositoryResolver,
    WorkspaceRepositoryResolver.WorkspaceRepositoryResolver.of({
      inspect: () => Effect.die("unused inspect"),
      inspectIfRepository: () => Effect.succeed(null),
      verify: () => Effect.void,
      verifyRepository: () => Effect.void,
      resolve: () => Effect.die("unused resolve"),
      ...overrides,
    }),
  );
const layerTaskFolderPolicy = layerWithPolicy(undefined, {
  trackedFolders: [{ name: "api", path: "/tracked/api" }],
  workspaceFolders: WorkspaceFolders.layer.pipe(
    Layer.provide(Layer.mergeAll(layerTaskFolderStore, layerRealGitDriver, layerTaskFolderDb)),
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  ),
}).pipe(Layer.provideMerge(layerTaskFolderStore));

it.layer(layerTest)("RuntimePolicyV2", (it) => {
  it.effect("keeps a task's bound directories when project defaults change", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const thread = makeThread({ now, worktreePath: null });
      const workspace = workspaceFixture({ projectId: thread.projectId });
      const bound = yield* policy.resolve({ thread: { ...thread, workspace }, modelSelection });
      assert.equal(bound.cwd, "/tasks/frontend");
      assert.deepEqual(bound.workspace, workspace);
      const unsupported = yield* policy
        .resolve({
          thread: { ...thread, workspace },
          modelSelection: { ...modelSelection, instanceId: grokInstanceId },
        })
        .pipe(Effect.flip);
      assert.equal(unsupported._tag, "RuntimePolicyResolveError");
      assert.equal(
        unsupported.message,
        "This provider does not support multi-repository workspaces.",
      );
      const legacy = yield* policy.resolve({
        thread: { ...thread, projectWorkspaceRoot: "/original-project" },
        modelSelection,
      });
      assert.equal(legacy.cwd, "/original-project");
      const pendingIsolation = {
        ...thread,
        lineage: { ...thread.lineage, isolatedWorkspace: true },
      };
      const unprepared = yield* policy
        .resolve({ thread: pendingIsolation, modelSelection })
        .pipe(Effect.flip);
      assert.equal(unprepared._tag, "RuntimePolicyResolveError");
      yield* policy.resolve({
        thread: pendingIsolation,
        modelSelection,
        preparingWorkspace: true,
      });
      const stillUnprepared = yield* policy
        .resolve({ thread: pendingIsolation, modelSelection })
        .pipe(Effect.flip);
      assert.equal(stillUnprepared._tag, "RuntimePolicyResolveError");
      const prepared = yield* policy.resolve({
        thread: { ...pendingIsolation, workspace },
        modelSelection,
      });
      assert.deepEqual(prepared.workspace, workspace);
      const sideChat = { ...thread, lineage: { ...thread.lineage, sideChat: true } };
      const readOnly = yield* policy.resolve({
        thread: { ...sideChat, workspace },
        modelSelection,
      });
      assert.deepEqual(readOnly.sandboxPolicy, { type: "readOnly" });
      assert.equal(readOnly.approvalPolicy, "never");
      const unsupportedSideChat = yield* policy
        .resolve({
          thread: sideChat,
          modelSelection: { ...modelSelection, instanceId: grokInstanceId },
        })
        .pipe(Effect.flip);
      assert.equal(unsupportedSideChat._tag, "RuntimePolicyResolveError");
    }),
  );
  it.effect("asks for Antigravity command approval when a stored Auto thread falls back", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (runtimeMode: RuntimeMode) =>
        policy.resolve({
          thread: makeThread({ now, worktreePath: null, runtimeMode }),
          modelSelection: { instanceId: antigravityInstanceId, model: "test-model" },
        });
      const request = {
        sessionId: "session-1",
        toolCall: { toolCallId: "command-1", title: "Run command", kind: "execute" as const },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" as const }],
      };
      const auto = yield* resolve("auto");
      assert.equal(auto.runtimeMode, "approval-required");
      assert.equal(acpPermissionDisposition(auto, request), "ask");
      assert.equal(acpPermissionDisposition(yield* resolve("auto-accept-edits"), request), "ask");
      assert.equal(acpPermissionDisposition(yield* resolve("full-access"), request), "allow");
    }),
  );
  it.effect("runs a mode the provider does not offer in Supervised", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const modeFor = (instanceId: ProviderInstanceId, runtimeMode: RuntimeMode) =>
        policy
          .resolve({
            thread: makeThread({ now, worktreePath: null, runtimeMode }),
            modelSelection: { instanceId, model: "test-model" },
          })
          .pipe(Effect.map((resolved) => resolved.runtimeMode));

      assert.equal(yield* modeFor(grokInstanceId, "auto-accept-edits"), "approval-required");
      assert.equal(yield* modeFor(grokInstanceId, "auto"), "auto");
      assert.equal(yield* modeFor(grokInstanceId, "full-access"), "full-access");
      assert.equal(yield* modeFor(providerInstanceId, "auto-accept-edits"), "auto-accept-edits");
    }),
  );

  it.effect("carries tracked folders only for a thread in the project's own checkout", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (worktreePath: string | null) =>
        policy.resolve({ thread: makeThread({ now, worktreePath }), modelSelection });

      assert.deepEqual((yield* resolve(null)).workspaceFolders, trackedWorkspace);
      assert.notProperty(yield* resolve("/work"), "workspaceFolders");
    }),
  );
});

it.layer(layerTaskFolderPolicy)("RuntimePolicyV2 in a task folder", (it) => {
  it.effect("reaches the task folder's worktrees, never the checkouts they were made from", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const taskFolders = yield* TaskFolderStore.TaskFolderStore;
      const worktreePath = "/worktrees/task/project-root";
      yield* taskFolders.put({
        root: "/worktrees/task",
        projectId,
        projectRoot: "/project-root",
        anchor: "/",
        projectPath: worktreePath,
        projectIsWorktree: true,
        repositories: [
          {
            repositoryPath: "/tracked/api",
            worktreePath: "/worktrees/task/tracked/api",
            name: "api",
          },
        ],
      });

      const { workspaceFolders } = yield* policy.resolve({
        thread: makeThread({ now: yield* DateTime.now, worktreePath }),
        modelSelection,
      });

      assert.deepEqual(
        {
          folders: workspaceFolders?.folders.map((folder) => folder.path),
          roots: workspaceFolders?.extraRoots,
        },
        { folders: ["/worktrees/task/tracked/api"], roots: ["/worktrees/task/tracked/api"] },
      );
    }),
  );
});

it.effect(
  "prevents a legacy task from entering a checkout claimed by an active multi-repository task",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const thread = makeThread({ now, worktreePath: null });
      const workspace = workspaceFixture({ projectId });
      const projection = ProjectionStore.emptyProjection({
        type: "thread.created",
        id: EventId.make("created"),
        threadId: ThreadId.make("other"),
        occurredAt: now,
        payload: {
          ...thread,
          id: ThreadId.make("other"),
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: ThreadId.make("other"),
          },
          workspace,
        },
      });
      const sharedDatabase = SqlitePersistence.layerMemory;
      const sharedLayer = Layer.mergeAll(
        layerWithPolicy(undefined, { database: sharedDatabase }).pipe(
          Layer.provide(
            Layer.mergeAll(
              projectionSnapshotLayer(() =>
                Effect.succeed({
                  schemaVersion: 2,
                  snapshotSequence: 1,
                  threads: [
                    { ...ProjectionStore.threadShellFromProjection(projection), status: "running" },
                  ],
                  archivedThreads: [],
                }),
              ),
              workspaceRepositoryResolverTestLayer({
                inspect: () => Effect.succeed(workspace.resources[1]!.identity),
                inspectIfRepository: () => Effect.succeed(workspace.resources[1]!.identity),
              }),
            ),
          ),
        ),
        sharedDatabase,
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads
            (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
             created_at, updated_at, payload_json)
          VALUES ('other', ${projectId}, 'Other', 'codex', 'full-access', 'default',
            '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z', ${JSON.stringify({ workspace })})
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES ('run:other', 'other', 1, 'codex', 'running', '2026-12-09T00:00:00.000Z', '{}')
        `;
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        const result = yield* policy.resolve({ thread, modelSelection }).pipe(Effect.result);
        assert.isTrue(result._tag === "Failure");
        const remountedWorkspace = {
          ...workspace,
          bindings: workspace.bindings.map((binding) => ({
            ...binding,
            resourceId: ExecutionResourceId.make(`${binding.resourceId}:after-remount`),
          })),
          resources: workspace.resources.map((resource) => ({
            ...resource,
            id: ExecutionResourceId.make(`${resource.id}:after-remount`),
          })),
        };
        const remounted = yield* policy
          .resolve({ thread: { ...thread, workspace: remountedWorkspace }, modelSelection })
          .pipe(Effect.result);
        assert.isTrue(remounted._tag === "Failure");
        yield* policy.resolve({
          thread: { ...thread, lineage: { ...thread.lineage, isolatedWorkspace: true } },
          modelSelection,
          preparingWorkspace: true,
        });
        const sideChat = { ...thread, lineage: { ...thread.lineage, sideChat: true } };
        const readOnly = yield* policy.resolve({ thread: sideChat, modelSelection });
        assert.deepEqual(readOnly.sandboxPolicy, { type: "readOnly" });
        const boundReadOnly = yield* policy.resolve({
          thread: { ...sideChat, workspace },
          modelSelection,
        });
        assert.equal(boundReadOnly.approvalPolicy, "never");
        const readOnlyDelegated = {
          ...thread,
          lineage: { ...thread.lineage, readOnlyWorkspace: true },
        };
        const delegatedReadOnly = yield* policy.resolve({
          thread: readOnlyDelegated,
          modelSelection,
        });
        assert.deepEqual(delegatedReadOnly.sandboxPolicy, { type: "readOnly" });
        assert.equal(delegatedReadOnly.approvalPolicy, "never");
        const boundDelegatedReadOnly = yield* policy.resolve({
          thread: { ...readOnlyDelegated, workspace },
          modelSelection,
        });
        assert.deepEqual(boundDelegatedReadOnly.sandboxPolicy, { type: "readOnly" });
        assert.equal(boundDelegatedReadOnly.approvalPolicy, "never");
        const unsupportedDelegatedReadOnly = yield* policy
          .resolve({
            thread: readOnlyDelegated,
            modelSelection: { instanceId: grokInstanceId, model: "grok-4" },
          })
          .pipe(Effect.result);
        assert.isTrue(unsupportedDelegatedReadOnly._tag === "Failure");
        const inPlaceFork = {
          ...thread,
          id: ThreadId.make("fork-child"),
          workspace,
          lineage: {
            parentThreadId: ThreadId.make("other"),
            relationshipToParent: "fork" as const,
            rootThreadId: ThreadId.make("other"),
          },
        };
        const resolvedFork = yield* policy.resolve({ thread: inPlaceFork, modelSelection });
        assert.equal(resolvedFork.cwd, "/tasks/frontend");
      }).pipe(Effect.provide(sharedLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);
it.layer(
  layerWithPolicy({
    organization: "Example Corp",
    lockedSettings: [],
    limits: { maxRuntimeMode: "auto-accept-edits" },
  }),
)("RuntimePolicyV2 under a runtime mode ceiling", (it) => {
  it.effect("refuses to start a turn above the ceiling, such as one resumed after a restart", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (runtimeMode: RuntimeMode) =>
        policy.resolve({
          thread: makeThread({ now, worktreePath: "/work", runtimeMode }),
          modelSelection,
        });

      const refused = yield* resolve("full-access").pipe(Effect.flip);
      assert.equal(refused._tag, "RuntimePolicyAboveCeilingError");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      const allowed = yield* resolve("auto-accept-edits");
      assert.equal(allowed.runtimeMode, "auto-accept-edits");
      assert.equal(allowed.maxRuntimeMode, "auto-accept-edits");
    }),
  );
});

it.effect("skips repository probes for a real non-Git directory in both resolution branches", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-policy-" });
    const now = yield* DateTime.now;
    const thread = makeThread({ now, worktreePath: null });
    const workspace = workspaceFixture({ projectId });
    // A second workspace so the peer matches only by directory, not by bound resource.
    const baseWorkspace = workspaceFixture({ projectId });
    const otherWorkspace = {
      ...baseWorkspace,
      id: WorkspaceRevisionId.make("workspace:other"),
      resources: baseWorkspace.resources.map((resource) => ({
        ...resource,
        id: ExecutionResourceId.make(`${resource.id}:other`),
        checkoutRoot: resource.checkoutRoot.replace("/tasks/", "/elsewhere/"),
      })),
      bindings: baseWorkspace.bindings.map((binding) => ({
        ...binding,
        resourceId: ExecutionResourceId.make(`${binding.resourceId}:other`),
        executionPath: binding.executionPath.replace("/tasks/", "/elsewhere/"),
      })),
    };
    const busyThread = {
      ...thread,
      id: ThreadId.make("thread:busy"),
      worktreePath: directory,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("thread:busy"),
      },
    };
    const peerWorkspaceThread = {
      ...thread,
      id: ThreadId.make("thread:workspace-peer"),
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make("thread:workspace-peer"),
      },
      workspace: otherWorkspace,
    };
    const shellOf = (payload: OrchestrationV2AppThread) =>
      ProjectionStore.threadShellFromProjection(
        ProjectionStore.emptyProjection({
          type: "thread.created",
          id: EventId.make("created"),
          threadId: payload.id,
          occurredAt: now,
          payload,
        }),
      );
    const sharedLayer = layerTest.pipe(
      Layer.provide(
        Layer.mergeAll(
          projectionSnapshotLayer(() =>
            Effect.succeed({
              schemaVersion: 2,
              snapshotSequence: 1,
              threads: [
                { ...shellOf(busyThread), status: "running" as const },
                shellOf(peerWorkspaceThread),
              ],
              archivedThreads: [],
            }),
          ),
          workspaceRepositoryResolverTestLayer({
            inspect: () => Effect.die("a non-Git directory must not be inspected"),
            inspectIfRepository: () => Effect.die("a non-Git directory must not be inspected"),
          }),
        ),
      ),
    );
    const resolveWith = (subject: OrchestrationV2AppThread) =>
      RuntimePolicy.RuntimePolicyV2.use((policy) =>
        policy.resolve({ thread: subject, modelSelection }),
      ).pipe(Effect.provide(sharedLayer));

    const bound = yield* resolveWith({ ...thread, workspace });
    assert.equal(bound.cwd, "/tasks/frontend");
    const legacy = yield* resolveWith({ ...thread, projectWorkspaceRoot: directory });
    assert.equal(legacy.cwd, directory);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const narrowedSnapshotCalls: Array<ProjectionStore.ShellSnapshotOptions | undefined> = [];
const layerNarrowedSnapshot = layerTest.pipe(
  Layer.provide(
    Layer.mergeAll(
      projectionSnapshotLayer((options) =>
        Effect.sync(() => {
          narrowedSnapshotCalls.push(options);
          return { schemaVersion: 2, snapshotSequence: 1, threads: [], archivedThreads: [] };
        }),
      ),
      workspaceRepositoryResolverTestLayer({
        inspect: () => Effect.die("a narrowed snapshot must not need an inspect"),
        inspectIfRepository: () => Effect.die("a narrowed snapshot must not need an inspect"),
        verify: () => Effect.void,
      }),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(NodeServices.layer),
);

it.effect("narrows the shell snapshot to candidate threads when SQL is available", () =>
  Effect.gen(function* () {
    narrowedSnapshotCalls.length = 0;
    const sql = yield* SqlClient.SqlClient;
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const now = yield* DateTime.now;
    const workspace = workspaceFixture({ projectId });
    const busyThreadId = ThreadId.make("thread:busy");
    const peerThreadId = ThreadId.make("thread:workspace-peer");
    const insertThread = (threadId: ThreadId, payload: object) => sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
         created_at, updated_at, payload_json)
      VALUES (${threadId}, ${projectId}, 'Peer', 'codex', 'full-access', 'default',
        '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z', ${JSON.stringify(payload)})
    `;
    const resolveWorkspaceThread = () =>
      policy.resolve({
        thread: { ...makeThread({ now, worktreePath: null }), workspace },
        modelSelection,
      });
    const resolveLegacyThread = () =>
      policy.resolve({
        thread: {
          ...makeThread({ now, worktreePath: null }),
          projectWorkspaceRoot: "/project-root",
        },
        modelSelection,
      });

    const { queries, trace } = traceSqlRouting();

    const assertPlanUsesPartialIndexes = (
      plan: ReadonlyArray<string>,
      allowRestoreScan = false,
    ) => {
      assert.isFalse(plan.includes("SCAN i"), `unexpected SCAN i in:\n${plan.join("\n")}`);
      assert.isFalse(
        plan.some((detail) => /\bSCAN (?:t|pt)\b(?! USING (?:COVERING )?INDEX)/.test(detail)),
        `unexpected table scan in:\n${plan.join("\n")}`,
      );
      if (!allowRestoreScan) {
        assert.isFalse(
          plan.some((detail) => detail.includes("SCAN orchestration_v2_projection_threads")),
          `unexpected threads table scan in:\n${plan.join("\n")}`,
        );
      }
      const planText = plan.join("\n");
      assert.include(planText, "orchestration_v2_projection_runs_recovery_idx");
      assert.include(planText, "orchestration_v2_projection_provider_threads_pending_tasks_idx");
      assert.include(planText, "orchestration_v2_projection_turn_items_shell_pending_idx");
      assert.include(planText, "orchestration_v2_projection_threads_pull_requests_idx");
      assert.include(
        planText,
        "SEARCH t USING INDEX sqlite_autoindex_orchestration_v2_projection_threads_1",
      );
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
    };

    // No busy thread: the full 1,500-thread snapshot is never loaded.
    yield* trace(resolveWorkspaceThread());
    assert.deepEqual(narrowedSnapshotCalls, []);

    const busyCandidateQuery = queries.find((entry) =>
      entry.query.includes("FROM orchestration_v2_projection_subagents task"),
    )?.query;
    assert.isDefined(busyCandidateQuery);
    const busyPlan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${busyCandidateQuery}`,
      ["thread:runtime-policy"],
    )).map((row) => row.detail);
    assertPlanUsesPartialIndexes(busyPlan);

    // Non-workspace thread resolution also avoids full table scans via the materialized CTE.
    queries.length = 0;
    yield* trace(resolveLegacyThread());
    assert.deepEqual(narrowedSnapshotCalls, []);
    const workspaceCandidateQuery = queries.find((entry) =>
      entry.query.includes("$.workspace"),
    )?.query;
    assert.isDefined(workspaceCandidateQuery);
    const workspacePlan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${workspaceCandidateQuery}`,
      ["thread:runtime-policy"],
    )).map((row) => row.detail);
    assertPlanUsesPartialIndexes(workspacePlan);

    // An idle thread is not a candidate.
    yield* insertThread(busyThreadId, {});
    yield* resolveWorkspaceThread();
    assert.deepEqual(narrowedSnapshotCalls, []);

    // A running run makes exactly that thread the snapshot's only target.
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('run:busy', ${busyThreadId}, 1, 'codex', 'running',
        '2026-12-09T00:00:00.000Z', '{}')
    `;
    yield* resolveWorkspaceThread();
    assert.deepEqual(narrowedSnapshotCalls, [{ threadIds: [busyThreadId] }]);
    narrowedSnapshotCalls.length = 0;

    // A settled app-owned subagent with owed completion delivery is still found via the partial index.
    const owedThreadId = ThreadId.make("thread:owed-subagent");
    yield* insertThread(owedThreadId, {});
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('run:owed', ${owedThreadId}, 1, 'codex', 'completed',
        '2026-12-09T00:00:00.000Z',
        ${JSON.stringify({ delegatedCompletion: { disposition: "open", delivery: { messageId: "msg:1" } } })})
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, run_id, parent_node_id, provider, origin, status,
         completion_delivery_state, updated_at, payload_json)
      VALUES ('node:subagent:owed', ${owedThreadId}, 'run:owed', 'node:root', 'codex',
        'app_owned', 'completed', 'pending', '2026-12-09T00:00:00.000Z', '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('item:subagent:owed', ${owedThreadId}, 'run:owed', 'node:subagent:owed', 1,
        'subagent', 'completed', '2026-12-09T00:00:00.000Z', '{}')
    `;
    yield* resolveWorkspaceThread();
    assert.lengthOf(narrowedSnapshotCalls, 1);
    assert.deepEqual(
      [...(narrowedSnapshotCalls[0]?.threadIds ?? [])].toSorted(),
      [busyThreadId, owedThreadId].toSorted(),
    );
    narrowedSnapshotCalls.length = 0;

    // A legacy thread with no workspace peers skips both the snapshot and the probe.
    yield* resolveLegacyThread();
    assert.deepEqual(narrowedSnapshotCalls, []);

    // An idle workspace peer without pending restores is not a candidate.
    yield* insertThread(peerThreadId, { workspace: { id: "workspace:peer" } });
    yield* resolveLegacyThread();
    assert.deepEqual(narrowedSnapshotCalls, []);

    // An active run on the workspace peer makes it the snapshot's sole target.
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('run:peer', ${peerThreadId}, 1, 'codex', 'running',
        '2026-12-09T00:00:00.000Z', '{}')
    `;
    yield* resolveLegacyThread();
    assert.deepEqual(narrowedSnapshotCalls, [{ threadIds: [peerThreadId] }]);
    narrowedSnapshotCalls.length = 0;

    // A watched PR (not stack-dismissed) and a pending background task also surface as candidates.
    const watchedPrThreadId = ThreadId.make("thread:watched-pr");
    const dismissedPrThreadId = ThreadId.make("thread:dismissed-pr");
    const bgTaskThreadId = ThreadId.make("thread:bg-task");
    yield* insertThread(watchedPrThreadId, {
      workspace: { id: "workspace:watched-pr" },
      pullRequests: [{ number: 1, watch: { checksPending: true } }],
    });
    yield* insertThread(dismissedPrThreadId, {
      workspace: { id: "workspace:dismissed-pr" },
      pullRequests: [{ number: 2, source: "stack-dismissed", watch: { checksPending: true } }],
    });
    yield* insertThread(bgTaskThreadId, { workspace: { id: "workspace:bg-task" } });
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, owner_node_id, provider, provider_session_id,
         status, updated_at, payload_json)
      VALUES ('provider-thread:bg', ${bgTaskThreadId}, 'node:bg', 'codex', 'session:bg',
        'idle', '2026-12-09T00:00:00.000Z',
        ${JSON.stringify({ pendingBackgroundTasks: [{ id: "bg:1", kind: "background_task" }] })})
    `;
    yield* resolveWorkspaceThread();
    assert.lengthOf(narrowedSnapshotCalls, 1);
    assert.deepEqual(
      [...(narrowedSnapshotCalls[0]?.threadIds ?? [])].toSorted(),
      [bgTaskThreadId, busyThreadId, owedThreadId, peerThreadId, watchedPrThreadId].toSorted(),
    );
    narrowedSnapshotCalls.length = 0;

    yield* resolveLegacyThread();
    assert.lengthOf(narrowedSnapshotCalls, 1);
    assert.deepEqual(
      [...(narrowedSnapshotCalls[0]?.threadIds ?? [])].toSorted(),
      [bgTaskThreadId, peerThreadId, watchedPrThreadId].toSorted(),
    );
    narrowedSnapshotCalls.length = 0;

    // A real non-Git directory skips both SQL/snapshot hydration and inspect even with a busy peer.
    const fs = yield* FileSystem.FileSystem;
    const nonGitDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-policy-sql-" });
    yield* policy.resolve({
      thread: { ...makeThread({ now, worktreePath: null }), projectWorkspaceRoot: nonGitDir },
      modelSelection,
    });
    assert.deepEqual(narrowedSnapshotCalls, []);
  }).pipe(Effect.provide(layerNarrowedSnapshot)),
);

it.effect(
  "includes idle workspace peers with pending workspace restores and blocks legacy dispatch",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const workspace = workspaceFixture({ projectId });
      const peerThreadId = ThreadId.make("thread:restore-peer");
      const peerThread: OrchestrationV2AppThread = {
        ...makeThread({ now, worktreePath: null }),
        id: peerThreadId,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: peerThreadId,
        },
        workspace,
      };
      const peerProjection = ProjectionStore.emptyProjection({
        type: "thread.created",
        id: EventId.make("created"),
        threadId: peerThreadId,
        occurredAt: now,
        payload: peerThread,
      });
      const sharedDatabase = SqlitePersistence.layerMemory;
      const snapshotCalls: Array<ProjectionStore.ShellSnapshotOptions | undefined> = [];
      const resolverLayer = workspaceRepositoryResolverTestLayer({
        inspect: () => Effect.succeed(workspace.resources[0]!.identity),
        inspectIfRepository: () => Effect.succeed(workspace.resources[0]!.identity),
        verify: () => Effect.void,
      });
      const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
        prefix: "runtime-policy-restore-",
      }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
      const vcsLayer = VcsDriverRegistry.layer.pipe(
        Layer.provide(VcsProcess.layer),
        Layer.provide(serverConfigLayer),
      );
      const checkpointLayer = CheckpointStore.layer.pipe(Layer.provide(vcsLayer));
      const terminalLayer = Layer.effect(
        TerminalManager.TerminalManager,
        Effect.flatMap(ServerConfig.ServerConfig, (config) =>
          TerminalManager.makeWithOptions({
            logsDir: config.terminalLogsDir,
            ptyAdapter: { spawn: () => Effect.die("unused pty") },
          }),
        ),
      ).pipe(Layer.provide(ProcessRunner.layer), Layer.provide(serverConfigLayer));
      const restoreLayer = WorkspaceRestore.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            resolverLayer,
            terminalLayer,
            checkpointLayer,
            sharedDatabase,
            NodeCrypto.layer,
          ),
        ),
      );
      const policyLayer = Layer.mergeAll(
        layerWithPolicy(undefined, { database: sharedDatabase }).pipe(
          Layer.provide(
            Layer.mergeAll(
              projectionSnapshotLayer(
                (options) =>
                  Effect.sync(() => {
                    snapshotCalls.push(options);
                    return {
                      schemaVersion: 2,
                      snapshotSequence: 1,
                      threads: options?.threadIds?.includes(peerThreadId)
                        ? [ProjectionStore.threadShellFromProjection(peerProjection)]
                        : [],
                      archivedThreads: [],
                    };
                  }),
                sharedDatabase,
              ),
              resolverLayer,
              restoreLayer,
            ),
          ),
        ),
        sharedDatabase,
      );
      const policy = yield* RuntimePolicy.RuntimePolicyV2.pipe(Effect.provide(policyLayer));

      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
           created_at, updated_at, payload_json)
        VALUES (${peerThreadId}, ${projectId}, 'Restore peer', 'codex', 'full-access', 'default',
          '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z', ${JSON.stringify(peerThread)})
      `;

      const resolveLegacyThread = () =>
        policy.resolve({
          thread: {
            ...makeThread({ now, worktreePath: null }),
            projectWorkspaceRoot: "/project-root",
          },
          modelSelection,
        });

      // Idle peer without any pending restore is skipped.
      const { queries, trace } = traceSqlRouting();
      yield* trace(resolveLegacyThread());
      assert.deepEqual(snapshotCalls, []);
      const restoreCandidateQuery = queries.find((entry) =>
        entry.query.includes("workspace_restores j"),
      )?.query;
      assert.isDefined(restoreCandidateQuery);
      const restorePlan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${restoreCandidateQuery}`,
        ["thread:runtime-policy"],
      )).map((row) => row.detail);
      const restorePlanText = restorePlan.join("\n");
      assert.include(restorePlanText, "orchestration_v2_projection_runs_recovery_idx");
      assert.include(restorePlanText, "orchestration_v2_projection_threads_pull_requests_idx");
      assert.include(
        restorePlanText,
        "SEARCH t USING INDEX sqlite_autoindex_orchestration_v2_projection_threads_1",
      );
      const restoreJoinStep = restorePlan.findIndex((detail) => detail.startsWith("SCAN j"));
      const restoreThreadStep = restorePlan.findIndex((detail) => detail.startsWith("SCAN wt"));
      assert.isAtLeast(restoreJoinStep, 0);
      assert.isAbove(restoreThreadStep, restoreJoinStep);

      // Direct thread_id match in workspace_restores includes the idle peer and blocks dispatch.
      yield* sql`
        INSERT INTO workspace_restores (thread_id, stage, payload_json)
        VALUES (${peerThreadId}, 'recovery-required', '{}')
      `;
      const directFailure = yield* resolveLegacyThread().pipe(Effect.flip);
      assert.equal(directFailure._tag, "RuntimePolicyResolveError");
      assert.deepEqual(snapshotCalls, [{ threadIds: [peerThreadId] }]);
      snapshotCalls.length = 0;

      // Completed restore is no longer blocking or hydrated.
      yield* sql`
        UPDATE workspace_restores SET stage = 'complete' WHERE thread_id = ${peerThreadId}
      `;
      yield* resolveLegacyThread();
      assert.deepEqual(snapshotCalls, []);

      // Shared resource.id match in workspace_restores includes the idle peer and blocks dispatch.
      yield* sql`
        INSERT INTO workspace_restores (thread_id, stage, payload_json)
        VALUES ('thread:other-restoring', 'backing-up', ${JSON.stringify({ workspace })})
      `;
      const sharedFailure = yield* resolveLegacyThread().pipe(Effect.flip);
      assert.equal(sharedFailure._tag, "RuntimePolicyResolveError");
      assert.deepEqual(snapshotCalls, [{ threadIds: [peerThreadId] }]);
    }).pipe(Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, NodeServices.layer))),
);
