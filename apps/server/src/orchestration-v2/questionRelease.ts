import {
  liveQuestionRequestIds,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";

/** The agent reads this in place of an answer, so it must never pass for one. */
export const UNANSWERED_QUESTION =
  "The user has not answered yet. Other messages are waiting for this thread, so the question no longer holds this turn. It stays open, and any answer will arrive later as a new message. Do not assume an answer and do not ask again. Continue only with work that does not depend on it, or end your turn.";

export const isReleasableQuestion = (
  request: OrchestrationV2RuntimeRequest,
): request is OrchestrationV2RuntimeRequest & {
  readonly responseCapability: { readonly type: "live" };
} =>
  request.status === "pending" &&
  request.kind === "user_input" &&
  request.responseCapability.type === "live" &&
  request.responseCapability.releasable === true;

/**
 * A live question keeps its turn running, and everything queued behind the turn waits with it.
 * When only input nobody typed here waits (another thread's message, a delegated result, a
 * scheduled run), these questions become message questions, as after a restart: the card stays
 * open, the answer arrives as a message, and the provider is told to stop waiting.
 */
export function releasableQuestions(records: {
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly providerTurns: ReadonlyArray<Pick<OrchestrationV2ProviderTurn, "id" | "status">>;
}) {
  const questions = records.runtimeRequests.filter(isReleasableQuestion);
  if (questions.length === 0) return questions;
  const live = new Set(liveQuestionRequestIds(records));
  return questions.filter((question) => live.has(question.id));
}

/** A person queues a follow-up to run after the work they are asked about, so it waits for their answer. */
export const isPersonalFollowUp = (
  message: Pick<OrchestrationV2ConversationMessage, "createdBy" | "scheduledTaskId">,
) => message.createdBy === "user" && message.scheduledTaskId === undefined;

/**
 * A delegated task settles when its turn ends, and its parent is already woken to answer its
 * question. Released, the task would report a result while the question is still open.
 */
export const answersToParent = (thread: Pick<OrchestrationV2AppThread, "lineage">) =>
  thread.lineage.relationshipToParent === "subagent";
