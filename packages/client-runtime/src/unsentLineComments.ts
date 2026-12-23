import {
  getSelectedReviewCommentLines,
  type ReviewCommentTarget,
} from "@t3tools/shared/reviewCommentFormat";

import { pullRequestReviewKey } from "./pullRequestReviewDrafts.ts";

// Leaving a diff or a comment sheet unmounts it, so the comment being typed is saved here.
const unsentLineComments = new Map<string, { readonly text: string; readonly anchor: unknown }>();

export function readUnsentLineComment(scope: string) {
  return unsentLineComments.get(scope);
}

/** Blank text forgets the comment. `anchor` is where a client that restores the box puts it. */
export function saveUnsentLineComment(scope: string, text: string, anchor?: unknown) {
  if (text.trim() === "") unsentLineComments.delete(scope);
  else unsentLineComments.set(scope, { text, anchor });
}

/** Every scope starts with `environmentId:`, then `threadId:` when it belongs to a thread. */
export function clearUnsentLineComments(scopePrefix: string) {
  for (const scope of unsentLineComments.keys()) {
    if (scope.startsWith(scopePrefix)) unsentLineComments.delete(scope);
  }
}

/** Lines picked in a thread's diff or file. Other code at the same line numbers starts empty. */
export function threadLineCommentScope(
  thread: { readonly environmentId: string; readonly threadId: string },
  target: ReviewCommentTarget,
) {
  const lines = getSelectedReviewCommentLines(target).map((line) => [
    line.change,
    line.oldLineNumber,
    line.newLineNumber,
    line.content,
  ]);
  return `${thread.environmentId}:${thread.threadId}:${JSON.stringify([target.sectionId, target.filePath, lines])}`;
}

/** A comment on a pull request line, or an edit of the review comment `draftId`. */
export function pullRequestLineCommentScope(
  params: Parameters<typeof pullRequestReviewKey>[0] & {
    readonly draftId?: string | undefined;
    readonly path: string;
    readonly position: unknown;
    readonly code: string;
  },
) {
  const line = params.draftId ?? [params.path, params.position, params.code];
  return `${params.environmentId}:${JSON.stringify([pullRequestReviewKey(params), line])}`;
}
