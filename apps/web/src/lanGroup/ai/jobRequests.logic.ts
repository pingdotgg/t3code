import type {
  LanGroupAiRequest,
  LanGroupJobQuestion,
  LanGroupJobRequest,
  LanGroupMemberId,
  LanGroupSnapshot,
  ThreadId,
} from "@t3tools/contracts";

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
