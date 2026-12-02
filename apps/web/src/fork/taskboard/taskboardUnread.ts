import type { AnytaskSummary, EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

/**
 * What this browser has seen of one environment's board. `initialized` turns true on the first
 * ready snapshot, which marks every task then on the board as seen.
 */
export interface TaskboardSeenState {
  readonly initialized: boolean;
  readonly seenUpdatedAt: Readonly<Record<string, string>>;
}

type SeenTask = Pick<AnytaskSummary, "id" | "updatedAt">;

const EMPTY_SEEN_STATE: TaskboardSeenState = { initialized: false, seenUpdatedAt: {} };

function isNewerTimestamp(candidate: string, saved: string | undefined): boolean {
  if (saved === undefined) return true;
  if (candidate === saved) return false;
  const candidateMs = Date.parse(candidate);
  const savedMs = Date.parse(saved);
  if (Number.isFinite(candidateMs) && Number.isFinite(savedMs)) {
    if (candidateMs !== savedMs) return candidateMs > savedMs;
    // Preserve sub-millisecond ordering on microsecond ISO timestamps from anytask.
    return candidate > saved;
  }
  return true;
}

/** An active task is unread when it changed since this browser last saw it. Done tasks stay quiet. */
export function isTaskUnread(seen: TaskboardSeenState, task: AnytaskSummary): boolean {
  return (
    seen.initialized &&
    task.state !== "done" &&
    isNewerTimestamp(task.updatedAt, seen.seenUpdatedAt[task.id])
  );
}

export function markTasksSeen(
  seen: TaskboardSeenState,
  tasks: ReadonlyArray<SeenTask>,
): TaskboardSeenState {
  if (tasks.every((task) => !isNewerTimestamp(task.updatedAt, seen.seenUpdatedAt[task.id]))) {
    return seen;
  }
  const seenUpdatedAt = { ...seen.seenUpdatedAt };
  for (const task of tasks) {
    if (isNewerTimestamp(task.updatedAt, seenUpdatedAt[task.id])) {
      seenUpdatedAt[task.id] = task.updatedAt;
    }
  }
  return { initialized: seen.initialized, seenUpdatedAt };
}

/**
 * Folds a ready snapshot into the seen state: the first one becomes the baseline and the open task
 * stays seen as it updates. Entries absent from a snapshot are kept so a lagging tab never erases
 * tasks another tab already saw. Returns `seen` itself when nothing changes.
 */
export function reconcileSeenState(
  seen: TaskboardSeenState,
  tasks: ReadonlyArray<SeenTask>,
  openTaskId: string | null,
): TaskboardSeenState {
  if (!seen.initialized) {
    return {
      initialized: true,
      seenUpdatedAt: Object.fromEntries(tasks.map((task) => [task.id, task.updatedAt])),
    };
  }
  const openTask = openTaskId === null ? undefined : tasks.find((task) => task.id === openTaskId);
  if (
    openTask === undefined ||
    !isNewerTimestamp(openTask.updatedAt, seen.seenUpdatedAt[openTask.id])
  ) {
    return seen;
  }
  return {
    initialized: true,
    seenUpdatedAt: { ...seen.seenUpdatedAt, [openTask.id]: openTask.updatedAt },
  };
}

const TaskboardSeenStateSchema = Schema.Struct({
  initialized: Schema.Boolean,
  seenUpdatedAt: Schema.Record(Schema.String, Schema.String),
});

/** This browser's seen state for one environment's board. */
export function useTaskboardSeenState(environmentId: EnvironmentId) {
  return useLocalStorage(
    `t3code:fork:taskboard:seen:${environmentId}`,
    EMPTY_SEEN_STATE,
    TaskboardSeenStateSchema,
  );
}
