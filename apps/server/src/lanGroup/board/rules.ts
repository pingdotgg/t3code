import type {
  BoardColumn,
  LanGroupAssignee,
  LanGroupDraftTask,
  LanGroupJobStage,
  LanGroupTask,
  LanGroupTaskId,
  LanGroupTaskProgress,
} from "@t3tools/contracts";

/**
 * The group board's rules as pure functions (design section 7), so the service only reads,
 * decides with these, and writes.
 */
const isAiAssignee = (assignee: LanGroupAssignee) => assignee.type !== "member";

export const isAiWork = (task: LanGroupTask) => task.kind === "work" && isAiAssignee(task.assignee);

export const isPersonWork = (task: LanGroupTask) =>
  task.kind === "work" && task.assignee.type === "member";

const reachedReview = (task: LanGroupTask | undefined) =>
  task === undefined || task.column === "review" || task.column === "done";

/**
 * Whether what a task waits on lets it go ahead. A review task may go ahead once the work it
 * checks waits for review; everything else needs its waits done.
 */
export function waitsMet(task: LanGroupTask, byId: ReadonlyMap<string, LanGroupTask>): boolean {
  const waitsDone = task.waitsOn.every((id) => {
    const other = byId.get(id);
    if (other === undefined || other.column === "done") return true;
    return task.kind === "review" && task.reviews.includes(id) && other.column === "review";
  });
  if (!waitsDone) return false;
  return task.kind !== "review" || task.reviews.every((id) => reachedReview(byId.get(id)));
}

/** AI work in todo whose waits are done: the AI line offers each round of these once. */
export function readyAiTasks(tasks: ReadonlyArray<LanGroupTask>): Array<LanGroupTask> {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  return tasks.filter((task) => isAiWork(task) && task.column === "todo" && waitsMet(task, byId));
}

/**
 * Where an unfinished review task belongs: in review once the work it checks is ready for it,
 * else in todo. Null when it stays where it is.
 */
function reviewColumn(
  review: LanGroupTask,
  byId: ReadonlyMap<string, LanGroupTask>,
): BoardColumn | null {
  if (review.kind !== "review" || review.column === "done") return null;
  const next: BoardColumn = waitsMet(review, byId) ? "review" : "todo";
  return next === review.column ? null : next;
}

/**
 * Applies `changes` to a group's tasks, then moves each unfinished review task to where it
 * belongs. Returns every task that differs from `tasks`, the changes included.
 */
export function settleReviews(
  tasks: ReadonlyArray<LanGroupTask>,
  changes: ReadonlyArray<LanGroupTask>,
  now: string,
): Array<LanGroupTask> {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const changed = new Map<string, LanGroupTask>();
  for (const task of changes) {
    byId.set(task.id, task);
    changed.set(task.id, task);
  }
  // Settling never finishes a task, and a review goes ahead only on finished tasks or the work
  // it checks, so one pass is enough.
  for (const task of byId.values()) {
    const column = reviewColumn(task, byId);
    if (column === null) continue;
    const moved = { ...task, column, updatedAt: now };
    byId.set(task.id, moved);
    changed.set(task.id, moved);
  }
  return [...changed.values()];
}

/** Whether a review task lists this task among the work it checks. */
export const isUnderReview = (taskId: LanGroupTaskId, tasks: ReadonlyArray<LanGroupTask>) =>
  tasks.some((task) => task.kind === "review" && task.reviews.includes(taskId));

/**
 * The column an AI's report moves its task to. Waiting for the AI's owner to agree stays in
 * todo, since nothing has started yet.
 */
export function columnForStage(stage: LanGroupJobStage, underReview: boolean): BoardColumn {
  switch (stage) {
    case "offered":
    case "waiting-approval":
    case "declined":
      return "todo";
    case "started":
    case "pr-opened":
    case "failed":
      return "doing";
    case "awaiting-review":
      return underReview ? "review" : "done";
  }
}

/**
 * A report that arrives after the round ended, e.g. checks finishing after the AI stopped: it
 * refreshes the pull request and checks but keeps the round's stage, summary and screenshots.
 */
export function mergeLateProgress(
  previous: LanGroupTaskProgress | null,
  incoming: LanGroupTaskProgress,
): LanGroupTaskProgress {
  if (previous === null || incoming.stage === "awaiting-review") return incoming;
  return {
    ...incoming,
    stage: previous.stage,
    prUrl: incoming.prUrl ?? previous.prUrl,
    prTitle: incoming.prTitle ?? previous.prTitle,
    branch: incoming.branch ?? previous.branch,
    summary: incoming.summary ?? previous.summary,
    screenshots: incoming.screenshots.length > 0 ? incoming.screenshots : previous.screenshots,
  };
}

/** Why a draft cannot go onto the board, or null when it can. */
export function draftProblem(
  tasks: ReadonlyArray<LanGroupDraftTask>,
  memberIds: ReadonlySet<string>,
): string | null {
  if (tasks.length === 0) return "The draft has no tasks.";
  const byRef = new Map<string, LanGroupDraftTask>();
  for (const task of tasks) {
    if (byRef.has(task.ref)) return `Two tasks in the draft are both called "${task.ref}".`;
    byRef.set(task.ref, task);
  }
  for (const task of tasks) {
    if (task.assignee.type !== "group-ai" && !memberIds.has(task.assignee.memberId)) {
      return `"${task.title}" goes to someone who is not in the group.`;
    }
    if (task.kind === "review" && task.assignee.type !== "member") {
      return `The review "${task.title}" has to go to a person.`;
    }
    if (task.kind === "work" && task.reviews.length > 0) {
      return `"${task.title}" checks other tasks, so it has to be a review.`;
    }
    if ([...task.waitsOn, ...task.reviews].some((ref) => !byRef.has(ref))) {
      return `"${task.title}" names a task the draft does not have.`;
    }
    if (task.reviews.some((ref) => byRef.get(ref)?.kind !== "work")) {
      return `The review "${task.title}" can only check work tasks.`;
    }
  }
  // One review per task, so a review never sends back work another review already passed.
  const reviewerOf = new Map<string, string>();
  for (const task of tasks) {
    for (const ref of task.reviews) {
      const other = reviewerOf.get(ref);
      if (other !== undefined && other !== task.ref) {
        return `"${byRef.get(ref)?.title}" is checked by two reviews; give it one.`;
      }
      reviewerOf.set(ref, task.ref);
    }
  }
  // Work under review is done only when its review passes, so only reviews may wait on it.
  for (const task of tasks) {
    if (task.kind === "review") continue;
    const blocked = task.waitsOn.find((ref) => reviewerOf.has(ref));
    if (blocked !== undefined) {
      return `"${task.title}" waits on "${byRef.get(blocked)?.title}", which is only done once its review passes. Let it wait on the review instead.`;
    }
  }
  const circle = findCircle(byRef, reviewerOf);
  return circle === null ? null : `These tasks wait on each other in a circle: ${circle}.`;
}

/**
 * A task that comes back to itself through what it waits on and checks; null when there is
 * none. Waiting on work another review checks means waiting for that review to pass.
 */
function findCircle(
  byRef: ReadonlyMap<string, LanGroupDraftTask>,
  reviewerOf: ReadonlyMap<string, string>,
): string | null {
  const dependsOn = (task: LanGroupDraftTask) => [
    ...task.waitsOn,
    ...task.reviews,
    ...task.waitsOn.flatMap((ref) =>
      task.reviews.includes(ref) ? [] : (reviewerOf.get(ref) ?? []),
    ),
  ];
  const state = new Map<string, "open" | "closed">();
  const path: Array<string> = [];
  const visit = (ref: string): string | null => {
    if (state.get(ref) === "closed") return null;
    if (state.get(ref) === "open") {
      const loop = path.slice(path.indexOf(ref));
      return loop.map((entry) => `"${byRef.get(entry)?.title}"`).join(" → ");
    }
    state.set(ref, "open");
    path.push(ref);
    const task = byRef.get(ref);
    for (const next of task === undefined ? [] : dependsOn(task)) {
      const found = visit(next);
      if (found !== null) return found;
    }
    path.pop();
    state.set(ref, "closed");
    return null;
  };
  for (const ref of byRef.keys()) {
    const found = visit(ref);
    if (found !== null) return found;
  }
  return null;
}
