import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  type OrchestrationMessageContext,
  ReviewCommentContextRecord,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  reidentifyComposerContext,
} from "@t3tools/shared/composerContextReferences";
import {
  buildReviewCommentContextRecord,
  relocateReviewComment,
  type ReviewCommentLine,
  type ReviewCommentTarget,
} from "@t3tools/shared/reviewCommentFormat";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";

import { randomUUID } from "../platform/native.ts";
import { queuedRunEditKey, queuedRunEdits } from "./queuedRunEdits.ts";
import { appAtomRegistry } from "./registry.ts";

/** A review comment waiting in the thread's draft: its chip and the record the chip names. */
export interface PendingReviewComment {
  readonly reference: string;
  readonly record: ReviewCommentContextRecord;
}

const threadDraftFamily = Atom.family((key: string) =>
  Atom.make<ReadonlyArray<PendingReviewComment>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel(`nitro:review-comments:${key}`),
  ),
);

const pendingFamily = Atom.family((key: string) =>
  Atom.make((get) => get(queuedRunEdits.atom)[key]?.reviewComments ?? get(threadDraftFamily(key))),
);

/**
 * The review comments the composer's next message carries, as apps/mobile adds them to its draft:
 * the open queued edit's while one is open, else the thread draft's.
 */
export function pendingReviewCommentsAtom(ref: ScopedThreadRef) {
  return pendingFamily(queuedRunEditKey(ref));
}

function writePending(ref: ScopedThreadRef, comments: ReadonlyArray<PendingReviewComment>): void {
  const key = queuedRunEditKey(ref);
  if (queuedRunEdits.get(key) === null) appAtomRegistry.set(threadDraftFamily(key), comments);
  else queuedRunEdits.update(key, (edit) => ({ ...edit, reviewComments: comments }));
}

const isReviewCommentContextRecord = Schema.is(ReviewCommentContextRecord);

/**
 * Adds a comment on `target` to the open queued edit, else to the thread's draft. "full" when that
 * message already holds as many records as it can, and "saving" while the edit's save is in
 * flight: a comment added then would be dropped when the save ends the edit.
 */
export function addReviewComment(
  ref: ScopedThreadRef,
  target: ReviewCommentTarget,
  comment: string,
): "added" | "full" | "saving" {
  const key = queuedRunEditKey(ref);
  if (key in appAtomRegistry.get(queuedRunEdits.savingAtom)) return "saving";
  const current = appAtomRegistry.get(pendingReviewCommentsAtom(ref));
  const kept = queuedRunEdits.get(key)?.context?.records.length ?? 0;
  if (kept + current.length >= COMPOSER_CONTEXT_MAX_RECORDS) return "full";
  const baseRecord = buildReviewCommentContextRecord(target, comment);
  if (!isReviewCommentContextRecord(baseRecord)) return "full";
  const { text, context } = reidentifyComposerContext(
    formatComposerContextReference(baseRecord),
    [baseRecord],
    randomUUID,
  );
  const record = context.records[0];
  if (!record || !isReviewCommentContextRecord(record)) return "full";
  writePending(ref, [...current, { reference: text.trim(), record }]);
  return "added";
}

/** Adds a pull request's context chip once; false when the draft already holds as many as it can. */
export function addPullRequestContext(
  ref: ScopedThreadRef,
  record: ReviewCommentContextRecord,
): boolean {
  const atom = threadDraftFamily(queuedRunEditKey(ref));
  const current = appAtomRegistry.get(atom);
  const attached = current.some(
    ({ record: existing }) =>
      existing.pullRequest?.url === record.pullRequest?.url &&
      existing.filePath === record.filePath,
  );
  if (attached) return true;
  if (current.length >= COMPOSER_CONTEXT_MAX_RECORDS) return false;
  appAtomRegistry.set(atom, [
    ...current,
    { reference: formatComposerContextReference(record), record },
  ]);
  return true;
}

/**
 * Moves pending comments on `sectionId` onto the lines they quote in refreshed `files`: the open
 * edit's and the thread draft's, which waits behind it.
 */
export function relocateReviewComments(
  ref: ScopedThreadRef,
  sectionId: string,
  files: ReadonlyArray<{ readonly path: string; readonly lines: ReadonlyArray<ReviewCommentLine> }>,
): void {
  const relocate = (current: ReadonlyArray<PendingReviewComment>) => {
    let moved = false;
    const next = current.map((comment) => {
      if (comment.record.sectionId !== sectionId || comment.record.pullRequest !== undefined) {
        return comment;
      }
      const file = files.find((candidate) => candidate.path === comment.record.filePath);
      const record = file && relocateReviewComment(comment.record, file.lines);
      if (!record) return comment;
      moved = true;
      return { reference: formatComposerContextReference(record), record };
    });
    return moved ? next : null;
  };
  const key = queuedRunEditKey(ref);
  const draft = relocate(appAtomRegistry.get(threadDraftFamily(key)));
  if (draft !== null) appAtomRegistry.set(threadDraftFamily(key), draft);
  const edit = queuedRunEdits.get(key);
  const edited = edit === null ? null : relocate(edit.reviewComments);
  if (edited !== null) {
    queuedRunEdits.update(key, (open) => ({ ...open, reviewComments: edited }));
  }
}

export function removeReviewComment(ref: ScopedThreadRef, contextId: string): void {
  // The save in flight already carries the edit's comments; removing one now would not reach it.
  if (queuedRunEditKey(ref) in appAtomRegistry.get(queuedRunEdits.savingAtom)) return;
  writePending(
    ref,
    appAtomRegistry
      .get(pendingReviewCommentsAtom(ref))
      .filter((comment) => comment.record.contextId !== contextId),
  );
}

/** `text` with the comments' chips after it, as a message carries them. */
export function appendReviewCommentReferences(
  text: string,
  comments: ReadonlyArray<PendingReviewComment>,
): string {
  return [text, ...comments.map((comment) => comment.reference)]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

/** Puts comments back in the thread's draft, ahead of any added since. None are dropped. */
export function restoreReviewComments(
  ref: ScopedThreadRef,
  comments: ReadonlyArray<PendingReviewComment>,
): void {
  if (comments.length === 0) return;
  const atom = threadDraftFamily(queuedRunEditKey(ref));
  appAtomRegistry.set(atom, [...comments, ...appAtomRegistry.get(atom)]);
}

/**
 * Takes the thread draft's comments for a send: the text with their chips after it, and their
 * records. `restore` puts them back when the send fails.
 */
export function takeReviewComments(ref: ScopedThreadRef, text: string) {
  const atom = threadDraftFamily(queuedRunEditKey(ref));
  const all = appAtomRegistry.get(atom);
  if (all.length === 0) return { text, context: undefined, restore: () => {} };
  // Comments put back from a queued edit can exceed one message; the rest wait for the next.
  const comments = all.slice(0, COMPOSER_CONTEXT_MAX_RECORDS);
  appAtomRegistry.set(atom, all.slice(COMPOSER_CONTEXT_MAX_RECORDS));
  const context: OrchestrationMessageContext = {
    version: 1,
    records: comments.map((comment) => comment.record),
  };
  return {
    text: appendReviewCommentReferences(text, comments),
    context,
    restore: () => restoreReviewComments(ref, comments),
  };
}
