import type { PullRequestSummary, ThreadPullRequestLink } from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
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
  type PullRequestListLine,
  type ThreadCurrentPullRequest,
  type ThreadPullRequestBadge,
  type ThreadPullRequestChain,
} from "@t3tools/source-control-core/shared/threadPullRequests";

export const {
  normalizeThreadPullRequestKey,
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestKeyOf,
  resolveThreadCurrentPullRequest,
  resolveThreadCurrentPullRequestLink,
  resolveThreadPullRequestChains,
  resolveThreadPullRequestBadge,
  threadPullRequestsOf,
  isThreadPullRequestDismissed,
  applyThreadPullRequestLinkUpdate,
} = makeThreadPullRequests(sourceControlClients);

type ProjectThread = Parameters<typeof threadPullRequestsOf>[0] & {
  readonly projectId: string;
  readonly worktreePath: string | null;
};

const linkedKeysByThreads = new WeakMap<object, ReadonlySet<string>>();
const branchPullRequestKeys = new WeakMap<object, string | null>();

const threadCheckoutKey = (thread: Pick<ProjectThread, "projectId" | "worktreePath">): string =>
  `${thread.projectId}\0${thread.worktreePath ?? ""}`;

/** Lets an array whose rows carry the same links reuse an index built for another. */
export function shareBranchPullRequestLinks(
  from: ReadonlyArray<ProjectThread>,
  to: ReadonlyArray<ProjectThread>,
) {
  const linked = linkedKeysByThreads.get(from);
  if (linked !== undefined && !linkedKeysByThreads.has(to)) linkedKeysByThreads.set(to, linked);
}

/**
 * Threads sharing a checkout (project root or a shared worktree, e.g. forks) sit on the same
 * branch and each finds its open pull request. Once one links it (stack layers are derived),
 * the others leave it to that thread.
 */
export function isBranchPullRequestLinkedElsewhere(
  threads: ReadonlyArray<ProjectThread>,
  thread: ProjectThread,
  pr: { readonly url: string; readonly number: number },
): boolean {
  let linked = linkedKeysByThreads.get(threads);
  if (linked === undefined) {
    const keys = new Set<string>();
    for (const other of threads) {
      const checkout = threadCheckoutKey(other);
      for (const link of threadPullRequestsOf(other)) {
        if (link.source === "stack" || link.source === "stack-dismissed") continue;
        keys.add(`${checkout}#${link.number}`);
        keys.add(`${checkout} ${threadPullRequestKeyOf(link)}`);
      }
    }
    linkedKeysByThreads.set(threads, (linked = keys));
  }
  const checkout = threadCheckoutKey(thread);
  // The number alone rules out most branch pull requests without parsing their URLs.
  if (!linked.has(`${checkout}#${pr.number}`)) return false;
  let key = branchPullRequestKeys.get(pr);
  if (key === undefined) {
    const parsed = sourceControlClients.parseChangeRequestUrl(pr.url)?.link;
    branchPullRequestKeys.set(pr, (key = parsed ? threadPullRequestKeyOf(parsed) : null));
  }
  return (
    key !== null &&
    linked.has(`${checkout} ${key}`) &&
    !threadPullRequestsOf(thread).some((link) => threadPullRequestKeyOf(link) === key)
  );
}

export type PullRequestRankStatus = Pick<
  PullRequestSummary,
  "state" | "mergeability" | "reviewDecision" | "checksState" | "isDraft"
>;

export function pullRequestAuthorPriority(entry: PullRequestRankStatus) {
  if (entry.state !== "open") return 6;
  if (entry.mergeability === "conflicting") return 0;
  if (entry.reviewDecision === "changes-requested") return 1;
  if (entry.checksState === "failing") return 2;
  if (entry.isDraft) return 3;
  if (entry.checksState === "passing" && entry.reviewDecision === "approved") return 5;
  return 4;
}

export function pullRequestMergeReadinessTier(entry: PullRequestRankStatus) {
  if (entry.mergeability === "conflicting") return 4;
  if (entry.state !== "open") return 3;
  if (entry.isDraft) return 2;
  if (entry.checksState === "passing" && entry.reviewDecision === "approved") return 0;
  if (entry.checksState === "passing") return 1;
  return 2;
}

export const LINKED_PULL_REQUEST_SORTS = ["ready", "blocked", "updated", "number"] as const;
export type LinkedPullRequestSort = (typeof LINKED_PULL_REQUEST_SORTS)[number];

const UNSYNCED_PULL_REQUEST = { state: "open" } as const;

export function sortPullRequestListLines(
  lines: ReadonlyArray<PullRequestListLine>,
  sort: LinkedPullRequestSort,
  statusOf: (link: ThreadPullRequestLink) => PullRequestRankStatus | null = (link) => link.snapshot,
): ReadonlyArray<PullRequestListLine> {
  if (sort === "updated") return lines;
  const rankOf = ({ link }: PullRequestListLine) =>
    sort === "number"
      ? link.number
      : (sort === "blocked" ? pullRequestAuthorPriority : pullRequestMergeReadinessTier)(
          statusOf(link) ?? UNSYNCED_PULL_REQUEST,
        );
  const stacks: Array<Array<PullRequestListLine>> = [];
  for (const line of lines) {
    const stack = stacks[stacks.length - 1];
    if (stack?.[0]?.chainKey === line.chainKey) stack.push(line);
    else stacks.push([line]);
  }
  return stacks
    .map((stack, index) => ({
      stack,
      index,
      rank: Math.min(...stack.map(rankOf)),
      repository: sort === "number" ? `${stack[0]?.link.host}/${stack[0]?.link.repository}` : "",
    }))
    .sort(
      (left, right) =>
        (left.repository < right.repository ? -1 : left.repository > right.repository ? 1 : 0) ||
        left.rank - right.rank ||
        left.index - right.index,
    )
    .flatMap(({ stack }) => stack);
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
