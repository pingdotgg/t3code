import {
  GitCommandError,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  type ProjectId,
} from "@t3tools/contracts";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as GitWorkflowService from "./GitWorkflowService.ts";
import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import type {
  ProjectionStoreV2Error,
  ShellSnapshotOptions,
} from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { projectFolders } from "../workspace/WorkspaceFolders.ts";

type CheckoutThread = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "title"
  | "status"
  | "projectId"
  | "worktreePath"
  | "activityRunStatus"
  | "pendingBackgroundTasks"
>;

// Only a bound app delegate has its own checkout guard. A provider can give a
// native agent a child thread for the transcript while it works in the parent.
const usesCheckout = (thread: CheckoutThread) =>
  thread.activityRunStatus != null ||
  thread.status === "queued" ||
  thread.pendingBackgroundTasks?.some(
    (task) =>
      task.kind !== "monitor" &&
      !(task.kind === "subagent" && task.origin === "app_owned" && task.childThreadId != null),
  ) === true;

const samePath = (left: string, right: string) => workspaceRelativeFilePath(left, right) === ".";

const isStrictlyInside = (candidate: string, parent: string) => {
  const relative = workspaceRelativeFilePath(candidate, parent);
  return relative !== null && relative !== ".";
};

/** Threads with work in one of `checkoutPaths`. */
export function busyThreadsInCheckout<T extends CheckoutThread>(input: {
  readonly checkoutPaths: ReadonlyArray<string>;
  readonly projectIds: ReadonlySet<ProjectId>;
  readonly threads: ReadonlyArray<T>;
}): ReadonlyArray<T> {
  return input.threads.filter((thread) => {
    if (!usesCheckout(thread)) return false;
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

type GetShellSnapshot = (
  options: ShellSnapshotOptions,
) => Effect.Effect<
  OrchestrationV2ThreadShellSnapshot,
  ProjectionStoreV2Error | OrchestratorV2Error
>;

// A replacement affects one file, including in a plain folder. A branch change
// affects the whole checkout, even a sibling of the running agent's folder.
export const makeFileWriteGuard = Effect.fn("sharedCheckoutGuard.makeFileWriteGuard")(function* (
  read: GetShellSnapshot,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const physical = (name: string) =>
    fs
      .realPath(name)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(name)));
  return Effect.fn("sharedCheckoutGuard.canReplaceFile")(
    function* (target: string) {
      const shell = yield* read({ withUnfinishedWork: true });
      const roots = new Set<string>();
      const projectIds = new Set<ProjectId>();
      for (const thread of [...shell.threads, ...shell.archivedThreads]) {
        if (!usesCheckout(thread)) continue;
        if (thread.worktreePath === null) projectIds.add(thread.projectId);
        else roots.add(thread.worktreePath);
      }
      for (const worktree of roots) {
        if (isStrictlyInside(target, worktree)) return false;
        const task = yield* taskFolders.find(worktree);
        if (!task) continue;
        // Sibling checkouts share the task. A plain project also links individual
        // files into the task, except where a checkout replaces a link.
        if (isStrictlyInside(target, yield* physical(task.root))) return false;
        if (task.projectIsWorktree) continue;
        const child = workspaceRelativeFilePath(target, yield* physical(task.projectRoot));
        if (child && samePath(target, yield* physical(path.join(task.projectPath, child))))
          return false;
      }
      if (projectIds.size > 0) {
        for (const project of (yield* projects.snapshot).projects) {
          if (!projectIds.delete(project.id)) continue;
          roots.add(project.workspaceRoot);
          for (const folder of project.trackedFolders ?? []) roots.add(folder.path);
        }
        if (projectIds.size > 0) return false;
      }
      for (const root of roots) {
        if (isStrictlyInside(target, root)) return false;
        if (isStrictlyInside(target, yield* physical(root))) return false;
      }
      return true;
    },
    Effect.orElseSucceed(() => false),
  );
});

// Auto-pull also runs below the orchestration runtime, with direct access to the same snapshots.
export const makeCheckoutGuard = Effect.fn("sharedCheckoutGuard.make")(function* (
  read: GetShellSnapshot,
) {
  const services = yield* Effect.context<Effect.Services<ReturnType<typeof assertCheckoutIdle>>>();
  return (operation: string, cwd: string) =>
    assertCheckoutIdle(operation, cwd, read).pipe(Effect.provide(services));
});

const assertCheckoutIdle = Effect.fn("sharedCheckoutGuard.assertCheckoutIdle")(function* (
  operation: string,
  cwd: string,
  getShellSnapshot: GetShellSnapshot,
) {
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const projectService = yield* ProjectService.ProjectService;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const unavailable = (cause: unknown) =>
    new GitCommandError({
      operation,
      command: "git checkout",
      cwd,
      detail: "Could not check whether an agent is working in this checkout. Try again.",
      cause,
    });
  // A status watcher can pass the physical checkout while an agent uses a symlink.
  // Look up only threads with unfinished work, including archived ones.
  const snapshot = yield* getShellSnapshot({ withUnfinishedWork: true }).pipe(
    Effect.mapError(unavailable),
  );
  const active = [...snapshot.threads, ...snapshot.archivedThreads].filter(usesCheckout);
  if (active.length === 0) return;
  const fs = yield* FileSystem.FileSystem;
  const physical = (path: string) => fs.realPath(path).pipe(Effect.orElseSucceed(() => path));
  const activeProjects = new Set(
    active.filter((t) => t.worktreePath === null).map((t) => t.projectId),
  );
  // `git checkout` from a subdirectory moves the whole checkout; records may hold either spelling.
  const root = yield* gitWorkflow.repositoryRoot(cwd).pipe(Effect.mapError(unavailable));
  if (root === null) return yield* unavailable("Repository root unavailable");
  const physicalRoot = yield* physical(root);
  const checkoutPaths = [...new Set([cwd, root, physicalRoot])];
  // A thread in a task folder records its project folder, which sits beside or above each checkout.
  const taskProjectPaths = yield* Effect.forEach(
    checkoutPaths,
    (checkoutPath) =>
      taskFolders.find(checkoutPath).pipe(
        Effect.map((taskFolder) => (taskFolder === null ? [] : [taskFolder.projectPath])),
        Effect.mapError(unavailable),
      ),
    { concurrency: "unbounded" },
  );
  const threadPaths = new Set([...checkoutPaths, ...taskProjectPaths.flat()]);
  const realTasks = yield* Effect.forEach(taskProjectPaths.flat(), physical);
  for (const target of realTasks) threadPaths.add(target);
  const worktrees = new Set(
    active.flatMap((t) => (t.worktreePath === null ? [] : [t.worktreePath])),
  );
  for (const worktree of worktrees) {
    if (threadPaths.has(yield* physical(worktree))) threadPaths.add(worktree);
  }
  const matchesCheckout = (folderPath: string) =>
    checkoutPaths.some((checkoutPath) => samePath(folderPath, checkoutPath));
  const projects = yield* projectService.snapshot.pipe(
    Effect.map((snapshot) => snapshot.projects),
    Effect.mapError(unavailable),
  );
  const matchedProjectIds = yield* Effect.forEach(
    projects.filter(({ id }) => activeProjects.has(id)),
    // Untraced: runs once per project inside assertCheckoutIdle's span.
    Effect.fnUntraced(function* ({ id, workspaceRoot, trackedFolders = [] }) {
      const listed = [workspaceRoot, ...trackedFolders.map(({ path }) => path)];
      if (listed.some(matchesCheckout)) return [id];
      const paths = yield* Effect.forEach(listed, physical, { concurrency: 4 });
      if (paths.some(matchesCheckout)) return [id];
      if (isStrictlyInside(physicalRoot, paths[0]!)) {
        // Snapshot trackedFolders sync asynchronously; check disk for freshly cloned child repos.
        const liveFolders = yield* projectFolders({ workspaceRoot, trackedFolders });
        for (const folder of liveFolders) {
          if (matchesCheckout(folder.path) || matchesCheckout(yield* physical(folder.path)))
            return [id];
        }
      }
      // A project folder inside the checkout shares it unless it is its own nested repository.
      for (const folderPath of paths) {
        if (!isStrictlyInside(folderPath, physicalRoot)) continue;
        const projectRoot = yield* gitWorkflow
          .repositoryRoot(folderPath)
          .pipe(Effect.mapError(unavailable));
        if (projectRoot !== null && matchesCheckout(projectRoot)) return [id];
      }
      return [];
    }),
    { concurrency: "unbounded" },
  );
  const projectIds = new Set(matchedProjectIds.flat());
  const busy = busyThreadsInCheckout({
    checkoutPaths: [...threadPaths],
    projectIds,
    threads: active,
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
