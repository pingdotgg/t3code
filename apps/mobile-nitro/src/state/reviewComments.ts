import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  type OrchestrationMessageContext,
  ReviewCommentContextRecord,
  type EnvironmentId,
  type RunId,
  type ScopedThreadRef,
  type ThreadId,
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
  /** The queued message being edited when it was added; it rides on that edit's save. */
  readonly editRunId?: RunId;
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

/** The comments the composer sends now: an open edit's own, else all of them. */
const inScope = (comment: PendingReviewComment, editRunId: RunId | undefined) =>
  editRunId === undefined || comment.editRunId === editRunId;

const scopedFamily = Atom.family((key: string) => {
  const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
  const editKey = queuedRunEditKey({ environmentId, threadId });
  return Atom.make((get) => {
    const editRunId = get(queuedRunEdits.atom)[editKey]?.runId;
    return get(pendingFamily(key)).filter((comment) => inScope(comment, editRunId));
  });
});

export function scopedReviewCommentsAtom(ref: ScopedThreadRef) {
  return scopedFamily(JSON.stringify([ref.environmentId, ref.threadId]));
}

function editScope(ref: ScopedThreadRef): { readonly editRunId?: RunId } {
  const edit = queuedRunEdits.get(queuedRunEditKey(ref));
  return edit === null ? {} : { editRunId: edit.runId };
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
  appAtomRegistry.set(atom, [...current, { reference: text.trim(), record, ...editScope(ref) }]);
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
    { reference: formatComposerContextReference(record), record, ...editScope(ref) },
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
  const editRunId = queuedRunEdits.get(queuedRunEditKey(ref))?.runId;
  let moved = false;
  const next = current.map((comment) => {
    if (
      !inScope(comment, editRunId) ||
      comment.record.sectionId !== sectionId ||
      comment.record.pullRequest !== undefined
    ) {
      return comment;
    }
    const file = files.find((candidate) => candidate.path === comment.record.filePath);
    const record = file && relocateReviewComment(comment.record, file.lines);
    if (!record) return comment;
    moved = true;
    return { ...comment, reference: formatComposerContextReference(record), record };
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
 * Takes the comments in scope for a send: the text with their chips after it, and their records.
 * `restore` puts them back when the send fails.
 */
export function takeReviewComments(ref: ScopedThreadRef, text: string) {
  const atom = pendingReviewCommentsAtom(ref);
  const comments = appAtomRegistry.get(scopedReviewCommentsAtom(ref));
  if (comments.length === 0) return { text, context: undefined, restore: () => {} };
  appAtomRegistry.set(
    atom,
    appAtomRegistry.get(atom).filter((comment) => !comments.includes(comment)),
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
