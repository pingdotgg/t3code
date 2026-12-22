import {
  GitCommandError,
  type OrchestrationV2ThreadShell,
  type ProjectId,
} from "@t3tools/contracts";
import { isNetworkPath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Semaphore from "effect/Semaphore";

import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { projectFolders } from "../workspace/WorkspaceFolders.ts";

type CheckoutThread = Pick<
  OrchestrationV2ThreadShell,
  "id" | "title" | "projectId" | "worktreePath" | "workspace" | "activityRunStatus"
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
  const matchesCheckout = (candidate: string) =>
    input.checkoutPaths.some((checkoutPath) => samePath(candidate, checkoutPath));
  return input.threads.filter((thread) => {
    if ((thread.activityRunStatus ?? null) === null) return false;
    if (thread.workspace !== undefined)
      return thread.workspace.resources.some(({ checkoutRoot }) => matchesCheckout(checkoutRoot));
    const { worktreePath } = thread;
    return worktreePath === null
      ? input.projectIds.has(thread.projectId)
      : matchesCheckout(worktreePath);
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
  // Archiving does not stop a run, so archived threads can still be working. Fails open.
  const activeSnapshot = yield* threadManagement
    .getShellSnapshot({ activityCandidatesOnly: true })
    .pipe(Effect.orElseSucceed(() => ({ threads: [], archivedThreads: [] })));
  const activeThreads = [...activeSnapshot.threads, ...activeSnapshot.archivedThreads].filter(
    (thread) => (thread.activityRunStatus ?? null) !== null,
  );
  if (activeThreads.length === 0) return;
  // Touching a network path from Windows signs in to its host, so those stay as written.
  const realPath = (target: string) =>
    isNetworkPath(target)
      ? Effect.succeed(target)
      : realPathPermits
          .withPermits(1)(fileSystem.realPath(target))
          .pipe(Effect.orElseSucceed(() => target));
  const realPaths = (targets: ReadonlyArray<string>) =>
    Effect.forEach(targets, realPath, { concurrency: PROJECT_PROBE_CONCURRENCY });
  // `git checkout` from a subdirectory moves the whole checkout; records may hold either spelling.
  const root = yield* gitWorkflow.repositoryRoot(cwd).pipe(Effect.orElseSucceed(() => null));
  const rootPaths = root === null ? [] : [...new Set([root, yield* realPath(root)])];
  const checkoutPaths = [...new Set([cwd, yield* realPath(cwd), ...rootPaths])];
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
  const threadPaths = [
    ...new Set([
      ...checkoutPaths,
      ...uniqueTaskProjectPaths,
      ...(yield* realPaths(uniqueTaskProjectPaths)),
    ]),
  ];
  const matchesCheckout = (folderPath: string) =>
    checkoutPaths.some((checkoutPath) => samePath(folderPath, checkoutPath));
  const matchesRoot = (folderPath: string) =>
    rootPaths.some((rootPath) => samePath(folderPath, rootPath));
  const matchesThreadPath = (folderPath: string) =>
    threadPaths.some((threadPath) => samePath(folderPath, threadPath));
  const isInsideRoot = (folderPath: string) =>
    rootPaths.some((rootPath) => isStrictlyInside(folderPath, rootPath));
  const isInsideSameRepository = Effect.fnUntraced(function* (folderPath: string) {
    if (root === null || !isInsideRoot(folderPath)) return false;
    const folderRoot = yield* gitWorkflow
      .repositoryRoot(folderPath)
      .pipe(Effect.orElseSucceed(() => null));
    if (folderRoot === null) return false;
    return matchesRoot(folderRoot) || matchesRoot(yield* realPath(folderRoot));
  });
  const worktreePathsToCheck = [
    ...new Set(
      activeThreads.flatMap((thread) => {
        const candidatePaths =
          thread.workspace !== undefined
            ? thread.workspace.resources.map(({ checkoutRoot }) => checkoutRoot)
            : thread.worktreePath === null
              ? []
              : [thread.worktreePath];
        return candidatePaths.filter((candidate) => !matchesThreadPath(candidate));
      }),
    ),
  ];
  const matchedWorktreePaths = yield* Effect.forEach(
    worktreePathsToCheck,
    Effect.fnUntraced(function* (worktreePath) {
      const resolved = yield* realPath(worktreePath);
      if (matchesThreadPath(resolved)) return [worktreePath];
      return (yield* isInsideSameRepository(resolved)) ? [worktreePath] : [];
    }),
    { concurrency: PROJECT_PROBE_CONCURRENCY },
  );
  // Only projects with a running local thread can make the checkout busy, so idle projects on
  // slow volumes are never probed on disk.
  const activeLocalProjectIds = new Set(
    activeThreads
      .filter((thread) => thread.workspace === undefined && thread.worktreePath === null)
      .map(({ projectId }) => projectId),
  );
  const candidateProjects =
    activeLocalProjectIds.size === 0
      ? []
      : (yield* projectService.snapshot.pipe(
          Effect.map((snapshot) => snapshot.projects),
          Effect.orElseSucceed(() => []),
        )).filter((project) => activeLocalProjectIds.has(project.id));
  const matchedProjectIds = yield* Effect.forEach(
    candidateProjects,
    // Untraced: runs once per candidate project inside assertCheckoutIdle's span.
    Effect.fnUntraced(function* ({ id, workspaceRoot, trackedFolders = [] }) {
      const paths = [workspaceRoot, ...trackedFolders.map(({ path }) => path)];
      if (paths.some(matchesCheckout)) return [id];
      const resolvedPaths = yield* realPaths(paths);
      if (resolvedPaths.some(matchesCheckout)) return [id];
      if (root === null) return [];
      const workspaceRoots = [workspaceRoot, resolvedPaths[0] ?? workspaceRoot];
      if (rootPaths.some((rootPath) => workspaceRoots.some((w) => isStrictlyInside(rootPath, w)))) {
        // Snapshot trackedFolders sync asynchronously; check disk for freshly cloned child repos.
        const liveFolders = (yield* projectFolders({ workspaceRoot, trackedFolders })).map(
          ({ path }) => path,
        );
        if (liveFolders.some(matchesCheckout)) return [id];
        if ((yield* realPaths(liveFolders)).some(matchesCheckout)) return [id];
      }
      // A project folder inside the checkout shares it unless it is its own nested repository.
      for (const folderPath of new Set(resolvedPaths)) {
        if (yield* isInsideSameRepository(folderPath)) return [id];
      }
      return [];
    }),
    { concurrency: PROJECT_PROBE_CONCURRENCY },
  );
  const busy = busyThreadsInCheckout({
    checkoutPaths: [...threadPaths, ...matchedWorktreePaths.flat()],
    projectIds: new Set(matchedProjectIds.flat()),
    threads: activeThreads,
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
