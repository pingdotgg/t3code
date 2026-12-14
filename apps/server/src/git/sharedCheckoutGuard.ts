import {
  GitCommandError,
  type OrchestrationV2ThreadShell,
  type ProjectId,
} from "@t3tools/contracts";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";

import * as GitWorkflowService from "./GitWorkflowService.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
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

/** Switching a shared checkout's ref moves every thread working in it, mid-turn included. */
export const assertCheckoutIdle = Effect.fn("sharedCheckoutGuard.assertCheckoutIdle")(function* (
  operation: string,
  cwd: string,
) {
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const projectService = yield* ProjectService.ProjectService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const taskFolders = yield* TaskFolders.TaskFolders;
  // `git checkout` from a subdirectory moves the whole checkout; records may hold either spelling.
  const root = yield* gitWorkflow.repositoryRoot(cwd).pipe(Effect.orElseSucceed(() => null));
  const checkoutPaths = [...new Set([cwd, ...(root === null ? [] : [root])])];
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
  const threadPaths = [...new Set([...checkoutPaths, ...taskProjectPaths.flat()])];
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
  // Archived threads can still be working. Keep a known busy thread's name
  // even if another lookup fails, but don't treat an unreadable checkout as idle.
  const snapshots = yield* Effect.forEach(
    [
      ...threadPaths.map((worktreePath) => threadManagement.getShellSnapshot({ worktreePath })),
      ...[...projectIds].map((projectId) => threadManagement.getShellSnapshot({ projectId })),
    ],
    (snapshot) => snapshot.pipe(Effect.orElseSucceed(() => null)),
    { concurrency: "unbounded" },
  );
  const threads = snapshots.flatMap((snapshot) =>
    snapshot ? [...snapshot.threads, ...snapshot.archivedThreads] : [],
  );
  const busy = busyThreadsInCheckout({
    checkoutPaths: threadPaths,
    projectIds,
    threads,
  });
  const titles = [...new Map(busy.map((thread) => [thread.id, thread.title])).values()];
  const refuse = (detail: string) =>
    new GitCommandError({ operation, command: "git checkout", cwd, detail });
  if (titles.length > 0) return yield* refuse(describeBusyCheckout(titles));
  if (snapshots.includes(null))
    return yield* refuse("Could not check whether this checkout is in use. Try again.");

  // An empty worktree launch can own its checkout before the first run exists.
  // Check before Git switches, since rejecting the metadata update would be too late.
  const drafts = new Map(
    threads
      .filter(
        ({ worktreePath, latestRunId }) =>
          latestRunId === null &&
          worktreePath !== null &&
          threadPaths.some((path) => samePath(worktreePath, path)),
      )
      .map((thread) => [thread.id, thread]),
  );
  if (drafts.size === 0) return;
  const launches = yield* ThreadLaunchService;
  const pending = yield* launches
    .findUnfinishedSetup([...drafts.keys()])
    .pipe(Effect.mapError(() => refuse("Could not check workspace setup. Try again.")));
  const draft = pending === undefined ? undefined : drafts.get(pending);
  if (draft) {
    const move = draft.archivedAt === null ? "move the thread" : "restore the thread and move it";
    return yield* refuse(
      `Workspace setup for '${draft.title}' is unfinished. Wait for setup to finish. If it stopped, ${move} to another project before switching branches.`,
    );
  }
});
