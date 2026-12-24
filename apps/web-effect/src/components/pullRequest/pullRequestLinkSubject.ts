import { expandGithubEmojiAliases } from "@t3tools/client-runtime/pull-request-markdown";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type {
  PullRequestActivity,
  PullRequestActor,
  PullRequestCommit,
} from "@t3tools/contracts/pullRequest";
import {
  parsePullRequestAnchor,
  pullRequestAnchorMatchesUrl,
  pullRequestLinkCommit,
  resolvePullRequestReviewAnchor,
} from "@t3tools/shared/pullRequestAnchor";

import { scriptNumber } from "@t3tools/shared/scriptNumber";
import { markdownProseDirection, type TextDirection } from "@t3tools/shared/textDirection";
import { graphemeCutIndex, trimCutPrefix } from "@t3tools/shared/String";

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
      /** False for an approval the host no longer counts (GitLab's). */
      readonly approvalConfirmed: boolean | undefined;
      readonly excerpt: string | null;
      /** Read from the body without its code, as the comment itself is laid out. */
      readonly direction: TextDirection | undefined;
    }
  | { readonly kind: "commit"; readonly commit: PullRequestCommit };

const LINK_EXCERPT_LENGTH = 280;

/** Whether a link names a comment or commit, which its hover card reads from the activity. */
export const linkNamesSubject = (url: string) =>
  parsePullRequestAnchor(url)?.kind === "timeline" || pullRequestLinkCommit(url) !== null;

/**
 * `prose` gets the same words with inline code masked to non-letters of equal length, so the
 * direction is read from the prose the excerpt shows and cut off where the excerpt is.
 */
interface ExcerptParts {
  readonly words: Array<string>;
  readonly prose: Array<string>;
}

const pushBoth = (parts: ExcerptParts, text: string) => {
  parts.words.push(text);
  parts.prose.push(text);
};

function excerptWords(node: Node, githubEmoji: boolean, inCode: boolean, parts: ExcerptParts) {
  if (node instanceof Text) {
    if (inCode) {
      parts.words.push(node.data);
      parts.prose.push(node.data.replace(/\S/g, "·"));
    } else pushBoth(parts, githubEmoji ? expandGithubEmojiAliases(node.data) : node.data);
    return;
  }
  const block = node instanceof Element && BLOCK_TAGS.has(node.tagName);
  if (node instanceof Element) {
    if (block || node.tagName === "IMG") pushBoth(parts, " ");
    if (node.tagName === "PRE") return;
    // A task list item keeps its tick, as the comment shows it. The x is no word, so it does not
    // vote on the direction.
    if (node instanceof HTMLInputElement && node.type === "checkbox") {
      const checked = node.hasAttribute("checked");
      parts.words.push(checked ? "[x]" : "[ ]");
      parts.prose.push(checked ? "[·]" : "[ ]");
      return;
    }
    // Footnote markers and the footnote list are not part of the comment's prose.
    if (node.hasAttribute("data-footnotes") || node.hasAttribute("data-footnote-ref")) return;
    // Like collapsed previews: 10<sup>6</sup> is not 106, and a linked footnote inside stays as it is.
    if ([...node.childNodes].every((child) => child instanceof Text)) {
      const scripted = scriptNumber(node.tagName, node.textContent ?? "");
      if (scripted !== null) return pushBoth(parts, scripted);
    }
  } else if (!(node instanceof DocumentFragment)) return;
  const code = inCode || (node instanceof Element && node.tagName === "CODE");
  for (const child of node.childNodes) excerptWords(child, githubEmoji, code, parts);
  if (block) pushBoth(parts, " ");
}

/** apps/web's markdownExcerpt: a body's words, without markup, HTML tags or images. */
export function markdownExcerpt(
  body: string,
  githubEmoji: boolean,
): { readonly excerpt: string | null; readonly direction: TextDirection | undefined } {
  if (typeof document === "undefined") {
    const excerpt = body.trim() || null;
    return { excerpt, direction: excerpt === null ? undefined : markdownProseDirection(excerpt) };
  }
  const template = document.createElement("template");
  // Raw HTML stays, so a `<br>`, `<img>` or block tag between words still parts them.
  template.innerHTML = renderWordsHtml(body, false, false, false);
  const parts: ExcerptParts = { words: [], prose: [] };
  excerptWords(template.content, githubEmoji, false, parts);
  const text = parts.words.join("").replace(/\s+/gu, " ").trim();
  const shown = parts.prose.join("").replace(/\s+/gu, " ").trim();
  if (text === "") return { excerpt: null, direction: undefined };
  if (text.length <= LINK_EXCERPT_LENGTH) {
    return { excerpt: text, direction: markdownProseDirection(shown) };
  }
  // Cut on a whole grapheme, so a flag or joined emoji at the cut is not left in half.
  const characters = Array.from(text);
  let end = 0;
  for (let units = 0; end < characters.length; end++) {
    units += (characters[end] ?? "").length;
    if (units > LINK_EXCERPT_LENGTH - 1) break;
  }
  end = graphemeCutIndex(characters, end);
  const kept = trimCutPrefix(characters.slice(0, end).join(""), characters[end] ?? "");
  return {
    excerpt: `${kept}…`,
    direction: markdownProseDirection(shown.slice(0, kept.length)),
  };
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
    approvalConfirmed: comment?.approvalConfirmed,
    ...markdownExcerpt(
      found.body,
      sourceControlClients.parseChangeRequestUrl(url)?.definition.githubEmoji ?? false,
    ),
  };
}
