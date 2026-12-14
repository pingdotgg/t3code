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
