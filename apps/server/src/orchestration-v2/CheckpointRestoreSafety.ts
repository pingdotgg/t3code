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
import type { ProjectionStoreV2, RestoreIsolationThread } from "./ProjectionStore.ts";
import type * as ProjectStore from "./ProjectStore.ts";

const UNFINISHED_RUN_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);
// Failed stays out: errored sessions can keep streaming into the worktree.
const STOPPED_SUBAGENT_STATUSES = new Set(["completed", "interrupted", "cancelled"]);

export const SHARED_WORKSPACE_RESTORE_MESSAGE =
  "File restore requires an isolated worktree. This workspace may contain changes from another thread or a side chat. Rewind the conversation without restoring files instead, or delete side chats you no longer need.";

export const ACTIVE_WORKSPACE_WRITER_MESSAGE =
  "Another thread or subagent is actively running in this workspace. Wait for it to finish before reverting files, or rewind the conversation without restoring files instead.";

interface CheckpointRestoreSafetyDependencies {
  readonly fileSystem: FileSystem.FileSystem;
  readonly projections: ProjectionStoreV2["Service"];
  readonly projects: ProjectStore.ProjectStoreV2["Service"];
  readonly path: Path.Path;
}

const makeContains =
  (path: Path.Path) =>
  (parent: string, child: string): boolean => {
    const relative = path.relative(parent, child);
    return (
      relative === "" ||
      (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
    );
  };

const makePathResolver = (fileSystem: FileSystem.FileSystem, path: Path.Path) => {
  const cache = new Map<string, string>();
  // Storage cleanup may have removed the worktree; rollback recreates it.
  const resolveUncached = Effect.fnUntraced(function* (target: string) {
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
  return Effect.fnUntraced(function* (target: string) {
    const cached = cache.get(target);
    if (cached !== undefined) return cached;
    const resolved = yield* resolveUncached(target);
    cache.set(target, resolved);
    return resolved;
  });
};

const subagentAncestors = (
  candidate: RestoreIsolationThread,
  rootThreadId: OrchestrationV2AppThread["id"],
  threadsById: ReadonlyMap<OrchestrationV2AppThread["id"], RestoreIsolationThread>,
) => {
  const ancestors: OrchestrationV2AppThread["id"][] = [];
  const seen = new Set<string>();
  let current: RestoreIsolationThread | undefined = candidate;
  while (current !== undefined && !seen.has(current.id)) {
    seen.add(current.id);
    if (current.lineage.relationshipToParent !== "subagent") {
      return { ancestors, reachesRoot: false } as const;
    }
    const parentId: OrchestrationV2AppThread["id"] | null = current.lineage.parentThreadId;
    if (parentId === null) {
      return { ancestors, reachesRoot: false } as const;
    }
    ancestors.push(parentId);
    if (parentId === rootThreadId) {
      return { ancestors, reachesRoot: true } as const;
    }
    current = threadsById.get(parentId);
  }
  return { ancestors, reachesRoot: false } as const;
};

const isThreadShellActive = (candidate: OrchestrationV2ThreadShell) =>
  candidate.activeRunId !== null ||
  candidate.handoffBlocked === true ||
  UNFINISHED_RUN_STATUSES.has(candidate.status) ||
  isLiveSubagentShell(candidate) ||
  (candidate.runningSubagentCount ?? 0) > 0;

const isSettledSubagent = Effect.fnUntraced(function* (input: {
  readonly otherThread: OrchestrationV2ThreadShell;
  readonly ancestors: ReadonlyArray<OrchestrationV2AppThread["id"]>;
  readonly projections: ProjectionStoreV2["Service"];
  readonly ancestorProviders: Map<
    OrchestrationV2AppThread["id"],
    ReadonlyArray<OrchestrationV2ProviderThread>
  >;
  // Scoped restore checks live writers, so idle/failed native swarm workers with no open work do not block.
  readonly allowInactiveNativeSubagent?: boolean;
}) {
  const { otherThread, ancestors, projections, ancestorProviders, allowInactiveNativeSubagent } =
    input;
  if (otherThread.activeRunId !== null || isLiveSubagentShell(otherThread)) {
    return false;
  }
  const runs = (yield* projections.getCheckpointContext(otherThread.id)).runs;
  if (runs.some((run) => UNFINISHED_RUN_STATUSES.has(run.status))) {
    return false;
  }
  const nativeSubagent = isProviderNativeSubagentThread(otherThread);
  // Native children can be runless; their completion lives on the parent's task record.
  if (
    !(
      STOPPED_SUBAGENT_STATUSES.has(otherThread.status) ||
      (nativeSubagent &&
        (otherThread.status === "idle" ||
          (allowInactiveNativeSubagent === true && otherThread.status === "failed")) &&
        runs.length === 0)
    ) ||
    otherThread.lineage.parentThreadId === null ||
    otherThread.forkedFrom?.type !== "node"
  ) {
    return false;
  }
  const taskNodeId = otherThread.forkedFrom.nodeId;
  const { subagents } = yield* projections.getThreadRecords(
    otherThread.lineage.parentThreadId,
    ["subagents"],
    { subagentIds: [taskNodeId] },
  );
  const task = subagents.find(
    (candidate) => candidate.id === taskNodeId && candidate.childThreadId === otherThread.id,
  );
  if (
    task === undefined ||
    !(
      STOPPED_SUBAGENT_STATUSES.has(task.status) ||
      (allowInactiveNativeSubagent === true &&
        nativeSubagent &&
        (task.status === "idle" || task.status === "failed"))
    ) ||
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

// Check isolation at admission and rollback; checkpoints restore whole checkouts, which may become shared.
export const isCheckpointRestoreIsolated = Effect.fn("orchestrationV2.isCheckpointRestoreIsolated")(
  function* (
    thread: Pick<OrchestrationV2AppThread, "id" | "worktreePath">,
    scope: Pick<OrchestrationV2CheckpointScope, "cwd">,
    /** The task folder the thread works in: a file restore reaches its repository worktrees too. */
    taskFolder: Pick<TaskFolder, "repositories"> | null,
    dependencies: CheckpointRestoreSafetyDependencies,
  ) {
    const { fileSystem, projections, projects, path } = dependencies;
    const contains = makeContains(path);
    const worktreePath = thread.worktreePath;
    let shared = worktreePath == null;
    if (!shared && worktreePath !== null) {
      const resolve = makePathResolver(fileSystem, path);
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
        const ancestorProviders = new Map<
          OrchestrationV2AppThread["id"],
          ReadonlyArray<OrchestrationV2ProviderThread>
        >();
        const isStoppedPeer = Effect.fnUntraced(function* (
          otherThread: OrchestrationV2ThreadShell,
          ancestors: ReturnType<typeof subagentAncestors>,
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
          if (!ancestors.reachesRoot) return false;
          return yield* isSettledSubagent({
            otherThread,
            ancestors: ancestors.ancestors,
            projections,
            ancestorProviders,
          });
        });
        const checkedPaths = new Set<string>();
        const projectRoots = new Map<RestoreIsolationThread["projectId"], string | null>();
        const sessionCwds = yield* projections.getLiveSessionCwds();
        for (const otherThread of threads) {
          if (otherThread.id === thread.id) continue;
          const peer =
            otherThread.worktreePath === worktreePath ? peersById.get(otherThread.id) : undefined;
          if (
            peer !== undefined &&
            (yield* isStoppedPeer(peer, subagentAncestors(otherThread, thread.id, threadsById)))
          ) {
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

// Scoped restores only touch selected paths, so idle siblings are safe and only active writers block.
export const hasActiveWorkspaceWriter = Effect.fn("orchestrationV2.hasActiveWorkspaceWriter")(
  function* (
    thread: Pick<OrchestrationV2AppThread, "id" | "worktreePath">,
    scope: Pick<OrchestrationV2CheckpointScope, "cwd">,
    /** The task folder the thread works in: a file restore reaches its repository worktrees too. */
    taskFolder: Pick<TaskFolder, "repositories"> | null,
    dependencies: CheckpointRestoreSafetyDependencies,
  ) {
    const { fileSystem, projections, projects, path } = dependencies;
    const contains = makeContains(path);
    const resolve = makePathResolver(fileSystem, path);
    const cwd = yield* resolve(scope.cwd);
    const restored = [
      cwd,
      ...(yield* Effect.forEach(taskFolder?.repositories ?? [], (repository) =>
        resolve(repository.worktreePath),
      )),
    ];
    const shell = yield* projections.getShellSnapshot();
    const scopeCwds = yield* projections.getCheckpointScopeCwds();
    const sessionCwds = yield* projections.getLiveSessionCwds();
    const threads = [...shell.threads, ...shell.archivedThreads];
    const threadsById = new Map(threads.map((candidate) => [candidate.id, candidate]));
    const ancestorProviders = new Map<
      OrchestrationV2AppThread["id"],
      ReadonlyArray<OrchestrationV2ProviderThread>
    >();
    const projectCache = new Map<
      OrchestrationV2AppThread["projectId"],
      Option.Option<ProjectStore.ProjectRow>
    >();
    const getProject = Effect.fnUntraced(function* (
      projectId: OrchestrationV2AppThread["projectId"],
    ) {
      const cached = projectCache.get(projectId);
      if (cached !== undefined) return cached;
      const project = yield* projects.get(projectId, { includeDeleted: true });
      projectCache.set(projectId, project);
      return project;
    });

    for (const otherThread of threads) {
      if (otherThread.id === thread.id || otherThread.deletedAt !== null) continue;
      let projectMissing = false;
      const paths = [
        otherThread.worktreePath,
        ...(scopeCwds.get(otherThread.id) ?? []).map((scopeEntry) => scopeEntry.cwd),
        // getLiveSessionCwds returns all unstopped single-thread sessions (including idle "ready"
        // and released "error" sessions), so only use these cwds for threads that are active.
        ...(sessionCwds.get(otherThread.id) ?? []).map((session) => session.cwd),
      ].filter((value): value is string => value !== null);
      if (otherThread.worktreePath === null) {
        const project = yield* getProject(otherThread.projectId);
        if (Option.isNone(project)) {
          projectMissing = true;
        } else {
          paths.push(project.value.workspaceRoot);
        }
      }
      let overlaps = false;
      for (const candidate of paths) {
        const otherCwd = yield* resolve(candidate);
        if (restored.some((folder) => contains(folder, otherCwd) || contains(otherCwd, folder))) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps && !projectMissing) continue;

      if (isThreadShellActive(otherThread)) return true;
      if (otherThread.lineage.relationshipToParent === "subagent") {
        const { ancestors } = subagentAncestors(otherThread, thread.id, threadsById);
        const settled = yield* isSettledSubagent({
          otherThread,
          ancestors,
          projections,
          ancestorProviders,
          allowInactiveNativeSubagent: true,
        });
        if (!settled) return true;
        continue;
      }
      const runs =
        otherThread.handoffBlocked === undefined
          ? (yield* projections.getCheckpointContext(otherThread.id)).runs
          : [];
      if (runs.some((run) => UNFINISHED_RUN_STATUSES.has(run.status))) {
        return true;
      }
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
        return true;
      }
    }
    return false;
  },
);
