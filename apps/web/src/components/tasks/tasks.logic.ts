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
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { normalizeSearchQuery, scoreSubsequenceMatch } from "@t3tools/shared/searchRanking";

export interface TaskWorker {
  readonly shell: EnvironmentThreadShell;
  /** 0 for a direct child of the manager; nested workers count up from there. */
  readonly depth: number;
}

/** A manager thread and the workers it started with delegate_task. */
export interface Task {
  readonly key: string;
  readonly manager: EnvironmentThreadShell;
  readonly workers: ReadonlyArray<TaskWorker>;
  readonly active: boolean;
  readonly updatedAt: string;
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

function isThreadBusy(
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

/**
 * Every listed root thread with at least one worker or a stored spec (New task stores one, so a
 * manager is a task before its first worker starts), the most recently updated first.
 */
export function deriveTasks(
  shells: ReadonlyArray<EnvironmentThreadShell>,
  hasStoredSpec: (ref: ScopedThreadRef) => boolean,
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
    for (const manager of environmentShells) {
      if (manager.archivedAt !== null || !isListedThreadLineage(manager.lineage)) continue;
      const workers = collectTaskWorkers(manager.id, workersByParent).map(({ thread, depth }) => ({
        shell: thread,
        depth,
      }));
      const ref = { environmentId: manager.environmentId, threadId: manager.id };
      if (workers.length === 0 && !hasStoredSpec(ref)) continue;
      let updatedAt = manager.updatedAt;
      for (const { shell } of workers) if (shell.updatedAt > updatedAt) updatedAt = shell.updatedAt;
      tasks.push({
        key: threadKey({ environmentId: manager.environmentId, threadId: manager.id }),
        manager,
        workers,
        active: isThreadBusy(manager) || workers.some(({ shell }) => isThreadBusy(shell)),
        updatedAt,
      });
    }
  }
  return tasks.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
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

/** The task's spec, written by New task and by Edit; null follows the first message. */
export const StoredSpec = Schema.NullOr(Schema.String);

export function taskSpecStorageKey(ref: ScopedThreadRef): string {
  return `t3code:task-spec:v1:${threadKey(ref)}`;
}

const MANAGER_INSTRUCTION = `---
You manage this task. Split the spec above into sub-tasks and run each sub-task as a worker with the delegate_task tool. Tell each worker what the other workers do and share what they find, so that no two workers do the same or conflicting work. When workers conflict, decide from the spec. Report the status of each worker as the work moves on.`;

/** The manager's first message: the spec, then how to run it. */
export function buildManagerPrompt(spec: string): string {
  return `${spec.trim()}\n\n${MANAGER_INSTRUCTION}`;
}

/** The spec part of a manager's first message; a message this page did not write is all spec. */
export function specFromManagerPrompt(text: string): string {
  return text.endsWith(MANAGER_INSTRUCTION)
    ? text.slice(0, -MANAGER_INSTRUCTION.length).trimEnd()
    : text;
}
