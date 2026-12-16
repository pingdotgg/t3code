import {
  GitCommandError,
  type OrchestrationV2ThreadShell,
  type ProjectId,
} from "@t3tools/contracts";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";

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

/** Switching a shared checkout's ref moves every thread working in it, mid-turn included. */
export const assertCheckoutIdle = Effect.fn("sharedCheckoutGuard.assertCheckoutIdle")(function* (
  operation: string,
  cwd: string,
) {
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const projectService = yield* ProjectService.ProjectService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  // `git checkout` from a subdirectory moves the whole checkout; records may hold either spelling.
  const root = yield* gitWorkflow.repositoryRoot(cwd).pipe(Effect.orElseSucceed(() => null));
  const checkoutPaths = [...new Set([cwd, ...(root === null ? [] : [root])])];
  const matchesCheckout = (folderPath: string) =>
    checkoutPaths.some((checkoutPath) => samePath(folderPath, checkoutPath));
  const projects = yield* projectService.snapshot.pipe(
    Effect.map((snapshot) => snapshot.projects),
    Effect.orElseSucceed(() => []),
  );
  const matchedProjectIds = yield* Effect.forEach(
    projects,
    // Untraced: runs once per project inside assertCheckoutIdle's span.
    Effect.fnUntraced(function* ({ id, workspaceRoot, trackedFolders = [] }) {
      const paths = [workspaceRoot, ...trackedFolders.map(({ path }) => path)];
      if (paths.some(matchesCheckout)) return [id];
      if (root === null) return [];
      if (isStrictlyInside(root, workspaceRoot)) {
        // Snapshot trackedFolders sync asynchronously; check disk for freshly cloned child repos.
        const liveFolders = yield* projectFolders({ workspaceRoot, trackedFolders });
        if (liveFolders.some(({ path }) => matchesCheckout(path))) return [id];
      }
      // A project folder inside the checkout shares it unless it is its own nested repository.
      for (const folderPath of paths) {
        if (!isStrictlyInside(folderPath, root)) continue;
        const projectRoot = yield* gitWorkflow
          .repositoryRoot(folderPath)
          .pipe(Effect.orElseSucceed(() => null));
        if (projectRoot !== null && samePath(projectRoot, root)) return [id];
      }
      return [];
    }),
    { concurrency: "unbounded" },
  );
  const projectIds = new Set(matchedProjectIds.flat());
  // A thread in a task folder records its project folder, which sits beside or above each checkout.
  const taskFolders = yield* TaskFolders.TaskFolders;
  const taskProjectPaths = yield* Effect.forEach(
    checkoutPaths,
    (checkoutPath) =>
      taskFolders.find(checkoutPath).pipe(
        Effect.map((taskFolder) => (taskFolder === null ? [] : [taskFolder.projectPath])),
        Effect.orElseSucceed(() => []),
      ),
    { concurrency: "unbounded" },
  );
  const threadPaths = [...new Set([...checkoutPaths, ...taskProjectPaths.flat()])];
  // Archiving does not stop a run, so archived threads can still be working. Each lookup fails
  // open on its own, so one failure keeps what the others found.
  const snapshots = yield* threadManagement.getShellSnapshot({ activityCandidatesOnly: true }).pipe(
    Effect.map((snapshot) => [snapshot]),
    Effect.catch(() =>
      Effect.forEach(
        [
          ...threadPaths.map((worktreePath) =>
            threadManagement.getShellSnapshot({ worktreePath, activityCandidatesOnly: true }),
          ),
          ...[...projectIds].map((projectId) =>
            threadManagement.getShellSnapshot({ projectId, activityCandidatesOnly: true }),
          ),
        ],
        (snapshot) =>
          snapshot.pipe(Effect.orElseSucceed(() => ({ threads: [], archivedThreads: [] }))),
        { concurrency: "unbounded" },
      ),
    ),
  );
  const busy = busyThreadsInCheckout({
    checkoutPaths: threadPaths,
    projectIds,
    threads: snapshots.flatMap((snapshot) => [...snapshot.threads, ...snapshot.archivedThreads]),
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
