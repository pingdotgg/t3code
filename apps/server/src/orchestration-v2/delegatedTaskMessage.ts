import type { OrchestrationV2ConversationMessage, ProviderDriverKind } from "@t3tools/contracts";

/**
 * A user message that marks its run as a monitor update or a delegated-completion wake: what
 * `delegatedTaskProgress` and `delegatedTaskRuns` read. The partial index on it is only used when
 * the read spells this text the same way.
 */
export const DELEGATED_TASK_MESSAGE_CONDITION = `role = 'user' AND json_valid(payload_json) AND (
  json_extract(payload_json, '$.notification.source.kind') = 'monitor'
  OR json_extract(payload_json, '$.delegatedCompletion') IS NOT NULL
)`;

export function delegatedCompletionText(taskIds: ReadonlyArray<string>): string {
  const taskList = taskIds.join(", ");
  return taskIds.length === 1
    ? `Delegated task ${taskList} reached a terminal state. Use task_status with that taskId to read the result.`
    : `Delegated tasks ${taskList} reached terminal states. Use task_status with each taskId to read the results.`;
}

const CODEX_COMPLETION_INLINE_BYTES = 1024;

// Codex can retain user input across compactions. Keep large reports in T3 and let
// the parent read them as tool results when it receives the completion notice.
export function delegatedCompletionProviderText(
  driver: ProviderDriverKind,
  message: Pick<OrchestrationV2ConversationMessage, "text" | "delegatedCompletion">,
): string {
  const taskIds = message.delegatedCompletion?.taskIds;
  if (driver !== "codex" || !taskIds?.length) return message.text;
  const bytes = Buffer.byteLength(message.text);
  if (bytes <= CODEX_COMPLETION_INLINE_BYTES) return message.text;
  const pointer = delegatedCompletionText(taskIds);
  return Buffer.byteLength(pointer) < bytes ? pointer : message.text;
}
