import type { ThreadPendingUserInput } from "./threadRequests.ts";

export function forkInboxSelection(
  requests: readonly ThreadPendingUserInput[],
  selected: string | null,
) {
  // Provider forms share a question cursor and one submission for the whole bundle.
  const forms = requests.filter(
    (request) => request.responseMode !== "message" || request.questions.length !== 1,
  );
  if (forms.length) return { choices: [], active: forms };
  return {
    choices: requests,
    active: requests.filter((request) => request.requestId === selected),
  };
}

export function forkInboxLabel(request: ThreadPendingUserInput) {
  const q = request.questions[0];
  return q?.header && q.header !== "Question" ? q.header : q?.question;
}

import type { RuntimeRequestId, ScopedThreadRef, ProviderInstanceId } from "@t3tools/contracts";

export interface ForkSignInTarget {
  readonly threadRef: ScopedThreadRef;
  readonly requestId: RuntimeRequestId;
  readonly questionId: string;
  readonly instanceId: ProviderInstanceId;
}

export function forkSignInInput(target?: ForkSignInTarget) {
  return target
    ? {
        forkInbox: {
          threadId: target.threadRef.threadId,
          requestId: target.requestId,
          questionId: target.questionId,
        },
      }
    : {};
}

export type QuestionCursor = {
  readonly id: ThreadPendingUserInput["requestId"] | null;
  readonly index: number;
  readonly reviewing: boolean;
};

// Keep the same question through inserts and removals. If it closes, take the next
// question in its old slot, wrapping to the start when the last one closes.
export function resolveQuestionCursor(
  choices: readonly Pick<ThreadPendingUserInput, "requestId">[],
  cursor: QuestionCursor,
): QuestionCursor {
  const current = choices.findIndex((q) => q.requestId === cursor.id);
  const index = current >= 0 ? current : cursor.index < choices.length ? cursor.index : 0;
  const id = choices[index]?.requestId ?? null;
  const reviewing = cursor.reviewing && id !== null;
  return id === cursor.id && index === cursor.index && reviewing === cursor.reviewing
    ? cursor
    : { id, index, reviewing };
}
