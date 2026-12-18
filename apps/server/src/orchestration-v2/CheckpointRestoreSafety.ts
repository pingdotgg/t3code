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
export const isCheckpointRestoreIsolated = Effect.fn("orchestrationV2.isCheckpointRestoreIsolated")(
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
      /** Whether a worktree lives under T3's managed worktrees directory. */
      readonly isManagedWorktreePath: (worktreePath: string) => Effect.Effect<boolean>;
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
        const managedWorktree = yield* dependencies.isManagedWorktreePath(worktreePath);
        const restored = [
          cwd,
          ...(yield* Effect.forEach(taskFolder?.repositories ?? [], (repository) =>
            resolve(repository.worktreePath),
          )),
        ];
        const shell = yield* projections.getShellSnapshot();
        const scopeCwds = yield* projections.getCheckpointScopeCwds();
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
        const sessionCwds = yield* projections.getLiveSessionCwds();
        for (const otherThread of threads) {
          if (otherThread.id === thread.id || otherThread.deletedAt !== null) continue;
          // An idle side chat that only answered questions never touched the shared worktree.
          if (
            otherThread.lineage.sideChat === true &&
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
          // Only a stopped subagent in this worktree needs its runs, so most threads skip the read.
          const runs =
            otherThread.worktreePath === worktreePath && otherThread.activeRunId === null
              ? (yield* projections.getCheckpointContext(otherThread.id)).runs
              : [];
          const nativeSubagent = isProviderNativeSubagentThread(otherThread);
          const ancestors = subagentAncestors(otherThread);
          // Native children can be runless; their completion lives on the parent's task record.
          if (
            otherThread.worktreePath === worktreePath &&
            (STOPPED_SUBAGENT_STATUSES.has(otherThread.status) ||
              (nativeSubagent && otherThread.status === "idle" && runs.length === 0)) &&
            otherThread.activeRunId === null &&
            !isLiveSubagentShell(otherThread) &&
            ancestors !== undefined &&
            !runs.some((run) => UNFINISHED_RUN_STATUSES.has(run.status)) &&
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
          const paths: Array<{ readonly value: string; readonly worktree: boolean }> = [
            { value: otherThread.worktreePath, worktree: true },
            ...(scopeCwds.get(otherThread.id) ?? []).map((scope) => ({
              value: scope.cwd,
              worktree: false,
            })),
            // Errored sessions can still stream. Shared sessions retain another thread's opening cwd;
            // turn worktrees and project roots are already covered here.
            ...(sessionCwds.get(otherThread.id) ?? []).map((session) => ({
              value: session.cwd,
              worktree: false,
            })),
          ].filter(
            (entry): entry is { readonly value: string; readonly worktree: boolean } =>
              entry.value !== null,
          );
          if (otherThread.worktreePath === null) {
            const project = yield* projects.get(otherThread.projectId, { includeDeleted: true });
            if (Option.isNone(project)) return false;
            paths.push({ value: project.value.workspaceRoot, worktree: false });
          }
          for (const candidate of paths) {
            const checkedKey = `${candidate.worktree ? "worktree" : "cwd"}:${candidate.value}`;
            if (checkedPaths.has(checkedKey)) continue;
            checkedPaths.add(checkedKey);
            const otherCwd = yield* resolve(candidate.value);
            const strictlyEncloses = restored.some(
              (folder) => folder !== otherCwd && contains(otherCwd, folder),
            );
            const equalsOrNestsInside = restored.some((folder) => contains(folder, otherCwd));
            // A cwd that only encloses a managed worktree does not own it: the worktree is a
            // separate checkout, and real overlap shows up as an exact or nested path.
            if (
              managedWorktree &&
              !candidate.worktree &&
              strictlyEncloses &&
              !equalsOrNestsInside
            ) {
              continue;
            }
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
