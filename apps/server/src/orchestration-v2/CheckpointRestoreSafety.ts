import {
  isLiveSubagentShell,
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadShell,
  type TaskFolder,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type { ProjectionStoreV2 } from "./ProjectionStore.ts";
import type * as ProjectStore from "./ProjectStore.ts";

const UNFINISHED_RUN_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);
// Failed stays out: errored sessions can keep streaming into the worktree.
const STOPPED_SUBAGENT_STATUSES = new Set(["completed", "interrupted", "cancelled"]);

export const SHARED_WORKSPACE_RESTORE_MESSAGE =
  "File restore requires an isolated worktree. This workspace may contain changes from another thread or a side chat. Rewind the conversation without restoring files instead, or delete side chats you no longer need.";

// Check isolation at admission and rollback; checkpoints restore whole checkouts, which may become shared.
const isCheckoutRestoreIsolated = Effect.fn("orchestrationV2.isCheckpointRestoreIsolated")(
  function* (
    thread: Pick<OrchestrationV2AppThread, "id" | "worktreePath">,
    scope: Pick<OrchestrationV2CheckpointScope, "cwd">,
    /** The task folder the thread works in: a file restore reaches its repository worktrees too. */
    taskFolder: Pick<TaskFolder, "repositories"> | null,
    dependencies: {
      readonly fileSystem: FileSystem.FileSystem;
      readonly projections: ProjectionStoreV2["Service"];
      readonly projects: ProjectStore.ProjectStoreV2["Service"];
      readonly path: Path.Path;
      readonly workspaceFolders: Pick<WorkspaceFolders.WorkspaceFolders["Service"], "forThread">;
    },
  ) {
    const { fileSystem, projections, projects, path } = dependencies;
    const contains = (parent: string, child: string) => {
      const relative = path.relative(parent, child);
      return (
        relative === "" ||
        (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
      );
    };
    const worktreePath = thread.worktreePath;
    let shared = worktreePath == null;
    if (!shared && worktreePath !== null) {
      // Storage cleanup may have removed the worktree; rollback recreates it.
      const resolve = Effect.fnUntraced(function* (target: string) {
        let cursor = path.resolve(target);
        const trailing: Array<string> = [];
        for (;;) {
          const resolved = yield* fileSystem.realPath(cursor).pipe(
            Effect.catchIf(
              (error) => error.reason._tag === "NotFound",
              (_error) => Effect.succeed(null),
            ),
          );
          if (resolved !== null) {
            return trailing.length === 0 ? resolved : path.join(resolved, ...trailing.toReversed());
          }
          const parent = path.dirname(cursor);
          if (parent === cursor) {
            return trailing.length === 0 ? cursor : path.join(cursor, ...trailing.toReversed());
          }
          trailing.push(path.basename(cursor));
          cursor = parent;
        }
      });
      const cwd = yield* resolve(scope.cwd);
      const worktreeCwd = yield* resolve(worktreePath);
      shared = cwd !== worktreeCwd;
      if (!shared) {
        const restored = [
          cwd,
          ...(yield* Effect.forEach(taskFolder?.repositories ?? [], (repository) =>
            resolve(repository.worktreePath),
          )),
        ];
        const shell = yield* projections.getShellSnapshot();
        const threads = [...shell.threads, ...shell.archivedThreads];
        const threadsById = new Map(threads.map((candidate) => [candidate.id, candidate]));
        const subagentAncestors = (candidate: OrchestrationV2ThreadShell) => {
          const ancestors: OrchestrationV2AppThread["id"][] = [];
          const seen = new Set<string>();
          let current: OrchestrationV2ThreadShell | undefined = candidate;
          while (current !== undefined && !seen.has(current.id)) {
            seen.add(current.id);
            if (current.lineage.relationshipToParent !== "subagent") return undefined;
            const parentId: OrchestrationV2AppThread["id"] | null = current.lineage.parentThreadId;
            if (parentId === null) return undefined;
            ancestors.push(parentId);
            if (parentId === thread.id) return ancestors;
            current = threadsById.get(parentId);
          }
          return undefined;
        };
        const ancestorProviders = new Map<
          OrchestrationV2AppThread["id"],
          ReadonlyArray<OrchestrationV2ProviderThread>
        >();
        const checkedPaths = new Set<string>();
        const folderPathsByWorkspace = new Map<string, ReadonlyArray<string>>();
        for (const otherThread of threads) {
          if (otherThread.id === thread.id || otherThread.deletedAt !== null) continue;
          // An idle read-only shared thread that only answered questions never touched the shared worktree.
          if (
            (otherThread.lineage.sideChat === true ||
              otherThread.lineage.readOnlyWorkspace === true) &&
            otherThread.activeRunId === null &&
            otherThread.worktreePath === worktreePath
          ) {
            const { turnItems } = yield* projections.getThreadRecords(
              otherThread.id,
              ["turnItems"],
              {
                turnItemTypes: ["command_execution", "file_change", "dynamic_tool"],
              },
            );
            if (turnItems.length === 0) continue;
          }
          const other = yield* projections.getCheckpointContext(otherThread.id);
          const nativeSubagent = isProviderNativeSubagentThread(otherThread);
          const ancestors = subagentAncestors(otherThread);
          // Native children can be runless; their completion lives on the parent's task record.
          if (
            otherThread.worktreePath === worktreePath &&
            (STOPPED_SUBAGENT_STATUSES.has(otherThread.status) ||
              (nativeSubagent && otherThread.status === "idle" && other.runs.length === 0)) &&
            otherThread.activeRunId === null &&
            !isLiveSubagentShell(otherThread) &&
            ancestors !== undefined &&
            !other.runs.some((run) => UNFINISHED_RUN_STATUSES.has(run.status)) &&
            otherThread.lineage.parentThreadId !== null &&
            otherThread.forkedFrom?.type === "node"
          ) {
            const taskNodeId = otherThread.forkedFrom.nodeId;
            const { subagents } = yield* projections.getThreadRecords(
              otherThread.lineage.parentThreadId,
              ["subagents"],
              { subagentIds: [taskNodeId] },
            );
            const task = subagents.find(
              (candidate) =>
                candidate.id === taskNodeId && candidate.childThreadId === otherThread.id,
            );
            if (
              task !== undefined &&
              STOPPED_SUBAGENT_STATUSES.has(task.status) &&
              task.origin === (nativeSubagent ? "provider_native" : "app_owned")
            ) {
              if (!nativeSubagent && task.status === "completed") continue;
              // Runless shells omit background work, and a stop can leave tool work unsettled;
              // inspect the raw records before restoring files.
              const { providerThreads, turnItems } = yield* projections.getThreadRecords(
                otherThread.id,
                ["providerThreads", "turnItems"],
                {
                  turnItemTypes: ["command_execution", "file_change", "dynamic_tool", "subagent"],
                  turnItemStatuses: ["pending", "running", "waiting"],
                },
              );
              if (
                turnItems.length === 0 &&
                !providerThreads.some(
                  (providerThread) =>
                    providerThread.status === "active" ||
                    (providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
                )
              ) {
                // Claude can keep a child's unattributed background commands on an ancestor session.
                let pendingAncestorWork = false;
                for (const ancestorId of ancestors) {
                  let providers = ancestorProviders.get(ancestorId);
                  if (providers === undefined) {
                    const records = yield* projections.getThreadRecords(ancestorId, [
                      "providerThreads",
                    ]);
                    providers = records.providerThreads;
                    ancestorProviders.set(ancestorId, providers);
                  }
                  if (
                    providers.some(
                      (provider) =>
                        provider.providerInstanceId === task.providerInstanceId &&
                        (provider.pendingBackgroundTasks?.length ?? 0) > 0,
                    )
                  ) {
                    pendingAncestorWork = true;
                    break;
                  }
                }
                if (!pendingAncestorWork) continue;
              }
            }
          }
          const providerContext = yield* projections.getThreadProviderContext(otherThread.id);
          const paths = [
            otherThread.worktreePath,
            ...(otherThread.workspace?.resources.map((resource) => resource.checkoutRoot) ?? []),
            ...other.checkpointScopes.flatMap(
              (candidate) =>
                candidate.workspace?.resources.map((resource) => resource.checkoutRoot) ?? [
                  candidate.cwd,
                ],
            ),
            // Errored sessions can still stream. Shared sessions retain another thread's opening cwd;
            // turn worktrees and project roots are already covered here.
            ...providerContext.providerSessions
              .filter(
                (session) =>
                  session.status !== "stopped" &&
                  !session.capabilities.sessions.supportsMultipleProviderThreadsPerSession,
              )
              .map((session) => session.cwd),
          ].filter((value): value is string => value !== null);
          if (otherThread.worktreePath === null) {
            const project = yield* projects.get(otherThread.projectId, { includeDeleted: true });
            if (Option.isNone(project)) return false;
            paths.push(
              otherThread.projectWorkspaceRoot ?? project.value.workspaceRoot,
              ...(otherThread.workspaceConfiguration?.roots.map((root) => root.sourcePath) ?? []),
            );
          }
          if (otherThread.workspace === undefined) {
            const key =
              otherThread.worktreePath === null
                ? `project:${otherThread.projectId}`
                : `worktree:${otherThread.worktreePath}`;
            let folderPaths = folderPathsByWorkspace.get(key);
            if (folderPaths === undefined) {
              const folders = yield* dependencies.workspaceFolders.forThread(otherThread);
              folderPaths = [
                ...folders.folders.map((folder) => folder.path),
                ...folders.extraRoots,
              ];
              folderPathsByWorkspace.set(key, folderPaths);
            }
            paths.push(...folderPaths);
          }
          for (const candidate of paths) {
            if (checkedPaths.has(candidate)) continue;
            checkedPaths.add(candidate);
            const otherCwd = yield* resolve(candidate);
            if (
              restored.some((folder) => contains(folder, otherCwd) || contains(otherCwd, folder))
            ) {
              shared = true;
              break;
            }
          }
          if (shared) break;
        }
      }
    }
    return !shared;
  },
);

export const isCheckpointRestoreIsolated = Effect.fn(
  "orchestrationV2.isWorkspaceCheckpointRestoreIsolated",
)(function* (
  thread: Pick<OrchestrationV2AppThread, "id" | "worktreePath" | "workspace">,
  scope: Pick<OrchestrationV2CheckpointScope, "cwd" | "workspace">,
  taskFolder: Pick<TaskFolder, "repositories"> | null,
  dependencies: Parameters<typeof isCheckoutRestoreIsolated>[3],
) {
  if (scope.workspace === undefined)
    return (
      thread.workspace === undefined &&
      (yield* isCheckoutRestoreIsolated(thread, scope, taskFolder, dependencies))
    );
  if (
    thread.workspace?.id !== scope.workspace.id ||
    scope.workspace.resources.some((resource) => resource.ownership !== "managed")
  )
    return false;
  for (const resource of scope.workspace.resources) {
    if (
      !(yield* isCheckoutRestoreIsolated(
        { id: thread.id, worktreePath: resource.checkoutRoot },
        { cwd: resource.checkoutRoot },
        null,
        dependencies,
      ))
    )
      return false;
  }
  return true;
});
