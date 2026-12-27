import {
  idleCompactionOf,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";

/**
 * Whether a user message asks the thread for something new, which keeps it here when a move waits.
 * What the server sends on its own, such as a subagent's report or an automatic `/compact`, and
 * answers to the agent's own questions belong to the work the move waits for.
 */
export const bringsNewInstructions = (
  message: Pick<
    OrchestrationV2ConversationMessage,
    | "id"
    | "notification"
    | "delegatedCompletion"
    | "role"
    | "text"
    | "attachments"
    | "createdBy"
    | "creationSource"
    | "idleCompaction"
  >,
): boolean =>
  message.notification === undefined &&
  message.delegatedCompletion === undefined &&
  idleCompactionOf(message) === undefined &&
  !message.id.startsWith("async-answer:");
