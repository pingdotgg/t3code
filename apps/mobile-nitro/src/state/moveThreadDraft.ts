import type { ScopedThreadRef } from "@t3tools/contracts";

import { moveDraftAttachments } from "./composerAttachments.ts";
import { moveComposerDraft, readComposerDraft } from "./composerDrafts.ts";
import { moveReviewComments } from "./reviewComments.ts";

/** Moves a thread's unsent text, mentions, attachments and review comments across machines. */
export function moveThreadDraftContent(
  from: ScopedThreadRef,
  to: ScopedThreadRef,
  options?: { readonly keepPendingImports?: boolean },
): void {
  const fromKey = `${from.environmentId}:${from.threadId}`;
  const toKey = `${to.environmentId}:${to.threadId}`;
  const source = readComposerDraft(fromKey);
  if (source.text !== "" || source.records.length > 0) {
    moveComposerDraft(fromKey, toKey);
  }
  moveDraftAttachments(fromKey, toKey, to.environmentId, options);
  moveReviewComments(from, to);
}
