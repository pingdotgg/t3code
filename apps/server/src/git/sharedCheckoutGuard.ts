import {
  GitCommandError,
  type OrchestrationV2ThreadShell,
  type ProjectId,
} from "@t3tools/contracts";
import { isNetworkPath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { projectFolders } from "../workspace/WorkspaceFolders.ts";

type CheckoutThread = Pick<
  OrchestrationV2ThreadShell,
  "id" | "title" | "projectId" | "worktreePath" | "activityRunStatus"
>;

const samePath = (left: string, right: string) => workspaceRelativeFilePath(left, right) === ".";

const isStrictlyInside = (candidate: string, parent: string) => {
  const relative = workspaceRelativeFilePath(candidate, parent);
  return relative !== null && relative !== ".";
};

/** Threads with an active run whose working directory is one of `checkoutPaths`. */
export function busyThreadsInCheckout<T extends CheckoutThread>(input: {
  readonly checkoutPaths: ReadonlyArray<string>;
  readonly projectIds: ReadonlySet<ProjectId>;
  readonly threads: ReadonlyArray<T>;
}): ReadonlyArray<T> {
  return input.threads.filter((thread) => {
    if ((thread.activityRunStatus ?? null) === null) return false;
    const { worktreePath } = thread;
    return worktreePath === null
      ? input.projectIds.has(thread.projectId)
      : input.checkoutPaths.some((checkoutPath) => samePath(worktreePath, checkoutPath));
  });
}

function describeBusyCheckout(titles: ReadonlyArray<string>): string {
  const quoted = titles.map((title) => `'${title}'`);
  const names =
    quoted.length <= 2
      ? quoted.join(" and ")
      : `${quoted.slice(0, 2).join(", ")} and ${quoted.length - 2} more`;
  return `${names} ${quoted.length === 1 ? "is" : "are"} still working in this checkout. Wait for ${quoted.length === 1 ? "it" : "them"} to finish, or use a worktree for a separate branch.`;
}

// Every realPath call shares Node's 4 libuv workers; cap probes so guards never starve other I/O.
const realPathPermits = Semaphore.makeUnsafe(2);
const PROJECT_PROBE_CONCURRENCY = 4;

/** Switching a shared checkout's ref moves every thread working in it, mid-turn included. */
export const assertCheckoutIdle = Effect.fn("sharedCheckoutGuard.assertCheckoutIdle")(function* (
  operation: string,
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const projectService = yield* ProjectService.ProjectService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const taskFolders = yield* TaskFolders.TaskFolders;
  // Touching a network path from Windows signs in to its host, so those stay as written.
  const realPath = (target: string) =>
    isNetworkPath(target)
      ? Effect.succeed(target)
      : realPathPermits
          .withPermits(1)(fileSystem.realPath(target))
          .pipe(Effect.orElseSucceed(() => target));
  // `git checkout` from a subdirectory moves the whole checkout; records may hold either spelling.
  const root = yield* gitWorkflow.repositoryRoot(cwd).pipe(Effect.orElseSucceed(() => null));
  const realCwd = yield* realPath(cwd);
  const rootPaths =
    root === null ? [] : [...new Set([root, root === cwd ? realCwd : yield* realPath(root)])];
  const checkoutPaths = [...new Set([cwd, realCwd, ...rootPaths])];
  // A thread in a task folder records its project folder, which sits beside or above each checkout.
  const taskProjectPaths = yield* Effect.forEach(
    checkoutPaths,
    (checkoutPath) =>
      taskFolders.find(checkoutPath).pipe(
        Effect.map((taskFolder) => (taskFolder === null ? [] : [taskFolder.projectPath])),
        Effect.orElseSucceed(() => []),
      ),
    { concurrency: "unbounded" },
  );
  const uniqueTaskProjectPaths = [...new Set(taskProjectPaths.flat())];
  const resolvedTaskProjectPaths = yield* Effect.forEach(uniqueTaskProjectPaths, realPath, {
    concurrency: PROJECT_PROBE_CONCURRENCY,
  });
  const threadPaths = [
    ...new Set([...checkoutPaths, ...uniqueTaskProjectPaths, ...resolvedTaskProjectPaths]),
  ];
  const matchesCheckout = (folderPath: string) =>
    checkoutPaths.some((checkoutPath) => samePath(folderPath, checkoutPath));
  const matchesRoot = (folderPath: string) =>
    rootPaths.some((rootPath) => samePath(folderPath, rootPath));
  // Find active local projects first so idle projects on slow volumes are never probed on disk.
  const activeSnapshot = yield* threadManagement
    .getShellSnapshot({ activityCandidatesOnly: true })
    .pipe(Effect.option);
  const activeLocalProjectIds = Option.isSome(activeSnapshot)
    ? new Set(
        [...activeSnapshot.value.threads, ...activeSnapshot.value.archivedThreads]
          .filter(
            (thread) => thread.worktreePath === null && (thread.activityRunStatus ?? null) !== null,
          )
          .map((thread) => thread.projectId),
      )
    : null;
  const candidateProjects =
    activeLocalProjectIds !== null && activeLocalProjectIds.size === 0
      ? []
      : (yield* projectService.snapshot.pipe(
          Effect.map((snapshot) => snapshot.projects),
          Effect.orElseSucceed(() => []),
        )).filter(
          (project) => activeLocalProjectIds === null || activeLocalProjectIds.has(project.id),
        );
  const resolveAliases = activeLocalProjectIds !== null;
  const matchedProjectIds = yield* Effect.forEach(
    candidateProjects,
    // Untraced: runs once per candidate project inside assertCheckoutIdle's span.
    Effect.fnUntraced(function* ({ id, workspaceRoot, trackedFolders = [] }) {
      const paths = [workspaceRoot, ...trackedFolders.map(({ path }) => path)];
      if (paths.some(matchesCheckout)) return [id];
      const resolvedPaths = resolveAliases
        ? yield* Effect.forEach(paths, realPath, { concurrency: PROJECT_PROBE_CONCURRENCY })
        : paths;
      if (resolveAliases && resolvedPaths.some(matchesCheckout)) return [id];
      if (root === null) return [];
      const resolvedWorkspaceRoot = resolvedPaths[0] ?? workspaceRoot;
      if (
        rootPaths.some(
          (rootPath) =>
            isStrictlyInside(rootPath, workspaceRoot) ||
            (resolveAliases && isStrictlyInside(rootPath, resolvedWorkspaceRoot)),
        )
      ) {
        // Snapshot trackedFolders sync asynchronously; check disk for freshly cloned child repos.
        const liveFolders = yield* projectFolders({ workspaceRoot, trackedFolders });
        if (liveFolders.some(({ path }) => matchesCheckout(path))) return [id];
        if (resolveAliases) {
          const resolvedLiveFolders = yield* Effect.forEach(
            liveFolders,
            ({ path }) => realPath(path),
            { concurrency: PROJECT_PROBE_CONCURRENCY },
          );
          if (resolvedLiveFolders.some(matchesCheckout)) return [id];
        }
      }
      // A project folder inside the checkout shares it unless it is its own nested repository.
      for (const folderPath of new Set(resolvedPaths)) {
        if (!rootPaths.some((rootPath) => isStrictlyInside(folderPath, rootPath))) continue;
        const projectRoot = yield* gitWorkflow
          .repositoryRoot(folderPath)
          .pipe(Effect.orElseSucceed(() => null));
        if (
          projectRoot !== null &&
          (matchesRoot(projectRoot) ||
            (resolveAliases && matchesRoot(yield* realPath(projectRoot))))
        ) {
          return [id];
        }
      }
      return [];
    }),
    { concurrency: PROJECT_PROBE_CONCURRENCY },
  );
  const projectIds = new Set(matchedProjectIds.flat());
  // Archiving does not stop a run, so archived threads can still be working. Each lookup fails
  // open on its own, so one failure keeps what the others found.
  const snapshots = yield* Effect.forEach(
    [
      ...threadPaths.map((worktreePath) =>
        threadManagement.getShellSnapshot({ worktreePath, activityCandidatesOnly: true }),
      ),
      ...(Option.isSome(activeSnapshot)
        ? []
        : [...projectIds].map((projectId) =>
            threadManagement.getShellSnapshot({ projectId, activityCandidatesOnly: true }),
          )),
    ],
    (snapshot) => snapshot.pipe(Effect.orElseSucceed(() => ({ threads: [], archivedThreads: [] }))),
    { concurrency: "unbounded" },
  );
  const allSnapshots = Option.isSome(activeSnapshot)
    ? [activeSnapshot.value, ...snapshots]
    : snapshots;
  const busy = busyThreadsInCheckout({
    checkoutPaths: threadPaths,
    projectIds,
    threads: allSnapshots.flatMap((snapshot) => [...snapshot.threads, ...snapshot.archivedThreads]),
  });
  const titles = [...new Map(busy.map((thread) => [thread.id, thread.title])).values()];
  if (titles.length === 0) return;
  return yield* new GitCommandError({
    operation,
    command: "git checkout",
    cwd,
    detail: describeBusyCheckout(titles),
  });
});
