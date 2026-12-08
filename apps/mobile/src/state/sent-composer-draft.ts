import type { ComposerDraft } from "./use-composer-drafts";

/**
 * Whether the draft is still what a send took: what the user could change (text, context,
 * attachments by id and order, model and modes), not array identity, which an upload finishing
 * replaces. A machine pick is checked on its own.
 */
export function sameSentComposerDraft(current: ComposerDraft, sent: ComposerDraft): boolean {
  return (
    current.text === sent.text &&
    JSON.stringify(current.context) === JSON.stringify(sent.context) &&
    JSON.stringify(current.modelSelection) === JSON.stringify(sent.modelSelection) &&
    current.runtimeMode === sent.runtimeMode &&
    current.interactionMode === sent.interactionMode &&
    current.attachments.length === sent.attachments.length &&
    current.attachments.every((attachment, index) => attachment.id === sent.attachments[index]?.id)
  );
}
