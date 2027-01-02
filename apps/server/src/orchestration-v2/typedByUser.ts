import { NOT_TYPED_MESSAGE_ID_PREFIX } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";

/** Chips that only name something the user picked. Every other kind quotes text they did not write. */
const NAMING_CHIPS: ReadonlySet<string> = new Set([
  "image",
  "file",
  "mention",
  "skill",
  "environment",
]);

/** True only when the user wrote all of the message's text in a T3 client. */
export function isTypedByUser(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "id" | "text" | "attachments" | "createdBy" | "creationSource" | "scheduledTaskId" | "context"
  >,
): boolean {
  return (
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.scheduledTaskId === undefined &&
    // The owner sends a guest's message, but the guest wrote it.
    message.context?.guest === undefined &&
    !message.id.startsWith(NOT_TYPED_MESSAGE_ID_PREFIX) &&
    // An answer to a question that outlived its turn repeats the agent's question.
    !message.id.startsWith("async-answer:") &&
    (message.context?.records ?? []).every((record) => NAMING_CHIPS.has(record.kind)) &&
    collectAssistantCitations(message.text).length === 0 &&
    // A window capture puts the window's own text in the prompt.
    !message.attachments.some(
      (attachment) => attachment.type === "image" && "source" in attachment && attachment.source,
    )
  );
}
