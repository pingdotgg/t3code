import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";

export function directMessage(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "context" | "text" | "attachments" | "linkedSender"
  >,
) {
  const records = message.context?.records ?? [];
  const names = new Map<string, string>();
  let blocked = Boolean(message.context?.guest || message.linkedSender);
  for (const record of records) {
    if ((record.kind !== "file" && record.kind !== "image") || !("attachmentId" in record)) {
      blocked = true;
      continue;
    }
    const file = message.attachments.find(
      (item) => item.id === record.attachmentId && item.type === record.kind,
    );
    if (!file || names.has(record.contextId)) blocked = true;
    else names.set(record.contextId, file.name);
  }
  const bridgeText = replaceComposerContextReferences(message.text, (ref) => {
    const name = names.get(ref.contextId);
    if (!name) blocked = true;
    return name ?? "";
  });
  return {
    bridgeText,
    hasComposerContext: blocked,
    bridgeAttachmentIds: message.attachments.map((a) => a.id),
  };
}

export function selectMuseAttachments(
  source:
    | Pick<
        OrchestrationV2ConversationMessage,
        | "createdBy"
        | "role"
        | "attachments"
        | "linkedSender"
        | "senderThreadId"
        | "context"
        | "author"
      >
    | undefined,
  names: readonly string[],
) {
  if (
    !source ||
    source.role !== "user" ||
    source.createdBy !== "user" ||
    source.linkedSender ||
    source.senderThreadId ||
    source.context?.guest ||
    source.author ||
    new Set(names).size !== names.length ||
    !names.length ||
    names.length > 10
  )
    return undefined;
  const selected = [];
  for (const name of names) {
    const matches = source.attachments.filter((item) => item.name === name);
    const item = matches[0];
    if (!item || matches.length !== 1 || /[\\/:\p{Cc}]/u.test(name)) return undefined;
    selected.push(item);
  }
  return selected;
}
