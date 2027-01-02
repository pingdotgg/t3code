import { COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS } from "@t3tools/contracts/composerContext";
import {
  type PullRequestComment,
  type PullRequestOverviewThread,
  type PullRequestReviewThread,
} from "@t3tools/contracts/pullRequest";
import {
  parsePullRequestAnchor,
  pullRequestAnchorMatchesUrl,
} from "@t3tools/shared/pullRequestAnchor";
import { graphemeCutIndex, trimCutPrefix } from "@t3tools/shared/String";

import { markdownHtmlComments } from "../../lib/wordsMarkdown.ts";
import {
  inferReviewCommentFenceLanguage,
  type ReviewCommentContext,
} from "../panel/reviewCommentContext.ts";

/** apps/web's PullRequestChatSubject: a conversation on a line, or one comment. */
export type PullRequestChatSubject =
  | { readonly kind: "thread"; readonly thread: PullRequestReviewThread }
  | { readonly kind: "comment"; readonly comment: PullRequestComment };

/** Marker-only bodies are empty; otherwise the text, without surrounding blank lines. */
export function visibleBody(body: string): string | null {
  return body.replace(/<!--[\s\S]*?-->/gu, "").trim().length === 0
    ? null
    : body.replace(/^\s*\n/u, "").trimEnd();
}

/**
 * What Add to chat on a remark brings: a remark on a line goes as its whole conversation, the way
 * fixing one does; an overview remark goes as itself.
 */
export function remarkSubject(
  activity: {
    readonly comments: ReadonlyArray<PullRequestComment>;
    readonly reviewThreads: ReadonlyArray<PullRequestReviewThread>;
    readonly overviewThreads: ReadonlyArray<PullRequestOverviewThread>;
  },
  kind: "comment" | "thread",
  id: string,
): PullRequestChatSubject | null {
  const thread =
    kind === "thread"
      ? activity.reviewThreads.find((entry) => entry.id === id)
      : activity.reviewThreads.find((entry) => entry.comments.some((comment) => comment.id === id));
  if (thread !== undefined) return { kind: "thread", thread };
  if (kind === "thread") return null;
  const comment = activity.comments.find((entry) => entry.id === id);
  if (comment !== undefined) return { kind: "comment", comment };
  for (const overview of activity.overviewThreads) {
    const reply = overview.comments.find((entry) => entry.id === id);
    if (reply !== undefined) {
      return {
        kind: "comment",
        comment: { ...reply, kind: "review-comment", path: null, reviewState: null },
      };
    }
  }
  return null;
}

/**
 * A body as it reads, for text sent to the agent under a length bound. A bot's HTML-comment
 * bookkeeping would otherwise use up the bound before the remark got any of it. Comments in code
 * are source the remark is showing, so they stay. Null for a body with no words.
 */
function readableBody(raw: string): string | null {
  if (visibleBody(raw) === null) return null;
  const body = raw.replace(/\r\n?/gu, "\n");
  let readable = "";
  let from = 0;
  for (const { start, end } of markdownHtmlComments(body)) {
    // A comment opened inside another one ends with it.
    if (start < from) continue;
    readable += body.slice(from, start);
    // A line that was all comment is dropped rather than left as a blank one.
    const ownLine = /(?:^|\n)[ \t>]*$/u.test(readable) && /^[ \t]*(?:\n|$)/u.test(body.slice(end));
    if (ownLine) {
      readable = readable.replace(/[ \t>]*$/u, "");
      from = end + (/^[ \t]*\n/u.exec(body.slice(end))?.[0].length ?? 0);
    } else {
      from = end;
    }
  }
  readable = (readable + body.slice(from)).trim();
  return readable === "" ? null : readable;
}

function reviewThreadText(thread: PullRequestReviewThread): string {
  return thread.comments
    .flatMap((comment) => {
      const body = readableBody(comment.body);
      return body === null ? [] : [`${comment.author?.login ?? "ghost"}: ${body}`];
    })
    .join("\n")
    .trim();
}

/** A thread's line, marked when it is numbered as in the base branch, the diff's left side. */
function reviewThreadLine(thread: PullRequestReviewThread): string | null {
  return thread.line === null ? null : `${thread.line}${thread.side === "left" ? " (before)" : ""}`;
}

/**
 * apps/web's buildPullRequestCommentContext: a remark or conversation brought into the chat to
 * talk about, not to fix. Its id carries the URL because host ids are only unique within a
 * repository. Null when there are no words in it.
 */
export function buildPullRequestCommentContext(
  pullRequest: {
    readonly number: number;
    readonly url: string;
    readonly reviewThreads: ReadonlyArray<PullRequestReviewThread>;
    readonly reviewThreadsTruncated?: boolean | undefined;
  },
  subject: PullRequestChatSubject,
): ReviewCommentContext | null {
  const pullRequestNumber = pullRequest.number;
  if (subject.kind === "thread") {
    const { thread } = subject;
    const text = reviewThreadText(thread);
    if (text === "") return null;
    const lineIndex = Math.max(0, (thread.line ?? 1) - 1);
    const line = reviewThreadLine(thread);
    // Unlike a batch fix, one remark brought in to talk about travels whole.
    return {
      id: `pr-comment:${pullRequest.url}:thread:${thread.id}`,
      sectionId: `pull-request:${pullRequestNumber}`,
      // oxlint-disable-next-line t3code/no-untranslated-copy -- context title sent to the agent
      sectionTitle: `PR #${pullRequestNumber} review`,
      filePath: thread.path,
      startIndex: lineIndex,
      endIndex: lineIndex,
      rangeLabel: line === null ? "file" : `L${line}`,
      text,
      diff: "",
      fenceLanguage: inferReviewCommentFenceLanguage(thread.path),
    };
  }
  const { comment } = subject;
  const body = readableBody(comment.body);
  if (body === null) return null;
  const author = comment.author?.login ?? "ghost";
  return {
    id: `pr-comment:${pullRequest.url}:comment:${comment.id}`,
    sectionId: `pull-request:${pullRequestNumber}`,
    // oxlint-disable-next-line t3code/no-untranslated-copy -- context title sent to the agent
    sectionTitle: `PR #${pullRequestNumber} conversation`,
    // The chip wears `filePath rangeLabel`: the file a remark names, or who wrote one that names none.
    filePath: comment.path ?? `@${author}`,
    startIndex: 0,
    endIndex: 0,
    rangeLabel: "comment",
    text: remarkText(`${author}: ${body}`.trim(), reviewLineComments(comment, pullRequest)),
    diff: "",
    ...(comment.path === null
      ? {}
      : { fenceLanguage: inferReviewCommentFenceLanguage(comment.path) }),
  };
}

/**
 * The record keeps only the first COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS, so a long summary gives
 * up its tail, never more than half, before the review link and line comments that follow it.
 */
function remarkText(remark: string, review: ReadonlyArray<string>): string {
  if (review.length === 0) return remark;
  const after = review.join("\n\n");
  const room = Math.max(
    COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS / 2,
    COMPOSER_CONTEXT_REVIEW_TEXT_MAX_CHARS - after.length - 200,
  );
  if (remark.length <= room) return `${remark}\n\n${after}`;
  // Cut on a whole grapheme, so a flag or joined emoji at the cut is not left in half.
  const characters = Array.from(remark);
  let end = 0;
  for (let units = 0; end < characters.length; end++) {
    units += characters[end]?.length ?? 0;
    if (units > room) break;
  }
  end = graphemeCutIndex(characters, end);
  const kept = trimCutPrefix(characters.slice(0, end).join(""), characters[end] ?? "");
  const omitted = remark.length - kept.length;
  return `${kept}\n… ${omitted} more characters of the review summary are omitted; read it at the review link.\n\n${after}`;
}

/** A GitHub review summary's link and the line comments it posted, which live in other threads. */
function reviewLineComments(
  comment: PullRequestComment,
  pullRequest: {
    readonly reviewThreads: ReadonlyArray<PullRequestReviewThread>;
    readonly reviewThreadsTruncated?: boolean | undefined;
  },
): ReadonlyArray<string> {
  const reviewThreads = pullRequest.reviewThreads;
  const anchor = comment.kind === "review" ? parsePullRequestAnchor(comment.url) : null;
  // Only GitHub links line comments to their review, so no other host can say it posted none.
  if (anchor?.kind !== "timeline" || !/^pullrequestreview-\d+$/i.test(anchor.anchor)) return [];
  const posted = reviewThreads.flatMap((thread) =>
    thread.comments.flatMap((lineComment) => {
      const body = readableBody(lineComment.body);
      if (body === null || !pullRequestAnchorMatchesUrl(anchor.anchor, lineComment.reviewUrl)) {
        return [];
      }
      const line = reviewThreadLine(thread);
      const at = line === null ? "" : ` line ${line}`;
      return [`${lineComment.author?.login ?? "ghost"} on \`${thread.path}\`${at}: ${body}`];
    }),
  );
  // Threads or their replies can be partly loaded; then an empty match proves nothing.
  const complete =
    pullRequest.reviewThreadsTruncated === false &&
    reviewThreads.every((thread) => thread.nextCommentsCursor === undefined);
  const more = complete ? [] : ["More may exist; see the review link."];
  return [
    `Review: ${comment.url}`,
    ...(posted.length === 0
      ? [
          complete
            ? "This review posted no line comments."
            : "No line comments from this review were loaded.",
          ...more,
        ]
      : [`Line comments in this review:\n\n${posted.join("\n\n")}`, ...more]),
  ];
}
