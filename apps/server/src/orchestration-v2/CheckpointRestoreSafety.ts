import {
  isLiveSubagentShell,
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { TaskFolder } from "@t3tools/contracts/workspaceFolders";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type { ProjectionStoreV2, RestoreIsolationThread } from "./ProjectionStore.ts";
import type * as ProjectStore from "./ProjectStore.ts";

const UNFINISHED_RUN_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);
// Failed stays out: errored sessions can keep streaming into the worktree.
const STOPPED_SUBAGENT_STATUSES = new Set(["completed", "interrupted", "cancelled"]);

export const SHARED_WORKSPACE_RESTORE_MESSAGE =
  "File restore requires an isolated worktree. This workspace may contain changes from another thread or a side chat. Rewind the conversation without restoring files instead, or delete side chats you no longer need.";

export const MOVED_WORKSPACE_RESTORE_MESSAGE =
  "This checkpoint was taken before the thread moved to another folder, so its files cannot be restored here. Rewind the conversation without restoring files instead.";

/**
 * A thread keeps one root scope when it moves, and worktrees of a repository share its refs, so
 * a checkpoint from before the move resolves in the new folder and would overwrite it. A baseline
 * is recorded by a later run than the one whose start it holds, so any move rules it out.
 */
export const isCheckpointFromScopeFolder = Effect.fn("orchestrationV2.isCheckpointFromScopeFolder")(
  function* (
    checkpoint: Pick<OrchestrationV2Checkpoint, "scopeId" | "runId" | "capturedAt">,
    projections: ProjectionStoreV2["Service"],
  ) {
    const changedAt = yield* projections.getCheckpointScopeCwdChangedAt(checkpoint.scopeId);
    return (
      changedAt === null ||
      (checkpoint.runId !== null && !DateTime.isLessThan(checkpoint.capturedAt, changedAt))
    );
  },
);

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
        // Only threads in this exact worktree can be exempt below, so only they need full shells.
        const { threads, peers } = yield* projections.getRestoreIsolationThreads(
          thread.id,
          worktreePath,
        );
        const scopeCwds = yield* projections.getCheckpointScopeCwds();
        const threadsById = new Map(threads.map((candidate) => [candidate.id, candidate]));
        const peersById = new Map(peers.map((peer) => [peer.id, peer]));
        const subagentAncestors = (candidate: RestoreIsolationThread) => {
          const ancestors: OrchestrationV2AppThread["id"][] = [];
          const seen = new Set<string>();
          let current: RestoreIsolationThread | undefined = candidate;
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
        const isStoppedPeer = Effect.fnUntraced(function* (
          otherThread: OrchestrationV2ThreadShell,
          ancestors: ReadonlyArray<OrchestrationV2AppThread["id"]> | undefined,
        ) {
          // An idle side chat that only answered questions never touched the shared worktree.
          if (otherThread.lineage.sideChat === true && otherThread.activeRunId === null) {
            const { turnItems } = yield* projections.getThreadRecords(
              otherThread.id,
              ["turnItems"],
              {
                turnItemTypes: ["command_execution", "file_change", "dynamic_tool"],
              },
            );
            if (turnItems.length === 0) return true;
          }
          // Only a stopped subagent in this worktree needs its runs.
          const runs =
            otherThread.activeRunId === null
              ? (yield* projections.getCheckpointContext(otherThread.id)).runs
              : [];
          const nativeSubagent = isProviderNativeSubagentThread(otherThread);
          // Native children can be runless; their completion lives on the parent's task record.
          if (!(
            (STOPPED_SUBAGENT_STATUSES.has(otherThread.status) ||
              (nativeSubagent && otherThread.status === "idle" && runs.length === 0)) &&
            otherThread.activeRunId === null &&
            !isLiveSubagentShell(otherThread) &&
            ancestors !== undefined &&
            !runs.some((run) => UNFINISHED_RUN_STATUSES.has(run.status)) &&
            otherThread.lineage.parentThreadId !== null &&
            otherThread.forkedFrom?.type === "node"
          )) {
            return false;
          }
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
            task === undefined ||
            !STOPPED_SUBAGENT_STATUSES.has(task.status) ||
            task.origin !== (nativeSubagent ? "provider_native" : "app_owned")
          ) {
            return false;
          }
          if (!nativeSubagent && task.status === "completed") return true;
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
            turnItems.length > 0 ||
            providerThreads.some(
              (providerThread) =>
                providerThread.status === "active" ||
                (providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
            )
          ) {
            return false;
          }
          // Claude can keep a child's unattributed background commands on an ancestor session.
          for (const ancestorId of ancestors) {
            let providers = ancestorProviders.get(ancestorId);
            if (providers === undefined) {
              const records = yield* projections.getThreadRecords(ancestorId, ["providerThreads"]);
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
              return false;
            }
          }
          return true;
        });
        const checkedPaths = new Set<string>();
        const projectRoots = new Map<RestoreIsolationThread["projectId"], string | null>();
        const sessionCwds = yield* projections.getLiveSessionCwds();
        for (const otherThread of threads) {
          if (otherThread.id === thread.id) continue;
          const peer =
            otherThread.worktreePath === worktreePath ? peersById.get(otherThread.id) : undefined;
          if (peer !== undefined && (yield* isStoppedPeer(peer, subagentAncestors(otherThread)))) {
            continue;
          }
          const paths = [
            otherThread.worktreePath,
            ...(scopeCwds.get(otherThread.id) ?? []).map((scope) => scope.cwd),
            // Errored sessions can still stream. Shared sessions retain another thread's opening cwd;
            // turn worktrees and project roots are already covered here.
            ...(sessionCwds.get(otherThread.id) ?? []).map((session) => session.cwd),
          ].filter((value): value is string => value !== null);
          if (otherThread.worktreePath === null) {
            let root = projectRoots.get(otherThread.projectId);
            if (root === undefined) {
              const project = yield* projects.get(otherThread.projectId, { includeDeleted: true });
              root = Option.isSome(project) ? project.value.workspaceRoot : null;
              projectRoots.set(otherThread.projectId, root);
            }
            if (root === null) return false;
            paths.push(root);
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
