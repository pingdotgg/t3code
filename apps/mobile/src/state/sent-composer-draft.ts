import type { ComposerDraft } from "./use-composer-drafts";

/**
 * Whether the draft still holds the content a send took: text, context, and attachments by id and
 * order, not array identity, which an upload finishing replaces. This is all that clearing a sent
 * draft removes, so a model the server has since confirmed (and the draft released) does not
 * keep an accepted message in the composer.
 */
export function sameSentComposerContent(current: ComposerDraft, sent: ComposerDraft): boolean {
  return (
    current.text === sent.text &&
    JSON.stringify(current.context) === JSON.stringify(sent.context) &&
    current.attachments.length === sent.attachments.length &&
    current.attachments.every((attachment, index) => attachment.id === sent.attachments[index]?.id)
  );
}

/**
 * Whether the draft is still what a send is about to take: its content plus the model and modes
 * the send will carry. A machine pick is checked on its own.
 */
export function sameSentComposerDraft(current: ComposerDraft, sent: ComposerDraft): boolean {
  return (
    sameSentComposerContent(current, sent) &&
    JSON.stringify(current.modelSelection) === JSON.stringify(sent.modelSelection) &&
    current.runtimeMode === sent.runtimeMode &&
    current.interactionMode === sent.interactionMode
  );
}
