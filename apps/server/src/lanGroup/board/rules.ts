import type {
  BoardColumn,
  LanGroupAssignee,
  LanGroupDraftTask,
  LanGroupJobStage,
  LanGroupMember,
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

/** The stage the AI reported for the task's current round, if it reported one. */
export const currentStage = (task: LanGroupTask): LanGroupJobStage | null =>
  task.progress !== null && task.progress.round === task.round ? task.progress.stage : null;

export const isArchived = (task: LanGroupTask) => task.archivedAt != null;

/** The current round failed or its AI's owner declined it: a person retries or removes it. */
export const endedUndone = (task: LanGroupTask) => {
  const stage = currentStage(task);
  return stage === "failed" || stage === "declined";
};

/**
 * Whether a person may still change or delete a task: before it starts (in to-do, and its AI
 * has not taken the current round), or after its AI failed. Null when neither.
 */
export function changeableState(
  task: LanGroupTask,
  accepted: boolean,
): "not-started" | "failed" | null {
  if (isArchived(task) || task.column !== "todo") return null;
  if (isAiWork(task) && currentStage(task) === "failed") return "failed";
  return accepted ? null : "not-started";
}

/**
 * What a task's progress says as its next round is offered: the branch and pull request of the
 * last round stay to start from, but nobody has taken the new round yet.
 */
export const nextRoundProgress = (
  progress: LanGroupTaskProgress | null,
  round: number,
  now: string,
): LanGroupTaskProgress | null =>
  progress === null
    ? null
    : { ...progress, round, stage: "offered", accepted: false, updatedAt: now };

/** Tasks on the board that wait on this one or review it. */
export const dependentsOf = (task: LanGroupTask, tasks: ReadonlyArray<LanGroupTask>) =>
  tasks.filter(
    (other) =>
      other.id !== task.id &&
      !isArchived(other) &&
      (other.waitsOn.includes(task.id) || other.reviews.includes(task.id)),
  );

/**
 * AI work in todo whose waits are done: the AI line offers each round of these once. A round that
 * failed or was declined waits for a person to retry or remove it, and a removed task never goes.
 */
export function readyAiTasks(tasks: ReadonlyArray<LanGroupTask>): Array<LanGroupTask> {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  return tasks.filter((task) => {
    const stage = currentStage(task);
    return (
      isAiWork(task) &&
      task.column === "todo" &&
      !isArchived(task) &&
      stage !== "failed" &&
      stage !== "declined" &&
      waitsMet(task, byId)
    );
  });
}

/** Why a task cannot go to this assignee, or null when it can. */
export function assigneeProblem(
  assignee: LanGroupAssignee,
  members: ReadonlyArray<LanGroupMember>,
): string | null {
  if (assignee.type === "group-ai") return null;
  const member = members.find((entry) => entry.id === assignee.memberId);
  if (member === undefined) return "The task goes to someone who is not in the group.";
  if (assignee.type === "member-ai" && member.ai === null) {
    return `${member.name} does not offer their AI to the group.`;
  }
  return null;
}

/**
 * What a new task waits on, from the tasks it should come after: work under review is done only
 * when its review passes, so the new task waits on that review instead. Null when one of them is
 * not on the board.
 */
export function waitsFor(
  after: ReadonlyArray<LanGroupTaskId>,
  tasks: ReadonlyArray<LanGroupTask>,
): Array<LanGroupTaskId> | null {
  const waits = new Set<LanGroupTaskId>();
  for (const id of after) {
    const task = tasks.find((entry) => entry.id === id);
    if (task === undefined || isArchived(task)) return null;
    const review = tasks.find(
      (entry) => entry.kind === "review" && !isArchived(entry) && entry.reviews.includes(id),
    );
    waits.add(review?.id ?? id);
  }
  return [...waits];
}

export const aiKey = (ai: LanGroupAssignee) =>
  ai.type === "group-ai" ? "group-ai" : `${ai.type}:${ai.memberId}`;

/**
 * Where a task an AI hands out sits in its chain, or why it cannot be handed out: at most
 * `maxTasks` handed-out tasks under one root, `maxDepth` levels, and never back to an AI already
 * working up the chain (it could hand the work back and forth for ever).
 */
export function delegationPlace(
  parent: LanGroupTask,
  assignee: LanGroupAssignee,
  tasks: ReadonlyArray<LanGroupTask>,
  limits: { readonly maxTasks: number; readonly maxDepth: number },
): { readonly rootTaskId: LanGroupTaskId; readonly depth: number } | { readonly problem: string } {
  const rootTaskId = parent.origin?.rootTaskId ?? parent.id;
  const depth = (parent.origin?.depth ?? 0) + 1;
  if (depth > limits.maxDepth) {
    return {
      problem: `Work handed out by AIs goes at most ${limits.maxDepth} levels deep; this would be level ${depth}.`,
    };
  }
  const handedOut = tasks.filter((task) => task.origin?.rootTaskId === rootTaskId).length;
  if (handedOut >= limits.maxTasks) {
    return {
      problem: `AIs already handed out ${limits.maxTasks} tasks for the task a person asked for, the most they may.`,
    };
  }
  if (assignee.type !== "member") {
    const chain = new Set<string>();
    const byId = new Map(tasks.map((task) => [task.id, task]));
    let task: LanGroupTask | undefined = parent;
    for (let step = 0; task !== undefined && step < depth; step++) {
      chain.add(aiKey(task.assignee));
      task = task.origin == null ? undefined : byId.get(task.origin.parentTaskId);
    }
    if (chain.has(aiKey(assignee))) {
      return {
        problem:
          "That AI already works on a task further up this chain; handing it work could go round in circles.",
      };
    }
  }
  return { rootTaskId, depth };
}

/**
 * Where an unfinished review task belongs: in review once the work it checks is ready for it,
 * else in todo. Null when it stays where it is.
 */
function reviewColumn(
  review: LanGroupTask,
  byId: ReadonlyMap<string, LanGroupTask>,
): BoardColumn | null {
  if (review.kind !== "review" || review.column === "done" || isArchived(review)) return null;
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

/** Whether a review task still on the board lists this task among the work it checks. */
export const isUnderReview = (taskId: LanGroupTaskId, tasks: ReadonlyArray<LanGroupTask>) =>
  tasks.some(
    (task) => task.kind === "review" && !isArchived(task) && task.reviews.includes(taskId),
  );

/**
 * The column an AI's report moves its task to. Waiting for the AI's owner to agree stays in
 * todo, since nothing has started yet; a failed round goes back there to be retried or removed.
 */
export function columnForStage(stage: LanGroupJobStage, underReview: boolean): BoardColumn {
  switch (stage) {
    case "offered":
    case "waiting-approval":
    case "declined":
    case "failed":
      return "todo";
    case "started":
    case "pr-opened":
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
