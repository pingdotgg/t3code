import type {
  BoardColumn,
  LanGroupAssignee,
  LanGroupMember,
  LanGroupMemberId,
  LanGroupTask,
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
