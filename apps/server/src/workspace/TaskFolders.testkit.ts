import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ProjectTrackedFolder } from "@t3tools/contracts/project";
import type { TaskFolderError } from "@t3tools/contracts/workspaceFolders";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as LayoutCommandApprovals from "./LayoutCommandApprovals.ts";
import * as LayoutCommandApprovalWrites from "./LayoutCommandApprovalWrites.ts";
import * as TaskFolders from "./TaskFolders.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";

export const taskFoldersTestProjectId = ProjectId.make("project:task-folders");

/** Dynamic project and thread state the test fills in once its folders exist. */
export interface TaskFoldersTestState {
  workspaceRoot: string;
  trackedFolders: ReadonlyArray<ProjectTrackedFolder>;
  thread: { worktreePath: string | null; branch: string | null } | null;
  /** Runs after each read of an approval, in the fiber that asked. */
  onApprovalRead?: Effect.Effect<void>;
  /** Runs once the thread worktree query has returned its snapshot. */
  onWorktreePathsRead?: Effect.Effect<void>;
  /** Runs after each listing of a repository's branches, in the fiber that asked. */
  onBranchListing?: Effect.Effect<void>;
  /** Runs before each worktree checkout reaches Git, in the fiber that asked. */
  onCreateWorktree?: (cwd: string) => Effect.Effect<void>;
  /**
   * Set when the test writes a new checkout's index: the background refresh otherwise takes
   * index.lock at some later moment, and a Git command that meets it fails.
   */
  refreshIndexBeforeReturning?: boolean;
  /** Runs before each layout command starts, while it holds the project's turn. */
  onLayoutCommand?: Effect.Effect<void>;
  /** Runs in place of forgetting a task folder's record. */
  onForget?: Effect.Effect<void, TaskFolderError>;
  /** Folders of other registered projects. */
  otherProjectRoots?: ReadonlyArray<string>;
}

/** The real service, workflow, and stores over real Git, with hooks for concurrency tests. */
export const layerTaskFoldersWithGit = (
  state: TaskFoldersTestState,
  policy?: ManagedPolicyDocument,
) => {
  const sqlite = SqlitePersistence.layerMemory;
  const layerWorkflow = Layer.effect(
    GitWorkflowService.GitWorkflowService,
    Effect.map(GitWorkflowService.GitWorkflowService, (workflow) =>
      GitWorkflowService.GitWorkflowService.of({
        ...workflow,
        createWorktree: (input, options) =>
          (state.onCreateWorktree?.(input.cwd) ?? Effect.void).pipe(
            Effect.andThen(
              workflow.createWorktree(input, {
                ...options,
                ...(state.refreshIndexBeforeReturning ? { refreshIndexBeforeReturning: true } : {}),
              }),
            ),
          ),
        listLocalBranchNames: (cwd) =>
          workflow
            .listLocalBranchNames(cwd)
            .pipe(Effect.tap(() => Effect.suspend(() => state.onBranchListing ?? Effect.void))),
      }),
    ),
  ).pipe(
    Layer.provide(GitWorkflowService.layerGitOnly),
    Layer.provide(VcsDriverRegistry.layer),
    Layer.provide(VcsProcess.layer),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const project = (): ProjectStore.ProjectRow => ({
    projectId: taskFoldersTestProjectId,
    title: "Shop",
    hasCustomTitle: false,
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    faviconPath: null,
    projectIcon: null,
    scripts: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-21T00:00:00.000Z",
    updatedAt: "2026-06-21T00:00:00.000Z",
    deletedAt: null,
    workspaceRoot: state.workspaceRoot,
    trackedFolders: state.trackedFolders,
  });
  const layerProjectStore = Layer.effect(
    ProjectStore.ProjectStoreV2,
    Effect.map(ProjectStore.ProjectStoreV2, (store) =>
      ProjectStore.ProjectStoreV2.of({
        ...store,
        get: () => Effect.succeedSome(project()),
        listShells: () =>
          Effect.sync(() =>
            [state.workspaceRoot, ...(state.otherProjectRoots ?? [])].map((workspaceRoot) => ({
              ...project(),
              id: taskFoldersTestProjectId,
              title: workspaceRoot.split(/[\\/]/).at(-1)!,
              workspaceRoot,
              repositoryIdentity: null,
            })),
          ),
        findActiveByWorkspaceRoot: (workspaceRoot) =>
          Effect.succeed(
            workspaceRoot === state.workspaceRoot ? Option.some(project()) : Option.none(),
          ),
      }),
    ),
  ).pipe(Layer.provide(ProjectStore.layer), Layer.provide(sqlite));
  const layerProjectionStore = Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.map(ProjectionStore.ProjectionStoreV2, (store) =>
      ProjectionStore.ProjectionStoreV2.of({
        ...store,
        getThreadWorktreePaths: (options) =>
          store
            .getThreadWorktreePaths(options)
            .pipe(Effect.tap(() => state.onWorktreePathsRead ?? Effect.void)),
        getThreadShell: () =>
          Effect.succeed(
            state.thread === null
              ? null
              : ({
                  projectId: taskFoldersTestProjectId,
                  deletedAt: null,
                  ...state.thread,
                } as OrchestrationV2ThreadShell),
          ),
      }),
    ),
  ).pipe(
    Layer.provide(ProjectionStore.layer),
    Layer.provide(sqlite),
    Layer.provide(NodeCrypto.layer),
  );
  return TaskFolders.layer.pipe(
    Layer.provideMerge(
      Layer.effect(
        TaskFolderStore.TaskFolderStore,
        Effect.map(TaskFolderStore.TaskFolderStore, (store) =>
          TaskFolderStore.TaskFolderStore.of({
            ...store,
            remove: (root) => Effect.suspend(() => state.onForget ?? store.remove(root)),
          }),
        ),
      ).pipe(Layer.provide(TaskFolderStore.layer)),
    ),
    // The write side too: a test approves a command the way a person's client does.
    Layer.provideMerge(
      Layer.merge(
        Layer.effect(
          LayoutCommandApprovals.LayoutCommandApprovals,
          Effect.map(LayoutCommandApprovals.LayoutCommandApprovals, (approvals) =>
            LayoutCommandApprovals.LayoutCommandApprovals.of({
              isApproved: (input) =>
                approvals
                  .isApproved(input)
                  .pipe(
                    Effect.tap(() => Effect.suspend(() => state.onApprovalRead ?? Effect.void)),
                  ),
            }),
          ),
        ).pipe(Layer.provide(LayoutCommandApprovals.layer)),
        LayoutCommandApprovalWrites.layer,
      ),
    ),
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provide(layerWorkflow),
    Layer.provide(
      Layer.mergeAll(
        layerProjectStore,
        layerProjectionStore,
        ServerSettings.layerTest(),
        sqlite,
        Layer.effect(
          VcsProcess.VcsProcess,
          Effect.map(VcsProcess.VcsProcess, (processes) =>
            VcsProcess.VcsProcess.of({
              run: (input) =>
                Effect.suspend(() =>
                  input.operation === "TaskFolders.worktreeLayout"
                    ? (state.onLayoutCommand ?? Effect.void)
                    : Effect.void,
                ).pipe(Effect.andThen(processes.run(input))),
            }),
          ),
        ).pipe(Layer.provide(VcsProcess.layer.pipe(Layer.provide(NodeServices.layer)))),
      ),
    ),
  );
};

/**
 * Approves the project's layout commands as its file holds them now, the way the client RPC
 * records a person's approval.
 */
export const approveLayoutCommands = Effect.gen(function* () {
  const taskFolders = yield* TaskFolders.TaskFolders;
  const writes = yield* LayoutCommandApprovalWrites.LayoutCommandApprovalWrites;
  const { commands } = yield* taskFolders.layoutCommands(taskFoldersTestProjectId);
  yield* Effect.forEach(
    commands,
    ({ kind, command }) => writes.set({ projectId: taskFoldersTestProjectId, kind, command }),
    { discard: true },
  );
});

/** Withdraws the approval of the project's `create` command, as Revoke in its settings does. */
export const revokeCreateCommand = Effect.flatMap(
  LayoutCommandApprovalWrites.LayoutCommandApprovalWrites,
  (writes) => writes.set({ projectId: taskFoldersTestProjectId, kind: "create", command: null }),
);
