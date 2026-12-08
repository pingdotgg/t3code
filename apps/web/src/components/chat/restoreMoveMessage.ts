import type {
  ComposerContextId,
  EnvironmentContextRecord,
  OrchestrationV2ThreadHandoffMessage,
  ScopedThreadRef,
  ThreadContextRecord,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  replaceComposerContextReferences,
  stripAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import { restoreTrailingTokenSpace } from "@t3tools/shared/composerInlineTokens";
import { stripClaudePromptEffortPrefix } from "@t3tools/shared/model";
import { msg } from "gt-react";

import { collectComposerPromptInlineTokens } from "~/composer-editor-mentions";
import { terminalContextDedupKey, useComposerDraftStore } from "~/composerDraftStore";
import { m } from "~/i18n/messages";
import {
  asKnownContextRecord,
  isResponseContextRecord,
  previewAnnotationContextId,
  previewAnnotationFromRecord,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
  terminalContextReference,
} from "~/lib/composerContextRecords";
import { collectInlineContextIds } from "~/lib/composerContextReferences";
import { elementContextToPreviewAnnotation } from "~/lib/elementContext";
import { randomUUID } from "~/lib/utils";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** What of a returned message could not come back to the composer. */
interface ReturnedMoveMessage {
  /** Files stay with the thread on its machine. */
  readonly filesLeft: number;
  /** The draft already replies to something, so the message's own reply was left out. */
  readonly replyLeft: boolean;
}

/**
 * Puts the message a move carried back in its thread's draft as written, after anything the
 * draft holds now: its text below a blank line, its chips and excerpts beside the draft's. A
 * message comes back once per device: null when it already did.
 */
export function restoreMoveMessageToDraft(
  target: ScopedThreadRef,
  message: OrchestrationV2ThreadHandoffMessage,
): ReturnedMoveMessage | null {
  const store = useComposerDraftStore.getState();
  if (!store.claimReturnedMoveMessage(target, message.messageId)) return null;
  const draft = store.getComposerDraft(target);
  const sentText = stripAttachmentOnlyBootstrapPrompt(stripClaudePromptEffortPrefix(message.text));
  const referenced = new Set(collectInlineContextIds(sentText));
  const records = (message.context?.records ?? []).filter((record) =>
    referenced.has(record.contextId),
  );
  // The draft holds one reply; one chosen since stays, and the returned one leaves the text.
  const reply = records.find(isResponseContextRecord);
  const keepsReply = reply !== undefined && (draft?.replyTo ?? null) === null;
  const renamed = new Map<string, { kind: "terminal" | "preview-annotation"; contextId: string }>();
  const threads: ThreadContextRecord[] = [];
  const machines: EnvironmentContextRecord[] = [];
  const dropped = new Set<string>(reply === undefined ? [] : [reply.contextId]);
  for (const candidate of records) {
    const record = asKnownContextRecord(candidate);
    if (record === undefined) continue;
    switch (record.kind) {
      case "thread":
        threads.push(record);
        break;
      case "environment":
        machines.push(record);
        break;
      case "terminal": {
        const excerpt = terminalContextDraftFromRecord(record, target.threadId);
        store.addTerminalContexts(target, [excerpt], { appendReference: false });
        // The store keeps an excerpt the draft already holds; point the chip at that one.
        const kept = store
          .getComposerDraft(target)
          ?.terminalContexts.find(
            (entry) => terminalContextDedupKey(entry) === terminalContextDedupKey(excerpt),
          );
        renamed.set(record.contextId, {
          kind: "terminal",
          contextId: terminalContextReference(kept ?? excerpt).contextId,
        });
        break;
      }
      case "review-comment":
        store.addReviewComment(target, reviewCommentFromRecord(record), {
          appendReference: false,
        });
        break;
      case "preview-annotation":
        store.addPreviewAnnotation(target, previewAnnotationFromRecord(record), {
          appendReference: false,
        });
        break;
      case "element": {
        const annotation = elementContextToPreviewAnnotation(
          record,
          randomUUID(),
          new Date().toISOString(),
        );
        store.addPreviewAnnotation(target, annotation, { appendReference: false });
        renamed.set(record.contextId, {
          kind: "preview-annotation",
          contextId: previewAnnotationContextId(annotation.id),
        });
        break;
      }
      case "image":
      case "file":
        // Files stay on the thread's machine; their chips would point at nothing.
        dropped.add(record.contextId);
        break;
      default:
        break;
    }
  }
  const text = restoreTrailingTokenSpace(
    replaceComposerContextReferences(sentText, (occurrence) => {
      if (dropped.has(occurrence.contextId)) return "";
      const to = renamed.get(occurrence.contextId);
      return to === undefined
        ? occurrence.source
        : formatComposerContextReference({
            kind: to.kind,
            contextId: to.contextId as ComposerContextId,
            label: occurrence.label,
          });
    }).trim(),
    collectComposerPromptInlineTokens,
  );
  const current = store.getComposerDraft(target)?.prompt ?? "";
  store.setPrompt(
    target,
    current.trim() === "" ? text : text === "" ? current : `${current.trimEnd()}\n\n${text}`,
  );
  if (threads.length > 0) store.addThreadContexts(target, threads, { appendReference: false });
  if (machines.length > 0) {
    store.addEnvironmentContexts(target, machines, { appendReference: false });
  }
  if (keepsReply) store.setReplyTo(target, reply);
  return { filesLeft: message.attachments.length, replyLeft: reply !== undefined && !keepsReply };
}

/** Tells the user what of a returned message they must add again. */
export function warnReturnedMessage(returned: ReturnedMoveMessage | null) {
  if (returned === null || (returned.filesLeft === 0 && !returned.replyLeft)) return;
  const replyLeft = m(msg("It replied to a message; the composer keeps the reply it already had."));
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title:
        returned.filesLeft > 0
          ? m(msg("Attach the files again"))
          : m(msg("Your message is back in the composer")),
      description: [
        returned.filesLeft > 0
          ? m(
              msg(
                "The thread did not move, so your message is back in the composer without its attachments.",
              ),
            )
          : null,
        returned.replyLeft ? replyLeft : null,
      ]
        .filter((sentence) => sentence !== null)
        .join(" "),
    }),
  );
}
