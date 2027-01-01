import type {
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";

import { parseUrl } from "./url.ts";

/** Tombstones prevent sync from re-adding hidden members. */
export function visibleThreadPullRequests(
  links: ReadonlyArray<ThreadPullRequestLink>,
): ReadonlyArray<ThreadPullRequestLink> {
  const isVisible = (link: ThreadPullRequestLink) => link.source !== "stack-dismissed";
  // Keep the caller's array when nothing is dismissed, so memoized consumers stay stable.
  return links.every(isVisible) ? links : links.filter(isVisible);
}

export function threadPullRequestUpdatedAtMs(link: ThreadPullRequestLink): number {
  const value = link.snapshot?.updatedAt ?? link.linkedAt;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

export interface ThreadSearchPullRequest {
  readonly number: number;
  readonly title: string | null;
  /** `owner/repo#123` and the pull request URL, matched only by a whole query. */
  readonly references: ReadonlyArray<string>;
}

const SEARCHED_PULL_REQUEST_TITLES = 3;

/** Pull requests thread search matches by number, title, and reference. */
export function threadSearchPullRequests(thread: {
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly linkedPullRequest?: ThreadLinkedPullRequest | null | undefined;
  readonly branchPullRequest?: ThreadLinkedPullRequest | null | undefined;
}): ThreadSearchPullRequest[] {
  const entry = (
    link: Pick<ThreadLinkedPullRequest, "number" | "repository" | "url">,
    title: string | null,
  ): ThreadSearchPullRequest => ({
    number: link.number,
    title,
    references: [`${link.repository}#${link.number}`, link.url],
  });
  const branch = thread.branchPullRequest ? [entry(thread.branchPullRequest, null)] : [];
  if (thread.pullRequests !== undefined && thread.pullRequests.length > 0) {
    // Every pull request matches by number and link, but only the newest few
    // by title: a triage thread linked to dozens would match almost any word.
    const newestFirst = visibleThreadPullRequests(thread.pullRequests)
      .map((link, index) => ({ link, index, updatedAt: threadPullRequestUpdatedAtMs(link) }))
      .sort((left, right) => right.updatedAt - left.updatedAt || left.index - right.index);
    // The synced link carries the title, so the same PR from the branch would only shadow it.
    // Match by identity: a link can be a comment or files-tab URL, and only the URL names the
    // host. After a transfer the branch's reference has the checkout's name for the repository
    // and its URL the host's; a link can be saved under either.
    const branchPullRequest = thread.branchPullRequest;
    const branchUrl = branchPullRequest && parseUrl(branchPullRequest.url);
    const branchPath = branchUrl?.pathname.toLowerCase();
    const branchLink =
      branchPullRequest && branchUrl?.host
        ? thread.pullRequests.find((link) => {
            const repository = link.repository.toLowerCase();
            return (
              link.number === branchPullRequest.number &&
              (repository === branchPullRequest.repository.toLowerCase() ||
                branchPath?.startsWith(`/${repository}/`) === true) &&
              parseUrl(link.url)?.host === branchUrl.host
            );
          })
        : undefined;
    return (branchLink ? [] : branch).concat(
      newestFirst.map(({ link }, index) => {
        const title = index < SEARCHED_PULL_REQUEST_TITLES ? link.snapshot?.title : null;
        const result = entry(link, title ?? null);
        return branchPullRequest && link === branchLink && link.url !== branchPullRequest.url
          ? { ...result, references: [...result.references, branchPullRequest.url] }
          : result;
      }),
    );
  }
  return thread.linkedPullRequest ? branch.concat(entry(thread.linkedPullRequest, null)) : branch;
}

export function threadPullRequestSearchTerms(thread: {
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly linkedPullRequest?: ThreadLinkedPullRequest | null | undefined;
  readonly branchPullRequest?: ThreadLinkedPullRequest | null | undefined;
}): string[] {
  return threadSearchPullRequests(thread).flatMap((pullRequest) => [
    `#${pullRequest.number}`,
    ...pullRequest.references,
    ...(pullRequest.title ? [pullRequest.title] : []),
  ]);
}
