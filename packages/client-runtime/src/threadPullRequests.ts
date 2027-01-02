import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import type { PullRequestSummary } from "@t3tools/contracts/pullRequest";
import type {
  PullRequestWatchRead,
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
  pullRequestWatchTaskId,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { graphemeCutIndex } from "@t3tools/shared/String";
import {
  makeThreadPullRequests,
  pullRequestListLines,
  type PullRequestListLine,
  type ThreadPullRequestBadge,
} from "@t3tools/source-control-core/shared/threadPullRequests";
import { mSource, msg, part, plural, select } from "gt-i18n";

import { formatRelativeTimeSentence, type ElapsedUnit } from "./relativeTime.ts";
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

export type PullRequestWaitReason = "checks" | "reviews" | "any";

/**
 * What a thread waits for when only pull request watches hold it. Null when anything else holds it
 * too, since that work would then be the news.
 */
export function pullRequestWaitReason(thread: {
  readonly pendingBackgroundTasks?:
    | ReadonlyArray<OrchestrationV2PendingBackgroundTask>
    | null
    | undefined;
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | null | undefined;
}): PullRequestWaitReason | null {
  const holding = (thread.pendingBackgroundTasks ?? []).filter((task) =>
    backgroundWorkHoldsCompletion([task]),
  );
  if (holding.length === 0 || !holding.every(isPullRequestWatchTask)) return null;
  const held = new Set(holding.map((task) => task.taskId));
  const reasons = new Set(
    (thread.pullRequests ?? [])
      .filter((link) => link.watch !== undefined && held.has(pullRequestWatchTaskId(link)))
      .map((link): PullRequestWaitReason => link.watch?.wakeOn ?? "any"),
  );
  const [only] = reasons;
  return reasons.size === 1 && only !== undefined ? only : "any";
}

/** The wait in one line, for the end of the timeline. */
export function presentPullRequestWait(
  thread: Parameters<typeof pullRequestWaitReason>[0],
  resolve: typeof mSource = mSource,
) {
  const reason = pullRequestWaitReason(thread);
  if (reason === null) return null;
  const watches = (thread.pendingBackgroundTasks ?? []).filter(
    (task) => isPullRequestWatchTask(task) && backgroundWorkHoldsCompletion([task]),
  );
  const count = watches.length;
  const number =
    count === 1
      ? thread.pullRequests?.find((link) => pullRequestWatchTaskId(link) === watches[0]?.taskId)
          ?.number
      : undefined;
  switch (reason) {
    case "checks":
      return {
        reason,
        title:
          number === undefined
            ? resolve(
                msg`Waiting for CI on ${plural({ count }, { one: part`${{ count }} pull request`, other: part`${{ count }} pull requests` })}`,
              )
            : resolve(msg`Waiting for CI on #${{ number }}`),
        summary: resolve(msg("Continues when checks fail or finish")),
      };
    case "reviews":
      return {
        reason,
        title:
          number === undefined
            ? resolve(
                msg`Waiting for reviews on ${plural({ count }, { one: part`${{ count }} pull request`, other: part`${{ count }} pull requests` })}`,
              )
            : resolve(msg`Waiting for reviews on #${{ number }}`),
        summary: resolve(msg("Continues on a new comment or review")),
      };
    case "any":
      return {
        reason,
        title:
          number === undefined
            ? resolve(
                msg`${plural({ count }, { one: part`Watching ${{ count }} pull request`, other: part`Watching ${{ count }} pull requests` })}`,
              )
            : resolve(msg`Watching #${{ number }}`),
        summary: resolve(msg("Continues on check results, comments or reviews")),
      };
  }
}

/** Everything that wakes the agent, then what does not. */
export function pullRequestWatchWakeText(
  watch: ThreadPullRequestWatch,
  resolve: typeof mSource = mSource,
): string {
  switch (watch.wakeOn) {
    case "checks":
      return resolve(
        msg(
          "Wakes the agent when a check fails or needs approval, when checks finish, when the branch can't merge, or when the pull request merges or closes. Comments and reviews don't wake it.",
        ),
      );
    case "reviews":
      return resolve(
        msg(
          "Wakes the agent when someone comments or reviews, or when the pull request merges or closes. Check results don't wake it.",
        ),
      );
    case undefined:
      return resolve(
        msg(
          "Wakes the agent when checks fail or finish, when someone comments or reviews, when the branch can't merge, or when the pull request merges or closes.",
        ),
      );
  }
}

/** Hosts without change fingerprints reread a quiet pull request only every 10 minutes. */
const WATCH_READ_STALE_MS = 15 * 60_000;

const lastChecked = ({ unit, count }: ElapsedUnit) =>
  msg`Last checked ${select(
    { unit },
    {
      now: "just now",
      minutes: part`${{ count }}m ago`,
      hours: part`${{ count }}h ago`,
      other: part`${{ count }}d ago`,
    },
  )}`;

/**
 * When the server last read what this watch waits for, and what is wrong if it can't. Null `read`
 * is a server that does not report reads, or an answer still loading, so nothing is claimed.
 */
export function presentPullRequestWatchRead(
  watch: ThreadPullRequestWatch,
  read: PullRequestWatchRead | null,
  /** On the server's clock, which stamped the times. */
  nowMs: number,
  resolve: typeof mSource = mSource,
): { readonly checked: string; readonly problem: string | null } | null {
  if (read === null) return null;
  const { checksReadAt, reviewsReadAt } = read;
  const readAt =
    watch.wakeOn === "checks"
      ? checksReadAt
      : watch.wakeOn === "reviews"
        ? reviewsReadAt
        : checksReadAt === null || reviewsReadAt === null
          ? null
          : Date.parse(checksReadAt) < Date.parse(reviewsReadAt)
            ? checksReadAt
            : reviewsReadAt;
  const failure =
    read.failure?.scope === "reviews" && watch.wakeOn === "checks" ? null : read.failure;
  return {
    checked:
      readAt === null
        ? resolve(msg("Not checked yet"))
        : formatRelativeTimeSentence(readAt, lastChecked, resolve, nowMs),
    problem:
      failure?.reason === "rate-limited"
        ? resolve(msg("The Git host is limiting requests. T3 Code will try again."))
        : failure?.scope === "reviews"
          ? resolve(msg("Couldn't read comments and reviews. T3 Code will try again."))
          : failure
            ? resolve(msg("Couldn't read the pull request. T3 Code will try again."))
            : readAt !== null && nowMs - Date.parse(readAt) >= WATCH_READ_STALE_MS
              ? resolve(msg("No recent check. This status may be out of date."))
              : null,
  };
}

export function threadPullRequestCountLabel(
  badge: ThreadPullRequestBadge,
  term: "pr" | "mr" | "cr",
) {
  return badge.kind === "stack"
    ? msg`${select({ term }, { mr: "Merge requests in stack", cr: "Change requests in stack", other: "Pull requests in stack" })}: ${{ count: badge.layers }}`
    : msg`${select({ term }, { mr: "Merge requests", cr: "Change requests", other: "Pull requests" })}: ${{ count: badge.others + 1 }}`;
}

type ProjectThread = Parameters<typeof threadPullRequestsOf>[0] & { readonly projectId: string };

const linkedKeysByThreads = new WeakMap<object, ReadonlySet<string>>();
const branchPullRequestKeys = new WeakMap<object, string | null>();

/** Lets an array whose rows carry the same links reuse an index built for another. */
export function shareBranchPullRequestLinks(
  from: ReadonlyArray<ProjectThread>,
  to: ReadonlyArray<ProjectThread>,
) {
  const linked = linkedKeysByThreads.get(from);
  if (linked !== undefined && !linkedKeysByThreads.has(to)) linkedKeysByThreads.set(to, linked);
}

/**
 * Threads in a project's own checkout all sit on its branch, so each finds the branch's open pull
 * request. Once one of them links it (stack layers are derived), the others leave it to that thread.
 */
export function isBranchPullRequestLinkedElsewhere(
  threads: ReadonlyArray<ProjectThread>,
  thread: ProjectThread & { readonly worktreePath: string | null },
  pr: { readonly url: string; readonly number: number },
): boolean {
  let linked = linkedKeysByThreads.get(threads);
  if (linked === undefined) {
    const keys = new Set<string>();
    for (const other of threads) {
      for (const link of threadPullRequestsOf(other)) {
        if (link.source === "stack" || link.source === "stack-dismissed") continue;
        keys.add(`${other.projectId}#${link.number}`);
        keys.add(`${other.projectId} ${threadPullRequestKeyOf(link)}`);
      }
    }
    linkedKeysByThreads.set(threads, (linked = keys));
  }
  // The number alone rules out most branch pull requests without parsing their URLs.
  if (thread.worktreePath !== null || !linked.has(`${thread.projectId}#${pr.number}`)) return false;
  let key = branchPullRequestKeys.get(pr);
  if (key === undefined) {
    const parsed = sourceControlClients.parseChangeRequestUrl(pr.url)?.link;
    branchPullRequestKeys.set(pr, (key = parsed ? threadPullRequestKeyOf(parsed) : null));
  }
  return (
    key !== null &&
    linked.has(`${thread.projectId} ${key}`) &&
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

export function truncateEnd(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  if (maxLength <= 0) {
    return "";
  }
  const limit = maxLength - 1;
  // Two extra units keep the code point at the cut whole.
  const characters = Array.from(value.slice(0, limit + 2));
  let end = 0;
  for (let units = characters[0]!.length; units <= limit; units += characters[end]!.length)
    end += 1;
  return `${characters.slice(0, graphemeCutIndex(characters, end)).join("").trimEnd()}…`;
}
