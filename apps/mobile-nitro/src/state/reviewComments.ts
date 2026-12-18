import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  type ComposerContextId,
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
import { appAtomRegistry } from "./registry.ts";

/** A review comment waiting in the thread's draft: its chip and the record the chip names. */
export interface PendingReviewComment {
  readonly reference: string;
  readonly record: ReviewCommentContextRecord;
}

const pendingFamily = Atom.family((key: string) =>
  Atom.make<ReadonlyArray<PendingReviewComment>>([]).pipe(
    Atom.keepAlive,
    Atom.withLabel(`nitro:review-comments:${key}`),
  ),
);

/** The review comments the thread's next message carries, as apps/mobile adds them to its draft. */
export function pendingReviewCommentsAtom(ref: ScopedThreadRef) {
  return pendingFamily(JSON.stringify([ref.environmentId, ref.threadId]));
}

const isReviewCommentContextRecord = Schema.is(ReviewCommentContextRecord);

/** Adds a comment on `target`; false when the draft already holds as many records as a message can. */
export function addReviewComment(
  ref: ScopedThreadRef,
  target: ReviewCommentTarget,
  comment: string,
): boolean {
  const atom = pendingReviewCommentsAtom(ref);
  const current = appAtomRegistry.get(atom);
  if (current.length >= COMPOSER_CONTEXT_MAX_RECORDS) return false;
  const baseRecord = buildReviewCommentContextRecord(target, comment);
  if (!isReviewCommentContextRecord(baseRecord)) return false;
  const { text, context } = reidentifyComposerContext(
    formatComposerContextReference(baseRecord),
    [baseRecord],
    randomUUID,
  );
  const record = context.records[0];
  if (!record || !isReviewCommentContextRecord(record)) return false;
  appAtomRegistry.set(atom, [...current, { reference: text.trim(), record }]);
  return true;
}

/** Adds a pull request's context chip once; false when the draft already holds as many as it can. */
export function addPullRequestContext(
  ref: ScopedThreadRef,
  record: ReviewCommentContextRecord,
): boolean {
  const atom = pendingReviewCommentsAtom(ref);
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

/** Moves pending comments on `sectionId` onto the lines they quote in refreshed `files`. */
export function relocateReviewComments(
  ref: ScopedThreadRef,
  sectionId: string,
  files: ReadonlyArray<{ readonly path: string; readonly lines: ReadonlyArray<ReviewCommentLine> }>,
): void {
  const atom = pendingReviewCommentsAtom(ref);
  const current = appAtomRegistry.get(atom);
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
  if (moved) appAtomRegistry.set(atom, next);
}

export function removeReviewComment(ref: ScopedThreadRef, contextId: string): void {
  const atom = pendingReviewCommentsAtom(ref);
  appAtomRegistry.set(
    atom,
    appAtomRegistry.get(atom).filter((comment) => comment.record.contextId !== contextId),
  );
}

/**
 * Takes the pending comments for a send: the text with their chips after it, and their records.
 * When `contextIds` is given, only those captured comments are taken and newer ones stay pending.
 * `restore` puts them back when the send fails.
 */
export function takeReviewComments(
  ref: ScopedThreadRef,
  text: string,
  contextIds?: ReadonlySet<ComposerContextId>,
) {
  const atom = pendingReviewCommentsAtom(ref);
  const current = appAtomRegistry.get(atom);
  const comments =
    contextIds === undefined
      ? current
      : current.filter((comment) => contextIds.has(comment.record.contextId));
  if (comments.length === 0) return { text, context: undefined, restore: () => {} };
  appAtomRegistry.set(
    atom,
    contextIds === undefined
      ? []
      : current.filter((comment) => !contextIds.has(comment.record.contextId)),
  );
  const context: OrchestrationMessageContext = {
    version: 1,
    records: comments.map((comment) => comment.record),
  };
  return {
    text: [text, ...comments.map((comment) => comment.reference)]
      .filter((part) => part.length > 0)
      .join("\n\n"),
    context,
    restore: () => appAtomRegistry.set(atom, [...comments, ...appAtomRegistry.get(atom)]),
  };
}
