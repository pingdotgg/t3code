import {
  PullRequestOperationError,
  type PullRequestDiffInput,
  type PullRequestDiffResult,
  type PullRequestReviewCommentDraft,
  type PullRequestReviewPosition,
  type PullRequestSubmitReviewInput,
} from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { PullRequestError } from "./PullRequestService.ts";
import { reviewPositionsInPatch, type ReviewLineSide } from "./pullRequestReviewPosition.ts";

/** A comment on `line` (or `startLine`..`line`) of `path`, numbered on one side of the diff. */
export interface PullRequestReviewLineComment {
  readonly path: string;
  readonly line: number;
  readonly startLine?: number | undefined;
  readonly side?: ReviewLineSide | undefined;
  readonly body: string;
}

export type PullRequestLineReviewInput = Omit<PullRequestSubmitReviewInput, "comments"> & {
  readonly comments: ReadonlyArray<PullRequestReviewLineComment>;
};

export interface LineReviewHost {
  /** The host places a comment by line and side alone, and refuses one outside the diff. */
  readonly checksLines: boolean;
  readonly diff: (
    input: PullRequestDiffInput,
  ) => Effect.Effect<PullRequestDiffResult, PullRequestError>;
  readonly submitReview: (
    input: PullRequestSubmitReviewInput,
  ) => Effect.Effect<void, PullRequestError>;
}

const notInDiff = (detail: string) =>
  new PullRequestOperationError({ operation: "submitReview", detail });

/** A host that checks lines itself reads only each line and its side, not how the diff changed it. */
function lineCheckedDraft(comment: PullRequestReviewLineComment): PullRequestReviewCommentDraft {
  const at = (line: number): PullRequestReviewPosition =>
    comment.side === "old" ? { kind: "deleted", oldLine: line } : { kind: "added", newLine: line };
  return {
    path: comment.path,
    position: at(comment.line),
    ...(comment.startLine === undefined ? {} : { startPosition: at(comment.startLine) }),
    body: comment.body,
  };
}

/**
 * Places each comment by the PR's diff, which says whether its line was added, removed, or
 * kept. Reads pages until every comment is placed or the diff ends; `missing` names a line it
 * never showed.
 */
const placeComments = Effect.fn("placeReviewComments")(function* (
  host: LineReviewHost,
  ref: PullRequestDiffInput,
  comments: ReadonlyArray<PullRequestReviewLineComment>,
) {
  const placed = new Map<PullRequestReviewLineComment, PullRequestReviewCommentDraft>();
  // Comments whose end line some page showed, so a failure names the line that is missing.
  const lineShown = new Set<PullRequestReviewLineComment>();
  const unplaced = () => comments.filter((comment) => !placed.has(comment));
  let cursor: string | undefined;
  while (unplaced().length > 0) {
    const diff = yield* host.diff({ ...ref, ...(cursor === undefined ? {} : { cursor }) });
    const pending = unplaced();
    const locate = reviewPositionsInPatch(diff.patch, pending);
    for (const comment of pending) {
      const side = comment.side ?? "new";
      const end = locate(comment.path, comment.line, side);
      const start =
        comment.startLine === undefined ? undefined : locate(comment.path, comment.startLine, side);
      if (end !== null) lineShown.add(comment);
      if (end === null || start === null) continue;
      placed.set(comment, {
        path: comment.path,
        ...(end.oldPath === undefined ? {} : { oldPath: end.oldPath }),
        position: end.position,
        ...(start === undefined ? {} : { startPosition: start.position }),
        body: comment.body,
      });
    }
    if (diff.nextCursor === null || diff.nextCursor === cursor) break;
    cursor = diff.nextCursor;
  }
  const unplacedComment = unplaced()[0];
  if (unplacedComment === undefined) {
    return { drafts: comments.map((comment) => placed.get(comment)!), missing: undefined };
  }
  const { path, side = "new", startLine, line } = unplacedComment;
  const missingLine = startLine !== undefined && lineShown.has(unplacedComment) ? startLine : line;
  return {
    drafts: undefined,
    missing: notInDiff(
      `${path} line ${missingLine} (${side} side) is not in this PR's diff. Comment on a changed line or one shown around it.`,
    ),
  };
});

/** Submits a review whose comments name lines, placing them by the diff unless the host checks lines. */
export const submitLineReview = Effect.fn("submitLineReview")(function* (
  host: LineReviewHost,
  input: PullRequestLineReviewInput,
) {
  const { comments: lineComments, ...review } = input;
  const { verdict: _verdict, body: _body, expectedHeadSha: _expectedHeadSha, ...ref } = review;
  // The diff takes a request per page, so skip it when the host checks lines itself.
  const hostChecksLines = lineComments.length > 0 && host.checksLines;
  const placed = hostChecksLines ? undefined : yield* placeComments(host, ref, lineComments);
  if (placed?.missing !== undefined) return yield* placed.missing;
  const comments = placed?.drafts ?? lineComments.map(lineCheckedDraft);
  yield* host.submitReview({ ...review, comments }).pipe(
    // The host's refusal may not say which line it rejected, so the diff names it.
    Effect.catch((error) =>
      hostChecksLines
        ? placeComments(host, ref, lineComments).pipe(
            Effect.option,
            Effect.flatMap((placed) =>
              Effect.fail(Option.getOrUndefined(placed)?.missing ?? error),
            ),
          )
        : Effect.fail(error),
    ),
  );
});
