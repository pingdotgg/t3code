import type {
  LanGroupAiRequest,
  LanGroupJobQuestion,
  LanGroupJobRequest,
  LanGroupMemberId,
  LanGroupSnapshot,
  LanGroupTask,
  ThreadId,
} from "@t3tools/contracts";

import { indexTasks, myTaskAction } from "../board/lanGroupBoard.logic";

/** The request a `job-request` card shows. */
export function requestOfCard(
  snapshot: LanGroupSnapshot,
  card: { readonly jobId: string; readonly requestId: string },
): LanGroupJobRequest | null {
  return (
    snapshot.jobRequests?.find(
      (request) => request.jobId === card.jobId && request.requestId === card.requestId,
    ) ?? null
  );
}

/** Whether I may settle the request now; the host and the AI's machine check it again. */
export const canSettle = (request: LanGroupJobRequest, me: LanGroupMemberId) =>
  request.status === "pending" && request.deciders.includes(me);

/** What a person picked or typed per question. */
export interface QuestionDraft {
  readonly picked: ReadonlyArray<string>;
  readonly typed: string;
}

/** The answers to send, or null while a question has none. */
export function answersOf(
  questions: ReadonlyArray<LanGroupJobQuestion>,
  drafts: Readonly<Record<string, QuestionDraft>>,
): Record<string, Array<string>> | null {
  const answers: Record<string, Array<string>> = {};
  for (const question of questions) {
    const draft = drafts[question.id];
    const typed = question.allowCustom ? (draft?.typed.trim() ?? "") : "";
    const values = [...(draft?.picked ?? []), ...(typed === "" ? [] : [typed])];
    if (values.length === 0) return null;
    answers[question.id] = question.multiSelect ? values : values.slice(-1);
  }
  return answers;
}

/** The group job this machine ran in the thread, newest round first. */
export const jobOfThread = (
  requests: ReadonlyArray<LanGroupAiRequest>,
  threadId: ThreadId,
): LanGroupAiRequest | null => requests.find((request) => request.threadId === threadId) ?? null;

/** The member whose machine runs a task's AI: the owner's for the group AI. */
const aiOwnerOf = (task: LanGroupTask, snapshot: LanGroupSnapshot) =>
  task.assignee.type === "group-ai"
    ? snapshot.group.ownerMemberId
    : task.assignee.type === "member-ai"
      ? task.assignee.memberId
      : null;

/** A failed round can be tried again by its AI's owner, its requester or the group owner. */
export function canRetry(task: LanGroupTask, snapshot: LanGroupSnapshot): boolean {
  const { me } = snapshot;
  return (
    task.progress?.stage === "failed" &&
    task.progress.round === task.round &&
    task.archivedAt == null &&
    (me === aiOwnerOf(task, snapshot) ||
      me === task.requestedBy ||
      me === snapshot.group.ownerMemberId)
  );
}

/** The review of this task that waits for me now, if any. */
export function myReviewOf(task: LanGroupTask, snapshot: LanGroupSnapshot): LanGroupTask | null {
  const byId = indexTasks(snapshot.tasks);
  return (
    snapshot.tasks.find(
      (entry) =>
        entry.kind === "review" &&
        entry.reviews.includes(task.id) &&
        myTaskAction(entry, snapshot.me, byId) === "review",
    ) ?? null
  );
}
