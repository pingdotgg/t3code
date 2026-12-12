import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import { normalizeSearchQuery, scoreSubsequenceMatch } from "@t3tools/shared/searchRanking";

export interface TaskWorker {
  readonly shell: EnvironmentThreadShell;
  /** 0 for a direct child of the manager; nested workers count up from there. */
  readonly depth: number;
}

/** A child started with T3's delegate_task. Provider-native subagents are not workers. */
export function isWorkerThread(
  thread: Pick<OrchestrationV2ThreadShell, "lineage" | "creationSource">,
): boolean {
  return (
    thread.lineage.relationshipToParent === "subagent" &&
    thread.lineage.sideChat !== true &&
    thread.lineage.parentThreadId !== null &&
    !isProviderNativeSubagentThread(thread)
  );
}

export function isThreadBusy(
  shell: Pick<
    EnvironmentThreadShell,
    "runtime" | "hasPendingApprovals" | "hasPendingUserInput" | "pendingSubagentRequest"
  >,
): boolean {
  return (
    threadRuntimeIsActive(shell.runtime) ||
    shell.hasPendingApprovals ||
    shell.hasPendingUserInput ||
    (shell.pendingSubagentRequest ?? null) !== null
  );
}

type WorkerNode = Pick<OrchestrationV2ThreadShell, "id" | "lineage"> & {
  readonly archivedAt: unknown;
};

/** Unarchived workers keyed by parent thread id. Threads must share one environment. */
export function groupWorkersByParent<T extends WorkerNode>(
  threads: Iterable<T>,
  source: (thread: T) => Pick<OrchestrationV2ThreadShell, "lineage" | "creationSource">,
): ReadonlyMap<ThreadId, ReadonlyArray<T>> {
  const byParent = new Map<ThreadId, T[]>();
  for (const thread of threads) {
    const parentThreadId = thread.lineage.parentThreadId;
    if (thread.archivedAt !== null || parentThreadId === null || !isWorkerThread(source(thread))) {
      continue;
    }
    const siblings = byParent.get(parentThreadId);
    if (siblings) siblings.push(thread);
    else byParent.set(parentThreadId, [thread]);
  }
  return byParent;
}

/** A manager's workers in tree order: each worker is followed by its own workers. */
export function collectTaskWorkers<T extends WorkerNode>(
  managerId: ThreadId,
  workersByParent: ReadonlyMap<ThreadId, ReadonlyArray<T>>,
): Array<{ readonly thread: T; readonly depth: number }> {
  const workers: Array<{ readonly thread: T; readonly depth: number }> = [];
  const seen = new Set<ThreadId>([managerId]);
  const visit = (parentId: ThreadId, depth: number) => {
    for (const thread of workersByParent.get(parentId) ?? []) {
      if (seen.has(thread.id)) continue;
      seen.add(thread.id);
      workers.push({ thread, depth });
      visit(thread.id, depth + 1);
    }
  };
  visit(managerId, 0);
  return workers;
}

/** A thread's spec file; a subtask's file sits in its parent task's folder. */
export interface TaskSpec {
  readonly path: string;
  readonly parentThreadId: ThreadId | null;
}

export const TASK_SPEC_ROOT = ".t3/specs";

export function taskSpecPath(threadId: ThreadId, parentThreadId: ThreadId | null): string {
  return parentThreadId === null
    ? `${TASK_SPEC_ROOT}/${threadId}.md`
    : `${TASK_SPEC_ROOT}/${parentThreadId}/${threadId}.md`;
}

const TASK_SPEC_PATH = /^\.t3\/specs\/(?:([^/]+)\/)?([^/]+)\.md$/;

/** The thread a spec file belongs to, or null for any other path. */
export function parseTaskSpecPath(
  path: string,
): { readonly threadId: ThreadId; readonly spec: TaskSpec } | null {
  const match = TASK_SPEC_PATH.exec(path);
  if (match === null) return null;
  return {
    threadId: ThreadId.make(match[2]!),
    spec: { path, parentThreadId: match[1] === undefined ? null : ThreadId.make(match[1]) },
  };
}

/** A manager thread, its forks, the workers it started with delegate_task, and its subtasks. */
export interface Task {
  readonly key: string;
  readonly manager: EnvironmentThreadShell;
  readonly spec: TaskSpec | null;
  /** Threads forked from the manager, and forks of those forks. */
  readonly forks: ReadonlyArray<EnvironmentThreadShell>;
  readonly workers: ReadonlyArray<TaskWorker>;
  readonly subtasks: ReadonlyArray<Task>;
  readonly active: boolean;
  readonly updatedAt: string;
}

/**
 * Every listed root thread with a spec file or a worker, the most recently updated first. A
 * thread whose spec sits in another task's folder shows as that task's subtask.
 * `specs` is keyed by `threadKey`.
 */
export function deriveTasks(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  specs: ReadonlyMap<string, TaskSpec>,
): Task[] {
  const shellsByEnvironment = new Map<EnvironmentId, EnvironmentThreadShell[]>();
  for (const shell of shells) {
    const group = shellsByEnvironment.get(shell.environmentId);
    if (group) group.push(shell);
    else shellsByEnvironment.set(shell.environmentId, [shell]);
  }
  const tasks: Task[] = [];
  for (const environmentShells of shellsByEnvironment.values()) {
    const workersByParent = groupWorkersByParent(environmentShells, (shell) => shell.source);
    const forksBySource = new Map<ThreadId, EnvironmentThreadShell[]>();
    for (const shell of environmentShells) {
      if (shell.archivedAt !== null || shell.forkedFrom?.type !== "run") continue;
      const sourceId = shell.forkedFrom.threadId;
      const siblings = forksBySource.get(sourceId);
      if (siblings) siblings.push(shell);
      else forksBySource.set(sourceId, [shell]);
    }
    const collectForks = (managerId: ThreadId) => {
      const forks: EnvironmentThreadShell[] = [];
      const seen = new Set<ThreadId>([managerId]);
      const queue = [managerId];
      for (const sourceId of queue) {
        for (const fork of forksBySource.get(sourceId) ?? []) {
          if (seen.has(fork.id)) continue;
          seen.add(fork.id);
          forks.push(fork);
          queue.push(fork.id);
        }
      }
      return forks;
    };
    const own = new Map<ThreadId, Task>();
    for (const manager of environmentShells) {
      if (manager.archivedAt !== null || !isListedThreadLineage(manager.lineage)) continue;
      const workers = collectTaskWorkers(manager.id, workersByParent).map(({ thread, depth }) => ({
        shell: thread,
        depth,
      }));
      const key = threadKey({ environmentId: manager.environmentId, threadId: manager.id });
      const spec = specs.get(key) ?? null;
      if (workers.length === 0 && spec === null) continue;
      const forks = collectForks(manager.id);
      const sessions = [...forks, ...workers.map(({ shell }) => shell)];
      own.set(manager.id, {
        key,
        manager,
        spec,
        forks,
        workers,
        subtasks: [],
        active: isThreadBusy(manager) || sessions.some(isThreadBusy),
        updatedAt: sessions.reduce(
          (latest, shell) => (shell.updatedAt > latest ? shell.updatedAt : latest),
          manager.updatedAt,
        ),
      });
    }
    const subtasksByParent = new Map<ThreadId, Task[]>();
    for (const task of own.values()) {
      const parentId = task.spec?.parentThreadId ?? null;
      if (parentId === null || !own.has(parentId)) continue;
      const siblings = subtasksByParent.get(parentId);
      if (siblings) siblings.push(task);
      else subtasksByParent.set(parentId, [task]);
    }
    for (const task of own.values()) {
      const parentId = task.spec?.parentThreadId ?? null;
      if (parentId !== null && own.has(parentId)) continue;
      const subtasks = (subtasksByParent.get(task.manager.id) ?? []).sort(byUpdatedAt);
      tasks.push({
        ...task,
        subtasks,
        active: task.active || subtasks.some((subtask) => subtask.active),
        updatedAt: subtasks.reduce(
          (latest, subtask) => (subtask.updatedAt > latest ? subtask.updatedAt : latest),
          task.updatedAt,
        ),
      });
    }
  }
  return tasks.sort(byUpdatedAt);
}

const byUpdatedAt = (left: Task, right: Task) => right.updatedAt.localeCompare(left.updatedAt);

export type TaskSessionKind = "fork" | "worker" | "subtask";

/** A thread connected to a task, other than its manager. */
export interface TaskSession {
  readonly shell: EnvironmentThreadShell;
  readonly kind: TaskSessionKind;
  /** 0 under the manager; a subtask's workers sit one level deeper. */
  readonly depth: number;
  readonly specPath?: string | undefined;
}

/** Forks, then workers, then each subtask followed by its workers. */
export function taskSessions(task: Task): TaskSession[] {
  return [
    ...task.forks.map((shell) => ({ shell, kind: "fork" as const, depth: 0 })),
    ...task.workers.map(({ shell, depth }) => ({ shell, kind: "worker" as const, depth })),
    ...task.subtasks.flatMap((subtask) => [
      { shell: subtask.manager, kind: "subtask" as const, depth: 0, specPath: subtask.spec?.path },
      ...subtask.workers.map(({ shell, depth }) => ({
        shell,
        kind: "worker" as const,
        depth: depth + 1,
      })),
    ]),
  ];
}

/** The task or subtask whose manager is the given thread. */
export function findTask(
  tasks: ReadonlyArray<Task>,
  environmentId: string,
  threadId: string,
): Task | undefined {
  for (const task of tasks) {
    const found = [task, ...task.subtasks].find(
      (candidate) =>
        candidate.manager.environmentId === environmentId && candidate.manager.id === threadId,
    );
    if (found) return found;
  }
  return undefined;
}

/** Fuzzy match on the task title and project name, best match first. */
export function filterTasks<T extends { readonly title: string }>(
  tasks: ReadonlyArray<T>,
  query: string,
  projectName: (task: T) => string,
): ReadonlyArray<T> {
  const needle = normalizeSearchQuery(query);
  if (needle === "") return tasks;
  const scored: Array<{ task: T; score: number }> = [];
  for (const task of tasks) {
    const score = scoreSubsequenceMatch(
      `${task.title} ${projectName(task)}`.toLowerCase(),
      needle,
      { ignorePosition: true },
    );
    if (score !== null) scored.push({ task, score });
  }
  return scored.sort((left, right) => left.score - right.score).map(({ task }) => task);
}
