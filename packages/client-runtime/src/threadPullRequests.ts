import type { ThreadPullRequestLink } from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import { makePortQualifiedPullRequests } from "@t3tools/source-control-core/shared/portQualifiedPullRequest";
import {
  makeThreadPullRequests,
  pullRequestListLines,
  type PullRequestListLine,
} from "@t3tools/source-control-core/shared/threadPullRequests";

import { sourceControlClients } from "./sourceControlClients.ts";

export {
  threadPullRequestSearchTerms,
  visibleThreadPullRequests,
} from "@t3tools/shared/threadPullRequests";
export {
  pullRequestListLines,
  threadPullRequestAddressOf,
  type PullRequestListLine,
  type ThreadCurrentPullRequest,
  type ThreadPullRequestBadge,
  type ThreadPullRequestChain,
} from "@t3tools/source-control-core/shared/threadPullRequests";

const threadPullRequests = makeThreadPullRequests(sourceControlClients);

export const {
  normalizeThreadPullRequestKey,
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestKeyOf,
  portQualifiedKey,
  threadPullRequestLinkKeyOf,
  resolveThreadCurrentPullRequest,
  resolveThreadCurrentPullRequestLink,
  resolveThreadPullRequestChains,
  resolveThreadPullRequestBadge,
  threadPullRequestsOf,
  isThreadPullRequestDismissed,
  applyThreadPullRequestLinkUpdate,
} = threadPullRequests;

export const { onSameWebPort, portMatters, mayAnswerFor, checkoutsByPort, readPortQualified } =
  makePortQualifiedPullRequests(sourceControlClients, threadPullRequests);

/**
 * Whether an answer served at `url` can be about the pull request opened at `address`. References
 * leave the web port out, so one to it can be answered by another server on its hostname.
 */
export function mayAnswerAt(address: string | undefined, url: string): boolean {
  const link =
    address === undefined ? undefined : sourceControlClients.parseChangeRequestUrl(address)?.link;
  return (
    address === undefined ||
    link === undefined ||
    mayAnswerFor({ host: link.host, url: address }, url)
  );
}

/** Whether the pull request at `url` is linked; one on another web port of its host is not it. */
export function isThreadPullRequestLinked(
  links: ReadonlyArray<ThreadPullRequestLink>,
  url: string,
): boolean {
  const parsed = sourceControlClients.parseChangeRequestUrl(url)?.link;
  return (
    parsed !== undefined &&
    visibleThreadPullRequests(links).some((link) =>
      threadPullRequests.threadPullRequestLinkKeysEqual(link, { ...parsed, url }),
    )
  );
}

const MAX_INLINE_LINKED_PULL_REQUESTS = 3;
export const MAX_LINKED_PR_SUBTITLE_LENGTH = 44;

export type LinkedPullRequestMenuIcon =
  | "arrow.triangle.pull"
  | "arrow.triangle.merge"
  | "xmark.circle"
  | "pencil.circle";

export interface InlineLinkedPullRequestsPlan {
  readonly inline: ReadonlyArray<PullRequestListLine>;
  readonly openCount: number;
  readonly totalCount: number;
  readonly hasOverflow: boolean;
  readonly quickActionDuplicatesLinkedPr: boolean;
}

function isOpenThreadPullRequestLink(link: ThreadPullRequestLink): boolean {
  return link.snapshot === null || link.snapshot.state === "open";
}

export function openFirstPullRequestListLines(
  links: ReadonlyArray<ThreadPullRequestLink>,
): ReadonlyArray<PullRequestListLine> {
  const chains = resolveThreadPullRequestChains(links);
  const open = chains.filter((chain) => chain.layers.some(isOpenThreadPullRequestLink));
  const done = chains.filter((chain) => !chain.layers.some(isOpenThreadPullRequestLink));
  return [...pullRequestListLines(open), ...pullRequestListLines(done)];
}

export function selectInlineLinkedPullRequests(
  links: ReadonlyArray<ThreadPullRequestLink>,
  gitStatusPrUrl: string | null,
  quickActionKind: string,
  maxInline = MAX_INLINE_LINKED_PULL_REQUESTS,
): InlineLinkedPullRequestsPlan {
  const lines = openFirstPullRequestListLines(links);
  const open = lines.filter((line) => isOpenThreadPullRequestLink(line.link));
  const inline = [
    ...open,
    ...lines.filter((line) => !isOpenThreadPullRequestLink(line.link)),
  ].slice(0, maxInline);
  const quickActionDuplicatesLinkedPr =
    quickActionKind === "open_pr" &&
    gitStatusPrUrl !== null &&
    inline.some((line) => sourceControlClients.isSameChangeRequest(line.link.url, gitStatusPrUrl));
  return {
    inline,
    openCount: open.length,
    totalCount: lines.length,
    hasOverflow: lines.length > inline.length,
    quickActionDuplicatesLinkedPr,
  };
}

export function linkedPullRequestMenuIcon(link: ThreadPullRequestLink): LinkedPullRequestMenuIcon {
  const snapshot = link.snapshot;
  if (snapshot === null) return "arrow.triangle.pull";
  if (snapshot.state === "merged") return "arrow.triangle.merge";
  if (snapshot.state === "closed") return "xmark.circle";
  return snapshot.isDraft ? "pencil.circle" : "arrow.triangle.pull";
}

export function linkedPullRequestMenuTitle(link: ThreadPullRequestLink): string {
  const { shortLabel } = (
    sourceControlClients.findByChangeRequestUrl(link.url) ?? sourceControlClients.get(undefined)
  ).changeRequest;
  return `${shortLabel} #${link.number}`;
}

const REGIONAL_INDICATOR = /^\p{RI}$/u;
const EMOJI_SEQUENCE =
  /\p{Extended_Pictographic}[\p{Grapheme_Extend}\p{Emoji_Modifier}]*(?:\u200d\p{Extended_Pictographic}[\p{Grapheme_Extend}\p{Emoji_Modifier}]*)*/gu;

// Regional indicators pair into flags from the start of their run, so an odd
// count before the offset means it falls inside a flag.
function splitsFlag(value: string, offset: number): boolean {
  let before = 0;
  while (
    offset - 2 * before >= 2 &&
    REGIONAL_INDICATOR.test(value.slice(offset - 2 * before - 2, offset - 2 * before))
  ) {
    before += 1;
  }
  return before % 2 === 1 && REGIONAL_INDICATOR.test(value.slice(offset, offset + 2));
}

export function truncateEnd(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  if (maxLength <= 0) {
    return "";
  }
  const limit = maxLength - 1;
  let end = splitsSurrogatePair(value, limit) ? limit - 1 : limit;
  for (const match of value.matchAll(EMOJI_SEQUENCE)) {
    const start = match.index;
    if (start >= limit) break;
    if (start < limit && limit < start + match[0].length) {
      end = start;
      break;
    }
  }
  if (/^\p{M}/u.test(value.slice(end))) {
    end = value.slice(0, end).search(/\P{M}?\p{M}*$/u);
  }
  if (splitsFlag(value, end)) end -= 2;
  return `${value.slice(0, Math.max(0, end)).trimEnd()}…`;
}
