import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";

export function isBufferedProviderNotification(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "notification" | "delegatedCompletion"
  >,
): boolean {
  return (
    message.createdBy === "agent" &&
    message.creationSource === "provider" &&
    message.notification !== undefined &&
    message.delegatedCompletion === undefined
  );
}

// Delegated completions, monitor notifications and queued messages that name no model never choose a
// model, so a queued one runs on the thread's current pick rather than the one frozen at queue time.
export function followsCurrentConversation(
  message:
    | Pick<
        OrchestrationV2ConversationMessage,
        | "createdBy"
        | "creationSource"
        | "notification"
        | "delegatedCompletion"
        | "followsThreadSelection"
      >
    | undefined,
): boolean {
  return (
    message?.delegatedCompletion !== undefined ||
    message?.followsThreadSelection === true ||
    (message?.notification?.source.kind === "monitor" && !isBufferedProviderNotification(message))
  );
}
