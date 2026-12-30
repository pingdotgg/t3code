export const REMOTE_QUESTION_MESSAGE_PREFIX = "message:remote-question:";

export function remoteQuestionPrefix(taskId: string) {
  return `remote-question:${encodeURIComponent(taskId)}:`;
}

export function remoteQuestionMessagePrefix(taskId: string) {
  return `message:${remoteQuestionPrefix(taskId)}`;
}

/** How to answer a question, whichever message tells of it. */
const answerIt = (environmentId: string, threadId: string, requestId: string) =>
  `Use t3_pending_request with ${JSON.stringify({ environmentId, threadId, requestId })} for both actions. Read it with action read. If still pending, answer with action respond when the answer follows from the task or the user's instructions. Otherwise ask the user first.`;

export function remoteQuestionNotice(
  taskId: string,
  environmentId: string,
  threadId: string,
  requestId: string,
) {
  return `Delegated task ${taskId} has an open question. ${answerIt(environmentId, threadId, requestId)}`;
}

/** Opens a completion message with the questions its linked tasks left open. */
export function openQuestionsText(
  tasks: ReadonlyArray<{
    readonly id: string;
    readonly status: string;
    readonly remoteChild?:
      | { readonly environmentId: string; readonly threadId: string }
      | undefined;
    readonly openQuestionRequestIds?: ReadonlyArray<string> | undefined;
  }>,
) {
  return tasks
    .flatMap(({ id, status, remoteChild, openQuestionRequestIds = [] }) =>
      // Someone stopped an interrupted task on purpose, and an answer would start it again.
      remoteChild === undefined || (status !== "completed" && status !== "failed")
        ? []
        : openQuestionRequestIds.map(
            (requestId) =>
              `Delegated task (…${id.slice(-4)}) left a question open. ${answerIt(remoteChild.environmentId, remoteChild.threadId, requestId)}\n\n`,
          ),
    )
    .join("");
}

/** That opening, for the short form that replaces the rest. No result a child wrote can reach it. */
export function openQuestionsOpening(text: string) {
  return /^(?:Delegated task \(….{4}\) left a question open\. .*\n\n)+/.exec(text)?.[0] ?? "";
}
