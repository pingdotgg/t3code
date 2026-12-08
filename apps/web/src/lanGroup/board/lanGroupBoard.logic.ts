import type {
  BoardColumn,
  LanGroupAiRef,
  LanGroupAiRequest,
  LanGroupAssignee,
  LanGroupDraftId,
  LanGroupJobId,
  LanGroupJobStage,
  LanGroupMember,
  LanGroupMemberId,
  LanGroupSnapshot,
  LanGroupTask,
  LanGroupTaskChangeId,
  LanGroupTaskId,
} from "@t3tools/contracts";
import { LAN_GROUP_HOST_PREFIX } from "@t3tools/contracts";

import { BOARD_COLUMN_ORDER } from "../../components/board/board.logic";

/**
 * What the group board tab shows, worked out from the snapshot. The host decides every move;
 * these only mirror its rules (apps/server/src/lanGroup/board/rules.ts) to offer the right
 * buttons.
 */
export type TaskById = ReadonlyMap<string, LanGroupTask>;

export const indexTasks = (tasks: ReadonlyArray<LanGroupTask>): TaskById =>
  new Map(tasks.map((task) => [task.id, task]));

export const isAiWork = (task: LanGroupTask) =>
  task.kind === "work" && task.assignee.type !== "member";

/** Each column's tasks, in the order they went onto the board. */
export function tasksByColumn(
  tasks: ReadonlyArray<LanGroupTask>,
): Record<BoardColumn, Array<LanGroupTask>> {
  const columns = Object.fromEntries(
    BOARD_COLUMN_ORDER.map((column) => [column, [] as Array<LanGroupTask>]),
  ) as Record<BoardColumn, Array<LanGroupTask>>;
  for (const task of tasks) columns[task.column].push(task);
  return columns;
}

/** "Task 3": a task's place in the order tasks went onto the board, from 1. */
export function taskNumbers(tasks: ReadonlyArray<LanGroupTask>): ReadonlyMap<string, number> {
  return new Map(tasks.map((task, index) => [task.id, index + 1]));
}

/** The requirement every task belongs to, when they share one; the board's heading. */
export function sharedRequirement(tasks: ReadonlyArray<LanGroupTask>): string | null {
  const requirements = new Set(tasks.map((task) => task.requirement));
  const [only] = requirements;
  return requirements.size === 1 && only !== undefined ? only : null;
}

type AssigneeView =
  | { readonly kind: "person"; readonly name: string | null; readonly isMe: boolean }
  | { readonly kind: "group-ai" }
  | { readonly kind: "member-ai"; readonly name: string | null; readonly isMe: boolean };

/** Who a task is for; a name is null once that member left the group. */
export function assigneeView(
  assignee: LanGroupAssignee,
  members: ReadonlyArray<LanGroupMember>,
  me: LanGroupMemberId,
): AssigneeView {
  if (assignee.type === "group-ai") return { kind: "group-ai" };
  const name = members.find((member) => member.id === assignee.memberId)?.name ?? null;
  const isMe = assignee.memberId === me;
  return assignee.type === "member"
    ? { kind: "person", name, isMe }
    : { kind: "member-ai", name, isMe };
}

/**
 * Whether what a task waits on lets it go ahead, as the host decides it: a review may go ahead
 * once the work it checks waits for review; everything else needs its waits done.
 */
function waitsMet(task: LanGroupTask, byId: TaskById): boolean {
  const waitsDone = task.waitsOn.every((id) => {
    const other = byId.get(id);
    if (other === undefined || other.column === "done") return true;
    return task.kind === "review" && task.reviews.includes(id) && other.column === "review";
  });
  if (!waitsDone) return false;
  if (task.kind !== "review") return true;
  return task.reviews.every((id) => {
    const other = byId.get(id);
    return other === undefined || other.column === "review" || other.column === "done";
  });
}

/** The titles of the tasks this one waits on that have not let it go yet. */
export function pendingWaitTitles(task: LanGroupTask, byId: TaskById): Array<string> {
  if (task.column === "done" || waitsMet(task, byId)) return [];
  const ids =
    task.kind === "review" ? [...new Set([...task.waitsOn, ...task.reviews])] : task.waitsOn;
  return ids.flatMap((id) => {
    const other = byId.get(id);
    if (other === undefined || other.column === "done") return [];
    if (task.kind === "review" && task.reviews.includes(id) && other.column === "review") return [];
    return [other.title];
  });
}

/** The titles of every task this one waits on, as its card lists them. */
export function waitTitles(task: LanGroupTask, byId: TaskById): Array<string> {
  return task.waitsOn.flatMap((id) => {
    const other = byId.get(id);
    return other === undefined ? [] : [other.title];
  });
}

/** What I can do on a task now: complete my own task, or pass or return my review. */
export function myTaskAction(
  task: LanGroupTask,
  me: LanGroupMemberId,
  byId: TaskById,
): "complete" | "review" | null {
  if (task.column === "done") return null;
  if (task.assignee.type !== "member" || task.assignee.memberId !== me) return null;
  if (!waitsMet(task, byId)) return null;
  return task.kind === "review" ? "review" : "complete";
}

/** Whether "return with a reason" applies: only work an AI did goes back. */
export function canReturnReview(review: LanGroupTask, byId: TaskById): boolean {
  return review.reviews.some((id) => {
    const other = byId.get(id);
    return other !== undefined && isAiWork(other);
  });
}

/** The stage the AI reported for the task's current round, if it reported one. */
export const currentStage = (task: LanGroupTask): LanGroupJobStage | null =>
  task.progress !== null && task.progress.round === task.round ? task.progress.stage : null;

export const isRemoved = (task: LanGroupTask) => task.archivedAt != null;

/** Who acts on a task next, as its card and detail say it. */
export type NextStep =
  | { readonly kind: "done" }
  | { readonly kind: "removed" }
  | { readonly kind: "waits"; readonly titles: ReadonlyArray<string> }
  /** The AI's owner (the group owner for the group AI) has to accept the job. */
  | { readonly kind: "approve"; readonly approver: LanGroupMemberId }
  | { readonly kind: "ai" }
  | { readonly kind: "review"; readonly reviewer: LanGroupMemberId | null }
  | { readonly kind: "person"; readonly memberId: LanGroupMemberId }
  | { readonly kind: "failed" }
  | { readonly kind: "declined" };

const assigneeMemberId = (task: LanGroupTask) =>
  task.assignee.type === "group-ai" ? null : task.assignee.memberId;

export function nextStep(task: LanGroupTask, byId: TaskById, ownerId: LanGroupMemberId): NextStep {
  if (isRemoved(task)) return { kind: "removed" };
  if (task.column === "done") return { kind: "done" };
  if (task.kind === "review") {
    if (task.column === "review") return { kind: "review", reviewer: assigneeMemberId(task) };
    return { kind: "waits", titles: pendingWaitTitles(task, byId) };
  }
  if (!isAiWork(task)) {
    const waiting = pendingWaitTitles(task, byId);
    return waiting.length > 0
      ? { kind: "waits", titles: waiting }
      : { kind: "person", memberId: assigneeMemberId(task) as LanGroupMemberId };
  }
  const stage = currentStage(task);
  if (stage === "failed") return { kind: "failed" };
  if (stage === "declined") return { kind: "declined" };
  if (task.column === "review") {
    const review = reviewOf(task, byId);
    return { kind: "review", reviewer: review === null ? null : assigneeMemberId(review) };
  }
  const waiting = pendingWaitTitles(task, byId);
  if (waiting.length > 0) return { kind: "waits", titles: waiting };
  if (stage === "waiting-approval") {
    return { kind: "approve", approver: assigneeMemberId(task) ?? ownerId };
  }
  return { kind: "ai" };
}

/** The review task still on the board that checks this work, if one does. */
export const reviewOf = (task: LanGroupTask, byId: TaskById): LanGroupTask | null =>
  [...byId.values()].find(
    (entry) => entry.kind === "review" && !isRemoved(entry) && entry.reviews.includes(task.id),
  ) ?? null;

/** Whether the task's AI runs on my machine: my own AI, or the group AI when I own the group. */
export const isMyAi = (task: LanGroupTask, me: LanGroupMemberId, ownerId: LanGroupMemberId) =>
  task.assignee.type === "group-ai"
    ? me === ownerId
    : task.assignee.type === "member-ai" && task.assignee.memberId === me;

/** The current round failed or its AI's owner declined it; a person retries or removes it. */
const endedUndone = (task: LanGroupTask) => {
  const stage = currentStage(task);
  return stage === "failed" || stage === "declined";
};

/**
 * A failed or declined AI round can be offered again by its AI's owner, its requester or the
 * group owner.
 */
export function canRetry(task: LanGroupTask, me: LanGroupMemberId, ownerId: LanGroupMemberId) {
  return (
    isAiWork(task) &&
    !isRemoved(task) &&
    endedUndone(task) &&
    (me === ownerId ||
      me === task.requestedBy ||
      (task.assignee.type === "member-ai" && task.assignee.memberId === me))
  );
}

/**
 * A failed or declined task nothing waits on can come off the board: its requester or the group
 * owner.
 */
export function canRemove(
  task: LanGroupTask,
  me: LanGroupMemberId,
  ownerId: LanGroupMemberId,
  byId: TaskById,
) {
  return (
    isAiWork(task) &&
    !isRemoved(task) &&
    endedUndone(task) &&
    (me === ownerId || me === task.requestedBy) &&
    ![...byId.values()].some(
      (other) =>
        !isRemoved(other) && (other.waitsOn.includes(task.id) || other.reviews.includes(task.id)),
    )
  );
}

/**
 * What I may change on a task as its requester or the group owner: anything before it starts,
 * all but who it is for after its AI failed. A round its AI took counts as started, like the host
 * counts it.
 */
export function taskChangeAccess(
  task: LanGroupTask,
  me: LanGroupMemberId,
  ownerId: LanGroupMemberId,
): "any" | "content" | null {
  if (isRemoved(task) || task.column !== "todo") return null;
  if (me !== ownerId && me !== task.requestedBy) return null;
  if (isAiWork(task) && currentStage(task) === "failed") return "content";
  return task.progress?.round === task.round && task.progress.accepted === true ? null : "any";
}

/** The titles of the tasks on the board that wait on this one or review it. */
export const waitingTitles = (task: LanGroupTask, byId: TaskById) =>
  [...byId.values()].flatMap((other) =>
    other.id !== task.id &&
    !isRemoved(other) &&
    (other.waitsOn.includes(task.id) || other.reviews.includes(task.id))
      ? [other.title]
      : [],
  );

/** Whether I can hand my own task to an AI: a person's open work task for me. */
export const canHandToAi = (task: LanGroupTask, me: LanGroupMemberId) =>
  task.kind === "work" &&
  task.assignee.type === "member" &&
  task.assignee.memberId === me &&
  task.column !== "done" &&
  !isRemoved(task);

/** The AIs I can hand my task to: mine first when I offer one, the group AI, then the others'. */
export function aiChoices(
  members: ReadonlyArray<LanGroupMember>,
  me: LanGroupMemberId,
): ReadonlyArray<LanGroupAiRef> {
  const offered = members.filter((member) => member.ai !== null);
  const toAi = (member: LanGroupMember): LanGroupAiRef => ({
    type: "member-ai",
    memberId: member.id,
  });
  return [
    ...offered.filter((member) => member.id === me).map(toAi),
    { type: "group-ai" },
    ...offered.filter((member) => member.id !== me).map(toAi),
  ];
}

/**
 * Whether I can take back the task I handed to an AI: until that AI takes the round, or after it
 * declines. A failed round is retried or removed instead.
 */
export const canTakeBack = (task: LanGroupTask, me: LanGroupMemberId) =>
  task.handedOnBy === me &&
  isAiWork(task) &&
  task.column === "todo" &&
  !isRemoved(task) &&
  currentStage(task) !== "failed" &&
  !(task.progress?.round === task.round && task.progress.accepted === true);

/** Who a new task can go to: each person, each AI a member offers, and the group AI. */
export function assigneeChoices(
  members: ReadonlyArray<LanGroupMember>,
): ReadonlyArray<LanGroupAssignee> {
  return [
    { type: "group-ai" },
    ...members.flatMap((member): Array<LanGroupAssignee> =>
      member.ai === null ? [] : [{ type: "member-ai", memberId: member.id }],
    ),
    ...members.map((member): LanGroupAssignee => ({ type: "member", memberId: member.id })),
  ];
}

export const assigneeKey = (assignee: LanGroupAssignee) =>
  assignee.type === "group-ai" ? "group-ai" : `${assignee.type}:${assignee.memberId}`;

/** The group's newest tasks still on the board, most recently changed first. */
export function recentTasks(tasks: ReadonlyArray<LanGroupTask>, count: number) {
  return tasks
    .filter((task) => !isRemoved(task))
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, count);
}

/** Something on the group page that waits for me, newest first within each kind. */
export type TodoItem =
  | { readonly kind: "approve"; readonly taskId: LanGroupTaskId; readonly title: string }
  /** An AI at work waits for my yes or my answer (a `job-request` card). */
  | {
      readonly kind: "request";
      readonly taskId: LanGroupTaskId;
      readonly jobId: LanGroupJobId;
      readonly requestId: string;
      readonly title: string;
    }
  /** An AI proposes to change or delete a task, and I decide (a `task-change` card). */
  | {
      readonly kind: "change";
      readonly taskId: LanGroupTaskId;
      readonly proposalId: LanGroupTaskChangeId;
      readonly title: string;
    }
  | { readonly kind: "review"; readonly taskId: LanGroupTaskId; readonly title: string }
  | { readonly kind: "draft"; readonly draftId: LanGroupDraftId; readonly title: string }
  | { readonly kind: "task"; readonly taskId: LanGroupTaskId; readonly title: string };

/**
 * What waits for me in this group: jobs my machine waits for my yes on, AI requests and task
 * changes I am asked to settle, reviews ready for me, drafts I as the owner confirm, and my own
 * tasks that can start.
 */
export function todoItems(
  snapshot: LanGroupSnapshot,
  pendingRequests: ReadonlyArray<LanGroupAiRequest>,
): ReadonlyArray<TodoItem> {
  const byId = indexTasks(snapshot.tasks);
  const open = snapshot.tasks.filter((task) => !isRemoved(task));
  const isMine = (task: LanGroupTask) =>
    task.assignee.type === "member" && task.assignee.memberId === snapshot.me;
  return [
    ...pendingRequests.flatMap((request): Array<TodoItem> => {
      const task = byId.get(request.job.taskId);
      return request.job.groupId === snapshot.group.id &&
        task !== undefined &&
        task.round === request.job.round &&
        isMyAi(task, snapshot.me, snapshot.group.ownerMemberId)
        ? [{ kind: "approve", taskId: task.id, title: task.title }]
        : [];
    }),
    ...(snapshot.jobRequests ?? []).flatMap((request): Array<TodoItem> =>
      request.status === "pending" && request.deciders.includes(snapshot.me)
        ? [
            {
              kind: "request",
              taskId: request.taskId,
              jobId: request.jobId,
              requestId: request.requestId,
              title: byId.get(request.taskId)?.title ?? request.title,
            },
          ]
        : [],
    ),
    ...(snapshot.taskChanges ?? []).flatMap((proposal): Array<TodoItem> =>
      proposal.status === "pending" && proposal.deciders.includes(snapshot.me)
        ? [
            {
              kind: "change",
              taskId: proposal.taskId,
              proposalId: proposal.id,
              title: byId.get(proposal.taskId)?.title ?? proposal.before.title,
            },
          ]
        : [],
    ),
    ...open.flatMap((task): Array<TodoItem> =>
      task.kind === "review" && isMine(task) && task.column === "review"
        ? [{ kind: "review", taskId: task.id, title: task.title }]
        : [],
    ),
    ...(snapshot.me === snapshot.group.ownerMemberId
      ? snapshot.drafts.flatMap((draft): Array<TodoItem> =>
          draft.status === "pending"
            ? [{ kind: "draft", draftId: draft.id, title: draft.title }]
            : [],
        )
      : []),
    ...open.flatMap((task): Array<TodoItem> =>
      myTaskAction(task, snapshot.me, byId) === "complete"
        ? [{ kind: "task", taskId: task.id, title: task.title }]
        : [],
    ),
  ];
}

/**
 * Where a task waits for me right now: my AI's job for my yes, or my review. `key` changes with
 * each round, so a turn alerts once.
 */
export interface MyTurn {
  readonly key: string;
  readonly kind: "approve" | "review";
  readonly task: LanGroupTask;
}

export function myTurns(snapshot: LanGroupSnapshot): ReadonlyArray<MyTurn> {
  const { me } = snapshot;
  return snapshot.tasks.flatMap((task): Array<MyTurn> => {
    if (isRemoved(task)) return [];
    if (
      isAiWork(task) &&
      currentStage(task) === "waiting-approval" &&
      // Taken already, it only waits for a project to work in.
      task.progress?.accepted !== true &&
      isMyAi(task, me, snapshot.group.ownerMemberId)
    ) {
      return [{ key: `approve:${task.id}:${task.round}`, kind: "approve" as const, task }];
    }
    const mine = task.assignee.type === "member" && task.assignee.memberId === me;
    return task.kind === "review" && mine && task.column === "review"
      ? [
          {
            key: `review:${task.id}:${task.round}:${task.updatedAt}`,
            kind: "review" as const,
            task,
          },
        ]
      : [];
  });
}

/** Where a screenshot can be loaded from: only the group port's own page reaches it. */
export function attachmentUrl(attachmentId: string, onGroupPort: boolean): string | null {
  return onGroupPort
    ? `${LAN_GROUP_HOST_PREFIX}/attachments/${encodeURIComponent(attachmentId)}`
    : null;
}

/** "#42" from a pull request link, when the link carries its number. */
export function pullRequestNumber(url: string): string | null {
  const match = /\/(?:pull|pulls|merge_requests)\/(\d+)(?:[/?#]|$)/.exec(url);
  return match?.[1] === undefined ? null : `#${match[1]}`;
}

/** A task's details as one short line for its card. */
export function firstLine(text: string): string | null {
  const line = text
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  return line ?? null;
}
