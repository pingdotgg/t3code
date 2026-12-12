import { expandGithubEmojiAliases } from "@t3tools/client-runtime/pull-request-markdown";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { PullRequestActivity, PullRequestActor, PullRequestCommit } from "@t3tools/contracts";
import {
  parsePullRequestAnchor,
  pullRequestAnchorMatchesUrl,
  pullRequestLinkCommit,
  resolvePullRequestReviewAnchor,
} from "@t3tools/shared/pullRequestAnchor";

import { renderWordsHtml } from "../../lib/wordsMarkdown.ts";
import { BLOCK_TAGS } from "./commentPreview.ts";

export type PullRequestReviewOutcome = "approved" | "changes-requested" | "dismissed";

/** apps/web's pullRequestReviewOutcome: host verdict formats, without non-verdict states. */
export function pullRequestReviewOutcome(
  reviewState: string | null,
): PullRequestReviewOutcome | null {
  switch (reviewState?.trim().toLowerCase().replaceAll("_", "-")) {
    case "approved":
      return "approved";
    case "changes-requested":
      return "changes-requested";
    case "dismissed":
      return "dismissed";
    default:
      return null;
  }
}

export type PullRequestLinkSubject =
  | {
      readonly kind: "comment";
      readonly author: PullRequestActor | null;
      readonly createdAt: string;
      readonly reviewState: string | null;
      readonly excerpt: string | null;
    }
  | { readonly kind: "commit"; readonly commit: PullRequestCommit };

const LINK_EXCERPT_LENGTH = 280;

/** Whether a link names a comment or commit, which its hover card reads from the activity. */
export const linkNamesSubject = (url: string) =>
  parsePullRequestAnchor(url)?.kind === "timeline" || pullRequestLinkCommit(url) !== null;

function excerptWords(node: Node, githubEmoji: boolean, inCode: boolean, words: Array<string>) {
  if (node instanceof Text) {
    words.push(githubEmoji && !inCode ? expandGithubEmojiAliases(node.data) : node.data);
    return;
  }
  const block = node instanceof Element && BLOCK_TAGS.has(node.tagName);
  if (node instanceof Element) {
    if (block || node.tagName === "IMG") words.push(" ");
    if (node.tagName === "PRE") return;
    // Footnote markers and the footnote list are not part of the comment's prose.
    if (node.hasAttribute("data-footnotes") || node.hasAttribute("data-footnote-ref")) return;
  } else if (!(node instanceof DocumentFragment)) return;
  const code = inCode || (node instanceof Element && node.tagName === "CODE");
  for (const child of node.childNodes) excerptWords(child, githubEmoji, code, words);
  if (block) words.push(" ");
}

/** apps/web's markdownExcerpt: a body's words, without markup, HTML tags or images. */
export function markdownExcerpt(body: string, githubEmoji: boolean): string | null {
  if (typeof document === "undefined") return body.trim() || null;
  const template = document.createElement("template");
  // Raw HTML stays, so a `<br>`, `<img>` or block tag between words still parts them.
  template.innerHTML = renderWordsHtml(body, false, false, false);
  const words: Array<string> = [];
  excerptWords(template.content, githubEmoji, false, words);
  const text = words.join("").replace(/\s+/gu, " ").trim();
  if (text === "") return null;
  if (text.length <= LINK_EXCERPT_LENGTH) return text;
  let end = LINK_EXCERPT_LENGTH - 1;
  // Never end on a lone high surrogate.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end).trimEnd()}…`;
}

/** apps/web's pullRequestLinkSubject: the comment or commit a link names; null for the PR itself. */
export function pullRequestLinkSubject(
  url: string,
  activity: Pick<PullRequestActivity, "comments" | "reviewThreads" | "commits">,
): PullRequestLinkSubject | null {
  const oid = pullRequestLinkCommit(url);
  if (oid !== null) {
    const commit = activity.commits.find((candidate) => candidate.oid.toLowerCase() === oid);
    return commit === undefined ? null : { kind: "commit", commit };
  }
  const location = parsePullRequestAnchor(url);
  if (location?.kind !== "timeline") return null;
  const anchor = resolvePullRequestReviewAnchor(
    location.anchor,
    activity.comments,
    activity.reviewThreads,
  );
  const comment = activity.comments.find((candidate) =>
    pullRequestAnchorMatchesUrl(anchor, candidate.url),
  );
  const threadComment = activity.reviewThreads
    .flatMap((thread) => thread.comments)
    .find((candidate) => pullRequestAnchorMatchesUrl(anchor, candidate.url));
  const found = comment ?? threadComment;
  if (found === undefined) return null;
  return {
    kind: "comment",
    author: found.author,
    createdAt: found.createdAt,
    reviewState: comment?.reviewState ?? null,
    // The comment renders GitHub's emoji shortcodes, so its excerpt does too.
    excerpt: markdownExcerpt(
      found.body,
      sourceControlClients.parseChangeRequestUrl(url)?.definition.kind === "github",
    ),
  };
}
