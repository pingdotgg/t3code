import {
  buildPendingUserInputAnswers,
  type PendingUserInputDraftAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "@t3tools/client-runtime/state/pending-user-input";
import { type AtomCommandResult, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  appendUnsentAnswers,
  declinePendingApprovals,
  displacedCustomAnswer,
  onThreadRequestsResolved,
  pruneResolvedUserInputDrafts,
  questionAnswerModel,
  sendApprovalFeedback,
  seedUserInputDraftAnswers,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
  type ThreadUserInputQuestion,
  unsentCustomAnswers,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import type {
  EnvironmentId,
  ProviderApprovalDecision,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { queueComposerDraft } from "../features/thread/Composer.tsx";
import { readComposerDraft, waitForComposerDraftsLoaded } from "./composerDrafts.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  composerSettingsAtom,
  environmentThreadDetails,
  reconcileAnswerModel,
  threadEnvironment,
} from "./threads.ts";

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/** Edited answers per request; suggested answers show until the user changes them. */
export const userInputDraftsAtom = Atom.make<
  Record<string, Record<string, PendingUserInputDraftAnswer>>
>({}).pipe(Atom.keepAlive);

/** A request's last answer: on its way, or the result that did not go through. */
export type RequestResponse = "sending" | { readonly failure: AtomCommandResult<unknown, unknown> };

/** One entry per request that has such an answer; one that went through leaves. */
export const requestResponsesAtom = Atom.make<Readonly<Record<string, RequestResponse>>>({}).pipe(
  Atom.keepAlive,
);

// Another device, an interrupt or the turn ending can resolve a request; its drafts go with it.
// Stop or expiry sent nothing, so typed answers move to the thread's composer first.
onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds, unansweredRequestIds }) => {
  const drafts = appAtomRegistry.get(userInputDraftsAtom);
  const unsentAnswers = unsentCustomAnswers(drafts, environmentId, threadId, unansweredRequestIds);
  if (unsentAnswers.length > 0) {
    void waitForComposerDraftsLoaded().then(() => {
      const text = readComposerDraft(`${environmentId}:${threadId}`).text;
      queueComposerDraft(
        { environmentId, threadId },
        appendUnsentAnswers(text, unsentAnswers),
        "append",
      );
    });
  }
  const pruned = pruneResolvedUserInputDrafts(drafts, environmentId, threadId, pendingRequestIds);
  if (pruned !== drafts) appAtomRegistry.set(userInputDraftsAtom, pruned);
});

/** The question drafts the card shows: edits over the provider's suggested answers. */
export function userInputDrafts(
  drafts: Record<string, Record<string, PendingUserInputDraftAnswer>>,
  ref: ThreadRef,
  request: ThreadPendingUserInput,
): Record<string, PendingUserInputDraftAnswer> {
  return seedUserInputDraftAnswers(
    request.questions,
    drafts[userInputDraftKey(ref.environmentId, ref.threadId, request.requestId)] ?? {},
  );
}

function updateDraft(
  ref: ThreadRef,
  request: ThreadPendingUserInput,
  question: ThreadUserInputQuestion,
  change: (draft: PendingUserInputDraftAnswer | undefined) => PendingUserInputDraftAnswer,
) {
  const all = appAtomRegistry.get(userInputDraftsAtom);
  const key = userInputDraftKey(ref.environmentId, ref.threadId, request.requestId);
  const seeded = userInputDrafts(all, ref, request)[question.id];
  appAtomRegistry.set(userInputDraftsAtom, {
    ...all,
    [key]: { ...all[key], [question.id]: change(seeded) },
  });
}

export function selectUserInputOption(
  ref: ThreadRef,
  request: ThreadPendingUserInput,
  question: ThreadUserInputQuestion,
  value: string,
) {
  let displaced = "";
  updateDraft(ref, request, question, (draft) => {
    const next = togglePendingUserInputOptionSelection(question, draft, value);
    displaced = displacedCustomAnswer(draft, next);
    return next;
  });
  // The typed text is the user's own words: keep it in the thread's composer, not nowhere.
  if (displaced) {
    void waitForComposerDraftsLoaded().then(() => {
      const text = readComposerDraft(`${ref.environmentId}:${ref.threadId}`).text;
      queueComposerDraft(ref, appendUnsentAnswers(text, [displaced]), "append");
    });
  }
}

export function setUserInputCustomAnswer(
  ref: ThreadRef,
  request: ThreadPendingUserInput,
  question: ThreadUserInputQuestion,
  text: string,
) {
  updateDraft(ref, request, question, (draft) =>
    setPendingUserInputCustomAnswer(question, draft, text),
  );
}

async function whileResponding<A, E>(
  requestId: RuntimeRequestId,
  run: () => Promise<AtomCommandResult<A, E>>,
) {
  const current = appAtomRegistry.get(requestResponsesAtom);
  if (current[requestId] === "sending") return undefined;
  appAtomRegistry.set(requestResponsesAtom, { ...current, [requestId]: "sending" });
  let result: AtomCommandResult<A, E> | undefined;
  try {
    result = await run();
    return result;
  } finally {
    const { [requestId]: _done, ...rest } = appAtomRegistry.get(requestResponsesAtom);
    appAtomRegistry.set(
      requestResponsesAtom,
      result?._tag === "Failure" ? { ...rest, [requestId]: { failure: result } } : rest,
    );
  }
}

export function respondToApproval(
  ref: ThreadRef,
  requestId: RuntimeRequestId,
  decision: ProviderApprovalDecision,
  feedback?: string,
) {
  const approval = appAtomRegistry
    .get(environmentThreadDetails.pendingRequestsAtom(ref))
    ?.approvals.find((entry) => entry.requestId === requestId);
  if (approval?.responseCapability !== "live") return Promise.resolve(undefined);
  return whileResponding(requestId, () =>
    runAtomCommand(appAtomRegistry, threadEnvironment.respondToApproval, {
      environmentId: ref.environmentId,
      input: {
        threadId: ref.threadId,
        requestId,
        decision,
        ...(feedback === undefined ? {} : { feedback }),
      },
    }),
  );
}

/**
 * apps/mobile's send while approvals wait: the text is the first approval's decline feedback
 * when it takes feedback (resolves "responded"), else every approval is declined first and the
 * message steers the agent (resolves whether it may send).
 */
export async function declineForSend(
  ref: ThreadRef,
  approvals: ReadonlyArray<ThreadPendingApproval>,
  text: string,
): Promise<"responded" | boolean> {
  const respond = (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    feedback?: string,
  ) => respondToApproval(ref, requestId, decision, feedback);
  const first = approvals[0];
  if (first?.supportsFeedback) {
    return (await sendApprovalFeedback(first, text, respond)) ? "responded" : false;
  }
  return declinePendingApprovals(approvals, respond);
}

export function submitUserInput(ref: ThreadRef, request: ThreadPendingUserInput) {
  const answers = buildPendingUserInputAnswers(
    request.questions,
    userInputDrafts(appAtomRegistry.get(userInputDraftsAtom), ref, request),
  );
  if (answers === null || request.responseCapability === "not_resumable") {
    return Promise.resolve(undefined);
  }
  const thread = appAtomRegistry.get(environmentThreadDetails.threadAtom(ref));
  const pick = appAtomRegistry.get(composerSettingsAtom(ref)).modelSelection;
  const selection = questionAnswerModel(request, thread?.projection.thread.modelSelection, pick);
  return whileResponding(request.requestId, async () => {
    const result = await runAtomCommand(appAtomRegistry, threadEnvironment.respondToUserInput, {
      environmentId: ref.environmentId,
      input: {
        threadId: ref.threadId,
        requestId: request.requestId,
        answers,
        ...selection,
      },
    });
    if (result._tag === "Success" && selection.modelSelection) {
      reconcileAnswerModel(ref, selection.modelSelection, result.value.sequence);
    }
    return result;
  });
}

export function dismissUserInput(ref: ThreadRef, request: ThreadPendingUserInput) {
  return whileResponding(request.requestId, () =>
    runAtomCommand(appAtomRegistry, threadEnvironment.dismissUserInput, {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, requestId: request.requestId },
    }),
  );
}
